import os from 'os';
import mysql from 'mysql2/promise';
import { DB_CONFIG } from './shared/db.js';
import { launchUnattachedAndAttach } from './shared/browser-launch.js';
import { YopmailReader, extractVerificationCode } from './shared/yopmail.js';
import {
    sleep,
    applyStealthPatches,
    waitForCloudflareChallenge,
    getLoginIp,
} from './shared/crawler-utils.js';

const isLinux = os.platform() === 'linux';

// Messenger 账号格式映射
const MESSENGER_FORMATS = {
    'Teams':     { format: 'email',    example: 'user@company.com' },
    'Jabber':    { format: 'xmpp',     example: 'user@jabber.org' },
    'Telegram':  { format: 'telegram', example: '@telegram_user' },
    'Facebook':  { format: 'facebook', example: 'facebook.user' },
    'WhatsApp':  { format: 'phone',    example: '+1234567890' },
    'Instagram': { format: 'instagram', example: '@insta_user' },
    'Twitter':   { format: 'twitter',  example: '@twitter_user' },
};

/**
 * 登录成功后的地址判定。登录页是 /login，登录成功后 SPA 会跳到根路径
 * （dashboard 路由就是 "/"）或各业务页。
 */
function isLoggedInUrl(url) {
    try {
        const { pathname } = new URL(url);
        if (pathname === '/login' || pathname.startsWith('/login/')) return false;
        return pathname === '/' ||
            /^\/(websites|stats|links|payouts|settings|tickets|offers|referrals|active-codes)(\/|$)/.test(pathname);
    } catch (_) {
        return false;
    }
}

function generateRandomAccount(format) {
    const randomStr = () => Math.random().toString(36).substring(2, 10);
    const randomNum = () => Math.floor(Math.random() * 9000000000) + 1000000000;

    switch (format) {
        case 'email':     return `${randomStr()}@${randomStr()}.com`;
        case 'xmpp':      return `${randomStr()}@jabber.org`;
        case 'telegram':  return `@${randomStr()}`;
        case 'facebook':  return `fb.${randomStr()}`;
        case 'phone':     return `+1${randomNum()}`;
        case 'instagram': return `@${randomStr()}`;
        case 'twitter':   return `@${randomStr()}`;
        default:          return randomStr();
    }
}

/**
 * 在 adsterra.com 首页查找并点击 LOG IN 按钮，然后在下拉框中点击 "As a publisher" 链接
 *
 * DOM 结构：
 *   <div class="dropdown responsive-menu-buttons__dropdown">
 *     <div class="dropdown-link d-flex align-center">
 *       <button type="button" class="btn btn--white ..." title="">Log in</button>
 *     </div>
 *     <div class="dropdown-area collapsed">
 *       <div class="dropdown-wrapper-item">
 *         <div class="dropdown-item">
 *           <a href="https://beta.partners.adsterra.com/login/" target="_blank">As an advertiser</a>
 *         </div>
 *         <div class="dropdown-item">
 *           <a href="https://beta.publishers.adsterra.com/login/" target="_blank">As a publisher</a>
 *         </div>
 *       </div>
 *     </div>
 *   </div>
 */
async function clickLoginDropdown(page) {
    // 1. 等待页面稳定，确保 DOM 渲染完成
    await sleep(2000);
    console.log('   🔍 查找 Log in 按钮...');

    // 通过 evaluate 在浏览器上下文中直接点击（绕过 Puppeteer 的可见性检查）
    const clicked = await page.evaluate(() => {
        const allBtns = document.querySelectorAll('button');
        // 先输出所有 button 的详细信息帮助调试
        const debugInfo = Array.from(allBtns).map(b => ({
            text: (b.textContent || '').trim().slice(0, 50),
            classes: b.className,
            visible: b.offsetParent !== null,
            rect: { w: b.offsetWidth, h: b.offsetHeight },
        }));

        // 策略 1: 文本精确匹配 "Log in"
        for (const btn of allBtns) {
            const text = (btn.textContent || '').trim().toLowerCase();
            if (text === 'log in') {
                btn.click();
                return { success: true, method: 'text_match', debug: debugInfo };
            }
        }

        // 策略 2: .dropdown-link 内的 button
        const dropdownBtns = document.querySelectorAll('.dropdown-link button');
        for (const btn of dropdownBtns) {
            btn.click();
            return { success: true, method: 'dropdown_link', debug: debugInfo };
        }

        // 策略 3: 任何包含 "log" 和 "in" 文本的 button
        for (const btn of allBtns) {
            const text = (btn.textContent || '').trim().toLowerCase();
            if (text.includes('log') && text.includes('in')) {
                btn.click();
                return { success: true, method: 'fuzzy_text', debug: debugInfo };
            }
        }

        return { success: false, totalButtons: allBtns.length, debug: debugInfo };
    });

    if (!clicked.success) {
        console.error('   ❌ 页面上所有 button 信息:', JSON.stringify(clicked.debug, null, 2));
        throw new Error(`未找到 Log in 按钮（页面上共有 ${clicked.totalButtons} 个 button）`);
    }
    console.log(`   ✅ 已点击 Log in 按钮 (method: ${clicked.method})，等待下拉框出现...`);

    // 等待下拉框展开
    await sleep(2000);

    // 2. 在下拉框中点击 "As a publisher" 链接
    const publisherClicked = await page.evaluate(() => {
        // 策略 1: 精确 href 匹配
        const exact = document.querySelector('a[href="https://beta.publishers.adsterra.com/login/"]');
        if (exact) { exact.click(); return { success: true, method: 'exact_href' }; }

        // 策略 2: 文本包含 "as a publisher"
        const allLinks = document.querySelectorAll('a');
        for (const link of allLinks) {
            const text = (link.textContent || '').trim().toLowerCase();
            if (text.includes('as a publisher')) {
                link.click();
                return { success: true, method: 'text_match', text: text.trim().slice(0, 50) };
            }
        }

        // 策略 3: href 包含 publishers.adsterra.com/login
        for (const link of allLinks) {
            const href = (link.getAttribute('href') || '').toLowerCase();
            if (href.includes('publishers.adsterra.com/login')) {
                link.click();
                return { success: true, method: 'href_match', href: href.slice(0, 80) };
            }
        }

        return { success: false, totalLinks: allLinks.length };
    });

    if (!publisherClicked.success) {
        throw new Error(`未找到 "As a publisher" 链接（页面上共有 ${publisherClicked.totalLinks} 个 a 标签）`);
    }
    console.log(`   ✅ 已点击 "As a publisher" 链接 (method: ${publisherClicked.method})`);
}

/**
 * 关闭 Cookiebot 弹窗（多策略：先点击按钮，失败则强制隐藏 DOM）
 *
 * adsterra.com 首页使用 Cookiebot Edge 弹窗：
 *   #CybotCookiebotDialog 容器
 *   #CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll 按钮（文本"全部允许"）
 */
async function closeCookieDialog(page) {
    console.log('   🍪 关闭 Cookie 同意弹窗...');

    for (let i = 0; i < 6; i++) {
        await sleep(2000);

        const result = await page.evaluate(() => {
            const dialog = document.querySelector('#CybotCookiebotDialog');
            if (!dialog) {
                // 检查是否有其他类型的 cookie 弹窗
                const otherBanners = document.querySelectorAll(
                    '[class*="cookie-banner"], [class*="cookie-consent"], ' +
                    '[class*="CookieConsent"], [class*="cookies"], ' +
                    '[id*="cookie"], [class*="consent"], ' +
                    '.cc-window, .osano-cm-window'
                );
                // 也没有检测到其他类型的弹窗 → 无需关闭
                if (otherBanners.length === 0) return { found: false, reason: 'no_dialog' };

                // 有其他弹窗，尝试关闭
                for (const banner of otherBanners) {
                    const btns = banner.querySelectorAll('button, a');
                    for (const btn of btns) {
                        const t = (btn.textContent || '').trim().toLowerCase();
                        if (t.includes('accept') || t.includes('allow') || t.includes('agree') || t.includes('ok')) {
                            btn.click();
                            return { found: true, action: 'other_banner_clicked', text: t };
                        }
                    }
                }
                return { found: true, action: 'other_banner_no_button' };
            }

            // ===== Cookiebot 弹窗处理 =====
            const style = window.getComputedStyle(dialog);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
                return { found: false, reason: 'dialog_hidden' };
            }

            // 策略 1: 通过精确 ID 点击 Allow All 按钮
            const allowBtn = document.querySelector('#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll');
            if (allowBtn) {
                // 尝试 dispatchEvent 模拟真实点击
                allowBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                return { found: true, action: 'clicked_allow_all', text: (allowBtn.textContent || '').trim() };
            }

            // 策略 2: 通过文本查找按钮
            const buttons = dialog.querySelectorAll('button');
            for (const btn of buttons) {
                const t = (btn.textContent || '').trim().toLowerCase();
                if (t.includes('allow all') || t.includes('全部允许') || t.includes('accept')) {
                    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                    return { found: true, action: 'clicked_allow_all_fallback', text: t };
                }
            }

            // 策略 3: 点击 dialog 中第一个 button
            if (buttons.length > 0) {
                buttons[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                return { found: true, action: 'clicked_first_button', text: (buttons[0].textContent || '').trim().slice(0, 30) };
            }

            return { found: true, action: 'dialog_present_no_button' };
        });

        if (!result.found) {
            if (result.reason === 'no_dialog' || result.reason === 'dialog_hidden') {
                console.log('   ✅ Cookie 弹窗已关闭');
                return true;
            }
            continue;
        }

        if (result.action.startsWith('clicked_')) {
            console.log(`   ✅ 已点击按钮 (${result.action}: ${result.text || ''})，等待弹窗关闭...`);
            await sleep(1500);

            // 验证弹窗是否已关闭
            const stillOpen = await page.evaluate(() => {
                const d = document.querySelector('#CybotCookiebotDialog');
                if (!d) return false;
                const s = window.getComputedStyle(d);
                return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
            });

            if (!stillOpen) {
                console.log('   ✅ Cookie 弹窗已成功关闭');
                return true;
            }
            console.log('   ⏳ 弹窗尚未关闭，继续等待...');
        } else {
            console.log(`   ⚠️  弹窗状态: ${result.action}`);
        }
    }

    // ===== 兜底策略：强制隐藏弹窗 =====
    console.log('   ⚠️  按钮点击未生效，强制隐藏 Cookie 弹窗 DOM...');
    await page.evaluate(() => {
        const dialog = document.querySelector('#CybotCookiebotDialog');
        if (dialog) {
            dialog.style.setProperty('display', 'none', 'important');
        }
        // 也隐藏遮罩层
        const overlay = document.querySelector('#CybotCookiebotDialogBodyLevelDialogOverlay');
        if (overlay) {
            overlay.style.setProperty('display', 'none', 'important');
        }
    });
    await sleep(1000);
    console.log('   ✅ Cookie 弹窗已强制隐藏');
    return true;
}

/**
 * 在 Publisher 登录页面填写账号密码
 *
 * DOM 结构（诊断确认）：
 *   input[name="login"]  → 邮箱输入框（id="text-field-login" 动态生成，不稳定）
 *   input[name="signin"] → 密码输入框（id="password-signin" 动态生成，不稳定）
 *   button[type="submit"] text="Log in" → 登录按钮
 */
async function fillLoginForm(page, email, password) {
    console.log('   📝 填写登录表单...');

    // 等待表单输入框出现（页面可能先显示 Cloudflare 挑战）
    let inputFound = false;
    for (let i = 0; i < 10; i++) {
        inputFound = await page.evaluate(() => {
            return !!(document.querySelector('input#text-field-login') || document.querySelector('input[name="login"]'));
        });
        if (inputFound) break;
        console.log(`   ⏳ 等待登录表单加载... (${(i + 1) * 2}s)`);
        await sleep(2000);
    }

    if (!inputFound) {
        // 诊断：输出当前页面内容帮助调试
        const diag = await page.evaluate(() => ({
            url: window.location.href,
            title: document.title,
            bodyLen: (document.body?.innerText || '').length,
            bodyPreview: (document.body?.innerText || '').slice(0, 300),
            inputs: Array.from(document.querySelectorAll('input')).map(i => ({
                type: i.type, name: i.name, id: i.id, placeholder: i.placeholder, visible: i.offsetParent !== null
            })),
            buttons: Array.from(document.querySelectorAll('button')).map(b => ({
                text: (b.textContent || '').trim().slice(0, 30), visible: b.offsetParent !== null
            })),
            iframes: Array.from(document.querySelectorAll('iframe')).map(f => ({
                src: (f.src || '').slice(0, 100), visible: f.offsetParent !== null
            })),
        }));
        console.log('   ❌ 诊断信息:', JSON.stringify(diag, null, 2));
        throw new Error(`未找到邮箱输入框（当前 URL: ${diag.url}）`);
    }

    // 1. 填写邮箱
    // 使用 Puppeteer 的 type() 模拟真实键盘输入，React/MUI 才能正确捕获
    const emailInput = await page.$('input#text-field-login');
    if (!emailInput) {
        throw new Error('未找到邮箱输入框 #text-field-login');
    }
    await emailInput.click();
    // 先清空再输入
    await emailInput.click({ clickCount: 3 });  // 三击全选
    await emailInput.type(email, { delay: 50 });
    console.log(`   ✅ 已输入邮箱: ${email}`);

    await sleep(500);

    // 2. 填写密码
    const passwordInput = await page.$('input#password-signin');
    if (!passwordInput) {
        throw new Error('未找到密码输入框 #password-signin');
    }
    await passwordInput.click();
    await passwordInput.click({ clickCount: 3 });  // 三击全选
    await passwordInput.type(password, { delay: 50 });
    console.log('   ✅ 已输入密码');
}

/**
 * 登录后的邮箱 2FA 验证码步骤。
 *
 * 前端 bundle（publishers@2026.12.4）中验证码表单的选择器：
 *   input[name="code"] / [data-testid="two-fa-code__code-field"]
 *   [data-testid="two-fa-code__submit-button"]（文本 "Confirm login"）
 *   [data-testid="two-fa-code__general-error"]（验证码错误提示）
 * 提交接口：POST /login/2fa-code，重发：POST /login/2fa-code/resend
 */
async function isTwoFaCodePage(page) {
    return page.evaluate(() => !!document.querySelector(
        '[data-testid="two-fa-code__code-field"] input, [data-testid="two-fa-code__form"] input[name="code"], input[name="code"]'
    )).catch(() => false);
}

async function enterTwoFaCode(page, code) {
    const sel = '[data-testid="two-fa-code__code-field"] input, [data-testid="two-fa-code__form"] input[name="code"], input[name="code"]';
    await page.waitForSelector(sel, { timeout: 30000 });
    const input = await page.$(sel);
    await input.click({ clickCount: 3 });
    await input.type(String(code), { delay: 80 });
    await sleep(500);
    // 优先点 "Confirm login" 按钮；按钮仍禁用时回车提交
    const clicked = await page.evaluate(() => {
        const btn = document.querySelector('[data-testid="two-fa-code__submit-button"]')
            || Array.from(document.querySelectorAll('button')).find(b => /confirm login/i.test(b.textContent || ''));
        if (btn && !btn.disabled) { btn.click(); return true; }
        return false;
    });
    if (!clicked) await page.keyboard.press('Enter');
    return clicked;
}

async function waitTwoFaOutcome(page, timeoutMs = 25000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        await sleep(1000);
        if (isLoggedInUrl(page.url())) return 'success';
        const s = await page.evaluate(() => {
            const onCode = !!document.querySelector(
                '[data-testid="two-fa-code__code-field"] input, [data-testid="two-fa-code__form"] input[name="code"], input[name="code"]'
            );
            const errEl = document.querySelector('[data-testid="two-fa-code__general-error"], [data-testid="two-fa-code__error-message"]');
            const body = (document.body?.innerText || '').replace(/\s+/g, ' ');
            return {
                onCode,
                error: errEl ? (errEl.textContent || '').trim().slice(0, 120) : '',
                failed: /invalid|incorrect|wrong|expired|too many/i.test(body),
            };
        }).catch(() => ({}));
        if (s.error || s.failed) return 'error';
        if (!s.onCode) {
            // 离开验证码步骤即视为通过（登录成功后 SPA 可能落到任意业务路由）
            try {
                return new URL(page.url()).pathname.startsWith('/login') ? 'left-code-page' : 'success';
            } catch (_) {
                return 'left-code-page';
            }
        }
    }
    return 'timeout';
}

async function handleTwoFaLogin(page, emailPrefix) {
    console.log('\n🔐 登录要求邮箱验证码（2FA），从 yopmail 获取...');
    await page.screenshot({ path: 'step6-2fa-code-page.png', fullPage: false });

    const reader = new YopmailReader();
    const triedMessages = new Set();
    const usedCodes = new Set();
    try {
        await reader.open(emailPrefix, { headless: isLinux });
        console.log(`   ✅ yopmail 收件箱就绪: ${reader.page.url()}`);

        const deadline = Date.now() + 240000;
        while (Date.now() < deadline) {
            const messages = await reader.listMessages();
            const hits = messages.filter(m => /adsterra/i.test(m.text) && /verification\s*code/i.test(m.text));
            console.log(`   📬 收件箱 ${messages.length} 封，验证码邮件 ${hits.length} 封`);

            let attempted = false;
            for (const m of hits) {
                if (triedMessages.has(m.text)) continue;
                triedMessages.add(m.text);

                await reader.openMessage(m.index);
                const mail = await reader.readMessage();
                const code = extractVerificationCode(mail.bodyText || '');
                if (!code) {
                    console.log(`   ⚠️  未能从邮件提取验证码: ${m.text.slice(0, 60)}`);
                    continue;
                }
                if (usedCodes.has(code)) continue;
                usedCodes.add(code);

                console.log(`   🔢 尝试验证码 ${code}（${m.text.slice(0, 60)}）`);
                await enterTwoFaCode(page, code);
                const outcome = await waitTwoFaOutcome(page);
                if (outcome === 'success') {
                    console.log('   ✅ 验证码通过，登录成功');
                    return true;
                }
                console.log(`   ⚠️  验证码未通过 (${outcome})，等待新验证码...`);
                attempted = true;
                break;
            }

            await reader.refresh({ waitMs: 3000 });
            if (!attempted) await sleep(7000);
        }
        console.log('   ⚠️  等待验证码超时');
        return false;
    } catch (e) {
        console.log(`   ⚠️  2FA 流程失败: ${e.message}`);
        return false;
    } finally {
        await reader.close().catch(() => {});
    }
}

/**
 * 提交登录表单 - 先触发 Turnstile 等待 token，再提交表单
 * 返回 'success' | '2fa' | false
 */
async function submitLoginForm(page) {
    console.log('   🎯 触发 Turnstile 挑战...');

    // 1. 先执行 Turnstile（多策略触发）
    await page.evaluate(() => {
        if (typeof turnstile === 'undefined') return;

        // 策略 1: execute() 不带参数
        try { turnstile.execute(); } catch (_) {}

        // 策略 2: 查找容器，获取 widget ID 后 execute
        const container = document.querySelector('.cf-turnstile, #cf-turnstile, [data-cf-turnstile]');
        if (container) {
            let widgetId = container.getAttribute('data-widget-id');
            if (!widgetId) {
                // 尝试 render 获取新 widget ID
                try {
                    widgetId = turnstile.render(container);
                } catch (_) {}
            }
            if (widgetId) {
                try { turnstile.execute(widgetId); } catch (_) {}
            }
        }

        // 策略 3: 查找所有带 data-widget-id 的元素
        const allWidgets = document.querySelectorAll('[data-widget-id]');
        for (const w of allWidgets) {
            const id = w.getAttribute('data-widget-id');
            if (id) {
                try { turnstile.execute(id); } catch (_) {}
            }
        }
    });

    // 2. 等待 Turnstile token 生成（最多 40s）
    console.log('   ⏳ 等待 Turnstile 挑战完成...');
    let tokenGenerated = false;
    for (let i = 0; i < 20; i++) {
        await sleep(2000);

        // 检查 URL 是否已跳转
        const curUrl = page.url();
        if (isLoggedInUrl(curUrl)) {
            console.log('   ✅ 登录成功！页面已跳转。');
            return 'success';
        }
        if (await isTwoFaCodePage(page)) {
            console.log('   🔐 页面已切换到邮箱验证码步骤。');
            return '2fa';
        }

        // 检查 Turnstile token 是否已生成
        tokenGenerated = await page.evaluate(() => {
            const input = document.querySelector('input[name="cloudflareCaptchaToken"]');
            return input && input.value ? input.value : null;
        });

        if (tokenGenerated) {
            console.log(`   ✅ Turnstile token 已生成`);
            break;
        }

        // 如果 Turnstile API 还没加载，等待它
        const apiReady = await page.evaluate(() => typeof turnstile !== 'undefined');
        if (apiReady) {
            // 每 5 轮重试一次 execute（多策略）
            if (i % 5 === 0) {
                const result = await page.evaluate(() => {
                    const results = [];
                    try { turnstile.execute(); results.push('execute_default'); } catch (_) {}
                    const container = document.querySelector('.cf-turnstile, #cf-turnstile, [data-cf-turnstile]');
                    if (container) {
                        const id = container.getAttribute('data-widget-id');
                        if (id) { try { turnstile.execute(id); results.push('execute_'+id); } catch (_) {} }
                    }
                    // 检查是否有 Turnstile iframe 可点击
                    const iframes = document.querySelectorAll('iframe');
                    for (const f of iframes) {
                        const src = (f.src || '').toLowerCase();
                        if (src.includes('challenges.cloudflare.com')) {
                            const rect = f.getBoundingClientRect();
                            if (rect.width > 0 && rect.height > 0) {
                                results.push('iframe_found');
                                return { results, clickIframe: true, x: rect.x + rect.width/2, y: rect.y + rect.height/2 };
                            }
                        }
                    }
                    return { results, clickIframe: false };
                });

                // 如果有 Turnstile iframe 可见，点击它
                if (result.clickIframe) {
                    console.log(`   🖱️  点击 Turnstile iframe (${Math.round(result.x)}, ${Math.round(result.y)})`);
                    await page.mouse.click(result.x, result.y);
                }
            }
        }

        // 每 5 轮打印状态
        if (i % 5 === 0) {
            const status = await page.evaluate(() => {
                const tokenInput = document.querySelector('input[name="cloudflareCaptchaToken"]');
                const containers = document.querySelectorAll('.cf-turnstile, #cf-turnstile, [data-cf-turnstile]');
                return {
                    token: tokenInput ? (tokenInput.value ? 'exists' : 'empty') : 'no_input',
                    containers: containers.length,
                    hasTurnstile: typeof turnstile !== 'undefined',
                };
            });
            console.log(`   ⏳ 等待中... token=${status.token} containers=${status.containers} turnstile=${status.hasTurnstile}`);
        }
    }

    // 3. Token 已生成或超时 → 提交表单
    if (tokenGenerated) {
        console.log('   🔑 提交表单...');
        await page.evaluate(() => {
            // 先点击按钮（触发事件处理）
            const buttons = document.querySelectorAll('button');
            for (const btn of buttons) {
                const text = (btn.textContent || '').trim().toLowerCase();
                const type = btn.getAttribute('type') || '';
                if (type === 'submit' && text === 'log in') {
                    btn.click();
                    return;
                }
            }
            // 降级：直接提交表单
            const form = document.querySelector('form');
            if (form) form.submit();
        });
    } else {
        console.log('   ⚠️  Turnstile 超时，尝试直接提交表单...');
        await page.evaluate(() => {
            // 点击登录按钮
            const buttons = document.querySelectorAll('button');
            for (const btn of buttons) {
                const text = (btn.textContent || '').trim().toLowerCase();
                if (text === 'log in') {
                    btn.click();
                    return;
                }
            }
            // 降级：直接提交表单
            const form = document.querySelector('form');
            if (form) form.submit();
        });
    }

    // 4. 等待页面跳转
    console.log('   ⏳ 等待页面跳转...');
    for (let i = 0; i < 15; i++) {
        await sleep(2000);
        const curUrl = page.url();
        if (isLoggedInUrl(curUrl)) {
            console.log('   ✅ 登录成功！页面已跳转。');
            return 'success';
        }
        if (await isTwoFaCodePage(page)) {
            console.log('   🔐 页面已切换到邮箱验证码步骤。');
            return '2fa';
        }
    }

    console.log('   ⚠️  登录提交后页面未跳转');
    try {
        const diag = await page.evaluate(() => {
            const pick = (sel) => Array.from(document.querySelectorAll(sel))
                .map(el => (el.innerText || el.textContent || '').trim())
                .filter(Boolean)
                .slice(0, 5);
            return {
                alerts: pick('[role="alert"], .error, [class*="error" i], [class*="alert" i], [class*="message" i]'),
                bodyText: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 500),
                emailValue: document.querySelector('input[type="email"], input[name*="email" i], input[name="login"]')?.value || '',
            };
        });
        console.log('   页面错误信息:', JSON.stringify(diag.alerts));
        console.log('   body:', diag.bodyText);
        console.log('   已填邮箱:', diag.emailValue);
        await page.screenshot({ path: 'login-failed.png', fullPage: true });
    } catch (e) {
        console.log('   诊断失败:', e.message);
    }
    return false;
}

/**
 * 获取当前页面所有 cookies 并序列化为 JSON 字符串
 */
async function getCookiesJson(page) {
    console.log('   🍪 获取 cookies...');
    const cookies = await page.cookies();
    const jsonStr = JSON.stringify(cookies);
    console.log(`   ✅ 已获取 ${cookies.length} 个 cookies`);
    return jsonStr;
}

/**
 * 更新 adsterra_account 表的 login_ip 和 cookies
 */
async function updateAccountInDb(email, loginIp, cookiesJson) {
    console.log(`   💾 更新数据库: account=${email}`);
    const connection = await mysql.createConnection(DB_CONFIG);
    try {
        await connection.execute(
            `UPDATE adsterra_account SET status = 'STOP', login_ip = ?, cookie = ? WHERE account = ?`,
            [loginIp || '', cookiesJson, email]
        );
        console.log('   ✅ 数据库更新成功');
    } catch (err) {
        console.error('   ❌ 数据库更新失败:', err.message);
        throw err;
    } finally {
        await connection.end();
    }
}

export async function loginCrawler(task, proxy, _cookies = null, opts = {}) {
    const { browser: externalBrowser = null, context = null } = opts || {};
    const useExternal = !!(externalBrowser && context);
    console.log(`🚀 启动${useExternal ? ' AdsPower（外部上下文）' : ' CloakBrowser'} (Login 爬虫)...\n`);

    console.log(`👤 姓名: ${task.username}`);
    console.log(`📧 邮箱: ${task.email}`);

    const pwd = task.pwd == null ? '' : String(task.pwd);
    if (!pwd.trim()) {
        return { success: false, retryable: false, error: '任务缺少密码 pwd' };
    }

    const MAX_RETRIES = 5;

    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        if (attempt > 0) {
            console.log(`\n🔄 第 ${attempt + 1}/${MAX_RETRIES} 次重试...`);
        }

        let browser;
        let rawLaunch = null; // 裸启动句柄（非外部浏览器）

        // 统一关闭：裸启动场景下走 rawLaunch.close，确保杀掉 Chrome 进程树并清理临时 profile
        const closeBrowser = async () => {
            if (useExternal) return;
            if (rawLaunch) {
                try { await rawLaunch.close(); } catch (_) {}
                rawLaunch = null;
            } else if (browser) {
                try { await browser.close(); } catch (_) {}
            }
            browser = null;
        };

        try {
            const platform = os.platform();
            console.log(`🖥️  当前平台: ${platform} (${isLinux ? '无头模式' : '窗口模式'})`);
            console.log(`   📡 代理: ${proxy.host}:${proxy.port}`);

            if (useExternal) {
                browser = externalBrowser;
                console.log('✅ 使用外部浏览器上下文');
            } else {
                // 两阶段启动：先裸启动让 Cloudflare Turnstile 以真实浏览器身份完成，
                // 之后再 attach CDP，避免登录页从一开始就被判定为自动化。
                console.log('🚀 裸启动 CloakBrowser 并打开登录页（45s 后接管）...');
                rawLaunch = await launchUnattachedAndAttach({
                    url: 'https://beta.publishers.adsterra.com/login',
                    proxyUrl: proxy.url,
                    headless: isLinux,
                    preAttachMs: 45000,
                    pageMatch: /publishers\.adsterra\.com/,
                    extraArgs: ['--disable-accelerated-2d-canvas', '--disable-gpu'],
                });
                browser = rawLaunch.browser;
                console.log(`   ✅ 已接管登录页: ${rawLaunch.page.url()}`);
            }

            console.log('📖 创建新页面...');
            const page = rawLaunch ? rawLaunch.page : (useExternal ? await context.newPage() : await browser.newPage());
            if (!useExternal && !rawLaunch) {
                // AdsPower 是真实浏览器，有自己的指纹/UA，覆盖反而会让 Turnstile 校验失败
                await applyStealthPatches(page);
                await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36');
            }

            // 代理认证（裸启动页的代理已在启动参数中带上；AdsPower 自己管理代理凭据）
            if (!useExternal && !rawLaunch) {
                await page.authenticate({
                    username: proxy.username,
                    password: proxy.password,
                });
                console.log('   ✅ 代理认证已设置');
            }

            page.setDefaultNavigationTimeout(60000);
            page.setDefaultTimeout(30000);

            if (!rawLaunch) {
                await page.setViewport({ width: 1920, height: 1080 });
            }

            // 直连登录页模式跳过首页 / 下拉菜单 / 新标签页步骤
            let publisherPage = null;
            let loginFormReady = false;
            if (rawLaunch) {
                publisherPage = page;
                await publisherPage.bringToFront();
                // 登录页是较慢的 SPA：接管时往往还是空壳，需等表单渲染出来。
                // 登录页的内联 Turnstile 在提交时才填充 token，因此表单出现即视为过盾。
                console.log('   ⏳ 等待登录表单渲染...');
                loginFormReady = await publisherPage.waitForSelector('input#text-field-login, input[name="login"]', { timeout: 90000 })
                    .then(() => true)
                    .catch(() => { console.log('   ⚠️  等待登录表单超时，回退到 Cloudflare 检测...'); return false; });
                if (loginFormReady) console.log('   ✅ 登录表单已渲染');
            } else {

            // ==================== 步骤 1: 访问 https://adsterra.com ====================
            console.log('\n🌐 步骤 1: 访问 https://adsterra.com ...');
            try {
                await page.goto('https://adsterra.com', {
                    waitUntil: 'load',
                    timeout: 120000
                });
            } catch (e) {
                console.log('⚠️  页面加载超时，检查当前页面状态...');
                const currentUrl = page.url();
                if (!currentUrl.includes('adsterra.com')) {
                    throw new Error(`页面未能加载到 adsterra.com，当前 URL: ${currentUrl}`);
                }
                console.log('ℹ️  页面已部分加载，继续执行...');
            }

            // 等待页面渲染稳定
            await sleep(6000);

            const title = await page.title();
            console.log(`📄 页面标题：${title}`);

            await sleep(10000);
            // ==================== 步骤 3: 点击 LOG IN → 选择 Publisher ====================
            console.log('\n🔑 步骤 3: 点击 LOG IN → 选择 "As a publisher"...');
            await clickLoginDropdown(page);

            // 等待新页面/标签页打开（a 标签有 target="_blank"）
            console.log('⏳ 等待 Publisher 登录页面打开...');
            await sleep(5000);

            // 在所有页面中查找 publisher 登录页（比直接取最后一个页面更健壮）
            for (let attempt = 0; attempt < 6; attempt++) {
                const allPages = useExternal ? await context.pages() : await browser.pages();
                for (const p of allPages) {
                    const pUrl = p.url();
                    if (pUrl.includes('publishers.adsterra.com/login')) {
                        publisherPage = p;
                        console.log(`   ✅ 找到 Publisher 登录页: ${pUrl}`);
                        break;
                    }
                }
                if (publisherPage) break;
                // 还没加载出来，等 2s 再试
                console.log(`   ⏳ 等待新标签页加载... (${(attempt + 1) * 2}s)`);
                await sleep(2000);
            }

            if (!publisherPage) {
                // 没找到 publisher 页面，检查是否有新标签页打开
                const allPages = useExternal ? await context.pages() : await browser.pages();
                if (allPages.length > 1) {
                    // 取最后一个页面作为 publisher 页面
                    publisherPage = allPages[allPages.length - 1];
                    console.log(`   ℹ️  使用最后打开的页面: ${publisherPage.url()}`);
                } else {
                    // 没有新标签页，使用当前页面
                    publisherPage = page;
                    console.log('   ℹ️  未检测到新标签页，使用当前页面');
                }

                // 如果当前页面不是 publisher 登录页，手动导航
                const pUrl = publisherPage.url();
                if (!pUrl.includes('publishers.adsterra.com/login')) {
                    console.log('   🔗 手动导航到 Publisher 登录页面...');
                    await publisherPage.goto('https://beta.publishers.adsterra.com/login', {
                        waitUntil: 'load',
                        timeout: 60000
                    });
                    await sleep(3000);
                    console.log(`   📍 最终 URL: ${publisherPage.url()}`);
                }
            }

            // 切换到 publisher 页面
            await publisherPage.setViewport({ width: 1920, height: 1080 });
            await publisherPage.bringToFront();
            await sleep(30000);
            } // 结束非裸启动分支

            // ==================== 步骤 4: 等待 Cloudflare 挑战完成（登录页） ====================
            console.log('\n🛡️  步骤 4: 等待 Cloudflare 挑战完成...');
            const cfBeforeForm = loginFormReady
                ? 'success'
                : await waitForCloudflareChallenge(publisherPage, 90000);

            if (cfBeforeForm === 'success') {
                console.log('🎉 Cloudflare 挑战成功！登录表单已加载。');
            } else {
                console.log(`💀 Cloudflare 挑战未通过 (${cfBeforeForm})，返回重试。`);
                await publisherPage.screenshot({ path: `step4-cloudflare-${cfBeforeForm}.png`, fullPage: true });
                if (!useExternal) await closeBrowser();
                return { success: false, retryable: true, error: `Cloudflare 挑战未通过 (${cfBeforeForm})` };
            }

            // ==================== 步骤 5: 填写登录表单 ====================
            console.log('\n📝 步骤 5: 填写登录表单...');
            await fillLoginForm(publisherPage, task.email, pwd);

            // 截图保存（表单已填写）
            await publisherPage.screenshot({ path: 'step5-form-filled.png', fullPage: false });

            // ==================== 步骤 6: 提交登录 ====================
            console.log('\n🔑 步骤 6: 提交登录...');
            let loginResult = await submitLoginForm(publisherPage);

            // 新版流程：密码校验通过后可能进入邮箱验证码步骤（2FA）
            if (loginResult === '2fa') {
                const emailPrefix = String(task.email || '').split('@')[0];
                const ok = await handleTwoFaLogin(publisherPage, emailPrefix);
                loginResult = ok ? 'success' : false;
                if (ok) {
                    // 等 SPA 完成跳转
                    for (let i = 0; i < 10 && !isLoggedInUrl(publisherPage.url()); i++) {
                        await sleep(1000);
                    }
                }
            }
            const loginSuccess = loginResult === 'success';
            let loginIp = null;     // 在 if 块外声明，后续打印需用到
            let cookiesJson = null; // 同上

            if (loginSuccess) {
                console.log('\n✅ 登录成功！已跳转到目标页面。');

                // ==================== 步骤 7: 获取登录 IP ====================
                console.log('\n🌐 步骤 7: 获取登录 IP（Active Sessions）...');
                try {
                    loginIp = await getLoginIp(publisherPage, 40);
                    if (loginIp) {
                        console.log(`   ✅ 登录 IP: ${loginIp}`);
                    }
                } catch (e) {
                    console.log(`   ⚠️  获取 IP 失败: ${e.message}`);
                }

                // ==================== 步骤 8: 等待 60s 后获取 cookies ====================
                console.log('\n⏳ 步骤 8: 等待 60 秒后获取 cookies...');
                for (let i = 0; i < 12; i++) {
                    await sleep(5000);
                    console.log(`   ⏳ 等待中... (${(i + 1) * 5}s)`);
                }

                try {
                    cookiesJson = await getCookiesJson(publisherPage);
                } catch (e) {
                    console.log(`   ⚠️  获取 cookies 失败: ${e.message}`);
                }

                // ==================== 步骤 9: 更新数据库 ====================
                if (task.email) {
                    console.log('\n💾 步骤 9: 更新数据库...');
                    try {
                        await updateAccountInDb(task.email, loginIp, cookiesJson || '');
                    } catch (e) {
                        console.log(`   ⚠️  数据库更新失败: ${e.message}`);
                    }
                } else {
                    console.log('   ℹ️  无邮箱信息，跳过数据库更新');
                }

            } else {
                console.log('⚠️  登录未完成，页面 URL: ' + publisherPage.url());

                // 等待页面加载完成，确保错误信息已渲染
                await sleep(5000);

                // 诊断页面内容
                const pageDiag = await publisherPage.evaluate(() => {
                    const bodyText = (document.body?.innerText || '').toLowerCase();
                    const toastEl = document.querySelector('[class*="toast" i], [class*="alert" i], [class*="message" i], [class*="notification" i], [role="alert"]');
                    const toastText = toastEl ? (toastEl.textContent || '').trim().slice(0, 200) : '';
                    return {
                        bodyPreview: bodyText.slice(0, 1000),
                        toastText,
                        url: window.location.href,
                        title: document.title,
                    };
                });
                console.log('   📋 页面诊断:');
                console.log(`      URL: ${pageDiag.url}`);
                console.log(`      Title: ${pageDiag.title}`);
                if (pageDiag.toastText) console.log(`      Toast: ${pageDiag.toastText}`);
                console.log(`      Body preview: ${pageDiag.bodyPreview.slice(0, 300)}`);
                console.log('⚠️  登录失败，不再尝试密码重置流程');
            }

            // 截图保存
            await publisherPage.screenshot({ path: 'step6-after-login.png', fullPage: false });

            // 打印最终信息
            console.log('\n========================================');
            const finalUrl = publisherPage.url();
            console.log('✅ Login 爬虫执行完成！');
            console.log(`🔗 最终页面地址：${finalUrl}`);
            if (loginIp) console.log(`🌐 登录 IP: ${loginIp}`);
            console.log('========================================\n');

            if (!useExternal) await closeBrowser();
            return { success: loginSuccess, url: finalUrl, loginIp };

        } catch (error) {
            console.error('❌ 发生错误:', error.message);

            if (!useExternal) {
                await closeBrowser();
            }

            if (attempt < MAX_RETRIES - 1) {
                console.log('   🔄 将在下次循环中重试...\n');
                continue;
            }

            console.error('❌ 重试次数已用完');
            return { success: false, retryable: true, error: error.message };
        } finally {
            if (rawLaunch) {
                try { await rawLaunch.close(); } catch (_) {}
                rawLaunch = null;
            }
        }
    }

    console.error('❌ 重试耗尽，未能成功执行登录流程');
    return { success: false, retryable: true, error: '重试耗尽，未能成功执行登录流程' };
}