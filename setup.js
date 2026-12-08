'use strict';

// 初始化钉钉登录态（打开有头 Edge 窗口，扫码一次即可）。
//
// 为什么必须有头：实测 headless 浏览器在钉钉授权页只能拿到扫码页，
// 拿不到「立即登录」快速授权按钮；有头浏览器扫码确认后能直接完成授权。
//
// 为什么关闭后还能用：扫码登录的关键 cookie（account/deviceid/stayLogin 等）是
// session 级、浏览器关闭即丢。初始化结束前给 profile 打上"上次异常退出"标记，
// 让 Edge 下次启动保留这些 cookie，headless 运行时才会有「立即登录」按钮。

const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const PROFILE = path.join(__dirname, 'profile-edge');
const STATE = path.join(__dirname, 'login-state.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0';
const OAUTH_URL = 'https://login.dingtalk.com/oauth2/challenge.htm?response_type=code&client_id=ding6tfisatpbipbf41e&redirect_uri=http://oauthservice.net/ac_portal/oauth_callback.html&state=dingtalk-6af26066d20d97c51551c6c2ba714ca0&scope=openid&prompt=consent';
const LOCK = path.join(__dirname, 'portal-login.lock');

function say(m) { console.log('[' + new Date().toISOString() + '] ' + m); }
if (fs.existsSync(LOCK)) {
  const raw = fs.readFileSync(LOCK, 'utf8').trim();
  const pid = parseInt(raw.split(':')[0], 10);
  if (pid) { try { process.kill(pid, 0); say('另一个登录实例正在运行(pid=' + pid + ')，请稍后再试'); process.exit(1); } catch {} }
}
fs.writeFileSync(LOCK, process.pid + ':' + Date.now());
process.on('exit', () => {
  try {
    const cur = fs.readFileSync(LOCK, 'utf8').trim();
    if (parseInt(cur.split(':')[0], 10) === process.pid) fs.unlinkSync(LOCK);
  } catch {}
});

async function pageState(t) {
  return t.evaluate(() => {
    const strictVisible = (el) => {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') return false;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      return !!top && (top === el || el.contains(top) || top.contains(el));
    };
    const cur = document.querySelector('.app-page-curr');
    let confirm = null;
    for (const el of document.querySelectorAll('.module-confirm-button')) {
      if (!strictVisible(el)) continue;
      const r = el.getBoundingClientRect();
      confirm = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      break;
    }
    return {
      url: location.href,
      curText: ((cur ? cur.innerText : document.body.innerText) || '').replace(/\n+/g, ' / ').slice(0, 140),
      confirm,
    };
  }).catch((e) => ({ err: String(e) }));
}

function markCrashed() {
  try {
    const p = path.join(PROFILE, 'Default', 'Preferences');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    j.profile = j.profile || {};
    j.profile.exit_type = 'Crashed';
    j.profile.exited_cleanly = false;
    fs.writeFileSync(p, JSON.stringify(j));
    say('已写入 crash 标记（保留 session cookie，供自动任务使用）');
  } catch (e) { say('crash 标记写入失败: ' + e.message); }
}

(async () => {
  say('打开有头 Edge 窗口（会短暂显示，请勿关闭）...');
  const ctx = await chromium.launchPersistentContext(PROFILE, {
    channel: 'msedge',
    headless: false,
    viewport: { width: 1100, height: 800 },
    args: ['--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--disable-session-crashed-bubble', '--user-agent=' + UA],
  });
  const t = ctx.pages()[0] || (await ctx.newPage());
  await t.goto(OAUTH_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => say('打开失败: ' + e.message));
  await t.waitForTimeout(5000);

  let st = await pageState(t);
  say('当前页面: ' + JSON.stringify(st));

  let ok = false;
  if (st.confirm) {
    say('已有有效登录态（页面直接提供「立即登录」），无需扫码');
    await t.mouse.click(st.confirm.x, st.confirm.y);
    await t.waitForTimeout(8000);
    ok = true;
  } else {
    say('');
    say('>>> 需要扫码一次：请用手机钉钉扫窗口里的二维码，并在手机上点「确认登录」 <<<');
    say('>>> 确认后页面会自动跳转，无需其他操作 <<<');
    say('>>> 二维码约 1 分钟有效，过期后脚本会自动刷新，扫窗口里最新的即可 <<<');
    say('>>> 若桌面弹出「扫码授权登入」窗口（钉钉客户端在线时会出现），点其中的「登录」 <<<');
    for (let i = 0; i < 100 && !ok; i++) {
      await t.waitForTimeout(4000);
      st = await pageState(t);
      if (i % 5 === 0) say('等待中: ' + JSON.stringify(st));
      if (!/login\.dingtalk\.com/i.test(st.url)) { say('扫码成功，已跳转: ' + st.url); ok = true; break; }
      if (st.confirm) {
        say('出现「立即登录」，点击');
        await t.mouse.click(st.confirm.x, st.confirm.y);
        await t.waitForTimeout(8000);
        const st2 = await pageState(t);
        if (!/login\.dingtalk\.com/i.test(st2.url)) { ok = true; break; }
      }
      // 钉钉二维码约 60 秒过期：检测到可见的失效提示就自动刷新页面，避免用户扫到过期码后反复重试
      if (i > 0 && i % 15 === 0) {
        const expired = await t.evaluate(() => {
          const strict = (el) => {
            const r = el.getBoundingClientRect();
            if (!(r.width > 0 && r.height > 0)) return false;
            const s = getComputedStyle(el);
            if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') return false;
            const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
            const top = document.elementFromPoint(cx, cy);
            return !!top && (top === el || el.contains(top) || top.contains(el));
          };
          return [...document.querySelectorAll('div,span,p')]
            .some((e) => e.children.length === 0 && strict(e) &&
              /二维码已失效|二维码已过期|点击刷新|刷新二维码/.test((e.textContent || '').trim()));
        }).catch(() => false);
        if (expired) {
          say('二维码已过期，自动刷新（窗口里会显示新二维码）');
          await t.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
          await t.waitForTimeout(4000);
        }
      }
    }
  }

  if (ok) {
    await t.waitForTimeout(3000);
    const ck = await ctx.cookies().catch(() => []);
    say('cookies=' + ck.length + ' -> ' + JSON.stringify(ck.map((c) => c.name)));
    await ctx.storageState({ path: STATE }).catch(() => {});
    say('登录态已导出到 login-state.json');
  } else {
    say('未完成扫码（超时或窗口被关闭）');
  }
  await ctx.close().catch(() => {});
  if (ok) markCrashed();
  say(ok ? '初始化完成。可以运行 node portal-login.js --force 验证。' : '初始化未完成，请重新运行 node setup.js');
  process.exit(0);
})().catch((e) => { say('异常: ' + e.message); process.exit(1); });
