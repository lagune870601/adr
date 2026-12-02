/**
 * firefly.js — 使用指定 userdata 目录启动 CloakBrowser，并等待手动操作
 *
 * 用法:
 *   node firefly.js
 *   node firefly.js --userdata=D:\browser\cloakbrowser\profile_firefly_2
 */

import { launchPersistentContext } from 'cloakbrowser/puppeteer';
import fs from 'fs';

const DEFAULT_USERDATA = 'D:\\browser\\cloakbrowser\\profile_firefly_1';

let browser;

function parseArgs() {
    const args = process.argv.slice(2);
    const params = { userDataDir: DEFAULT_USERDATA };

    for (const arg of args) {
        if (arg.startsWith('--userdata=')) {
            params.userDataDir = arg.slice('--userdata='.length);
        } else if (!arg.startsWith('--')) {
            params.userDataDir = arg;
        }
    }

    return params;
}

async function shutdown(signal) {
    console.log(`\n收到 ${signal}，正在关闭浏览器并保存 profile...`);
    try {
        if (browser) {
            await browser.close();
        }
        console.log('浏览器已关闭');
    } catch (e) {
        console.error('关闭浏览器失败:', e.message);
    } finally {
        process.exit(0);
    }
}

async function main() {
    const { userDataDir } = parseArgs();

    console.log(`启动 CloakBrowser (userdata: ${userDataDir})...`);
    fs.mkdirSync(userDataDir, { recursive: true });

    try {
        browser = await launchPersistentContext({
            userDataDir,
            headless: false,
        });

        const pages = await browser.pages();
        const page = pages[0] || await browser.newPage();

        console.log(`浏览器已打开，当前页面: ${page.url()}`);
        console.log('请手动操作浏览器，按 Ctrl+C 结束并保存 profile...');

        await new Promise(() => {});
    } catch (error) {
        console.error('发生错误:', error.message);
        console.error(error.stack);

        if (browser) {
            await browser.close();
        }
        process.exit(1);
    }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
if (process.platform === 'win32') {
    process.on('SIGBREAK', () => shutdown('SIGBREAK'));
}

main();