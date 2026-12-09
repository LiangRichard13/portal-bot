'use strict';

// 账密兜底：主路径（「立即登录」）失败后，用钉钉账号密码重新建立会话并完成 AC 授权。
//
// 适用场景（2026-12-09 实测）：
//   - 客户端 cookie 丢失 / profile 损坏 / 换机器，但钉钉服务端会话仍有效 → 登录成功并直接跳
//     oauthservice.net 完成授权（实测 13 秒，无需头像、无需客户端窗口）
//   - 服务端 session 已过期（12-08 实测）→ 钉钉返回「请先登录」拒绝，此时退回头像/扫码兜底
//
// 用法：node account-auth.js [oauthUrl]
//   账密来源：环境变量 PORTAL_ACCOUNT / PORTAL_PASSWORD 优先，否则 config.json 的 dingtalk 字段。
// 输出最后一行 JSON：
//   {"ok":true,"authPath":"account","url":"http://oauthservice.net/..."}
//   {"ok":false,"reason":"account_rejected"|"captcha"|"no_tab"|"no_form"|"timeout"|"error","detail":"..."}
//
// 防御：
// - 成功必须看到 URL 跳到 AC 回调域（oauthservice.net），不把「页面无变化」当成功
// - 内部硬截止 110 秒（父进程最多等 135 秒）
// - 成功后导出 login-state.json + 写 crash 标记，让下次 headless 主路径能复用会话
// - 先输出 JSON 再关浏览器，避免残留 Edge 占住 profile

const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PROFILE = process.env.ACCOUNT_PROFILE || path.join(ROOT, 'profile-edge');
const STATE = path.join(ROOT, 'login-state.json');
const LOG = path.join(ROOT, 'account-auth.log');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/148.0.0.0';
const DEADLINE = Date.now() + 110000;
const OAUTH = process.argv[2] || '';

const ACCT = (() => {
  if (process.env.PORTAL_ACCOUNT && process.env.PORTAL_PASSWORD) {
    return { account: process.env.PORTAL_ACCOUNT, password: process.env.PORTAL_PASSWORD };
  }
  try {
    const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    if (c.dingtalk && c.dingtalk.account && c.dingtalk.password) return c.dingtalk;
  } catch {}
  return null;
})();

function say(m) {
  const l = '[' + new Date().toISOString() + '] [account] ' + m;
  console.log(l);
  try { fs.appendFileSync(LOG, l + '\n'); } catch {}
}
function out(obj) { console.log(JSON.stringify(obj)); }
function left() { return Math.max(0, DEADLINE - Date.now()); }

// 只按 hostname/pathname 判断成功（OAuth URL 的 redirect_uri query 里也有 oauthservice.net）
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

// 严格可见定位：中心点必须命中元素自身（钉钉把多套模板塞在同一 DOM）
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

function markCrashed() {
  try {
    const p = path.join(PROFILE, 'Default', 'Preferences');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    j.profile = j.profile || {};
    j.profile.exit_type = 'Crashed';
    j.profile.exited_cleanly = false;
    fs.writeFileSync(p, JSON.stringify(j));
  } catch {}
}

(async () => {
  let ctx = null;
  let finished = false;
  const finish = async (obj) => {
    if (finished) return;
    finished = true;
    if (obj.ok && ctx) {
      try {
        await Promise.race([
          ctx.storageState({ path: STATE }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('storageState timeout')), 5000)),
        ]);
        say('登录态已导出到 login-state.json');
      } catch {}
    }
    out(obj);
    try { if (ctx) await ctx.close(); } catch {}
    if (obj.ok) markCrashed();
    process.exit(obj.ok ? 0 : 1);
  };
  const hardTimer = setTimeout(() => finish({ ok: false, reason: 'timeout', detail: '内部 110s 硬截止' }), 110000);
  if (hardTimer.unref) hardTimer.unref();

  try {
    if (!OAUTH) return finish({ ok: false, reason: 'no_oauth_url' });
    if (!ACCT) return finish({ ok: false, reason: 'no_config', detail: 'config.json 未配置 dingtalk.account/password' });

    say('启动有头 Edge（账密兜底），profile: ' + PROFILE);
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

    const t = ctx.pages()[0] || (await ctx.newPage());
    let gotoOk = false;
    for (let i = 0; i < 2 && !gotoOk; i++) {
      try { await t.goto(OAUTH, { waitUntil: 'domcontentloaded', timeout: 30000 }); gotoOk = true; }
      catch (e) { say('goto 失败(' + (i + 1) + '/2): ' + String(e.message).split('\n')[0]); }
    }
    if (!gotoOk) return finish({ ok: false, reason: 'goto_failed', url: t.url() });
    await t.waitForTimeout(3000);

    if (isSuccessUrl(t.url())) return finish({ ok: true, authPath: 'account', url: t.url() });

    // 1. 切「账号登录」tab
    const tab = await hit(t, 'div,span,li,a', { text: '账号登录', maxW: 200 });
    if (!tab) return finish({ ok: false, reason: 'no_tab', detail: '授权页没有「账号登录」入口', url: t.url() });
    await t.mouse.click(tab.x, tab.y);
    say('已切到「账号登录」tab');
    await t.waitForTimeout(2500);

    // 2. 勾「自动登录」（不勾「开启免密登录」，会弹 Windows 安全中心）
    const auto = await hit(t, 'label,span,div', { textRe: '自动登录', maxW: 400 });
    if (auto) { await t.mouse.click(auto.x, auto.y); await t.waitForTimeout(500); }

    // 3. 手机号
    const phone = await hit(t, 'input', FIELD.tel);
    if (!phone) return finish({ ok: false, reason: 'no_form', detail: '未找到可见的手机号输入框', url: t.url() });
    await t.mouse.click(phone.x, phone.y);
    await t.waitForTimeout(400);
    await t.keyboard.press('Control+A');
    await t.keyboard.press('Delete');
    await t.keyboard.type(ACCT.account, { delay: 60 });
    await t.waitForTimeout(800);
    const phoneVal = await readValue(t, 'input', FIELD.tel);
    if (!phoneVal || phoneVal.replace(/\D/g, '').length < 6) {
      return finish({ ok: false, reason: 'input_failed', detail: '手机号未输入（长度 ' + String((phoneVal || '').length) + '）' });
    }
    say('手机号已输入（长度 ' + phoneVal.length + '）');

    // 4. 下一步
    const next = await hit(t, BTN, { text: '下一步', minW: 200, maxW: 520 });
    if (next) { await t.mouse.click(next.x, next.y); say('已点击「下一步」'); }
    else { await t.keyboard.press('Enter'); say('未定位到「下一步」，改用回车'); }
    await t.waitForTimeout(3500);

    if (await captchaPresent(t)) return finish({ ok: false, reason: 'captcha', detail: '提交手机号后触发滑块' });

    let pwd = await hit(t, 'input', FIELD.password);
    if (!pwd) {
      const next2 = await hit(t, BTN, { text: '下一步', minW: 200, maxW: 520 });
      if (next2) await t.mouse.click(next2.x, next2.y); else await t.keyboard.press('Enter');
      await t.waitForTimeout(3000);
      pwd = await hit(t, 'input', FIELD.password);
    }
    if (!pwd) return finish({ ok: false, reason: 'no_password_field', detail: '密码框未出现', url: t.url() });

    // 5. 密码
    await t.mouse.click(pwd.x, pwd.y);
    await t.waitForTimeout(300);
    await t.keyboard.press('Control+A');
    await t.keyboard.press('Delete');
    await t.keyboard.type(ACCT.password, { delay: 60 });
    await t.waitForTimeout(800);
    if (!(await readValue(t, 'input', FIELD.password))) {
      return finish({ ok: false, reason: 'input_failed', detail: '密码未输入' });
    }
    say('密码已输入');

    // 6. 登录
    const login = await hit(t, BTN, { text: '登录', minW: 150, maxW: 520 });
    if (login) { await t.mouse.click(login.x, login.y); say('已点击「登录」'); }
    else { await t.keyboard.press('Enter'); say('未定位到「登录」，改用回车'); }

    // 7. 校验结果（最多 30 秒）
    for (let i = 0; i < 15 && left() > 10000; i++) {
      await t.waitForTimeout(2000);
      if (isSuccessUrl(t.url())) return finish({ ok: true, authPath: 'account', url: t.url() });
      if (await captchaPresent(t)) return finish({ ok: false, reason: 'captcha', detail: '登录后触发安全验证', url: t.url() });
      if (!/login\.dingtalk\.com/i.test(t.url())) {
        // 跳到非钉钉域：交给父进程用联网复核最终判定
        return finish({ ok: true, authPath: 'account', url: t.url(), note: 'left_dingtalk' });
      }
      const err = await visibleError(t);
      if (err) return finish({ ok: false, reason: 'account_rejected', detail: err, url: t.url() });
      if (i === 4) say('登录结果校验中（页面尚未变化）...');
    }
    return finish({ ok: false, reason: 'no_change', detail: '提交登录后页面无变化', url: t.url() });
  } catch (e) {
    say('异常: ' + String(e.message || e).split('\n')[0]);
    return finish({ ok: false, reason: 'error', detail: String(e.message || e).slice(0, 180) });
  }
})();
