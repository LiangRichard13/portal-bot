'use strict';

// 有头兜底：登录态失效时点头像唤起钉钉客户端「扫码授权登入」窗口，并自动点「登录」。
//
// 用法：node avatar-client-auth.js [oauthUrl]
//   父进程通过 argv 传入当前授权页真实 URL（不硬编码 state）。
// 输出最后一行 JSON：
//   {"ok":true,"authPath":"avatar_client"|"direct_button","url":"http://oauthservice.net/..."}
//   {"ok":false,"reason":"no_avatar"|"no_dialog"|"dialog_failed"|"locked"|"timeout"|"error","detail":"..."}
//
// 关键防御：
// - 成功必须看到 URL 跳到 AC 回调域（oauthservice.net），绝不把异常/空 URL 当成功
// - 内部硬截止 120 秒（父进程最多等 135 秒）
// - 所有退出路径先输出 JSON，再关浏览器（避免残留 Edge 占住 profile）

const { chromium } = require('playwright-core');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PROFILE = process.env.AVATAR_PROFILE || path.join(__dirname, 'profile-edge');
const STATE = path.join(__dirname, 'login-state.json');
const LOG = path.join(__dirname, 'avatar-client.log');
const PS1 = path.join(__dirname, 'click-dingtalk-dialog.ps1');
const OAUTH = process.argv[2] || 'https://login.dingtalk.com/oauth2/challenge.htm?response_type=code&client_id=ding6tfisatpbipbf41e&redirect_uri=http://oauthservice.net/ac_portal/oauth_callback.html&state=dingtalk-6af26066d20d97c51551c6c2ba714ca0&scope=openid&prompt=consent';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/148.0.0.0';
const DEADLINE = Date.now() + 120000;

// 只按 hostname/pathname 判断成功：OAuth URL 的 query 里也有 oauthservice.net（redirect_uri），
// 直接对整串 URL 做正则会永远命中、把登录页误判成成功。
// 另外必须先排除 oauthFailure / proxy 失败页（同属 oauthservice.net 域名）。
function isSuccessUrl(u) {
  try {
    const url = new URL(u);
    const full = url.pathname + url.search;
    if (/oauthfailure|oauth_failure|proxy\.html/i.test(full)) return false;
    if (/oauthservice\.net$/i.test(url.hostname)) return true;
    if (/\/ac_portal\/(homepage|success)/i.test(full)) return true;
    return false;
  } catch {
    return false;
  }
}

function say(m) {
  const l = '[' + new Date().toISOString() + '] [avatar] ' + m;
  console.log(l);
  try { fs.appendFileSync(LOG, l + '\n'); } catch {}
}
function out(obj) { console.log(JSON.stringify(obj)); }
function left() { return Math.max(0, DEADLINE - Date.now()); }

// 优先 Playwright 自带 Chromium（实测点头像能唤起客户端窗口），回退 msedge
function findChromium() {
  const base = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  try {
    for (const d of fs.readdirSync(base)) {
      if (!/^chromium-\d+$/.test(d)) continue;
      const exe = path.join(base, d, 'chrome-win64', 'chrome.exe');
      if (fs.existsSync(exe)) return exe;
    }
  } catch {}
  return null;
}

async function form(t) {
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
    const curText = ((cur ? cur.innerText : '') || '').replace(/\n+/g, ' / ').slice(0, 120);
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
    return { curText, confirm, avatar };
  }).catch(() => null);
  return st ? { ...st, url } : { url, curText: 'unreadable', confirm: null, avatar: null, unreadable: true };
}

// 直接调 powershell.exe，避免 cmd 中间层；超时杀到 PowerShell 本体
function runPs1(extra) {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1];
  if (extra) args.push(extra);
  try {
    const r = execFileSync('powershell.exe', args, { encoding: 'utf8', timeout: 30000, windowsHide: true });
    return { ok: true, out: String(r || '').trim() };
  } catch (e) {
    return {
      ok: false,
      out: String((e && e.stdout) || '').trim(),
      err: String((e && e.message) || '').split('\n')[0],
    };
  }
}

function lastToken(s) {
  const lines = String(s || '').trim().split('\n').filter(Boolean);
  return lines.length ? lines[lines.length - 1].trim() : '';
}

(async () => {
  let ctx = null;
  let finished = false;
  const finish = async (obj) => {
    if (finished) return;
    finished = true;
    // 先输出结论（父进程能立即读到），再导出会话（5s 超时，避免卡住）
    out(obj);
    try {
      if (obj.ok && ctx) {
        await Promise.race([
          ctx.storageState({ path: STATE }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('storageState timeout')), 5000)),
        ]);
      }
    } catch {}
    try { if (ctx) await ctx.close(); } catch {}
    process.exit(obj.ok ? 0 : 1);
  };
  // 真正的硬截止：任何 await 卡住都能兜底退出
  const hardTimer = setTimeout(() => {
    finish({ ok: false, reason: 'timeout', detail: '内部 110s 硬截止' });
  }, 110000);
  if (hardTimer.unref) hardTimer.unref();

  try {
    // 默认用系统 Edge（Windows 自带，部署无需额外下载浏览器）。
    // AVATAR_BROWSER=chromium 时切回 Playwright 自带 Chromium（备用/对照）。
    const prefer = String(process.env.AVATAR_BROWSER || 'msedge').toLowerCase();
    let opts = { channel: 'msedge' };
    let label = 'msedge';
    if (prefer === 'chromium') {
      const exe = findChromium();
      if (exe) { opts = { executablePath: exe }; label = 'chromium(' + exe + ')'; }
      else say('未找到 Playwright Chromium，回退 msedge');
    }
    say('启动有头浏览器 ' + label);
    ctx = await chromium.launchPersistentContext(PROFILE, {
      ...opts,
      headless: false,
      viewport: { width: 1000, height: 700 },
      ignoreDefaultArgs: ['--enable-automation'],
      args: ['--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--disable-session-crashed-bubble',
        '--disable-blink-features=AutomationControlled', '--user-agent=' + UA],
    });
    await ctx.addInitScript(() => {
      try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch {}
    }).catch(() => {});

    const t = ctx.pages()[0] || (await ctx.newPage());
    let gotoOk = false;
    for (let i = 0; i < 2 && !gotoOk; i++) {
      try { await t.goto(OAUTH, { waitUntil: 'domcontentloaded', timeout: 30000 }); gotoOk = true; }
      catch (e) { say('goto 失败(' + (i + 1) + '/2): ' + String(e.message).split('\n')[0]); }
    }
    if (!gotoOk) return finish({ ok: false, reason: 'goto_failed', url: t.url() });

    // 页面形态轮询 20 秒（SPA 渲染慢，不能只判一次）
    let f = null;
    for (let i = 0; i < 10; i++) {
      await t.waitForTimeout(2000);
      f = await form(t);
      if (isSuccessUrl(f.url || '')) return finish({ ok: true, authPath: 'direct_button', url: f.url });
      if (f.confirm || f.avatar) break;
    }
    if (!f) return finish({ ok: false, reason: 'page_blank' });
    say('形态: ' + JSON.stringify({ url: f.url, curText: f.curText, confirm: !!f.confirm, avatar: !!f.avatar }));

    if (!f.confirm && !f.avatar) {
      return finish({ ok: false, reason: 'no_avatar', detail: f.curText });
    }

    // 情况 A：直接「立即登录」
    if (f.confirm) {
      await t.mouse.click(f.confirm.x, f.confirm.y);
      say('已点击「立即登录」');
      for (let i = 0; i < 20 && left() > 20000; i++) {
        await t.waitForTimeout(1500);
        if (isSuccessUrl(t.url())) return finish({ ok: true, authPath: 'direct_button', url: t.url() });
      }
      const again = await form(t);
      if (!again.confirm) return finish({ ok: false, reason: 'confirm_no_nav', url: t.url() });
      await t.mouse.click(again.confirm.x, again.confirm.y);
      for (let i = 0; i < 10; i++) {
        await t.waitForTimeout(1500);
        if (isSuccessUrl(t.url())) return finish({ ok: true, authPath: 'direct_button', url: t.url() });
      }
      return finish({ ok: false, reason: 'confirm_no_nav', url: t.url() });
    }

    // 情况 B：头像授权
    await t.mouse.click(f.avatar.x, f.avatar.y);
    say('已点击头像，轮询客户端窗口');

    let clickedCount = 0;
    let lastClick = '';
    for (let i = 0; i < 30 && left() > 15000; i++) {
      await t.waitForTimeout(2000);
      if (isSuccessUrl(t.url())) return finish({ ok: true, authPath: 'avatar_client', url: t.url() });

      const q = runPs1('-QueryOnly');
      const token = lastToken(q.out);
      if (token === 'NO_WINDOW') continue;
      if (token === 'LOCKED') return finish({ ok: false, reason: 'locked', detail: '锁屏/会话断开，鼠标事件无法送达' });
      if (token === 'AMBIGUOUS') return finish({ ok: false, reason: 'ambiguous_window', detail: '检测到多个授权窗口' });
      if (token.startsWith('WINDOW')) {
        // 窗口已出现：等 WebView 渲染 2 秒再点
        await t.waitForTimeout(2000);
        const c = runPs1();
        lastClick = lastToken(c.out);
        say('点击窗口: ' + lastClick + (c.err ? (' err=' + c.err) : ''));
        if (/^CLICKED/.test(lastClick)) clickedCount++;
        // 点击后给登录请求 4 秒
        await t.waitForTimeout(4000);
        if (isSuccessUrl(t.url())) return finish({ ok: true, authPath: 'avatar_client', url: t.url() });
        if (clickedCount >= 3) break;
      }
    }

    const s = await form(t);
    if (isSuccessUrl(s.url || '')) return finish({ ok: true, authPath: 'avatar_client', url: s.url });
    return finish({
      ok: false,
      reason: clickedCount ? 'dialog_clicked_but_no_nav' : 'no_dialog',
      detail: (lastClick || '') + ' | ' + (s.curText || '').slice(0, 80),
      url: s.url,
    });
  } catch (e) {
    say('异常: ' + String(e.message || e).split('\n')[0]);
    return finish({ ok: false, reason: 'error', detail: String(e.message || e).slice(0, 150) });
  }
})();
