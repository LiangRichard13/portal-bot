'use strict';

// 实验 T3：生产配置下的有头头像兜底端到端验证。
//
// 目标：证明「系统 Edge + profile-edge 的失效态」能走通
//   Portal → 钉钉授权页（点击头像授权登录）→ 点头像 → 钉钉客户端弹窗
//   → click-dingtalk-dialog.ps1 点「登录」→ 跳转 oauthservice.net
//
// 失效态怎么造：复制 profile-edge 到 profile-exp-avatar，只删除 4 个会话级 cookie
//   （stayLogin / account / deviceid / pub_uid），保留 arms_uid、deviceid 之外的长期标识。
//   这正是 27 天后 cookie 自然到期的形态：设备还认得（有头像），但会话失效。
//   纯空 profile 不行——那只会得到扫码页，测不到头像路径。
//
// 不修改 profile-edge，不修改生产代码。运行后删除 profile-exp-avatar。
//
// 用法：node exp/t3-avatar-edge.js [portalUrl]

const { chromium } = require('playwright-core');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PROFILE = path.join(ROOT, 'profile-exp-avatar');
const PS1 = path.join(ROOT, 'click-dingtalk-dialog.ps1');
const LOG = path.join(__dirname, 't3-avatar-edge.log');
const SESSION_COOKIES = ['stayLogin', 'account', 'deviceid', 'pub_uid'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/148.0.0.0';
const DEADLINE = Date.now() + 170000;

let PORTAL = process.argv[2];
if (!PORTAL) {
  try { PORTAL = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).portalUrl; } catch {}
}
if (!PORTAL) { console.error('缺少 portalUrl'); process.exit(2); }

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

// 删除会话 cookie：clearCookies() 全清后回填其余 cookie。
// CDP Network.deleteCookies 在 Edge persistent context 上会静默不生效（实测），不要用。
async function killSessionCookies(ctx) {
  const before = await ctx.cookies();
  const isSession = (c) => /(^|\.)dingtalk\.com$/i.test(c.domain) && SESSION_COOKIES.includes(c.name);
  const hit = before.filter(isSession);
  const keep = before.filter((c) => !isSession(c));
  say('清空前 ' + before.length + ' 个 cookie；删除: ' + (hit.map((c) => c.name).join(', ') || '(无)') + '；回填: ' + keep.length + ' 个');
  try { await ctx.clearCookies(); } catch (e) { say('clearCookies 失败: ' + String(e.message).split('\n')[0]); }
  try {
    await ctx.addCookies(keep.map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path,
      expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite,
    })));
  } catch (e) { say('addCookies 回填失败: ' + String(e.message).split('\n')[0]); }
  const after = await ctx.cookies();
  const remain = after.filter(isSession);
  say('清空后剩余会话 cookie: ' + (remain.map((c) => c.name).join(', ') || '(无)'));
  say('回填后 cookie 总数: ' + after.length + '；arms_uid: ' + (after.some((c) => c.name === 'arms_uid') ? '在' : '不在'));
  return remain.length === 0;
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
    const curText = ((cur ? cur.innerText : '') || '').replace(/\n+/g, ' / ').slice(0, 160);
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
    const bodyText = (document.body.innerText || '').replace(/\n+/g, ' / ').slice(0, 200);
    return { curText, bodyText, confirm, avatar };
  }).catch(() => null);
  return st ? { ...st, url } : { url, curText: 'unreadable', confirm: null, avatar: null };
}

(async () => {
  const result = { ok: false, form: null, reason: 'init' };
  let ctx = null;
  try {
    if (!fs.existsSync(PROFILE)) { console.error('缺少 ' + PROFILE + '（应先用 cp -r profile-edge profile-exp-avatar 复制）'); process.exit(2); }
    say('启动有头 Edge，profile: ' + PROFILE);
    ctx = await chromium.launchPersistentContext(PROFILE, {
      channel: 'msedge',
      headless: false,
      viewport: { width: 1000, height: 700 },
      ignoreDefaultArgs: ['--enable-automation'],
      args: ['--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--disable-session-crashed-bubble',
        '--disable-blink-features=AutomationControlled', '--user-agent=' + UA],
    });
    await ctx.addInitScript(() => {
      try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch {}
    }).catch(() => {});

    const cookiesOk = await killSessionCookies(ctx);
    if (!cookiesOk) say('警告：会话 cookie 未删干净，形态可能仍是「立即登录」');

    const t = ctx.pages()[0] || (await ctx.newPage());
    const oauthP = ctx.waitForEvent('page', { timeout: 15000 }).catch(() => null);
    say('打开 Portal: ' + PORTAL);
    await t.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => say('Portal goto 失败: ' + String(e.message).split('\n')[0]));
    await t.waitForTimeout(4000);

    // 点钉钉入口（复用 portal-login.js 的选择器）
    if (!/login\.dingtalk\.com/i.test(t.url())) {
      await t.evaluate(() => document.querySelector('div[mode-type="dingtalk"]')?.click()).catch((e) => say('点击钉钉入口失败: ' + String(e.message).split('\n')[0]));
      await t.waitForTimeout(3000);
    }
    const pop = await oauthP;
    const at = pop || t;
    if (pop) {
      await pop.waitForLoadState('domcontentloaded').catch(() => {});
      await pop.waitForTimeout(3000);
    }
    say('当前页: ' + at.url().slice(0, 140));

    // 形态轮询 20 秒
    let f = null;
    for (let i = 0; i < 10; i++) {
      f = await form(at);
      result.form = { url: f.url, curText: f.curText, confirm: !!f.confirm, avatar: !!f.avatar };
      if (isSuccessUrl(f.url)) { result.ok = true; result.reason = 'already_success'; break; }
      if (f.confirm || f.avatar) break;
      await at.waitForTimeout(2000);
    }
    if (result.ok) return;
    say('形态: ' + JSON.stringify(result.form));

    if (f.confirm) {
      // 会话 cookie 没删干净：仍是有效态，记录并点击验证（顺带再确认 Edge 无误）
      result.reason = 'still_valid_form';
      await at.mouse.click(f.confirm.x, f.confirm.y);
      say('仍出现「立即登录」，已点击（说明 cookie 未清干净）');
      for (let i = 0; i < 20 && left() > 20000; i++) {
        await at.waitForTimeout(1500);
        if (isSuccessUrl(at.url())) { result.ok = true; result.reason = 'still_valid_clicked_ok'; break; }
      }
      return;
    }

    if (!f.avatar) {
      result.reason = 'no_avatar';
      result.detail = f.bodyText;
      return;
    }

    // 核心路径：点头像 → 轮询客户端窗口 → 点击
    result.reason = 'avatar_flow';
    await at.mouse.click(f.avatar.x, f.avatar.y);
    say('已点击头像，轮询客户端窗口...');

    let clicked = 0;
    for (let i = 0; i < 30 && left() > 15000; i++) {
      await at.waitForTimeout(2000);
      if (isSuccessUrl(at.url())) { result.ok = true; result.reason = 'avatar_client'; break; }
      const q = runPs1('-QueryOnly');
      const token = lastToken(q.out);
      if (token === 'NO_WINDOW') continue;
      if (token === 'LOCKED') { result.reason = 'locked'; break; }
      if (token === 'AMBIGUOUS') { result.reason = 'ambiguous_window'; break; }
      if (token.startsWith('WINDOW')) {
        await at.waitForTimeout(2000);
        const c = runPs1();
        const tok = lastToken(c.out);
        say('ps1: ' + tok + (c.err ? (' err=' + c.err) : ''));
        if (/^CLICKED/.test(tok)) clicked++;
        await at.waitForTimeout(4000);
        if (isSuccessUrl(at.url())) { result.ok = true; result.reason = 'avatar_client'; break; }
        if (clicked >= 3) break;
      }
    }
    if (!result.ok) result.reason = clicked ? 'clicked_but_no_nav' : (result.reason === 'avatar_flow' ? 'no_dialog' : result.reason);
    result.clicks = clicked;
    result.finalUrl = at.url();
  } catch (e) {
    result.reason = 'error';
    result.detail = String(e.message || e).slice(0, 200);
    say('异常: ' + result.detail);
  } finally {
    say('结论: ' + JSON.stringify(result));
    if (ctx) { try { await ctx.close(); } catch {} }
    process.exit(result.ok ? 0 : 1);
  }
})();
