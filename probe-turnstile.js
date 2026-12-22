/**
 * 诊断 Adsterra 登录页的 Turnstile 状态（只读，不改页面逻辑）
 */
import puppeteer from 'puppeteer-core';

const WS = process.env.WS || 'ws://127.0.0.1:49716/devtools/browser/0894397d-d049-44fc-b0e8-ff830b1a9a44';

const b = await puppeteer.connect({ browserWSEndpoint: WS, defaultViewport: null, protocolTimeout: 120000 });
const ctx = await b.createBrowserContext();
const p = await ctx.newPage();

p.on('console', m => {
    const t = m.text();
    if (/turnstile|captcha|challenge|cloudflare|error/i.test(t)) console.log('[console]', m.type(), t.slice(0, 200));
});
p.on('response', async r => {
    const u = r.url();
    if (/challenges\.cloudflare\.com|turnstile|cdn-cgi\/challenge/i.test(u)) {
        console.log('[net]', r.status(), r.request().resourceType(), u.slice(0, 160));
    }
});
p.on('requestfailed', r => {
    const u = r.url();
    if (/challenges\.cloudflare\.com|turnstile|cdn-cgi\/challenge/i.test(u)) {
        console.log('[net-fail]', r.failure()?.errorText, u.slice(0, 160));
    }
});

await p.goto('https://beta.publishers.adsterra.com/login', { waitUntil: 'domcontentloaded', timeout: 90000 });
await p.waitForSelector('input#text-field-login', { timeout: 60000 }).catch(() => console.log('form not ready'));
await new Promise(r => setTimeout(r, 15000));

const state = await p.evaluate(() => {
    const cont = document.querySelector('.cf-turnstile, #cf-turnstile, [data-cf-turnstile]');
    const iframes = Array.from(document.querySelectorAll('iframe')).map(f => ({
        src: (f.src || '').slice(0, 140),
        w: f.offsetWidth, h: f.offsetHeight,
        vis: !!(f.offsetWidth || f.offsetHeight),
        display: getComputedStyle(f).display,
    }));
    const btn = Array.from(document.querySelectorAll('button')).find(b => /log in/i.test(b.textContent || ''));
    let api = null;
    if (typeof turnstile !== 'undefined') {
        api = { keys: Object.keys(turnstile) };
        try { api.getResponse = turnstile.getResponse(); } catch (e) { api.getResponse = 'ERR:' + e.message; }
        try { api.getResponseNoArgs = turnstile.getResponse(); } catch (_) {}
    }
    return {
        url: location.href,
        title: document.title,
        turnstileType: typeof turnstile,
        api,
        containerHTML: cont ? cont.outerHTML.slice(0, 800) : null,
        containerAttrs: cont ? Array.from(cont.attributes).map(a => `${a.name}=${a.value}`) : null,
        tokenInput: Array.from(document.querySelectorAll('input')).filter(i => /captcha|token|turnstile/i.test(i.name + i.id)).map(i => ({ name: i.name, id: i.id, value: (i.value || '').slice(0, 30), vis: !!(i.offsetWidth || i.offsetHeight) })),
        button: btn ? { disabled: btn.disabled, cls: btn.className, rect: btn.getBoundingClientRect().toJSON() } : null,
        iframes,
        cookieBanner: !!document.querySelector('[class*="cookie" i], [id*="cookie" i]') ?
            (document.querySelector('[class*="cookie" i], [id*="cookie" i]').innerText || '').replace(/\s+/g, ' ').slice(0, 120) : null,
    };
});
console.log(JSON.stringify(state, null, 2));
await p.screenshot({ path: 'probe-turnstile.png', fullPage: false });

await ctx.close().catch(() => {});
b.disconnect();