import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import puppeteer from 'puppeteer-core';
import { resolveCloakBinary } from './yopmail.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const isWin = process.platform === 'win32';

/**
 * 轮询 Chrome 写出的 DevToolsActivePort 文件，返回调试端口。
 */
export function waitDevToolsPort(profileDir, timeoutMs = 25000) {
    const file = path.join(profileDir, 'DevToolsActivePort');
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const tick = () => {
            try {
                const port = fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].trim();
                if (/^\d+$/.test(port)) return resolve(Number(port));
            } catch (_) { /* 端口文件还没生成 */ }
            if (Date.now() - start > timeoutMs) return reject(new Error('Chrome DevTools 端口未就绪'));
            setTimeout(tick, 200);
        };
        tick();
    });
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
 * 以「未 attach CDP」的方式启动 CloakBrowser 打开指定页面，等 preAttachMs
 * 让 Cloudflare Turnstile 以真实浏览器身份完成，再用 puppeteer 接管。
 *
 * 直接 attach（puppeteer.launch）会让 Cloudflare 从第一刻就判定为自动化；
 * 先裸启动过盾、后接管可绕过站点级 Cloudflare 与表单内联 Turnstile。
 *
 * @param {object} opts
 * @param {string} opts.url - 目标地址
 * @param {string} [opts.proxyUrl] - 形如 socks5://user:pass@host:port（自定义 Chromium 支持内联认证）
 * @param {boolean} [opts.headless=false]
 * @param {number} [opts.preAttachMs=45000] - attach 前的等待时间
 * @param {RegExp} [opts.pageMatch] - 用于挑选目标页面
 * @param {string[]} [opts.extraArgs]
 * @returns {Promise<{browser:object,page:object,child:object,profileDir:string,close:Function}>}
 */
export async function launchUnattachedAndAttach(opts = {}) {
    const {
        url,
        proxyUrl,
        headless = false,
        preAttachMs = 45000,
        pageMatch,
        extraArgs = [],
    } = opts;
    if (!url) throw new Error('launchUnattachedAndAttach 缺少 url');

    const profileDir = path.join(os.tmpdir(), `cb-${process.pid}-${Date.now()}`);
    fs.mkdirSync(profileDir, { recursive: true });

    const bin = resolveCloakBinary();
    const args = [
        `--user-data-dir=${profileDir}`,
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
        '--window-size=1920,1080',
        `--fingerprint=${Math.floor(Math.random() * 90000) + 10000}`,
        '--fingerprint-platform=windows',
        '--fingerprint-timezone=America/New_York',
        '--fingerprint-locale=en-US',
        '--lang=en-US',
        '--ignore-gpu-blocklist',
        ...extraArgs,
    ];
    if (proxyUrl) args.push(`--proxy-server=${proxyUrl}`);
    if (headless) args.push('--headless=new');
    args.push(url);

    const child = spawn(bin, args, { detached: !isWin, stdio: 'ignore' });

    let browser;
    const cleanup = async () => {
        if (browser) { try { await browser.disconnect(); } catch (_) {} browser = null; }
        killTree(child);
        await sleep(800);
        removeDir(profileDir);
    };

    try {
        const port = await waitDevToolsPort(profileDir, 25000);
        await sleep(preAttachMs);
        browser = await puppeteer.connect({
            browserURL: `http://127.0.0.1:${port}`,
            defaultViewport: null,
        });
        const pages = await browser.pages();
        const page = (pageMatch && pages.find(p => pageMatch.test(p.url())))
            || pages.find(p => /^https?:/.test(p.url()))
            || pages[0];
        if (!page) throw new Error('CloakBrowser 未打开任何页面');

        return {
            browser,
            page,
            child,
            profileDir,
            async close() {
                try { await browser.close(); } catch (_) {}
                browser = null;
                await cleanup();
            },
        };
    } catch (e) {
        await cleanup();
        throw e;
    }
}