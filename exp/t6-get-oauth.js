'use strict';

// 测试辅助：用 profile-exp-avatar（清掉 4 个会话 cookie）从 Portal 取一个新鲜 OAuth URL，
// 打印到 stdout 最后一行，供 account-auth.js 直接使用。
// 用法：node exp/t6-get-oauth.js [portalUrl]

const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PROFILE = path.join(ROOT, 'profile-exp-avatar');
const SESSION_COOKIES = ['stayLogin', 'account', 'deviceid', 'pub_uid'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/148.0.0.0';

let PORTAL = process.argv[2];
if (!PORTAL) {
  try { PORTAL = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).portalUrl; } catch {}
}

(async () => {
  let ctx = null;
  try {
    ctx = await chromium.launchPersistentContext(PROFILE, {
      channel: 'msedge', headless: false,
      viewport: { width: 1000, height: 700 },
      ignoreDefaultArgs: ['--enable-automation'],
      args: ['--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--disable-session-crashed-bubble',
        '--disable-blink-features=AutomationControlled', '--user-agent=' + UA],
    });
    const before = await ctx.cookies();
    const isSession = (c) => /(^|\.)dingtalk\.com$/i.test(c.domain) && SESSION_COOKIES.includes(c.name);
    await ctx.clearCookies();
    await ctx.addCookies(before.filter((c) => !isSession(c)).map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path,
      expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite,
    })));

    const t = ctx.pages()[0] || (await ctx.newPage());
    const oauthP = ctx.waitForEvent('page', { timeout: 15000 }).catch(() => null);
    await t.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await t.waitForTimeout(4000);
    await t.evaluate(() => document.querySelector('div[mode-type="dingtalk"]')?.click()).catch(() => {});
    const pop = await oauthP;
    const at = pop || t;
    if (pop) { await pop.waitForLoadState('domcontentloaded').catch(() => {}); await pop.waitForTimeout(3000); }
    await at.waitForTimeout(3000);
    const url = at.url();
    console.error('[t6] 页面: ' + url.slice(0, 100));
    if (!/login\.dingtalk\.com/i.test(url)) { console.error('[t6] 不是钉钉授权页'); process.exitCode = 1; }
    else console.log(url);
  } catch (e) {
    console.error('[t6] 异常: ' + String(e.message).slice(0, 150));
    process.exitCode = 1;
  } finally {
    if (ctx) { try { await ctx.close(); } catch {} }
  }
})();
