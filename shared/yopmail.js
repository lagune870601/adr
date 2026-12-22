import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import puppeteer from 'puppeteer-core';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';

/**
 * 解析 CloakBrowser 的 Chromium 可执行文件路径。
 * 优先环境变量，其次 ~/.cloakbrowser 缓存目录，最后 Docker 镜像内的默认路径。
 */
export function resolveCloakBinary() {
    const fromEnv = process.env.CLOAKBROWSER_BINARY_PATH;
    if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

    const cache = process.env.CLOAKBROWSER_CACHE_DIR || path.join(os.homedir(), '.cloakbrowser');
    const candidates = [];
    if (fs.existsSync(cache)) {
        for (const dir of fs.readdirSync(cache)) {
            if (!dir.startsWith('chromium-')) continue;
            const base = path.join(cache, dir);
            if (isMac) candidates.push(path.join(base, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
            candidates.push(isWin ? path.join(base, 'chrome.exe') : path.join(base, 'chrome'));
        }
    }
    candidates.push('/workspace/.cloakbrowser/chrome');

    for (const p of candidates) {
        if (p && fs.existsSync(p)) return p;
    }
    throw new Error('未找到 CloakBrowser 可执行文件，请设置 CLOAKBROWSER_BINARY_PATH');
}

async function waitDevToolsPort(profileDir, timeoutMs) {
    const file = path.join(profileDir, 'DevToolsActivePort');
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const port = fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].trim();
            if (/^\d+$/.test(port)) return Number(port);
        } catch (_) { /* 端口文件还没生成 */ }
        await sleep(200);
    }
    throw new Error('Chrome DevTools 端口未就绪');
}

function killTree(child) {
    if (!child || child.killed) return;
    try {
        if (isWin) {
            spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
            try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { child.kill('SIGKILL'); }
        }
    } catch (_) { /* 进程已退出 */ }
}

function removeDir(dir) {
    for (let i = 0; i < 5; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch (_) { /* 稍后重试 */ }
    }
}

/**
 * yopmail 新版阅读器。
 *
 * 新版网页在收件箱前加了 Cloudflare Turnstile，CDP 一开始就 attach 会被判为机器人（错误 300010）。
 * 这里采用两阶段：
 *   1) 直接用 CloakBrowser 二进制启动 Chrome（带调试端口但不 attach），让 Turnstile 以真实浏览器身份完成；
 *   2) 再通过 puppeteer.connect 接管已就绪的页面，读取收件箱/邮件。
 */
export class YopmailReader {
    constructor() {
        this.child = null;
        this.browser = null;
        this.page = null;
        this.profileDir = null;
        this.prefix = '';
    }

    get isOpen() {
        return !!(this.browser && this.page);
    }

    async open(prefix, options = {}) {
        this.prefix = prefix;
        this.headless = options.headless ?? (os.platform() === 'linux');
        // Turnstile 通过前不能 attach CDP。实测 20s 太早、>=32s 太晚会踩到 challenge 失败，
        // 25s attach 后 challenge 仍能继续完成（约再等 10-15s 收件箱就绪）。
        this.preAttachMs = options.preAttachMs ?? 25000;
        this.maxRearm = options.maxRearm ?? 2;

        for (let attempt = 0; ; attempt++) {
            this.profileDir = path.join(os.tmpdir(), `yp-${prefix}-${Date.now()}-${attempt}`);
            fs.mkdirSync(this.profileDir, { recursive: true });
            await this._launchUnattached();
            await this._attach();
            const ok = await this.waitForInbox({ timeoutMs: 90000 });
            if (ok) return this;
            const prev = this.profileDir;
            await this._shutdown();
            if (prev) removeDir(prev);
            if (attempt >= this.maxRearm) {
                throw new Error('yopmail Turnstile 多次验证失败');
            }
        }
    }

    async _launchUnattached() {
        const bin = resolveCloakBinary();
        const url = `https://yopmail.net/?login=${encodeURIComponent(this.prefix)}`;
        const args = [
            `--user-data-dir=${this.profileDir}`,
            '--remote-debugging-port=0',
            '--no-first-run',
            '--no-default-browser-check',
            '--no-sandbox',
            '--disable-dev-shm-usage',
            '--disable-blink-features=AutomationControlled',
            '--window-size=1920,1080',
            '--fingerprint=12345',
            '--fingerprint-platform=windows',
            '--fingerprint-timezone=America/New_York',
            '--fingerprint-locale=en-US',
            '--lang=en-US',
        ];
        if (this.headless) args.push('--headless=new');
        args.push(url);

        this.child = spawn(bin, args, { detached: !isWin, stdio: 'ignore' });
        this.port = await waitDevToolsPort(this.profileDir, 20000);
        // 不 attach，等待 Turnstile 初始化/通过
        await sleep(this.preAttachMs);
    }

    async _attach() {
        this.browser = await puppeteer.connect({
            browserURL: `http://127.0.0.1:${this.port}`,
            defaultViewport: null,
        });
        const pages = await this.browser.pages();
        this.page = pages.find(p => /yopmail\./.test(p.url())) || pages[0];
        if (!this.page) throw new Error('yopmail 页面不存在');
        this.page.setDefaultNavigationTimeout(60000);
        this.page.setDefaultTimeout(30000);
    }

    async _state() {
        return this.page.evaluate(() => {
            const status = document.getElementById('r_status')?.textContent?.trim() || '';
            const dialogOpen = !!document.getElementById('r_parent')?.open;
            let items = -1;
            let inboxLen = -1;
            let emptyLen = -1;
            try {
                const inbox = document.getElementById('ifinbox')?.contentDocument;
                if (inbox) {
                    inboxLen = inbox.body?.innerHTML?.length ?? -1;
                    items = inbox.querySelectorAll('.m').length;
                }
            } catch (_) {}
            try {
                emptyLen = document.getElementById('ifnoinb')?.contentDocument?.body?.innerHTML?.length ?? -1;
            } catch (_) {}
            const captchaError = /could not be completed|未能完成|重试/i.test(status);
            const captchaActive = dialogOpen || captchaError
                || Array.from(document.querySelectorAll('iframe')).some(f => /challenges\.cloudflare\.com|turnstile/i.test(f.src || ''));
            return {
                url: location.href,
                status,
                dialogOpen,
                captchaError,
                captchaActive,
                items,
                inboxLen,
                emptyLen,
                body: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 160),
            };
        }).catch(() => null);
    }

    async _rearm() {
        const prev = this.profileDir;
        await this._shutdown();
        if (prev) removeDir(prev);
        this.profileDir = path.join(os.tmpdir(), `yp-${this.prefix}-${Date.now()}-rearm`);
        fs.mkdirSync(this.profileDir, { recursive: true });
        await this._launchUnattached();
        await this._attach();
    }

    async _shutdown() {
        if (this.browser) {
            try { await this.browser.disconnect(); } catch (_) {}
            this.browser = null;
            this.page = null;
        }
        if (this.child) {
            killTree(this.child);
            this.child = null;
            await sleep(1000);
        }
    }

    /**
     * 等待收件箱就绪（或确认是空收件箱）。遇到 Turnstile 失败会自动重装浏览器。
     */
    async waitForInbox({ timeoutMs = 90000, maxRearm = 2 } = {}) {
        const deadline = Date.now() + timeoutMs;
        let rearms = 0;
        while (Date.now() < deadline) {
            const s = await this._state();
            if (!s) { await sleep(2000); continue; }
            if (s.captchaError) {
                if (rearms >= maxRearm) {
                    console.log(`   ⚠️  yopmail 验证多次失败（${rearms} 次重装），放弃本次`);
                    return false;
                }
                rearms++;
                console.log(`   🔄 yopmail 验证失败，重新以非 CDP 模式启动... (${rearms}/${maxRearm})`);
                await this._rearm();
                continue;
            }
            const inboxReady = !s.captchaActive && (s.inboxLen > 500 || s.emptyLen > 100);
            if (inboxReady) return true;
            await sleep(2000);
        }
        return false;
    }

    async listMessages() {
        return this.page.evaluate(() => {
            const doc = document.getElementById('ifinbox')?.contentDocument;
            if (!doc) return [];
            return Array.from(doc.querySelectorAll('.m')).map((el, index) => ({
                index,
                text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200),
            }));
        }).catch(() => []);
    }

    /**
     * 点击收件箱中第 index 封邮件，并等待 #ifmail 出现内容。
     */
    async openMessage(index, { timeoutMs = 20000 } = {}) {
        const clicked = await this.page.evaluate((idx) => {
            const doc = document.getElementById('ifinbox')?.contentDocument;
            if (!doc) return { ok: false, error: 'ifinbox not accessible' };
            const items = Array.from(doc.querySelectorAll('.m'));
            const item = items[idx];
            if (!item) return { ok: false, error: `item ${idx} not found`, count: items.length };
            const button = item.querySelector('button.lm');
            if (button) button.click(); else item.click();
            return { ok: true, text: (item.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120) };
        }, index);
        if (!clicked.ok) return clicked;

        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const loaded = await this.page.evaluate(() => {
                const doc = document.getElementById('ifmail')?.contentDocument;
                if (!doc) return false;
                const body = doc.body;
                if (!body) return false;
                return body.innerText.trim().length > 20 && body.innerHTML.length > 300;
            }).catch(() => false);
            if (loaded) return clicked;
            await sleep(1000);
        }
        return clicked;
    }

    /**
     * 读取当前打开的邮件内容。
     */
    async readMessage() {
        return this.page.evaluate(() => {
            const doc = document.getElementById('ifmail')?.contentDocument;
            if (!doc || !doc.body) return { found: false };
            const bodyText = doc.body.innerText || '';
            const links = Array.from(doc.querySelectorAll('a[href]')).map(a => ({
                text: (a.textContent || '').trim(),
                href: a.href,
            }));
            // 纯文本邮件里的链接不会生成 <a>，额外从正文/HTML 中提取
            const seen = new Set(links.map(l => l.href));
            const rawHrefs = Array.from(doc.body.innerHTML.matchAll(/href=["']([^"']+)["']/gi)).map(m => m[1]);
            const textUrls = bodyText.match(/https?:\/\/[^\s"'<>]+/g) || [];
            for (const raw of [...rawHrefs, ...textUrls]) {
                let href = raw;
                try { href = new URL(raw.replace(/&amp;/g, '&'), doc.baseURI).href; } catch (_) { continue; }
                if (seen.has(href)) continue;
                seen.add(href);
                links.push({ text: '', href });
            }
            return {
                found: bodyText.trim().length > 0,
                subject: doc.querySelector('.msubject, .subject, [class*="subject" i]')?.innerText?.trim() || '',
                bodyText: bodyText.slice(0, 4000),
                links,
            };
        }).catch(e => ({ found: false, error: e.message }));
    }

    async refresh({ waitMs = 4000 } = {}) {
        await this.page.evaluate(() => document.getElementById('refresh')?.click()).catch(() => {});
        await sleep(waitMs);
    }

    /**
     * 轮询收件箱，直到出现匹配的邮件。
     * @param {(text: string) => boolean} match
     * @returns {Promise<{index:number,text:string}|null>}
     */
    async waitForMessage(match, { timeoutMs = 300000, intervalMs = 15000, maxRearm = 2 } = {}) {
        const deadline = Date.now() + timeoutMs;
        let round = 0;
        let rearms = 0;
        while (true) {
            const state = await this._state();
            if (state?.captchaError) {
                if (rearms >= maxRearm) {
                    console.log(`   ⚠️  yopmail 验证反复失效（${rearms} 次重装），终止等待`);
                    return null;
                }
                rearms++;
                console.log(`   🔄 yopmail 验证失效，重新过盾... (${rearms}/${maxRearm})`);
                await this._rearm();
                continue;
            }
            const messages = await this.listMessages();
            const hit = messages.find(m => match(m.text.toLowerCase()));
            if (hit) return hit;

            if (Date.now() >= deadline) return null;

            console.log(`   ⏳ 收件箱暂无匹配邮件（共 ${messages.length} 封），${Math.round(intervalMs / 1000)}s 后重试...`);
            if (messages.length) {
                console.log('   当前邮件:', messages.map(m => m.text.slice(0, 60)).join(' | '));
            }
            await sleep(intervalMs);
            round++;
            await this.refresh();
            if (round % 4 === 0) {
                await this.waitForInbox({ timeoutMs: 30000 });
            }
        }
    }

    async screenshot(file, fullPage = true) {
        if (!this.page) return;
        await this.page.screenshot({ path: file, fullPage }).catch(() => {});
    }

    async close() {
        await this._shutdown();
        if (this.profileDir) {
            removeDir(this.profileDir);
            this.profileDir = null;
        }
    }
}

const VERIFICATION_CODE_PATTERNS = [
    /verification\s*code[:\s]*([\da-f]{4,8})/i,
    /security\s*code[:\s]*([\da-f]{4,8})/i,
    /your\s+code[:\s]*([\da-f]{4,8})/i,
    /code\s+is[:\s]*([\da-f]{4,8})/i,
    /code[:\s]*([\da-f]{6,8})/i,
];

/**
 * 基于已有 Puppeteer Page 的 yopmail 阅读器（适配 2026 新版 /wm 布局）。
 *
 * 与上面的 YopmailReader 不同，这个类不启动新的浏览器进程：
 * 直接复用调用方浏览器（例如 AdsPower 环境）里新开的标签页访问 yopmail。
 * 好处：
 *   - 走同一个浏览器环境的代理出口，不会暴露本机 IP；
 *   - AdsPower 浏览器里访问 yopmail 不会触发 Cloudflare Turnstile；
 *   - 省去 CloakBrowser 启动 + 25s 等待，取码更快。
 *
 * 新版布局 DOM：
 *   #wminboxmain .m             邮件列表项
 *   .m .lmh / .lmf / .lms       时间 / 发件人 / 主题
 *   .m button.lm                点击打开邮件
 *   .wm-subject                 当前邮件主题
 *   #wm-mail-body iframe        邮件正文（同源，可读 contentDocument）
 *   #refresh                    刷新收件箱
 * 同时兼容旧版 #ifinbox / #ifmail 布局作为回退。
 */
export class YopmailPageReader {
    constructor(page, { ownsPage = false } = {}) {
        this.page = page;
        this.ownsPage = ownsPage;
        this.prefix = '';
    }

    async open(prefix, { timeoutMs = 90000 } = {}) {
        this.prefix = prefix;
        const url = `https://yopmail.net/?login=${encodeURIComponent(prefix)}`;
        await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });

        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const ready = await this.page.evaluate(() => {
                if (document.querySelector('#wminboxmain, #wminbox, #webmail.wm-unified')) return true;
                if (document.getElementById('ifinbox')) return true;
                return false;
            }).catch(() => false);
            if (ready) return this;
            await sleep(2000);
        }
        throw new Error('yopmail 收件箱未就绪（可能有 Turnstile 挑战或网络问题）');
    }

    async listMessages() {
        return this.page.evaluate(() => {
            const inbox = document.getElementById('wminboxmain');
            if (inbox) {
                return Array.from(inbox.querySelectorAll('.m')).map((el, index) => {
                    const time = (el.querySelector('.lmh')?.innerText || '').replace(/\s+/g, ' ').trim();
                    const sender = (el.querySelector('.lmf')?.innerText || '').replace(/\s+/g, ' ').trim();
                    const subject = (el.querySelector('.lms')?.innerText || '').replace(/\s+/g, ' ').trim();
                    return {
                        index,
                        id: el.id || '',
                        time,
                        sender,
                        subject,
                        text: `${time} ${sender} ${subject}`.trim().slice(0, 200),
                    };
                });
            }
            // 旧版布局回退
            const doc = document.getElementById('ifinbox')?.contentDocument;
            if (!doc) return [];
            return Array.from(doc.querySelectorAll('.m')).map((el, index) => ({
                index,
                id: el.id || '',
                text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200),
            }));
        }).catch(() => []);
    }

    /**
     * 打开列表中第 index 封邮件，并等待正文加载完成（主题匹配 + 正文非空）。
     */
    async openMessage(index, { timeoutMs = 20000 } = {}) {
        const clicked = await this.page.evaluate((idx) => {
            const inbox = document.getElementById('wminboxmain');
            if (inbox) {
                const items = Array.from(inbox.querySelectorAll('.m'));
                const item = items[idx];
                if (!item) return { ok: false, error: `item ${idx} not found`, count: items.length };
                const subject = (item.querySelector('.lms')?.innerText || '').trim();
                const button = item.querySelector('button.lm');
                if (button) button.click(); else item.click();
                return { ok: true, subject };
            }
            const doc = document.getElementById('ifinbox')?.contentDocument;
            if (!doc) return { ok: false, error: 'ifinbox not accessible' };
            const items = Array.from(doc.querySelectorAll('.m'));
            const item = items[idx];
            if (!item) return { ok: false, error: `item ${idx} not found`, count: items.length };
            const button = item.querySelector('button.lm');
            if (button) button.click(); else item.click();
            return { ok: true, subject: '' };
        }, index);
        if (!clicked.ok) return clicked;

        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const loaded = await this.page.evaluate((expectedSubject) => {
                // 新版 /wm：正文在 #wm-mail-body iframe 中
                const frame = document.getElementById('wm-mail-body');
                if (frame) {
                    const curSubject = (document.querySelector('.wm-subject')?.innerText || '').trim();
                    if (expectedSubject && curSubject && curSubject !== expectedSubject) return false;
                    try {
                        const body = frame.contentDocument?.body;
                        const text = (body?.innerText || '').trim();
                        return text.length > 20 && (body?.innerHTML || '').length > 100;
                    } catch (_) {
                        return false;
                    }
                }
                // 旧版布局回退
                const doc = document.getElementById('ifmail')?.contentDocument;
                if (!doc || !doc.body) return false;
                return doc.body.innerText.trim().length > 20 && doc.body.innerHTML.length > 300;
            }, clicked.subject).catch(() => false);
            if (loaded) return clicked;
            await sleep(1000);
        }
        return clicked;
    }

    async readMessage() {
        return this.page.evaluate(() => {
            // 新版 /wm
            const subjectEl = document.querySelector('.wm-subject');
            const frame = document.getElementById('wm-mail-body');
            if (subjectEl && frame) {
                let bodyText = '';
                try { bodyText = frame.contentDocument?.body?.innerText || ''; } catch (_) {}
                return {
                    found: bodyText.trim().length > 0,
                    subject: (subjectEl.innerText || '').trim(),
                    sender: (document.querySelector('.wm-sender-value')?.innerText || '').trim(),
                    bodyText: bodyText.slice(0, 4000),
                    links: [],
                };
            }
            // 旧版布局回退
            const doc = document.getElementById('ifmail')?.contentDocument;
            if (!doc || !doc.body) return { found: false };
            const bodyText = doc.body.innerText || '';
            return {
                found: bodyText.trim().length > 0,
                subject: doc.querySelector('.msubject, .subject, [class*="subject" i]')?.innerText?.trim() || '',
                bodyText: bodyText.slice(0, 4000),
                links: [],
            };
        }).catch(e => ({ found: false, error: e.message }));
    }

    async refresh({ waitMs = 3000 } = {}) {
        await this.page.evaluate(() => {
            const btn = document.getElementById('refresh');
            if (btn) btn.click();
        }).catch(() => {});
        await sleep(waitMs);
    }

    async close() {
        if (this.ownsPage && this.page) {
            await this.page.close().catch(() => {});
            this.page = null;
        }
    }
}

export function extractVerificationCode(text = '') {
    for (const p of VERIFICATION_CODE_PATTERNS) {
        const m = text.match(p);
        if (m) return m[1];
    }
    return null;
}

/**
 * 打开 yopmail，等待验证码邮件并提取验证码。
 * @param {string} emailPrefix 邮箱 @ 前缀
 * @returns {Promise<string|null>}
 */
export async function fetchVerificationCode(emailPrefix, options = {}) {
    const {
        headless = os.platform() === 'linux',
        timeoutMs = 180000,
        keywords = ['verification', 'security code', 'payout', 'confirm'],
    } = options;

    const reader = new YopmailReader();
    try {
        await reader.open(emailPrefix, { headless });
        const hit = await reader.waitForMessage(
            text => keywords.some(k => text.includes(k.toLowerCase())),
            { timeoutMs, intervalMs: 10000 }
        );
        if (!hit) return null;

        console.log(`   ✉️  打开验证码邮件: ${hit.text.slice(0, 100)}`);
        await reader.openMessage(hit.index);
        await sleep(3000);

        for (let i = 0; i < 5; i++) {
            const mail = await reader.readMessage();
            const code = extractVerificationCode(mail.bodyText || '');
            if (code) return code;
            await sleep(2000);
        }
        return null;
    } finally {
        await reader.close();
    }
}