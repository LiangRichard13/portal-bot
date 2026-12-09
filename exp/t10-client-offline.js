'use strict';

// 实验 T10：联网 + 钉钉桌面客户端离线 + 全清浏览器登录态，账密是否仍能直接成功？
//
// 目的：把「客户端在线」这个变量单独剥出来。
//   T5（客户端在线 + 清 4 个会话 cookie）→ 账密 13 秒成功
//   T10（客户端离线 + 全清 cookie/localStorage/IndexedDB）→ ？
//
// 观察重点：直接成功 / 触发短信/设备确认/滑块 / 被拒「请先登录」/ 页面无变化
// 用法：node exp/t10-client-offline.js
// 结果写 exp/t10-result.json + 截图 exp/t10-before.png / t10-after.png

const { chromium } = require('playwright-core');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PROFILE = path.join(ROOT, 'profile-exp-avatar');
const PS1 = path.join(ROOT, 'click-dingtalk-dialog.ps1');
const LOG = path.join(__dirname, 't10-client-offline.log');
const RESULT = path.join(__dirname, 't10-result.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/148.0.0.0';

let PORTAL = process.argv[2];
if (!PORTAL) {
  try { PORTAL = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).portalUrl; } catch {}
}
let ACCT = null;
try {
  const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  if (c.dingtalk && c.dingtalk.account && c.dingtalk.password) ACCT = c.dingtalk;
} catch {}
if (!ACCT) { console.error('config.json 未配置 dingtalk 账密'); process.exit(2); }

function say(m) {
  const l = '[' + new Date().toISOString() + '] ' + m;
  console.log(l);
  try { fs.appendFileSync(LOG, l + '\n'); } catch {}
}

function isSuccessUrl(u) {
  try {
    const url = new URL(u);
    const full = url.pathname + url.search;
    if (/oauthfailure|oauth_failure|proxy\.html/i.test(full)) return false;
    if (/oauthservice\.net$/i.test(url.hostname)) return true;
    if (/\/ac_portal\/(homepage|success)/i.test(full)) return true;
    return false;
  } catch { return false; }
}

function runPs1(extra) {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1];
  if (extra) args.push(extra);
  try {
    const r = execFileSync('powershell.exe', args, { encoding: 'utf8', timeout: 30000, windowsHide: true });
    return { ok: true, out: String(r || '').trim() };
  } catch (e) {
    return { ok: false, out: String((e && e.stdout) || '').trim() };
  }
}
function lastToken(s) {
  const lines = String(s || '').trim().split('\n').filter(Boolean);
  return lines.length ? lines[lines.length - 1].trim() : '';
}

async function hit(t, selector, opt) {
  return await t.evaluate(({ selector, opt }) => {
    opt = opt || {};
    for (const el of document.querySelectorAll(selector)) {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      if (opt.minW && r.width < opt.minW) continue;
      if (opt.maxW && r.width > opt.maxW) continue;
      if (opt.text !== undefined && (el.textContent || '').trim() !== opt.text) continue;
      if (opt.textRe && !new RegExp(opt.textRe).test(el.textContent || '')) continue;
      if (opt.placeholderRe && !new RegExp(opt.placeholderRe).test(el.placeholder || '')) continue;
      if (opt.type && el.type !== opt.type) continue;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') continue;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) continue;
      const top = document.elementFromPoint(cx, cy);
      if (!top || !(top === el || el.contains(top) || top.contains(el))) continue;
      return { x: cx, y: cy, w: Math.round(r.width), h: Math.round(r.height) };
    }
    return null;
  }, { selector, opt: opt || {} }).catch(() => null);
}

async function readValue(t, selector, opt) {
  return await t.evaluate(({ selector, opt }) => {
    opt = opt || {};
    for (const el of document.querySelectorAll(selector)) {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      if (opt.type && el.type !== opt.type) continue;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') continue;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      if (!top || !(top === el || el.contains(top) || top.contains(el))) continue;
      return el.value;
    }
    return null;
  }, { selector, opt: opt || {} }).catch(() => null);
}

async function captchaPresent(t) {
  return t.evaluate(() => {
    const v = (el) => {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') return false;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      return !!top && (top === el || el.contains(top) || top.contains(el));
    };
    return [...document.querySelectorAll('iframe[src*="captcha"], iframe[src*="punish"], [class*="slider_verify"], [id*="nc_"]')].some(v);
  }).catch(() => false);
}

// 采集一帧：URL / 当前页文本 / 错误 / 滑块 / 客户端窗口 / 全文关键片段
async function snap(t) {
  const url = t.url();
  const st = await t.evaluate(() => {
    const v = (el) => {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') return false;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      return !!top && (top === el || el.contains(top) || top.contains(el));
    };
    const cur = document.querySelector('.app-page-curr');
    const curText = ((cur ? cur.innerText : '') || '').replace(/\n+/g, ' / ').slice(0, 200);
    const errEl = [...document.querySelectorAll('[class*="error"], [class*="toast"], [class*="msg"], [class*="tip"]')]
      .find((e) => v(e) && (e.innerText || '').trim());
    // 全文里只摘跟验证/设备相关的关键词，避免整页噪音
    const all = (document.body.innerText || '').replace(/\n+/g, ' / ');
    const hits = [];
    for (const kw of ['短信', '验证码', '安全验证', '设备', '手机', '请先登录', '身份', '扫码', '确认登录']) {
      if (all.includes(kw)) hits.push(kw);
    }
    return { curText, error: errEl ? (errEl.innerText || '').trim().slice(0, 100) : '', keywords: hits };
  }).catch(() => ({ curText: '', error: '', keywords: [] }));
  const win = lastToken(runPs1('-QueryOnly').out);
  return { url, text: st.curText, error: st.error, keywords: st.keywords, clientWindow: win, captcha: await captchaPresent(t) };
}

(async () => {
  const result = { ts: new Date().toISOString(), ok: false, scenario: '联网 + 客户端离线 + 全清缓存', step: 'init', signals: [] };
  let ctx = null;
  try {
    say('启动有头 Edge（客户端离线实验），profile: ' + PROFILE);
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

    // 1. 全清：所有 cookie + login.dingtalk.com 的 local/session/indexeddb/cache
    const beforeCount = (await ctx.cookies()).length;
    await ctx.clearCookies();
    const tmp = ctx.pages()[0] || (await ctx.newPage());
    const cdp = await ctx.newCDPSession(tmp);
    for (const origin of ['https://login.dingtalk.com', 'https://www.dingtalk.com', 'https://oauthservice.net']) {
      try { await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }); } catch (e) { say('clearDataForOrigin ' + origin + ' 失败: ' + String(e.message).slice(0, 80)); }
    }
    await cdp.detach().catch(() => {});
    result.clearedCookies = beforeCount;
    say('已清空全部 cookie（' + beforeCount + ' 个）与钉钉站点存储');

    // 2. 从 Portal 取 OAuth
    const t = tmp;
    const oauthP = ctx.waitForEvent('page', { timeout: 15000 }).catch(() => null);
    await t.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => say('Portal goto 失败: ' + String(e.message).split('\n')[0]));
    await t.waitForTimeout(4000);
    await t.evaluate(() => document.querySelector('div[mode-type="dingtalk"]')?.click()).catch(() => {});
    const pop = await oauthP;
    const at = pop || t;
    if (pop) { await pop.waitForLoadState('domcontentloaded').catch(() => {}); await pop.waitForTimeout(3000); }
    await at.waitForTimeout(3000);
    if (!/login\.dingtalk\.com/i.test(at.url())) throw new Error('未打开钉钉授权页: ' + at.url().slice(0, 100));

    // 3. 在页面内再清一次 localStorage/sessionStorage，然后 reload 让页面重新初始化
    await at.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} }).catch(() => {});
    await at.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => say('reload 失败: ' + String(e.message).split('\n')[0]));
    await at.waitForTimeout(4000);
    say('已清页面存储并重新加载: ' + at.url().slice(0, 110));

    const s0 = await snap(at);
    result.before = s0;
    say('登录前形态: ' + JSON.stringify(s0));
    await at.screenshot({ path: path.join(__dirname, 't10-before.png') }).catch(() => {});

    // 4. 切「账号登录」提交账密
    const tab = await hit(at, 'div,span,li,a', { text: '账号登录', maxW: 200 });
    if (!tab) { result.step = 'no_tab'; throw new Error('没有「账号登录」入口'); }
    await at.mouse.click(tab.x, tab.y);
    say('已切到「账号登录」tab');
    await at.waitForTimeout(2500);

    result.step = 'fill';
    const phone = await hit(at, 'input', { type: 'tel', placeholderRe: '手机号码|手机号', minW: 80 });
    if (!phone) throw new Error('未找到手机号输入框');
    await at.mouse.click(phone.x, phone.y);
    await at.waitForTimeout(400);
    await at.keyboard.press('Control+A');
    await at.keyboard.press('Delete');
    await at.keyboard.type(ACCT.account, { delay: 60 });
    await at.waitForTimeout(600);
    if (!(await readValue(at, 'input', { type: 'tel' }))) throw new Error('手机号未输入');
    say('手机号已输入');

    const next = await hit(at, 'div,button,[role="button"]', { text: '下一步', minW: 200, maxW: 520 });
    if (next) await at.mouse.click(next.x, next.y); else await at.keyboard.press('Enter');
    await at.waitForTimeout(3500);
    say('已提交手机号');

    const pwd = await hit(at, 'input', { type: 'password', minW: 80 });
    if (!pwd) throw new Error('密码框未出现');
    await at.mouse.click(pwd.x, pwd.y);
    await at.waitForTimeout(300);
    await at.keyboard.press('Control+A');
    await at.keyboard.press('Delete');
    await at.keyboard.type(ACCT.password, { delay: 60 });
    await at.waitForTimeout(600);
    if (!(await readValue(at, 'input', { type: 'password' }))) throw new Error('密码未输入');
    say('密码已输入');

    const login = await hit(at, 'div,button,[role="button"]', { text: '登录', minW: 150, maxW: 520 });
    if (login) await at.mouse.click(login.x, login.y); else await at.keyboard.press('Enter');
    say('已提交登录，每 2 秒采集状态...');

    // 5. 观察 30 秒
    let lastKey = '';
    for (let i = 0; i < 15; i++) {
      await at.waitForTimeout(2000);
      const s = await snap(at);
      const key = [s.url, s.text, s.error, s.keywords.join(','), s.clientWindow, s.captcha].join('|');
      if (key !== lastKey) {
        lastKey = key;
        result.signals.push(s);
        say('状态[' + i + ']: ' + JSON.stringify(s));
      }
      if (isSuccessUrl(s.url)) { result.ok = true; result.step = 'success'; break; }
      if (!/login\.dingtalk\.com/i.test(s.url)) { result.step = 'left_dingtalk'; result.finalUrl = s.url; break; }
      if (s.captcha) { result.step = 'captcha'; break; }
      if (s.error) { result.step = 'error_text'; break; }
    }
    result.finalUrl = result.finalUrl || at.url();
    await at.screenshot({ path: path.join(__dirname, 't10-after.png') }).catch(() => {});

    // 6. URL 离开登录域时用联网复核
    if (!result.ok && result.step === 'left_dingtalk') {
      for (let i = 0; i < 6; i++) {
        await at.waitForTimeout(3000);
        try {
          const r = await fetch('http://www.msftconnecttest.com/connecttest.txt', { signal: AbortSignal.timeout(5000) });
          if (r.status === 200 && (await r.text()).includes('Microsoft Connect Test')) { result.ok = true; result.step = 'success_online'; break; }
        } catch {}
      }
    }
  } catch (e) {
    result.step = result.step === 'init' ? 'error' : result.step + '_error';
    result.error = String(e.message || e).slice(0, 200);
    say('异常: ' + result.error);
  } finally {
    if (ctx) { try { await ctx.close(); } catch {} }
    try { fs.writeFileSync(RESULT, JSON.stringify(result, null, 2)); } catch {}
    say('结论: ' + JSON.stringify({ ok: result.ok, step: result.step, error: result.error, finalUrl: result.finalUrl }));
  }
  process.exit(result.ok ? 0 : 1);
})();
