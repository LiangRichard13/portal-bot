// 一次性初始化：让专用浏览器 profile 获得钉钉登录态（新机器首次使用跑一次）
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const CFG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { return {}; }
})();
const PORTAL = process.env.PORTAL_URL || CFG.portalUrl ||
  'http://2.2.2.2/ac_portal/REPLACE_WITH_TEMPLATE_ID/pc.html?template=REPLACE_WITH_TEMPLATE_ID&tabs=dingtalk&vlanid=0';
const PROFILE = path.join(__dirname, 'profile');

async function launchContext() {
  const opts = {
    headless: true,
    viewport: { width: 1280, height: 900 },
    args: ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled', '--no-proxy-server', '--disable-session-crashed-bubble'],
  };
  const channels = process.env.BROWSER_CHANNEL
    ? [process.env.BROWSER_CHANNEL]
    : (CFG.browserChannel ? [CFG.browserChannel] : ['chrome', 'msedge']);
  let lastErr;
  for (const channel of channels) {
    try { return await chromium.launchPersistentContext(PROFILE, { ...opts, channel }); }
    catch (e) { lastErr = e; console.log('启动 ' + channel + ' 失败: ' + e.message); }
  }
  throw lastErr;
}

async function avatarVisible(t) {
  return t.evaluate(() =>
    [...document.querySelectorAll('.base-comp-avatar-pic')].some((el) => {
      const b = el.getBoundingClientRect();
      return b.width > 0 && b.height > 0;
    })
  ).catch(() => false);
}

const LOCK = path.join(__dirname, 'portal-login.lock');
(function acquireLock() {
  try {
    if (fs.existsSync(LOCK)) {
      const pid = parseInt(fs.readFileSync(LOCK, 'utf8'), 10);
      if (pid) { try { process.kill(pid, 0); console.log('另一个登录实例正在运行(pid=' + pid + ')，请稍后再试'); process.exit(1); } catch {} }
    }
    fs.writeFileSync(LOCK, String(process.pid));
    process.on('exit', () => {
      try { if (parseInt(fs.readFileSync(LOCK, 'utf8'), 10) === process.pid) fs.unlinkSync(LOCK); } catch {}
    });
  } catch {}
})();

(async () => {
  const ctx = await launchContext();
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2000);

    const popP = ctx.waitForEvent('page', { timeout: 12000 }).catch(() => null);
    await page.evaluate(() => document.querySelector('div[mode-type="dingtalk"]')?.click());
    const t = (await popP) || page;
    await t.waitForLoadState('domcontentloaded').catch(() => {});
    await t.waitForTimeout(6000);

    let has = await avatarVisible(t);

    if (!has) {
      console.log('');
      console.log('未检测到已登录的钉钉头像，需要扫码一次。');
      console.log('>>> 手机扫码后，请务必在手机上点“确认登录” <<<');
      for (let round = 0; round < 6 && !has; round++) {
        if (round > 0) {
          await t.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
          await t.waitForTimeout(4000);
        }
        const shot = path.join(__dirname, 'login-qrcode-' + (round + 1) + '.png');
        const desktop = path.join(process.env.USERPROFILE || '.', 'Desktop', 'portal-login-qrcode-' + (round + 1) + '.png');
        await t.screenshot({ path: shot }).catch(() => {});
        try { fs.copyFileSync(shot, desktop); } catch {}
        try { require('child_process').exec('start "" "' + desktop + '"'); } catch {}
        console.log('第 ' + (round + 1) + '/6 轮二维码已打开: ' + desktop + '（45 秒内扫码并在手机确认）');
        for (let i = 0; i < 22; i++) {
          await t.waitForTimeout(2000);
          if (await avatarVisible(t)) { has = true; break; }
          if (/homepage|success/i.test(t.url())) { has = true; break; }
        }
      }
      console.log('扫码后头像状态: ' + has);
    } else {
      console.log('已检测到钉钉登录态（头像可见），无需扫码。');
    }

    if (has) {
      await t.waitForTimeout(2000);
      // 情况 A：页面已直接给出"立即登录"按钮就跳过点头像
      const confirmAlready = await t.evaluate(() =>
        [...document.querySelectorAll('.module-confirm-button')].some((el) => {
          const b = el.getBoundingClientRect();
          return b.width > 0 && b.height > 0;
        })
      ).catch(() => false);
      // 情况 B：点头像（无论当前是否联网，都要把授权流程走完）
      if (!confirmAlready) {
      await t.evaluate(() => {
        const els = [...document.querySelectorAll('.app-qr-login-page div, .app-qr-login-page img')];
        const cand = els.find((el) => {
          const b = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          const bg = s.backgroundImage && s.backgroundImage !== 'none';
          return b.width >= 100 && b.width <= 170 && b.height >= 100 && b.height <= 170 && (bg || el.tagName === 'IMG');
        });
        cand && cand.click();
      });
      }
      let found = false;
      for (let i = 0; i < 30; i++) {
        await t.waitForTimeout(500);
        found = await t.evaluate(() =>
          [...document.querySelectorAll('.module-confirm-button')].some((el) => {
            const b = el.getBoundingClientRect();
            return b.width > 0 && b.height > 0;
          })
        );
        if (found) break;
      }
      if (found) {
        await t.evaluate(() => {
          const b = [...document.querySelectorAll('.module-confirm-button')].find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          b && b.click();
        });
        console.log('已点击"立即登录"');
      } else {
        console.log('未出现"立即登录"按钮（可能已在手机上完成授权）');
      }
      // 给钉钉/浏览器足够时间写入登录态
      await t.waitForTimeout(10000);
      await ctx.storageState({ path: path.join(__dirname, 'login-state.json') }).catch(() => {});
      console.log('登录态已导出到 login-state.json');
      // 清理扫码过程截图（含用户头像，注意隐私）
      try {
        for (const f of fs.readdirSync(__dirname)) {
          if (/^login-qrcode.*\.png$/.test(f)) fs.unlinkSync(path.join(__dirname, f));
        }
      } catch {}
      try {
        const desktop = path.join(process.env.USERPROFILE || '.', 'Desktop');
        for (const f of fs.readdirSync(desktop)) {
          if (/^portal-login-qrcode.*\.png$/.test(f)) fs.unlinkSync(path.join(desktop, f));
        }
      } catch {}
    }
    console.log('初始化结束，登录态已保存到 profile 目录。');
  } catch (e) {
    console.log('初始化异常: ' + e.message);
  } finally {
    await ctx.close();
  }
})();
