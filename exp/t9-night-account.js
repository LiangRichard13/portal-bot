'use strict';

// 实验 T9：断网状态下验证账密兜底的完整行为（一次性夜间实验）。
//
// 要回答的问题（2026-12-09 用户提出）：
//   白天账密能成功，但夜间断网 + 客户端在线时，账密会不会：
//     a) 直接成功？
//     b) 触发桌面客户端弹窗 / 短信 / 滑块 / 设备确认？
//     c) 因认证前白名单不含账密接口而失败？
//
// 设计：
//   1. 复制 profile-edge → profile-exp-night，清掉 4 个会话 cookie（模拟"会话丢失"）
//   2. 从 Portal 取新鲜 OAuth URL
//   3. 切「账号登录」提交账密，每 2 秒记录：URL / 页面文本 / 滑块 / 客户端窗口 / 错误提示
//   4. 结果写 exp/night-account-result.json
//   5. 失败时自动运行 portal-login.js（生产 profile，主路径有效）恢复网络，避免整夜断网
//
// 用法：node exp/t9-night-account.js
// 建议由一次性计划任务在 00:10 调用（此时已断网、主任务已临时禁用）。

const { chromium } = require('playwright-core');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'profile-edge');
const PROFILE = path.join(ROOT, 'profile-exp-night');
const PS1 = path.join(ROOT, 'click-dingtalk-dialog.ps1');
const LOG = path.join(__dirname, 't9-night-account.log');
const RESULT = path.join(__dirname, 'night-account-result.json');
const SESSION_COOKIES = ['stayLogin', 'account', 'deviceid', 'pub_uid'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/148.0.0.0';
const DEADLINE = Date.now() + 240000;
const CHECK_ONLY = process.argv.includes('--check-form'); // 预演：只验证能进入账密界面，不提交账密

let PORTAL = process.argv.slice(2).find((a) => !a.startsWith('--'));
if (!PORTAL) {
  try { PORTAL = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).portalUrl; } catch {}
}
let ACCT = null;
try {
  const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  if (c.dingtalk && c.dingtalk.account && c.dingtalk.password) ACCT = c.dingtalk;
  else if (process.env.PORTAL_ACCOUNT && process.env.PORTAL_PASSWORD) ACCT = { account: process.env.PORTAL_ACCOUNT, password: process.env.PORTAL_PASSWORD };
} catch {}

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

// 采集一帧状态：URL / 页面文本 / 错误 / 滑块 / 客户端窗口 / 是否有「立即登录」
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
    const txt = ((cur ? cur.innerText : '') || '').replace(/\n+/g, ' / ').slice(0, 200);
    const errEl = [...document.querySelectorAll('[class*="error"], [class*="toast"], [class*="msg"], [class*="tip"]')]
      .find((e) => v(e) && (e.innerText || '').trim());
    let hasConfirm = false;
    for (const el of document.querySelectorAll('.module-confirm-button')) {
      if (v(el)) { hasConfirm = true; break; }
    }
    return { text: txt, error: errEl ? (errEl.innerText || '').trim().slice(0, 100) : '', hasConfirm };
  }).catch(() => ({ text: '', error: '', hasConfirm: false }));
  const win = lastToken(runPs1('-QueryOnly').out);
  return { url, text: st.text, error: st.error, hasConfirm: st.hasConfirm, clientWindow: win, captcha: await captchaPresent(t) };
}

(async () => {
  const result = { ts: new Date().toISOString(), ok: false, step: 'init', signals: [],
    scenario: '断网 + 客户端会话 cookie 丢失（服务端会话可能仍有效）' };
  let ctx = null;
  try {
    if (PORTAL === undefined) throw new Error('缺少 portalUrl');
    if (!ACCT) throw new Error('config.json 未配置 dingtalk 账密');

    // 0. 前置：必须真的断网，否则联网下账密必然成功（白天已验证），测了也没意义。
    // AC 断网可能比 00:10 晚，最多等 6 分钟（每 60 秒探测一次）。
    // 判定用 HTTPS 优先：HTTP 明文可能被运营商/反诈 302 劫持（2026-12-09 实测），
    // 不能仅凭 HTTP 不通就认定断网。
    if (!CHECK_ONLY) {
      const isOnlineNow = async () => {
        try {
          const r = await fetch('https://connect.rom.miui.com/generate_204', { signal: AbortSignal.timeout(6000) });
          if (r.status === 204) return true;
        } catch {}
        try {
          const r = await fetch('http://www.msftconnecttest.com/connecttest.txt', {
            redirect: 'manual', signal: AbortSignal.timeout(6000),
          });
          if (r.status === 200 && (await r.text()).includes('Microsoft Connect Test')) return true;
        } catch {}
        try {
          const r = await fetch('https://www.msftconnecttest.com/connecttest.txt', { signal: AbortSignal.timeout(6000) });
          if (r.status === 200 && (await r.text()).includes('Microsoft Connect Test')) return true;
        } catch {}
        return false;
      };
      let offline = false;
      for (let i = 0; i < 6; i++) {
        offline = !(await isOnlineNow());
        if (offline) break;
        say('网络仍通（等待 AC 断网）... ' + (i + 1) + '/6');
        await new Promise((r) => setTimeout(r, 60000));
      }
      if (!offline) {
        result.step = 'not_offline';
        result.error = '等待 6 分钟后网络仍通，本次账密测试无效（请确认 AC 断网策略是否生效）';
        say(result.error);
        return;
      }
      say('已确认断网，开始账密实验');
    } else {
      say('--check-form 预演模式：只验证能进入账密界面，不提交账密');
    }

    // 1. 准备独立 profile（不复用上一次实验的残留）
    say('准备实验 profile: ' + PROFILE);
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
    fs.cpSync(SRC, PROFILE, { recursive: true, force: true });
    say('profile 复制完成');

    // 2. 启动有头 Edge 并清掉会话 cookie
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
    const keep = before.filter((c) => !isSession(c));
    await ctx.clearCookies();
    await ctx.addCookies(keep.map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path,
      expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite,
    })));
    result.cookiesRemoved = before.filter(isSession).length;
    const remainSess = (await ctx.cookies()).filter(isSession);
    result.cookiesRemain = remainSess.length;
    say('已清掉会话 cookie ' + result.cookiesRemoved + ' 个，回填 ' + keep.length + '，残留 ' + remainSess.length +
      (remainSess.length ? '（' + remainSess.map((c) => c.name).join(',') + '）' : ''));

    // 3. 从 Portal 取 OAuth URL
    const t = ctx.pages()[0] || (await ctx.newPage());
    const oauthP = ctx.waitForEvent('page', { timeout: 15000 }).catch(() => null);
    await t.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => say('Portal goto 失败: ' + String(e.message).split('\n')[0]));
    await t.waitForTimeout(4000);
    await t.evaluate(() => document.querySelector('div[mode-type="dingtalk"]')?.click()).catch(() => {});
    const pop = await oauthP;
    const at = pop || t;
    if (pop) { await pop.waitForLoadState('domcontentloaded').catch(() => {}); await pop.waitForTimeout(3000); }
    await at.waitForTimeout(4000);
    say('授权页: ' + at.url().slice(0, 110));
    if (!/login\.dingtalk\.com/i.test(at.url())) throw new Error('未能打开钉钉授权页: ' + at.url().slice(0, 100));

    let s0 = await snap(at);
    result.before = s0;
    say('登录前形态: ' + JSON.stringify(s0));

    // 关键保证：今晚必须落在账密界面。若仍有「立即登录」，说明会话没清干净，
    // 用 CDP 清掉钉钉站点全部存储并 reload，再检测一次。
    if (s0.hasConfirm) {
      say('检测到「立即登录」形态，二次清理钉钉站点存储并 reload...');
      try {
        const cdp2 = await ctx.newCDPSession(at);
        for (const origin of ['https://login.dingtalk.com', 'https://www.dingtalk.com', 'https://oauthservice.net']) {
          try { await cdp2.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }); } catch {}
        }
        await cdp2.detach().catch(() => {});
      } catch {}
      await ctx.clearCookies().catch(() => {});
      await at.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} }).catch(() => {});
      await at.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await at.waitForTimeout(4000);
      s0 = await snap(at);
      result.before = s0;
      say('二次清理后形态: ' + JSON.stringify(s0));
    }
    if (s0.hasConfirm) {
      result.step = 'still_immediate_login';
      throw new Error('清缓存后页面仍是「立即登录」，无法测账密（今晚实验应作废）');
    }

    if (CHECK_ONLY) {
      result.ok = true;
      result.step = 'check_form';
      say('预演完成：已进入账密界面（' + (s0.text || '').slice(0, 60) + '）');
      return;
    }

    // 4. 切「账号登录」并提交账密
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
    say('已提交登录，开始采集状态（每 2 秒）...');

    // 5. 采集 30 秒：记录所有异常信号（弹窗/滑块/短信/拒绝）
    let lastKey = '';
    for (let i = 0; i < 15; i++) {
      await at.waitForTimeout(2000);
      const s = await snap(at);
      const key = [s.url, s.text, s.error, s.clientWindow, s.captcha].join('|');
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

    // 6. 若 URL 离开登录域，用实际联网复核
    if (!result.ok && result.step === 'left_dingtalk') {
      for (let i = 0; i < 6; i++) {
        await at.waitForTimeout(3000);
        try {
          const r = await fetch('https://connect.rom.miui.com/generate_204', { signal: AbortSignal.timeout(5000) });
          if (r.status === 204) { result.ok = true; result.step = 'success_online'; break; }
        } catch {}
        try {
          const r = await fetch('http://www.msftconnecttest.com/connecttest.txt', {
            redirect: 'manual', signal: AbortSignal.timeout(5000),
          });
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
    say('结论: ' + JSON.stringify({ ok: result.ok, step: result.step, error: result.error }));
    // 无论结果如何都重新启用主任务：即使下面的网络恢复失败，00:20 起计划任务还会继续重试。
    // 预演模式（--check-form）不能启用，否则 00:05 主任务会先联网，破坏今晚的实验前提。
    if (!CHECK_ONLY) {
      try {
        execFileSync('powershell.exe', ['-NoProfile', '-Command', "Enable-ScheduledTask -TaskName 'PortalAutoLogin' -ErrorAction SilentlyContinue"], { timeout: 30000, windowsHide: true });
        say('已重新启用 PortalAutoLogin');
      } catch (e) {
        say('重新启用 PortalAutoLogin 失败: ' + String(e.message || e).slice(0, 120));
      }
    }
  }

  // 7. 失败则用生产 profile 走主流程恢复网络，避免整夜断网
  if (!result.ok) {
    say('实验未成功，调用 portal-login.js 恢复网络...');
    try {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'portal-login.js')], { encoding: 'utf8', timeout: 180000 });
      say('恢复结果: exit=' + r.status + ' ' + String(r.stdout || '').trim().split('\n').slice(-2).join(' | '));
    } catch (e) {
      say('恢复失败: ' + String(e.message).slice(0, 150));
    }
  }
  process.exit(result.ok ? 0 : 1);
})();
