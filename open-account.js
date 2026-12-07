import { launch } from 'cloakbrowser/puppeteer';
import mysql from 'mysql2/promise';
import { DB_CONFIG } from './shared/db.js';
import { createProxy } from './shared/proxy-utils.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// ==================== 配置常量 ====================

// 写死要打开的账号（对应 account_info.account）
const ACCOUNT = 'quail-m5hg8@mtb.smacad.com';

// ==================== Cookie 格式转换 ====================

/**
 * Chrome 扩展格式的 cookie 数组 → Puppeteer setCookie 格式
 *
 * session cookie 不设置 expires，由 Puppeteer 按会话 cookie 写入。
 */
function convertCookies(rawCookies) {
    const sameSiteMapping = {
        no_restriction: 'None',
        lax: 'Lax',
        strict: 'Strict',
        unspecified: 'Lax',
    };

    return rawCookies.map(c => {
        const cookie = {
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path || '/',
            httpOnly: c.httpOnly || false,
            secure: c.secure || false,
        };

        if (c.expirationDate) {
            cookie.expires = c.expirationDate;
        }

        if (c.sameSite) {
            cookie.sameSite = sameSiteMapping[c.sameSite] || 'Lax';
        }

        return cookie;
    });
}

// ==================== 数据库查询 ====================

async function getAccountInfo(account) {
    console.log(`🔍 查询账号: ${account}`);
    const connection = await mysql.createConnection(DB_CONFIG);

    try {
        const [rows] = await connection.execute(
            `SELECT account, need_proxy, start_page, target_page, cookie, localstorage
             FROM account_info
             WHERE account = ? AND is_delete = 0
             LIMIT 1`,
            [account]
        );

        if (rows.length === 0) {
            throw new Error(`未找到账号 "${account}" 的记录`);
        }

        const record = rows[0];
        const rawCookies = typeof record.cookie === 'string'
            ? JSON.parse(record.cookie || '[]')
            : (record.cookie || []);
        const rawLocalStorage = typeof record.localstorage === 'string'
            ? JSON.parse(record.localstorage || '{}')
            : (record.localstorage || {});

        console.log(`✅ 找到账号: ${record.account}`);
        console.log(`   need_proxy: ${record.need_proxy}`);
        console.log(`   start_page: ${record.start_page}`);
        console.log(`   target_page: ${record.target_page}`);
        console.log(`   cookie 数量: ${rawCookies.length}`);
        console.log(`   localStorage 条目: ${Object.keys(rawLocalStorage).length}`);

        return {
            account: record.account,
            needProxy: Number(record.need_proxy) === 1,
            startPage: record.start_page,
            targetPage: record.target_page,
            cookies: convertCookies(rawCookies),
            localStorage: rawLocalStorage,
        };
    } finally {
        await connection.end();
    }
}

// ==================== localStorage 序列化 ====================

/**
 * 取出每个条目的 value.data，序列化为字符串：
 * data 是字符串则原样写入，其他类型 JSON.stringify。
 * data 为 undefined 的条目跳过。
 */
function buildLocalStorageItems(rawLocalStorage) {
    const items = [];
    let skipped = 0;

    for (const [key, entry] of Object.entries(rawLocalStorage)) {
        const data = entry && typeof entry === 'object' ? entry.data : entry;
        if (data === undefined) {
            skipped++;
            continue;
        }
        items.push({
            key,
            value: typeof data === 'string' ? data : JSON.stringify(data),
        });
    }

    if (skipped > 0) {
        console.warn(`⚠️  ${skipped} 个 localStorage 条目缺少 data，已跳过`);
    }

    return items;
}

// ==================== 主流程 ====================

let browser;
let proxyManager;

async function navigate(page, url, label) {
    console.log(`   🌐 打开 ${label}: ${url}`);
    try {
        await page.goto(url, { waitUntil: 'load', timeout: 120000 });
    } catch (e) {
        console.log(`   ⚠️  ${label} 加载超时，当前 URL: ${page.url()}`);
    }
    await sleep(2000);
}

async function openAccount() {
    console.log('🚀 启动 CloakBrowser (通用账号)...');
    console.log(`👤 目标账号: ${ACCOUNT}\n`);

    try {
        // 步骤 1: 查询数据库
        console.log('📦 步骤 1: 读取 account_info...');
        const info = await getAccountInfo(ACCOUNT);

        if (!info.startPage || !info.targetPage) {
            throw new Error('account_info 缺少 start_page 或 target_page');
        }

        // 步骤 2: 按需开启代理
        let proxy = null;
        if (info.needProxy) {
            console.log('\n🔌 步骤 2: need_proxy=1，获取代理...');
            ({ proxy, manager: proxyManager } = await createProxy({ country: 'US', protocol: 'http' }));
            console.log(`   📡 代理地址: ${proxy.host}:${proxy.port}`);
        } else {
            console.log('\n🔌 步骤 2: need_proxy=0，不使用代理');
        }

        // 步骤 3: 启动浏览器（固定有头）
        console.log('\n🌐 步骤 3: 启动 CloakBrowser...');
        browser = await launch({
            headless: false,
            ...(proxy ? { proxy: proxy.url } : {}),
            humanize: true,
            timezone: 'America/New_York',
            locale: 'en-US',
            viewport: { width: 1366, height: 768 },
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-accelerated-2d-canvas',
                '--disable-gpu',
            ],
        });

        const page = await browser.newPage();

        if (proxy) {
            await page.authenticate({
                username: proxy.username,
                password: proxy.password,
            });
            console.log('   ✅ 代理认证已设置');
        }

        page.setDefaultNavigationTimeout(60000);
        page.setDefaultTimeout(30000);
        await page.setViewport({ width: 1366, height: 768 });

        // 步骤 4: 打开 start_page
        console.log('\n🌐 步骤 4: 打开 start_page...');
        await navigate(page, info.startPage, 'start_page');

        // 步骤 5: 写入 cookies
        console.log(`\n🍪 步骤 5: 写入 ${info.cookies.length} 个 cookies...`);
        if (info.cookies.length > 0) {
            await page.setCookie(...info.cookies);
            console.log('   ✅ Cookies 写入完成');
        } else {
            console.log('   🍪 无 cookie，跳过');
        }

        // 步骤 6: 写入 localStorage
        const items = buildLocalStorageItems(info.localStorage);
        console.log(`\n💾 步骤 6: 写入 ${items.length} 条 localStorage...`);
        if (items.length > 0) {
            const applied = await page.evaluate((entries) => {
                for (const { key, value } of entries) {
                    localStorage.setItem(key, value);
                }
                return localStorage.length;
            }, items);
            console.log(`   ✅ localStorage 写入完成，当前条目数: ${applied}`);
        } else {
            console.log('   💾 无 localStorage 数据，跳过');
        }

        // 步骤 7: 打开 target_page
        console.log('\n🌐 步骤 7: 打开 target_page...');
        await navigate(page, info.targetPage, 'target_page');

        const title = await page.title();
        const finalUrl = page.url();
        console.log('\n📄 页面信息:');
        console.log(`   标题: ${title}`);
        console.log(`   URL: ${finalUrl}`);

        console.log('\n✅ 账号页面已打开，等待手动操作（Ctrl+C 退出）...');
        await new Promise(() => {});

    } catch (error) {
        console.error('\n❌ 发生错误:', error.message);
        if (error.stack) console.error(error.stack);
        await cleanup();
        process.exit(1);
    }
}

async function cleanup() {
    if (browser) {
        await browser.close().catch(() => {});
        browser = null;
    }
    if (proxyManager) {
        proxyManager.destroy();
        proxyManager = null;
    }
}

process.on('SIGINT', async () => {
    console.log('\n👋 正在关闭浏览器...');
    await cleanup();
    process.exit(0);
});

openAccount().catch((error) => {
    console.error('❌ 未捕获的错误:', error);
    process.exit(1);
});