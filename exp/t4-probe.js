'use strict';

// 实验 T4：真实失效形态（纯扫码页）只读探测。
// 目的：
//   1) 确认清掉会话 cookie 后页面上有哪些可点击入口（重点「自动登录」）
//   2) 看 localStorage / sessionStorage 里是否还有钉钉会话
//   3) 输出元素坐标与截图，供下一步决定是否点击
// 不点击任何东西。

const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PROFILE = path.join(ROOT, 'profile-exp-avatar');
const OUT = path.join(__dirname, 't4-form.png');
const SESSION_COOKIES = ['stayLogin', 'account', 'deviceid', 'pub_uid'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/148.0.0.0';

let PORTAL = process.argv[2];
if (!PORTAL) {
  try { PORTAL = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).portalUrl; } catch {}
}

function say(m) { console.log('[' + new Date().toISOString() + '] ' + m); }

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
    await ctx.addInitScript(() => {
      try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch {}
    }).catch(() => {});

    const before = await ctx.cookies();
    const isSession = (c) => /(^|\.)dingtalk\.com$/i.test(c.domain) && SESSION_COOKIES.includes(c.name);
    await ctx.clearCookies();
    await ctx.addCookies(before.filter((c) => !isSession(c)).map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path,
      expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite,
    })));
    say('cookie: 清掉 ' + before.filter(isSession).length + ' 个会话项，保留 ' + (before.length - before.filter(isSession).length));

    const t = ctx.pages()[0] || (await ctx.newPage());
    const oauthP = ctx.waitForEvent('page', { timeout: 15000 }).catch(() => null);
    await t.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await t.waitForTimeout(4000);
    await t.evaluate(() => document.querySelector('div[mode-type="dingtalk"]')?.click()).catch(() => {});
    const pop = await oauthP;
    const at = pop || t;
    if (pop) { await pop.waitForLoadState('domcontentloaded').catch(() => {}); await pop.waitForTimeout(3000); }
    await at.waitForTimeout(5000);
    say('OAuth 页: ' + at.url().slice(0, 120));

    const dump = await at.evaluate(() => {
      const out = { localStorage: {}, sessionStorage: {}, elements: [], bodyText: '' };
      for (const [k, v] of Object.entries(localStorage)) out.localStorage[k] = String(v).length;
      for (const [k, v] of Object.entries(sessionStorage)) out.sessionStorage[k] = String(v).length;

      const seen = new Set();
      const all = [...document.querySelectorAll('*')];
      for (const el of all) {
        const txt = (el.innerText || '').trim();
        if (!/自动登录|免密登录|通行密钥|扫码授权登入|点击头像|立即登录/.test(txt)) continue;
        if (el.children.length > 0 && txt.length > 30) continue; // 只看叶子级文本
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        if (!(r.width > 0 && r.height > 0)) continue;
        if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') continue;
        const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
        const top = document.elementFromPoint(cx, cy);
        const key = txt + '|' + Math.round(cx) + ',' + Math.round(cy);
        if (seen.has(key)) continue;
        seen.add(key);
        out.elements.push({
          text: txt.slice(0, 40),
          tag: el.tagName, cls: (el.className || '').toString().slice(0, 60),
          x: Math.round(cx), y: Math.round(cy), w: Math.round(r.width), h: Math.round(r.height),
          topIsSelf: !!top && (top === el || el.contains(top) || top.contains(el)),
        });
      }
      const cur = document.querySelector('.app-page-curr');
      out.curText = ((cur ? cur.innerText : '') || '').replace(/\n+/g, ' / ').slice(0, 200);
      out.bodyText = (document.body.innerText || '').replace(/\n+/g, ' / ').slice(0, 300);
      return out;
    }).catch((e) => ({ error: String(e.message).slice(0, 200) }));

    say('curText: ' + (dump.curText || ''));
    say('localStorage keys: ' + JSON.stringify(Object.keys(dump.localStorage || {})));
    say('sessionStorage keys: ' + JSON.stringify(Object.keys(dump.sessionStorage || {})));
    say('命中元素:');
    for (const e of dump.elements || []) {
      say('  [' + e.text + '] <' + e.tag + '> cls=' + e.cls + ' @' + e.x + ',' + e.y + ' ' + e.w + 'x' + e.h + ' hit=' + e.topIsSelf);
    }
    await at.screenshot({ path: OUT, fullPage: false }).catch(() => {});
    say('截图: ' + OUT);
  } catch (e) {
    say('异常: ' + String(e.message || e).slice(0, 200));
  } finally {
    if (ctx) { try { await ctx.close(); } catch {} }
  }
})();
