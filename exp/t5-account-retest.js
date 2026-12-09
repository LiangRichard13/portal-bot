'use strict';

// 实验 T5：会话 cookie 被清后，账密登录是否仍然有效？
//
// 背景：12-08 用「真实过期」的 profile 提交账密被钉钉拒绝（请先登录），据此移除了账密。
// 但 T4 发现清掉 stayLogin/account/deviceid/pub_uid 后，页面顶部仍有「账号登录」tab。
// 本实验验证两种失效态的区别：
//   - 服务端 session 已过期（12-08 场景）→ 预期仍被拒
//   - 客户端 cookie 丢失、服务端 session 尚在（换机/清数据场景）→ 可能成功
//
// 流程：复制 profile → 清 4 个会话 cookie → OAuth 页 → 切「账号登录」→ 真实键入账密
//   → 观察结局：跳 oauthservice.net / 头像页 / 「请先登录」/ 滑块
//   → 若变头像页：点头像 → ps1 点客户端窗口 → 看是否完成授权
//
// 账号密码从 config.json.bak 读取（不落日志、不打印）。
// 用法：node exp/t5-account-retest.js [portalUrl]

const { chromium } = require('playwright-core');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PROFILE = path.join(ROOT, 'profile-exp-avatar');
const PS1 = path.join(ROOT, 'click-dingtalk-dialog.ps1');
const LOG = path.join(__dirname, 't5-account-retest.log');
const SESSION_COOKIES = ['stayLogin', 'account', 'deviceid', 'pub_uid'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/148.0.0.0';
const DEADLINE = Date.now() + 200000;

let PORTAL = process.argv[2];
if (!PORTAL) {
  try { PORTAL = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).portalUrl; } catch {}
}
let ACCT = null;
try {
  const bak = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json.bak'), 'utf8'));
  if (bak.dingtalk && bak.dingtalk.account && bak.dingtalk.password) ACCT = bak.dingtalk;
} catch {}
if (!ACCT) { console.error('config.json.bak 里没有 dingtalk 账号密码，无法实验'); process.exit(2); }

function say(m) {
  const l = '[' + new Date().toISOString() + '] ' + m;
  console.log(l);
  try { fs.appendFileSync(LOG, l + '\n'); } catch {}
}
function left() { return Math.max(0, DEADLINE - Date.now()); }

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
    return { ok: false, out: String((e && e.stdout) || '').trim(), err: String((e && e.message) || '').split('\n')[0] };
  }
}
function lastToken(s) {
  const lines = String(s || '').trim().split('\n').filter(Boolean);
  return lines.length ? lines[lines.length - 1].trim() : '';
}

// —— 从 12-08 的 dingtalk-login.js 复用的严格定位/输入 ——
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
      return { x: cx, y: cy, w: Math.round(r.width), h: Math.round(r.height), text: (el.textContent || '').trim().slice(0, 20) };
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
      if (opt.minW && r.width < opt.minW) continue;
      if (opt.placeholderRe && !new RegExp(opt.placeholderRe).test(el.placeholder || '')) continue;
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

const FIELD = {
  tel: { type: 'tel', placeholderRe: '手机号码|手机号', minW: 80 },
  password: { type: 'password', minW: 80 },
};
const BTN = 'div,button,[role="button"]';

async function captchaPresent(t) {
  return t.evaluate(() => {
    const strictlyVisible = (el) => {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') return false;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) return false;
      const top = document.elementFromPoint(cx, cy);
      return !!top && (top === el || el.contains(top) || top.contains(el));
    };
    return [...document.querySelectorAll('iframe[src*="captcha"], iframe[src*="punish"], [class*="slider_verify"], [id*="nc_"]')]
      .some(strictlyVisible);
  }).catch(() => false);
}

async function visibleError(t) {
  return t.evaluate(() => {
    const strictlyVisible = (el) => {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') return false;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      return !!top && (top === el || el.contains(top) || top.contains(el));
    };
    const el = [...document.querySelectorAll('[class*="error"], [class*="toast"], [class*="msg"], [class*="tip"]')]
      .find((e) => strictlyVisible(e) && (e.innerText || '').trim());
    return el ? (el.innerText || '').trim().slice(0, 100) : '';
  }).catch(() => '');
}

async function pageForm(t) {
  const url = t.url();
  const st = await t.evaluate(() => {
    const hit = (el) => {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') return false;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) return false;
      const top = document.elementFromPoint(cx, cy);
      return !!top && (top === el || el.contains(top) || top.contains(el));
    };
    const cur = document.querySelector('.app-page-curr');
    const curText = ((cur ? cur.innerText : '') || '').replace(/\n+/g, ' / ').slice(0, 180);
    let confirm = null;
    for (const el of document.querySelectorAll('.module-confirm-button')) {
      if (!hit(el)) continue;
      const r = el.getBoundingClientRect();
      confirm = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      break;
    }
    let avatar = null;
    for (const p of document.querySelectorAll('.app-qr-login-page')) {
      const pr = p.getBoundingClientRect();
      const ps = getComputedStyle(p);
      if (!(pr.width > 0 && pr.height > 0) || ps.visibility === 'hidden' || ps.opacity === '0') continue;
      if (!/点击头像授权登录/.test(p.innerText || '')) continue;
      const cand = [...p.querySelectorAll('div,img')].find((el) => {
        const b = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return b.width >= 90 && b.width <= 180 && b.height >= 90 && b.height <= 180 &&
          ((s.backgroundImage && s.backgroundImage !== 'none') || el.tagName === 'IMG');
      });
      if (cand) { const b = cand.getBoundingClientRect(); avatar = { x: b.x + b.width / 2, y: b.y + b.height / 2 }; break; }
    }
    // 账号登录 tab 里可见的表单
    let telInput = null, pwdInput = null;
    for (const el of document.querySelectorAll('input')) {
      if (!hit(el)) continue;
      if (el.type === 'tel' || /手机号|手机号码/.test(el.placeholder || '')) telInput = true;
      if (el.type === 'password') pwdInput = true;
    }
    return { curText, confirm, avatar, telInput, pwdInput };
  }).catch(() => null);
  return st ? { ...st, url } : { url, curText: 'unreadable', confirm: null, avatar: null };
}

async function killSessionCookies(ctx) {
  const before = await ctx.cookies();
  const isSession = (c) => /(^|\.)dingtalk\.com$/i.test(c.domain) && SESSION_COOKIES.includes(c.name);
  const keep = before.filter((c) => !isSession(c));
  await ctx.clearCookies();
  await ctx.addCookies(keep.map((c) => ({
    name: c.name, value: c.value, domain: c.domain, path: c.path,
    expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite,
  })));
  const after = await ctx.cookies();
  const remain = after.filter(isSession).length;
  say('cookie: 清掉 ' + before.filter(isSession).length + ' 个会话项，回填 ' + keep.length + '，残留 ' + remain);
  return remain === 0;
}

// 账密登录（12-08 逻辑，不加「开启免密登录」）
async function accountPasswordLogin(t) {
  let tab = await hit(t, 'div,span,li,a', { text: '账号登录', maxW: 200 });
  if (!tab) return { ok: false, reason: '未找到「账号登录」标签' };
  await t.mouse.click(tab.x, tab.y);
  say('已切到「账号登录」tab');
  await t.waitForTimeout(2500);

  const auto = await hit(t, 'label,span,div', { textRe: '自动登录', maxW: 400 });
  if (auto) { await t.mouse.click(auto.x, auto.y); say('已点击「自动登录」选项'); await t.waitForTimeout(500); }

  const phone = await hit(t, 'input', FIELD.tel);
  if (!phone) return { ok: false, reason: '未找到可见的手机号输入框' };
  await t.mouse.click(phone.x, phone.y);
  await t.waitForTimeout(400);
  await t.keyboard.press('Control+A');
  await t.keyboard.press('Delete');
  await t.keyboard.type(ACCT.account, { delay: 60 });
  await t.waitForTimeout(800);
  const phoneVal = await readValue(t, 'input', FIELD.tel);
  if (!phoneVal || phoneVal.replace(/\D/g, '').length < 6) {
    return { ok: false, reason: '手机号未成功输入（长度 ' + String((phoneVal || '').length) + '）' };
  }
  say('手机号已输入（长度 ' + phoneVal.length + '，尾号 ' + phoneVal.slice(-4) + '）');

  const next = await hit(t, BTN, { text: '下一步', minW: 200, maxW: 520 });
  if (!next) { await t.keyboard.press('Enter'); say('未定位到「下一步」，改用回车'); }
  else { await t.mouse.click(next.x, next.y); say('已点击「下一步」'); }
  await t.waitForTimeout(3500);

  if (await captchaPresent(t)) return { ok: false, reason: '提交手机号后触发滑块/安全验证', captcha: true };

  let pwd = await hit(t, 'input', FIELD.password);
  if (!pwd) {
    const next2 = await hit(t, BTN, { text: '下一步', minW: 200, maxW: 520 });
    if (next2) await t.mouse.click(next2.x, next2.y); else await t.keyboard.press('Enter');
    await t.waitForTimeout(3000);
    pwd = await hit(t, 'input', FIELD.password);
  }
  if (!pwd) return { ok: false, reason: '密码输入框未出现' };

  await t.mouse.click(pwd.x, pwd.y);
  await t.waitForTimeout(300);
  await t.keyboard.press('Control+A');
  await t.keyboard.press('Delete');
  await t.keyboard.type(ACCT.password, { delay: 60 });
  await t.waitForTimeout(800);
  if (!(await readValue(t, 'input', FIELD.password))) return { ok: false, reason: '密码未成功输入' };
  say('密码已输入');

  const login = await hit(t, BTN, { text: '登录', minW: 150, maxW: 520 });
  if (!login) { await t.keyboard.press('Enter'); say('未定位到「登录」，改用回车'); }
  else { await t.mouse.click(login.x, login.y); say('已点击「登录」'); }

  for (let i = 0; i < 15; i++) {
    await t.waitForTimeout(2000);
    if (await captchaPresent(t)) return { ok: false, reason: '登录后触发安全验证', captcha: true };
    if (isSuccessUrl(t.url())) return { ok: true, outcome: 'direct_success', url: t.url() };
    if (!/login\.dingtalk\.com/i.test(t.url())) return { ok: true, outcome: 'navigated', url: t.url() };
    if (await hit(t, '.module-confirm-button', { text: '立即登录', minW: 100, maxW: 600 })) {
      return { ok: true, outcome: 'confirm_button', url: t.url() };
    }
    const av = await pageForm(t);
    if (av.avatar) return { ok: true, outcome: 'avatar_page', url: t.url() };
    const err = await visibleError(t);
    if (err) return { ok: false, reason: '登录失败: ' + err, url: t.url() };
    if (i === 4) say('登录结果校验中（页面尚未变化）...');
  }
  return { ok: false, reason: '提交登录后页面无变化', url: t.url() };
}

(async () => {
  const result = { ok: false, step: 'init' };
  let ctx = null;
  try {
    if (!ACCT) throw new Error('缺少账密');
    if (!fs.existsSync(PROFILE)) throw new Error('缺少 profile-exp-avatar');
    if (PORTAL === undefined) throw new Error('缺少 portalUrl');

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

    await killSessionCookies(ctx);

    const t = ctx.pages()[0] || (await ctx.newPage());
    const oauthP = ctx.waitForEvent('page', { timeout: 15000 }).catch(() => null);
    await t.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await t.waitForTimeout(4000);
    await t.evaluate(() => document.querySelector('div[mode-type="dingtalk"]')?.click()).catch(() => {});
    const pop = await oauthP;
    const at = pop || t;
    if (pop) { await pop.waitForLoadState('domcontentloaded').catch(() => {}); await pop.waitForTimeout(3000); }
    await at.waitForTimeout(4000);

    let f = await pageForm(at);
    result.formBefore = { url: f.url, curText: f.curText, confirm: !!f.confirm, avatar: !!f.avatar, tel: !!f.telInput };
    say('登录前形态: ' + JSON.stringify(result.formBefore));

    result.step = 'account_login';
    const r = await accountPasswordLogin(at);
    result.account = r;
    say('账密结果: ' + JSON.stringify(r));

    if (!r.ok) { result.step = 'account_rejected'; return; }

    // 登录成功：确认当前页面形态
    if (isSuccessUrl(r.url || at.url())) {
      result.ok = true;
      result.step = 'success_via_account_direct';
      return;
    }

    // 若停在授权页，重新从 Portal 打开，确认形态是否变成头像/立即登录
    result.step = 'reopen_portal';
    at.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await at.waitForTimeout(4000);
    const oauth2 = ctx.waitForEvent('page', { timeout: 15000 }).catch(() => null);
    await at.evaluate(() => document.querySelector('div[mode-type="dingtalk"]')?.click()).catch(() => {});
    const pop2 = await oauth2;
    const at2 = pop2 || at;
    if (pop2) { await pop2.waitForLoadState('domcontentloaded').catch(() => {}); await pop2.waitForTimeout(3000); }
    await at2.waitForTimeout(5000);

    f = await pageForm(at2);
    result.formAfter = { url: f.url, curText: f.curText, confirm: !!f.confirm, avatar: !!f.avatar };
    say('重新打开后形态: ' + JSON.stringify(result.formAfter));

    if (isSuccessUrl(f.url)) { result.ok = true; result.step = 'success_on_reopen'; return; }

    if (f.confirm) {
      result.step = 'confirm';
      await at2.mouse.click(f.confirm.x, f.confirm.y);
      say('已点击「立即登录」');
      for (let i = 0; i < 20 && left() > 20000; i++) {
        await at2.waitForTimeout(1500);
        if (isSuccessUrl(at2.url())) { result.ok = true; result.step = 'success_confirm'; return; }
      }
      result.step = 'confirm_no_nav';
      return;
    }

    if (!f.avatar) { result.step = 'no_avatar_after_account'; return; }

    // 头像 → 客户端 SSO
    result.step = 'avatar_click';
    await at2.mouse.click(f.avatar.x, f.avatar.y);
    say('已点击头像，轮询客户端窗口...');
    let clicked = 0;
    for (let i = 0; i < 30 && left() > 15000; i++) {
      await at2.waitForTimeout(2000);
      if (isSuccessUrl(at2.url())) { result.ok = true; result.step = 'avatar_client'; return; }
      const q = runPs1('-QueryOnly');
      const token = lastToken(q.out);
      if (token === 'NO_WINDOW') continue;
      if (token === 'LOCKED') { result.step = 'locked'; return; }
      if (token === 'AMBIGUOUS') { result.step = 'ambiguous'; return; }
      if (token.startsWith('WINDOW')) {
        await at2.waitForTimeout(2000);
        const c = runPs1();
        const tok = lastToken(c.out);
        say('ps1: ' + tok + (c.err ? (' err=' + c.err) : ''));
        if (/^CLICKED/.test(tok)) clicked++;
        await at2.waitForTimeout(4000);
        if (isSuccessUrl(at2.url())) { result.ok = true; result.step = 'avatar_client'; return; }
        if (clicked >= 3) break;
      }
    }
    result.step = clicked ? 'clicked_but_no_nav' : 'no_dialog';
  } catch (e) {
    result.step = 'error';
    result.detail = String(e.message || e).slice(0, 200);
    say('异常: ' + result.detail);
  } finally {
    say('结论: ' + JSON.stringify(result));
    if (ctx) { try { await ctx.close(); } catch {} }
    process.exit(result.ok ? 0 : 1);
  }
})();
