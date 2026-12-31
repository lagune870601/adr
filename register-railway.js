/**
 * register-railway.js — Railway 邮箱注册爬虫（crawler_task: REGISTER_RAILWAY）
 *
 * 流程：
 *   1. 读取任务里人工填写的 email（fana 临时邮箱，任意前缀 + fana 域名）
 *   2. 优先使用外部传入的 AdsPower 浏览器（常驻环境 k1ke22he，固定代理），
 *      每个任务创建独立浏览器上下文隔离 cookie；未传入时回退到 CloakBrowser 启动
 *   3. 打开 https://railway.com/ → 模拟真人浏览/鼠标/输入 → 点击 Sign in →
 *      弹窗底部 Log in using email
 *   4. 输入邮箱并触发失焦 → 等待 Cloudflare Turnstile 校验通过（Continue 可点击），
 *      超时未通过会刷新页面重试
 *   5. 点击 Continue → 轮询 fana 公共邮件接口拿到验证码 → 填入 → 点击 Verify
 *   6. 等待跳转到 https://railway.com/new，停留 60 秒
 *   7. 采集 railway 域 cookie（Chrome 扩展格式）与 localStorage，写入 account_info
 */

import { launch } from 'cloakbrowser/puppeteer';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mysql from 'mysql2/promise';
import { DB_CONFIG } from './shared/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// ==================== 配置常量 ====================

const HOME_URL = 'https://railway.com/';
const START_PAGE = 'https://railway.com';
const TARGET_PAGE = 'https://railway.com/dashboard';
const ACCOUNT_TYPE = 'railway';

const FANA_BASE = (process.env.FANA_BASE || 'http://104.233.202.50:4000').replace(/\/+$/, '');

const NAV_TIMEOUT_MS = 60000;
const DEFAULT_TIMEOUT_MS = 30000;
// 首页懒加载资源经代理很慢，Sign in 按钮可能要 40s+ 才渲染
const SIGNIN_TIMEOUT_MS = 180000;
// Cloudflare Turnstile 在代理延迟下可能需要 2~3 分钟
const TURNSTILE_TIMEOUT_MS = 300000;
// 等待 Turnstile 超过该时长仍未通过，则刷新页面重新走登录流程（同一任务内最多刷新 2 次）
const TURNSTILE_REFRESH_AFTER_MS = 100000;
const TURNSTILE_MAX_REFRESH = 2;
// 等待验证码邮件
const MAIL_TIMEOUT_MS = 180000;
const MAIL_POLL_INTERVAL_MS = 3000;
// Verify 后等待跳转 /new
const VERIFY_TIMEOUT_MS = 90000;
// 跳转到 /new 后停留时间
const AFTER_NEW_WAIT_MS = 60000;

// ==================== 小工具 ====================

function log(...args) {
    const t = new Date().toLocaleTimeString('en-GB', { hour12: false });
    console.log(`[${t}]`, ...args);
}

async function withTimeout(promise, ms, label) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label}超时 (${Math.round(ms / 1000)}s)`)), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

const jitter = (min, max) => min + Math.random() * (max - min);

// ==================== 数据库 ====================

async function isEmailRegistered(email) {
    const connection = await mysql.createConnection(DB_CONFIG);
    try {
        const [rows] = await connection.execute(
            'SELECT id FROM account_info WHERE account = ? LIMIT 1',
            [email]
        );
        return rows.length > 0;
    } finally {
        await connection.end().catch(() => {});
    }
}

async function insertAccountInfo({ email, cookies, localStorage }) {
    const connection = await mysql.createConnection(DB_CONFIG);
    try {
        const [result] = await connection.execute(
            `INSERT INTO account_info
                (account, account_type, remark, need_proxy, target_page, start_page, cookie, localstorage, create_time, is_delete)
             VALUES (?, ?, NULL, 0, ?, ?, ?, ?, NOW(), 0)`,
            [
                email,
                ACCOUNT_TYPE,
                TARGET_PAGE,
                START_PAGE,
                JSON.stringify(cookies),
                JSON.stringify(localStorage),
            ]
        );
        return result.insertId;
    } finally {
        await connection.end().catch(() => {});
    }
}

// ==================== fana 临时邮箱 ====================

async function fanaGetDomains() {
    const res = await fetch(`${FANA_BASE}/api/domains`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`fana /api/domains HTTP ${res.status}`);
    const data = await res.json();
    return Array.isArray(data.domains) ? data.domains : [];
}

async function fanaListMessages(email) {
    const res = await fetch(`${FANA_BASE}/api/mailbox/${encodeURIComponent(email)}/messages`, {
        signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`fana 邮件列表 HTTP ${res.status}`);
    const data = await res.json();
    return Array.isArray(data.messages) ? data.messages : [];
}

async function fanaGetMessage(id) {
    const res = await fetch(`${FANA_BASE}/api/messages/${encodeURIComponent(id)}`, {
        signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`fana 读取邮件 HTTP ${res.status}`);
    const data = await res.json();
    return data.message || data;
}

function extractCodeFromMessage(message) {
    const codes = message?.extracted?.codes;
    if (Array.isArray(codes) && codes.length > 0) {
        const c = String(codes[0]).trim();
        if (/^\d{4,12}$/.test(c)) return c;
    }
    const texts = [message?.subject, message?.text, message?.textBody, message?.body, message?.html, message?.snippet]
        .filter((v) => typeof v === 'string')
        .join('\n');
    if (!texts) return null;
    const plain = texts.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ');
    const near = /(?:code|verify|verification|sign[ -]?in|login|one[ -]?time)[^\d]{0,40}(\d{4,12})/i.exec(plain);
    if (near) return near[1];
    const any = /\b(\d{6}|\d{8})\b/.exec(plain);
    return any ? any[1] : null;
}

/**
 * 等待目标邮箱收到新验证码邮件（排除开始注册前的旧邮件）
 */
async function waitForFanaCode(email, knownIds, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let attempt = 0;
    while (Date.now() < deadline) {
        attempt++;
        try {
            const messages = await fanaListMessages(email);
            const fresh = messages.filter((m) => {
                const id = m.id ?? m._id ?? m.messageId;
                return id != null && !knownIds.has(String(id));
            });
            if (attempt % 5 === 1 || fresh.length > 0) {
                log(`   📬 fana 轮询 #${attempt}: 共 ${messages.length} 封，新邮件 ${fresh.length} 封`);
            }
            for (const summary of fresh) {
                const id = summary.id ?? summary._id ?? summary.messageId;
                if (id == null) continue;
                knownIds.add(String(id));
                let full;
                try {
                    full = await fanaGetMessage(id);
                } catch (e) {
                    log(`   ⚠️ 读取邮件 ${id} 失败: ${e.message}`);
                    continue;
                }
                log(`   ✉️ 收到邮件: ${String(full.subject || summary.subject || '').slice(0, 80)}`);
                const code = extractCodeFromMessage(full) || extractCodeFromMessage(summary);
                if (code) return code;
                log(`   ⚠️ 邮件中未提取到验证码: ${JSON.stringify(full).slice(0, 300)}`);
            }
        } catch (e) {
            log(`   ⚠️ fana 轮询失败: ${e.message}`);
        }
        await sleep(MAIL_POLL_INTERVAL_MS);
    }
    return null;
}

// ==================== 页面工具 ====================

/** 找可见的 Sign in 按钮坐标 */
async function findSignInButton(page) {
    return page.evaluate(() => {
        const els = [...document.querySelectorAll('a,button,[role="button"]')];
        for (const el of els) {
            const text = (el.innerText || '').trim();
            if (!/^sign\s*in$/i.test(text)) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || el.offsetParent === null) continue;
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        }
        return null;
    });
}

const mouseStates = new WeakMap();

async function getViewportSize(page) {
    const st = mouseStates.get(page) || {};
    if (!mouseStates.has(page)) mouseStates.set(page, st);
    if (!st.viewport) {
        try {
            st.viewport = await page.evaluate(() => ({
                width: window.innerWidth || 1440,
                height: window.innerHeight || 900,
            }));
        } catch {
            st.viewport = { width: 1440, height: 900 };
        }
    }
    return st.viewport;
}

/** 多段曲线 + 随机速度的拟人鼠标移动 */
async function humanMoveTo(page, targetX, targetY, { speedScale = 1 } = {}) {
    let st = mouseStates.get(page);
    if (!st) {
        st = {};
        mouseStates.set(page, st);
    }
    const vp = await getViewportSize(page);
    if (!st.pos) {
        st.pos = { x: jitter(vp.width * 0.25, vp.width * 0.75), y: jitter(vp.height * 0.25, vp.height * 0.75) };
        await page.mouse.move(st.pos.x, st.pos.y).catch(() => {});
    }
    const start = st.pos;
    const dx = targetX - start.x;
    const dy = targetY - start.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) {
        st.pos = { x: targetX, y: targetY };
        return;
    }
    // 随机二次贝塞尔控制点，让轨迹略带弧度
    const nx = -dy / dist;
    const ny = dx / dist;
    const bend = jitter(-1, 1) * Math.min(90, dist * 0.25);
    const ctrl = {
        x: (start.x + targetX) / 2 + nx * bend,
        y: (start.y + targetY) / 2 + ny * bend,
    };
    const steps = Math.max(14, Math.min(70, Math.round(dist / 7) + Math.floor(jitter(0, 8))));
    const duration = Math.max(200, Math.min(1000, dist * 0.75 + jitter(80, 240))) * speedScale;
    for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const e = t * t * (3 - 2 * t);
        const u = 1 - e;
        const x = u * u * start.x + 2 * u * e * ctrl.x + e * e * targetX + jitter(-0.5, 0.5);
        const y = u * u * start.y + 2 * u * e * ctrl.y + e * e * targetY + jitter(-0.5, 0.5);
        await page.mouse.move(x, y).catch(() => {});
        if (i < steps) await sleep(Math.max(2, (duration / steps) * jitter(0.6, 1.4)));
    }
    st.pos = { x: targetX, y: targetY };
}

/** 逐字符随机延迟输入，中间偶尔停顿 */
async function humanType(page, text) {
    for (let i = 0; i < text.length; i++) {
        if (i > 0 && Math.random() < 0.12) await sleep(jitter(150, 400));
        await page.keyboard.type(text[i]);
        await sleep(jitter(55, 150));
    }
}

/** 拟人空闲：小幅随机鼠标移动，可选轻微滚动（滚动后会滚回原位） */
async function humanIdle(page, ms, { allowScroll = false } = {}) {
    const deadline = Date.now() + ms;
    const vp = await getViewportSize(page);
    while (Date.now() < deadline) {
        let st = mouseStates.get(page);
        if (!st) {
            st = {};
            mouseStates.set(page, st);
        }
        const from = st.pos || { x: jitter(vp.width * 0.3, vp.width * 0.7), y: jitter(vp.height * 0.3, vp.height * 0.7) };
        const x = Math.min(Math.max(10, from.x + jitter(-70, 70)), vp.width - 10);
        const y = Math.min(Math.max(10, from.y + jitter(-40, 40)), vp.height - 10);
        await humanMoveTo(page, x, y, { speedScale: jitter(0.8, 1.3) });
        if (allowScroll && Math.random() < 0.3) {
            const sy = Math.round(jitter(-120, 120));
            await page.mouse.wheel({ deltaY: sy }).catch(() => {});
            await sleep(jitter(150, 350));
            await page.mouse.wheel({ deltaY: -sy }).catch(() => {});
        }
        const remain = deadline - Date.now();
        if (remain > 0) await sleep(Math.min(jitter(150, 450), remain));
    }
}

async function mouseClick(page, pos, label) {
    const x = pos.x + jitter(-2, 2);
    const y = pos.y + jitter(-2, 2);
    await humanMoveTo(page, x, y);
    await sleep(jitter(70, 200));
    await page.mouse.down().catch(() => {});
    await sleep(jitter(40, 100));
    await page.mouse.up().catch(() => {});
    if (label) log(`   🖱️ 点击 ${label} (${Math.round(x)}, ${Math.round(y)})`);
}

/** 若出现 Osano cookie 弹窗，先点接受/关闭 */
async function dismissCookieBanner(page) {
    try {
        const btn = await page.evaluate(() => {
            const isVisible = (el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && el.offsetParent !== null;
            };
            const roots = [...document.querySelectorAll('[id^="osano"], [class*="osano"]')];
            if (roots.length === 0) return null;
            for (const root of roots) {
                for (const b of root.querySelectorAll('button, [role="button"]')) {
                    if (!isVisible(b)) continue;
                    const text = (b.innerText || '').trim();
                    const aria = (b.getAttribute('aria-label') || '').trim();
                    if (/^(accept( all)?( cookies)?|allow all|got it|i agree|ok)$/i.test(text) || /accept/i.test(aria)) {
                        const r = b.getBoundingClientRect();
                        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: text || aria };
                    }
                }
            }
            return null;
        });
        if (btn) {
            await mouseClick(page, btn, `cookie 弹窗 [${btn.text}]`);
            await sleep(600);
            return true;
        }
    } catch {
        // 忽略
    }
    return false;
}

/** 找 Railway 登录弹窗内指定文本的按钮坐标及禁用状态 */
async function findDialogButton(page, text) {
    return page.evaluate((target) => {
        const dialogs = [...document.querySelectorAll('[role="dialog"], dialog')].filter((d) => {
            const r = d.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && d.offsetParent !== null;
        });
        const lower = target.toLowerCase();
        for (const d of dialogs) {
            const dText = d.innerText || '';
            const isOsano = /Close this dialog/i.test(dText) && !/Welcome to Railway|digit code|Verify/i.test(dText);
            if (isOsano) continue;
            for (const btn of d.querySelectorAll('button, a, [role="button"]')) {
                if ((btn.innerText || '').trim().toLowerCase() !== lower) continue;
                const r = btn.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0 || btn.offsetParent === null) continue;
                return {
                    found: true,
                    disabled: !!btn.disabled,
                    x: Math.round(r.x + r.width / 2),
                    y: Math.round(r.y + r.height / 2),
                    dialogText: dText.slice(0, 300),
                };
            }
        }
        // 兜底：全局找可见按钮
        for (const btn of document.querySelectorAll('button, a, [role="button"]')) {
            if ((btn.innerText || '').trim().toLowerCase() !== lower) continue;
            const r = btn.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || btn.offsetParent === null) continue;
            return {
                found: true,
                disabled: !!btn.disabled,
                x: Math.round(r.x + r.width / 2),
                y: Math.round(r.y + r.height / 2),
                dialogText: '',
            };
        }
        return { found: false };
    }, text);
}

async function findVisibleButtonByRegex(page, regexSource) {
    return page.evaluate((src) => {
        const re = new RegExp(src, 'i');
        for (const btn of document.querySelectorAll('button, a, [role="button"]')) {
            if (!re.test((btn.innerText || '').trim())) continue;
            const r = btn.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || btn.offsetParent === null) continue;
            return {
                disabled: !!btn.disabled,
                x: Math.round(r.x + r.width / 2),
                y: Math.round(r.y + r.height / 2),
                text: (btn.innerText || '').trim(),
            };
        }
        return null;
    }, regexSource);
}

async function findVisibleEmailInput(page) {
    const handles = await page.$$('input[type="email"]');
    for (const h of handles) {
        const ok = await h.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return el.offsetParent !== null && r.width > 0 && r.height > 0;
        }).catch(() => false);
        if (ok) {
            const box = await h.boundingBox();
            if (box) return { handle: h, x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
        }
    }
    return null;
}

async function waitFor(page, fn, timeoutMs, label, intervalMs = 1000) {
    const deadline = Date.now() + timeoutMs;
    let lastLog = 0;
    while (Date.now() < deadline) {
        let v = null;
        try {
            v = await fn();
        } catch {
            v = null;
        }
        if (v) return v;
        if (Date.now() - lastLog > 10000) {
            lastLog = Date.now();
            log(`   ⏳ 等待${label}...`);
        }
        await sleep(intervalMs);
    }
    return null;
}

/** 读取弹窗内可见的验证码输入框信息 */
async function getOtpInputs(page) {
    return page.evaluate(() => {
        const dialogs = [...document.querySelectorAll('[role="dialog"], dialog')].filter((d) => {
            const r = d.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && d.offsetParent !== null;
        });
        const d = dialogs.find((x) => /digit code|Verify/i.test(x.innerText || '')) || null;
        const root = d || document;
        const visible = [];
        for (const inp of root.querySelectorAll('input')) {
            if (inp.type === 'hidden') continue;
            const r = inp.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || inp.offsetParent === null) continue;
            if (inp.type === 'email') continue;
            visible.push({
                type: inp.type,
                name: inp.name,
                maxLength: inp.maxLength,
                value: inp.value,
                x: Math.round(r.x + r.width / 2),
                y: Math.round(r.y + r.height / 2),
            });
        }
        let hiddenToken = '';
        const hidden = root.querySelector('input[name="twofactor_token"]');
        if (hidden) hiddenToken = hidden.value || '';
        return { visible, hiddenToken, text: (d?.innerText || '').slice(0, 400) };
    });
}

/** 找到可用的验证码输入框并填入验证码 */
async function fillOtpCode(page, code) {
    const info = await getOtpInputs(page);
    if (info.visible.length === 0) {
        throw new Error(`未找到验证码输入框 (${info.text.slice(0, 80)})`);
    }
    log(`   ⌨️ 验证码输入框 ${info.visible.length} 个，准备输入 ${code.length} 位验证码`);

    const readToken = async () => page.evaluate(() => {
        const hidden = document.querySelector('input[name="twofactor_token"]');
        const dialogs = [...document.querySelectorAll('[role="dialog"], dialog')];
        const d = dialogs.find((x) => /digit code|Verify/i.test(x.innerText || ''));
        const root = d || document;
        const vals = [...root.querySelectorAll('input')].filter((i) => {
            if (i.type === 'hidden' || i.type === 'email') return false;
            const r = i.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && i.offsetParent !== null;
        }).map((i) => i.value).join('');
        return hidden?.value || vals || '';
    });

    const first = info.visible[0];
    await mouseClick(page, { x: first.x, y: first.y });
    await sleep(200);
    // 清空已有内容
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});
    await humanType(page, code);
    await sleep(500);

    let token = await readToken();
    if (token !== code && info.visible.length >= code.length) {
        log(`   ⚠️ 连续输入后值为 "${token}"，改用逐框输入`);
        for (let i = 0; i < code.length; i++) {
            const cur = await getOtpInputs(page);
            const box = cur.visible[Math.min(i, cur.visible.length - 1)];
            if (!box) break;
            await mouseClick(page, { x: box.x, y: box.y });
            await sleep(120);
            await page.keyboard.press('Control+A').catch(() => {});
            await humanType(page, code[i]);
            await sleep(120);
        }
        await sleep(400);
        token = await readToken();
    }
    if (token !== code) {
        throw new Error(`验证码未正确填入输入框（期望 ${code}，实际 "${token}"）`);
    }
    log('   ✅ 验证码已填入');
}

/** 采集 railway 域的 cookie（Chrome 扩展格式）与 localStorage */
async function captureStorageState(page) {
    const client = await page.createCDPSession();
    let rawCookies = [];
    try {
        const { cookies } = await client.send('Network.getAllCookies');
        rawCookies = cookies || [];
    } finally {
        await client.detach().catch(() => {});
    }
    const sameSiteMap = {
        None: 'no_restriction',
        Lax: 'lax',
        Strict: 'strict',
    };
    const cookies = rawCookies
        .filter((c) => {
            const d = (c.domain || '').replace(/^\./, '').toLowerCase();
            return d === 'railway.com' || d.endsWith('.railway.com');
        })
        .map((c) => {
            const session = c.session === true || !c.expires || c.expires <= 0;
            const out = {
                domain: c.domain,
                hostOnly: !String(c.domain || '').startsWith('.'),
                httpOnly: !!c.httpOnly,
                name: c.name,
                path: c.path || '/',
                sameSite: sameSiteMap[c.sameSite] || 'unspecified',
                secure: !!c.secure,
                session,
                storeId: '0',
                value: c.value,
            };
            if (!session) out.expirationDate = c.expires;
            return out;
        });

    const localStorage = await page.evaluate(() => {
        const out = {};
        try {
            for (let i = 0; i < window.localStorage.length; i++) {
                const k = window.localStorage.key(i);
                if (k == null) continue;
                out[k] = window.localStorage.getItem(k);
            }
        } catch {
            // 页面可能不在 railway 源上
        }
        return out;
    });

    return { cookies, localStorage };
}

// ==================== 主流程 ====================

/**
 * 打开首页 → 登录弹窗 → 输入邮箱 → 等待 Turnstile 通过（Continue 可点击）。
 * @returns {Promise<{clicked: boolean, waitedMs: number}>}
 */
async function emailLoginUntilContinue(page, email, { refreshAfterMs }) {
    // 5. 打开首页，等待 Sign in 渲染
    log('\n🌐 步骤 1: 打开 https://railway.com/ ...');
    await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    await page.bringToFront().catch(() => {});
    await dismissCookieBanner(page);
    // 模拟真人先浏览首页：随机滚动 + 轻微鼠标移动 + 停留
    await humanIdle(page, jitter(2000, 5000), { allowScroll: true });
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});

    const signInPos = await waitFor(page, () => findSignInButton(page), SIGNIN_TIMEOUT_MS, 'Sign in 按钮渲染');
    if (!signInPos) {
        throw new Error('等待 Sign in 按钮超时');
    }
    log(`   ✅ Sign in 按钮已出现 (${signInPos.x}, ${signInPos.y})`);
    await mouseClick(page, signInPos, 'Sign in');

    // 6. 等待登录弹窗并点击 Log in using email
    log('\n📦 步骤 2: 登录弹窗 → Log in using email');
    const emailLink = await waitFor(page, async () => {
        const btn = await findDialogButton(page, 'Log in using email');
        return btn.found ? btn : null;
    }, 30000, '登录弹窗出现');
    if (!emailLink) {
        throw new Error('点击 Sign in 后未出现登录弹窗 / Log in using email');
    }
    await mouseClick(page, emailLink, 'Log in using email');

    // 7. 输入邮箱并触发失焦
    log('\n📧 步骤 3: 输入邮箱');
    const emailInput = await waitFor(page, () => findVisibleEmailInput(page), 20000, 'email 输入框');
    if (!emailInput) {
        throw new Error('未出现 email 输入框');
    }
    await mouseClick(page, emailInput, 'email 输入框');
    await sleep(jitter(150, 350));
    await humanType(page, email);
    await sleep(jitter(300, 600));
    // 触发失焦：点击弹窗标题区域，兜底 Tab
    const titlePos = await page.evaluate(() => {
        const dialogs = [...document.querySelectorAll('[role="dialog"], dialog')];
        const d = dialogs.find((x) => /Welcome to Railway/i.test(x.innerText || ''));
        if (!d) return null;
        for (const el of d.querySelectorAll('*')) {
            if ((el.innerText || '').trim() === 'Welcome to Railway') {
                const r = el.getBoundingClientRect();
                if (r.width > 0 && r.height > 0) {
                    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
                }
            }
        }
        return null;
    });
    if (titlePos) {
        await mouseClick(page, titlePos);
    } else {
        await page.keyboard.press('Tab');
    }
    log(`   ✅ 已输入邮箱并触发失焦: ${email}`);

    // 8. 等待 Cloudflare 校验通过（Continue 可点击）
    log('\n🛡️ 步骤 4: 等待 Cloudflare Turnstile 校验...');
    const t0 = Date.now();
    let lastHint = 0;
    while (Date.now() - t0 < refreshAfterMs) {
        const btn = await findDialogButton(page, 'Continue');
        if (btn.found && !btn.disabled) {
            log(`   ✅ Continue 已可点击（等待 ${Math.round((Date.now() - t0) / 1000)}s）`);
            await sleep(jitter(150, 400));
            await mouseClick(page, btn, 'Continue');
            return { clicked: true, waitedMs: Date.now() - t0 };
        }
        if (Date.now() - lastHint > 15000) {
            lastHint = Date.now();
            log(`   ⏳ 等待 Continue 可点击...（已等 ${Math.round((Date.now() - t0) / 1000)}s，disabled=${btn.found ? btn.disabled : '未找到'}）`);
            // 等待期间做一次很小幅度的鼠标移动，避免页面完全静止
            await humanIdle(page, jitter(200, 450));
        }
        await sleep(jitter(1200, 1800));
    }
    return { clicked: false, waitedMs: Date.now() - t0 };
}

/**
 * @param {object} task - crawler_task 行，需要 task.email
 * @param {object} proxy - 代理信息（AdsPower 模式下仅用于日志，实际代理由环境配置决定）
 * @param {object} [existingBrowser] - 由 adspower-signup.js 传入的 AdsPower 浏览器；不传则回退 CloakBrowser
 * @returns {Promise<{success: boolean, retryable: boolean, error: string|null}>}
 */
export async function registerRailwayCrawler(task, proxy, existingBrowser = null) {
    const email = String(task?.email || '').trim();
    log(`🚀 REGISTER_RAILWAY 爬虫: ${email || '(空)'}`);
    log(`   任务 ID: ${task?.id}`);

    // 1. 校验邮箱
    if (!email || !/^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,63}$/i.test(email)) {
        const err = `任务 email 无效: "${email}"`;
        log(`❌ ${err}`);
        return { success: false, retryable: false, error: err };
    }
    const emailDomain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();

    // 2. 校验 fana 域名
    try {
        const domains = await fanaGetDomains();
        const served = domains.map((d) => String(d).toLowerCase());
        if (!served.includes(emailDomain)) {
            const err = `邮箱域名 ${emailDomain} 不在 fana 服务域名列表中: ${served.join(', ') || '(空)'}`;
            log(`❌ ${err}`);
            return { success: false, retryable: false, error: err };
        }
        log(`   📮 fana 域名校验通过: ${domains.join(', ')}`);
    } catch (e) {
        log(`❌ 查询 fana 域名失败: ${e.message}`);
        return { success: false, retryable: true, error: `查询 fana 域名失败: ${e.message}` };
    }

    // 3. account_info 排重
    try {
        if (await isEmailRegistered(email)) {
            const err = `account_info 已存在账号 ${email}，跳过注册`;
            log(`❌ ${err}`);
            return { success: false, retryable: false, error: err };
        }
        log('   ✅ account_info 排重通过');
    } catch (e) {
        log(`❌ 查询 account_info 失败: ${e.message}`);
        return { success: false, retryable: true, error: `查询 account_info 失败: ${e.message}` };
    }

    // 4. 记录 fana 当前已有邮件 ID，避免误用旧验证码
    const knownMailIds = new Set();
    try {
        const existing = await fanaListMessages(email);
        for (const m of existing) {
            const id = m.id ?? m._id ?? m.messageId;
            if (id != null) knownMailIds.add(String(id));
        }
        log(`   📬 fana 现有邮件 ${knownMailIds.size} 封（已忽略）`);
    } catch (e) {
        log(`   ⚠️ 读取 fana 现有邮件失败（继续）: ${e.message}`);
    }

    let browser = null;
    let context = null;
    let page = null;

    try {
        if (proxy) {
            log(`   📡 环境代理: ${proxy.host}:${proxy.port}`);
        }
        if (existingBrowser) {
            // 使用 adsPower 常驻浏览器，但每个任务用独立上下文隔离 cookie/localStorage
            log('   🌐 使用 AdsPower 浏览器（独立上下文隔离）');
            browser = existingBrowser;
            context = await browser.createBrowserContext();
            page = await context.newPage();
        } else {
            log('   🌐 未传入外部浏览器，回退使用 CloakBrowser 启动');
            browser = await launch({
                headless: false,
                proxy: proxy?.url,
                humanize: true,
                timezone: 'America/New_York',
                locale: 'en-US',
                args: [
                    '--no-sandbox',
                    '--disable-setuid-sandbox',
                    '--disable-dev-shm-usage',
                    '--disable-accelerated-2d-canvas',
                    '--disable-gpu',
                ],
            });
            page = await browser.newPage();
        }
        page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
        page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
        // 不再 setViewport：沿用 AdsPower 环境真实窗口尺寸，避免与指纹窗口尺寸冲突

        // 5~8. 首页 → 登录弹窗 → 输入邮箱 → 等待 Turnstile；长时间未通过则刷新页面重试
        const maxAttempts = TURNSTILE_MAX_REFRESH + 1;
        let continueReady = false;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const allowRefresh = attempt < maxAttempts;
            const waitMs = allowRefresh ? TURNSTILE_REFRESH_AFTER_MS : TURNSTILE_TIMEOUT_MS;
            if (attempt > 1) {
                log(`\n🔄 第 ${attempt}/${maxAttempts} 次尝试：刷新页面重新登录...`);
            }
            const res = await emailLoginUntilContinue(page, email, { refreshAfterMs: waitMs });
            if (res.clicked) {
                continueReady = true;
                break;
            }
            if (allowRefresh) {
                log(`   ⚠️ Turnstile 等待 ${Math.round(res.waitedMs / 1000)}s 未通过，即将刷新页面重试`);
            }
        }
        if (!continueReady) {
            throw new Error('Cloudflare Turnstile 校验超时，Continue 一直不可点击');
        }

        // 9. 等待验证码步骤出现
        log('\n🔐 步骤 5: 等待验证码页面...');
        let otpStep = null;
        for (let i = 0; i < 30 && !otpStep; i++) {
            await sleep(1000);
            const st = await page.evaluate(() => {
                const hasStep = !!document.querySelector('[data-testid="email-login-code-step"]');
                const dialogs = [...document.querySelectorAll('[role="dialog"], dialog')].filter((d) => d.offsetParent !== null);
                const d = dialogs.find((x) => /digit code/i.test(x.innerText || '')) || null;
                return { hasStep, hasDigitText: !!d, text: (d?.innerText || '').slice(0, 300) };
            });
            if (st.hasStep || st.hasDigitText) {
                otpStep = st;
                break;
            }
        }
        if (!otpStep) {
            throw new Error('点击 Continue 后未进入验证码输入步骤');
        }
        const lenMatch = /(\d+)-digit code/i.exec(otpStep.text || '');
        const expectedLen = lenMatch ? parseInt(lenMatch[1], 10) : null;
        log(`   ✅ 验证码页面已出现${expectedLen ? `（${expectedLen} 位）` : ''}`);

        // 10. 从 fana 等待验证码
        log('\n📬 步骤 6: 从 fana 等待验证码邮件...');
        const code = await waitForFanaCode(email, knownMailIds, MAIL_TIMEOUT_MS);
        if (!code) {
            throw new Error('等待 fana 验证码邮件超时');
        }
        if (expectedLen && code.length !== expectedLen) {
            log(`   ⚠️ 验证码长度 ${code.length} 与页面提示 ${expectedLen} 不一致，仍尝试提交`);
        }
        log(`   🔑 提取到验证码: ${code}`);

        // 11. 填入验证码并点击 Verify
        log('\n🔢 步骤 7: 填入验证码并验证');
        await fillOtpCode(page, code);
        const verifyBtn = await waitFor(page, async () => {
            const btn = await findDialogButton(page, 'Verify');
            return btn.found && !btn.disabled ? btn : null;
        }, 15000, 'Verify 按钮可点击');
        if (!verifyBtn) {
            throw new Error('验证码已填入但 Verify 按钮未变为可点击');
        }
        await mouseClick(page, verifyBtn, 'Verify');

        // 12. 等待跳转到 /new（新账号可能先弹出 ToS 弹窗，需要 Agree and continue）
        log('\n🚀 步骤 8: 等待跳转到 https://railway.com/new ...');
        let reachedNew = null;
        let agreedTerms = false;
        let dashboardSince = 0;
        {
            const deadline = Date.now() + VERIFY_TIMEOUT_MS;
            let lastLog = 0;
            while (Date.now() < deadline) {
                const url = page.url();
                let pathname = '';
                try { pathname = new URL(url).pathname; } catch { /* ignore */ }

                if (!agreedTerms) {
                    const agree = await findVisibleButtonByRegex(page, '^agree and continue$').catch(() => null);
                    if (agree && !agree.disabled) {
                        log('   📜 检测到 Terms of Service 弹窗，点击 Agree and continue');
                        await mouseClick(page, agree, 'Agree and continue');
                        agreedTerms = true;
                        dashboardSince = 0;
                        await sleep(2000);
                        continue;
                    }
                }

                if (pathname === '/new' || pathname.startsWith('/new/')) {
                    reachedNew = url;
                    break;
                }
                if (pathname === '/dashboard') {
                    if (!dashboardSince) dashboardSince = Date.now();
                    // 没出现条款弹窗，或在 dashboard 停留超过 6 秒，视为登录成功落地页
                    if (Date.now() - dashboardSince >= 6000 && !(await findVisibleButtonByRegex(page, '^agree and continue$').catch(() => null))) {
                        reachedNew = url;
                        log('   ℹ️ 校验后落地在 /dashboard（未进入 /new），按登录成功处理');
                        break;
                    }
                } else {
                    dashboardSince = 0;
                }
                if (Date.now() - lastLog > 10000) {
                    lastLog = Date.now();
                    log(`   ⏳ 等待跳转到 /new... 当前: ${url}`);
                }
                await sleep(1000);
            }
        }
        if (!reachedNew) {
            const errText = await page.evaluate(() => {
                const dialogs = [...document.querySelectorAll('[role="dialog"], dialog')];
                const d = dialogs.find((x) => /digit code|Verify|invalid/i.test(x.innerText || ''));
                return (d?.innerText || '').slice(0, 200);
            }).catch(() => '');
            throw new Error(`Verify 后未完成登录跳转，当前 URL: ${page.url()}${errText ? `，弹窗: ${errText}` : ''}`);
        }
        log(`   ✅ 已验证登录成功，当前页面: ${reachedNew}${agreedTerms ? '（已同意 ToS）' : ''}`);

        // 13. 停留 60 秒
        log(`\n⏳ 步骤 9: 停留 ${AFTER_NEW_WAIT_MS / 1000} 秒...`);
        await sleep(AFTER_NEW_WAIT_MS);

        // 14. 采集 cookie / localStorage 并写入 account_info
        log('\n💾 步骤 10: 采集 cookie / localStorage 并入库...');
        const state = await captureStorageState(page);
        log(`   🍪 采集到 ${state.cookies.length} 个 railway 域 cookie`);
        log(`   💾 采集到 ${Object.keys(state.localStorage).length} 条 localStorage`);

        // 入库前再排重一次
        if (await isEmailRegistered(email)) {
            throw new Error(`account_info 已存在账号 ${email}，未覆盖`);
        }
        const insertId = await insertAccountInfo({ email, ...state });
        log(`   ✅ 已写入 account_info，id=${insertId}`);
        log('\n✅ REGISTER_RAILWAY 注册完成');
        return { success: true, retryable: false, error: null };
    } catch (e) {
        log(`\n❌ REGISTER_RAILWAY 失败: ${e.message}`);
        if (page) {
            try {
                const dir = path.join(__dirname, 'logs');
                fs.mkdirSync(dir, { recursive: true });
                const shot = path.join(dir, `railway-fail-${Date.now()}.png`);
                await page.screenshot({ path: shot });
                log(`   📸 失败截图: ${shot}`);
            } catch {
                // 截图失败不影响结果
            }
        }
        return { success: false, retryable: true, error: e.message };
    } finally {
        // 只关闭本次任务创建的上下文，不关闭 AdsPower 常驻浏览器
        if (context) {
            await context.close().catch(() => {});
        }
        if (!existingBrowser && browser) {
            await browser.close().catch(() => {});
        }
    }
}
