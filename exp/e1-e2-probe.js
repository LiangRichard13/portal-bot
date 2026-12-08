'use strict';

// 实验 A1 + A2（v3）：用 12-03 的自然失效 profile（真实“登录态过期”场景）
// 验证账密登录后能否自动完成授权：
//   0. 初始形态（应为「扫码或点头像」）
//   1. 账密登录
//   2. 登录后形态 + 点头像测试（headless 是否弹客户端窗口）
//   A2: 授权端点是否直接返回 302 + code
//   A1: 等待 60s / 240s 后重开，是否出现「立即登录」

const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const { accountPasswordLogin } = require('../dingtalk-login');

const PROFILE = path.join(__dirname, '..', 'profile-exp-chrome');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const OAUTH = 'https://login.dingtalk.com/oauth2/challenge.htm?response_type=code&client_id=ding6tfisatpbipbf41e&redirect_uri=http://oauthservice.net/ac_portal/oauth_callback.html&state=dingtalk-6af26066d20d97c51551c6c2ba714ca0&scope=openid&prompt=consent';
const STATE = path.join(__dirname, '..', 'login-state-exp.json');

const CFG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const ACCT = CFG.dingtalk;
if (!ACCT || !ACCT.account || !ACCT.password) { console.log('config.json 缺少 dingtalk 账密'); process.exit(1); }

const logLines = [];
function say(m) { const l = '[' + new Date().toISOString() + '] ' + m; console.log(l); logLines.push(l); }

async function form(t) {
  return t.evaluate(() => {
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
    const curText = ((cur ? cur.innerText : '') || '').replace(/\n+/g, ' / ').slice(0, 140);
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
    const visibleErr = [...document.querySelectorAll('[class*="error"],[class*="toast"],[class*="msg"],[class*="tip"]')]
      .find((e) => hit(e) && (e.innerText || '').trim());
    return { url: location.href, curText, confirm, avatar, err: visibleErr ? (visibleErr.innerText || '').trim().slice(0, 80) : '' };
  }).catch((e) => ({ err2: String(e) }));
}

async function clickConfirm(t, pos) {
  await t.mouse.click(pos.x, pos.y);
  say('已点击「立即登录」，等待跳转...');
  for (let i = 0; i < 12; i++) {
    await t.waitForTimeout(1500);
    if (!/login\.dingtalk\.com/i.test(t.url())) return t.url();
  }
  return null;
}

function saveResult() { try { fs.writeFileSync(path.join(__dirname, 'e1-e2-result.log'), logLines.join('\r\n'), 'utf8'); } catch {} }

(async () => {
  const ctx = await chromium.launchPersistentContext(PROFILE, {
    channel: 'chrome', headless: true, viewport: { width: 1280, height: 900 },
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled',
      '--no-proxy-server', '--disable-session-crashed-bubble', '--user-agent=' + UA],
  });
  const t = ctx.pages()[0] || (await ctx.newPage());

  async function openAndCheck(tag) {
    await t.goto(OAUTH, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => say(tag + ' goto: ' + e.message));
    await t.waitForTimeout(6000);
    const f = await form(t);
    say(tag + ': ' + JSON.stringify(f));
    return f;
  }

  // 0. 初始（失效态）
  const ck0 = await ctx.cookies();
  say('初始 cookies=' + ck0.length + ' -> ' + JSON.stringify(ck0.map((c) => c.name)));
  const f0 = await openAndCheck('初始(失效态)');
  if (f0.confirm) say('注意：该 profile 仍给「立即登录」，不是失效态');

  // 1. 账密登录
  const r = await accountPasswordLogin(t, ACCT);
  say('账密登录: ' + JSON.stringify(r));
  if (!r.ok) {
    await t.screenshot({ path: path.join(__dirname, 'e1-fail.png') }).catch(() => {});
    saveResult();
    await ctx.close().catch(() => {});
    process.exit(1);
  }
  const ck1 = await ctx.cookies();
  say('登录后 cookies=' + ck1.length + ' -> ' + JSON.stringify(ck1.map((c) => c.name)));
  if (!/login\.dingtalk\.com/i.test(t.url())) say('登录后已跳转: ' + t.url());

  // 2. 登录后的形态
  let f = await openAndCheck('登录后重开');
  if (f.confirm) {
    const u = await clickConfirm(t, f.confirm);
    if (u) { say('登录后重开直接点「立即登录」成功，跳转: ' + u); }
  } else if (f.avatar) {
    // 点头像测试：headless 下是否唤起客户端窗口 / 是否出现确认按钮
    await t.mouse.click(f.avatar.x, f.avatar.y);
    say('已点击头像，观察 20 秒...');
    for (let i = 0; i < 10; i++) {
      await t.waitForTimeout(2000);
      const s = await form(t);
      say('点头像+' + ((i + 1) * 2) + 's: ' + JSON.stringify({ curText: s.curText, confirm: s.confirm, url: s.url }));
      if (!/login\.dingtalk\.com/i.test(s.url)) break;
      if (s.confirm) { const u = await clickConfirm(t, s.confirm); if (u) say('点头像后点确认跳转: ' + u); break; }
    }
  }

  // 3. A2b: 直接请求（不跟随重定向）
  const resp = await t.request.get(OAUTH, { maxRedirects: 0 }).catch(() => null);
  if (resp) say('A2b request.get(challenge): status=' + resp.status() + ' location=' + String(resp.headers()['location'] || '(none)').slice(0, 160));
  const authUrl = OAUTH.replace('/oauth2/challenge.htm', '/oauth2/authorize');
  const resp2 = await t.request.get(authUrl, { maxRedirects: 0 }).catch(() => null);
  if (resp2) say('A2b request.get(authorize): status=' + resp2.status() + ' location=' + String(resp2.headers()['location'] || '(none)').slice(0, 160));

  // 4. A2a: prompt=none
  const noConsent = OAUTH.replace('prompt=consent', 'prompt=none');
  await t.goto(noConsent, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await t.waitForTimeout(6000);
  f = await form(t);
  say('A2a prompt=none: ' + JSON.stringify(f));
  if (f.confirm) { const u = await clickConfirm(t, f.confirm); if (u) say('A2a 点击后跳转: ' + u); }

  // 5. A1-t0
  f = await openAndCheck('A1-t0');
  if (f.confirm) { const u = await clickConfirm(t, f.confirm); if (u) say('A1-t0 点击后跳转: ' + u); }

  // 6. A1-t60
  say('等待 60 秒...');
  await t.waitForTimeout(60000);
  f = await openAndCheck('A1-t60');
  if (f.confirm) { const u = await clickConfirm(t, f.confirm); if (u) say('A1-t60 点击后跳转: ' + u); }

  // 7. A1-t240
  say('再等待 180 秒...');
  await t.waitForTimeout(180000);
  f = await openAndCheck('A1-t240');
  if (f.confirm) { const u = await clickConfirm(t, f.confirm); if (u) say('A1-t240 点击后跳转: ' + u); }

  try { await ctx.storageState({ path: STATE }); say('实验登录态已保存 login-state-exp.json'); } catch {}
  saveResult();
  say('实验结束，结果写入 exp/e1-e2-result.log');
  await ctx.close().catch(() => {});
  process.exit(0);
})().catch((e) => { say('FATAL ' + (e && e.message)); saveResult(); process.exit(1); });
