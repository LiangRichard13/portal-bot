'use strict';

// B1 实验（v3）：Playwright Chromium 1254 有头 + 失效 profile（头像形态）
// 点头像 → 轮询钉钉 WebDialogView 窗口 → 调用 click-dingtalk-dialog.ps1 点击蓝色「登录」→ 验证网页是否跳转。

const { chromium } = require('playwright-core');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

function findChromium(){const base=require('path').join(process.env.LOCALAPPDATA||'','ms-playwright');try{for(const d of require('fs').readdirSync(base)){if(!/^chromium-d+$/.test(d))continue;const exe=require('path').join(base,d,'chrome-win64','chrome.exe');if(require('fs').existsSync(exe))return exe;}}catch{}return null;}
const EXE = findChromium();
const PS1 = path.join(__dirname, '..', 'click-dingtalk-dialog.ps1');
const OAUTH = 'https://login.dingtalk.com/oauth2/challenge.htm?response_type=code&client_id=ding6tfisatpbipbf41e&redirect_uri=http://oauthservice.net/ac_portal/oauth_callback.html&state=dingtalk-6af26066d20d97c51551c6c2ba714ca0&scope=openid&prompt=consent';

const logLines = [];
function say(m) { const l = '[' + new Date().toISOString() + '] ' + m; console.log(l); logLines.push(l); }
function save() { try { fs.writeFileSync(path.join(__dirname, 'b1-result.log'), logLines.join('\r\n'), 'utf8'); } catch {} }

async function form(t) {
  return t.evaluate(() => {
    const hit = (el) => {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') return false;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      return !!top && (top === el || el.contains(top) || top.contains(el));
    };
    const cur = document.querySelector('.app-page-curr');
    const curText = ((cur ? cur.innerText : '') || '').replace(/\n+/g, ' / ').slice(0, 100);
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
    return { url: location.href, curText, confirm, avatar };
  }).catch((e) => ({ err: String(e) }));
}

function dialogCount() {
  const ps = 'powershell -NoProfile -Command "Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes; $r=[System.Windows.Automation.AutomationElement]::RootElement; $c=$r.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition); @($c | Where-Object { $_.Current.ClassName -eq \'WebDialogView\' }).Count"';
  try { return parseInt(execSync(ps, { encoding: 'utf8', timeout: 20000 }).trim(), 10) || 0; } catch { return -1; }
}

function clickDialog() {
  const ps = 'powershell -NoProfile -ExecutionPolicy Bypass -File "' + PS1 + '"';
  try { return execSync(ps, { encoding: 'utf8', timeout: 45000 }).trim(); } catch (e) { return 'ERR ' + String(e.message).split('\n')[0]; }
}

(async () => {
  const ctx = await chromium.launchPersistentContext(path.join(__dirname, '..', 'profile-exp-chrome'), {
    ...(EXE ? { executablePath: EXE } : { channel: 'msedge' }),
    headless: false,
    viewport: { width: 1100, height: 800 },
    args: ['--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--disable-session-crashed-bubble'],
  });
  say('有头 Chromium 启动');
  const t = ctx.pages()[0] || (await ctx.newPage());
  await t.goto(OAUTH, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => say('goto: ' + e.message));
  await t.waitForTimeout(7000);

  let f = await form(t);
  say('打开: ' + JSON.stringify(f));
  if (!f.avatar) { say('没有头像，实验终止'); save(); await ctx.close(); process.exit(1); }

  await t.mouse.click(f.avatar.x, f.avatar.y);
  say('已点头像，开始轮询客户端窗口...');

  let clicked = false;
  for (let i = 0; i < 15; i++) {
    await t.waitForTimeout(2000);
    const n = dialogCount();
    const s = await form(t);
    say('t+' + ((i + 1) * 2) + 's dialog=' + n + ' page=' + JSON.stringify({ curText: s.curText, confirm: s.confirm, url: s.url !== OAUTH ? s.url : '(same)' }));
    if (!/login\.dingtalk\.com/i.test(s.url)) { say('*** 网页已跳转: ' + s.url); break; }
    if (s.confirm) {
      await t.mouse.click(s.confirm.x, s.confirm.y);
      say('页面出现「立即登录」，已点击');
      await t.waitForTimeout(8000);
      say('点击后: ' + JSON.stringify(await form(t)));
      break;
    }
    if (n > 0 && !clicked) {
      clicked = true;
      say('检测到客户端窗口，调用点击组件: ' + clickDialog());
      await t.waitForTimeout(10000);
      const s2 = await form(t);
      say('点击窗口后页面: ' + JSON.stringify(s2));
      if (!/login\.dingtalk\.com/i.test(s2.url)) { say('*** 网页已跳转: ' + s2.url); break; }
    }
  }

  try { await t.screenshot({ path: path.join(__dirname, 'b1-v3-final.png') }); } catch {}
  save();
  say('实验结束，结果写入 exp/b1-result.log');
  await ctx.close().catch(() => {});
  process.exit(0);
})().catch((e) => { say('FATAL ' + (e && e.message)); save(); process.exit(1); });
