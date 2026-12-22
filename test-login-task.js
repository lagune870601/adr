/**
 * 单任务登录调试脚本（不修改 crawler_task 状态）
 *
 * 用于复现/验证指定 crawler_task 的 LOGIN 流程（含邮箱验证码 2FA）：
 *   ADSPOWER_API_KEY=xxx node test-login-task.js [taskId]
 *
 * 与 adspower-signup.js 的 executeTask 保持同一执行路径：
 *   AdsPower 固定环境 → createBrowserContext → loginCrawler
 * 区别仅在于：任务通过 id 直接读取，且执行后不回写 crawler_task，
 * 方便对同一个任务反复测试。
 */

import puppeteer from 'puppeteer-core';
import mysql from 'mysql2/promise';
import { DB_CONFIG } from './shared/db.js';
import { loginCrawler } from './login.js';

const ADSPOWER_API = 'http://127.0.0.1:50325';
const ADSPOWER_API_KEY = process.env.ADSPOWER_API_KEY;
const ADSPOWER_PROFILE_ID = process.env.ADSPOWER_PROFILE_ID || 'k1ke22he';
const TASK_ID = Number(process.argv[2] || process.env.TASK_ID || 1298);

// 与 adspower-signup.js 保持一致的固定代理配置
const proxy = {
    url: 'socks5://chenchao:chenchao@104.233.202.50:17893',
    host: '104.233.202.50',
    port: 17893,
    username: 'chenchao',
    password: 'chenchao',
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function adsPowerApi(path, params = {}) {
    if (!ADSPOWER_API_KEY) throw new Error('缺少环境变量 ADSPOWER_API_KEY');
    const url = new URL(path, ADSPOWER_API);
    for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${ADSPOWER_API_KEY}` } });
    const data = await resp.json();
    if (data.code !== 0) throw new Error(`AdsPower API 错误 (code=${data.code}): ${data.msg}`);
    return data;
}

async function resolveWs() {
    try {
        const active = await adsPowerApi('/api/v1/browser/active', { user_id: ADSPOWER_PROFILE_ID });
        const ws = active.data?.ws?.puppeteer;
        if (active.data?.status === 'Active' && ws) {
            console.log(`♻️  复用已打开的环境: ${ADSPOWER_PROFILE_ID}`);
            return ws;
        }
    } catch (e) {
        console.log(`ℹ️  查询活动状态失败: ${e.message}`);
    }
    const started = await adsPowerApi('/api/v1/browser/start', { user_id: ADSPOWER_PROFILE_ID });
    const ws = started.data?.ws?.puppeteer;
    if (!ws) throw new Error('AdsPower 未返回 Puppeteer WebSocket 地址');
    console.log(`▶️  已启动环境: ${ADSPOWER_PROFILE_ID}`);
    return ws;
}

async function loadTask(id) {
    const conn = await mysql.createConnection(DB_CONFIG);
    try {
        const [rows] = await conn.execute(
            `SELECT id, username, email, pwd, retry_count, task_type, address, payment_address
             FROM crawler_task WHERE id = ?`,
            [id]
        );
        if (!rows.length) throw new Error(`crawler_task 中不存在 id=${id}`);
        return rows[0];
    } finally {
        await conn.end();
    }
}

async function main() {
    const task = await loadTask(TASK_ID);
    console.log('='.repeat(60));
    console.log(`🧪 单任务登录测试: id=${task.id}, type=${task.task_type}`);
    console.log(`   邮箱: ${task.email}`);
    console.log(`   环境: ${ADSPOWER_PROFILE_ID}`);
    console.log('='.repeat(60));

    if (task.task_type !== 'LOGIN') throw new Error(`任务类型不是 LOGIN: ${task.task_type}`);

    const ws = await resolveWs();
    const browser = await puppeteer.connect({
        browserWSEndpoint: ws,
        defaultViewport: null,
        protocolTimeout: 180000,
    });
    console.log('✅ Puppeteer 已连接');

    // 出口 IP 自检（确认 AdsPower 环境代理可用）
    try {
        const probe = await browser.newPage();
        await probe.goto('https://api.ipify.org/?format=json', { waitUntil: 'domcontentloaded', timeout: 30000 });
        console.log(`🌐 出口 IP: ${(await probe.evaluate(() => document.body.innerText)).trim()}`);
        await probe.close();
    } catch (e) {
        console.log(`⚠️  出口 IP 自检失败: ${e.message}`);
    }

    const context = await browser.createBrowserContext();
    let result;
    try {
        result = await loginCrawler(task, proxy, null, { browser, context });
    } finally {
        await context.close().catch(() => {});
        browser.disconnect();
    }

    console.log('\n' + '='.repeat(60));
    console.log('🧪 测试结果:', JSON.stringify(result));
    console.log('='.repeat(60));

    // 留出时间给用户观察最终页面，再退出（浏览器保持由 AdsPower 管理）
    await sleep(3000);
    process.exit(result?.success ? 0 : 1);
}

main().catch(e => {
    console.error('❌ 测试异常:', e.stack || e.message);
    process.exit(2);
});