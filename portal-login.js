// 深信服 AC Portal 自动认证（钉钉免扫码版）
// 用法：
//   node portal-login.js          # 自动：先测网络，未联网才登录
//   node portal-login.js --force  # 不论是否联网，强制走一遍登录（调试用）
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const CFG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { return {}; }
})();
const PORTAL = process.env.PORTAL_URL || CFG.portalUrl ||
  'http://2.2.2.2/ac_portal/REPLACE_WITH_TEMPLATE_ID/pc.html?template=REPLACE_WITH_TEMPLATE_ID&tabs=dingtalk&vlanid=0';
const PROFILE = path.join(__dirname, 'profile');
const LOG = path.join(__dirname, 'portal-login.log');
const FORCE = process.argv.includes('--force');
const MARK = path.join(process.env.USERPROFILE || '.', 'Desktop', 'NEED_SCAN.txt');

function markNeedScan(msg) { try { fs.writeFileSync(MARK, `[${new Date().toISOString()}] ${msg}\r\n`); } catch {} }
function clearMark() { try { fs.unlinkSync(MARK); } catch {} }

function log(m) {
  const line = `[${new Date().toISOString()}] ${m}`;
  console.log(line);
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 2 * 1024 * 1024) fs.renameSync(LOG, LOG + '.old');
    fs.appendFileSync(LOG, line + '\n');
  } catch {}
}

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
    try {
      return await chromium.launchPersistentContext(PROFILE, { ...opts, channel });
    } catch (e) {
      lastErr = e;
      log('启动 ' + channel + ' 失败: ' + e.message);
    }
  }
  throw lastErr;
}

async function isOnline() {
  try {
    const r = await fetch('http://www.msftconnecttest.com/connecttest.txt', {
      redirect: 'manual',
      signal: AbortSignal.timeout(6000),
    });
    if (r.status !== 200) return false;
    const t = await r.text();
    return t.includes('Microsoft Connect Test');
  } catch {
    return false;
  }
}

// 让 Chrome 认为上次是异常退出，从而保留会话级 cookie（钉钉登录态）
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
process.on('exit', markCrashed);

const STATE = path.join(__dirname, 'login-state.json');
async function restoreState(ctx) {
  try {
    const s = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    if (Array.isArray(s.cookies) && s.cookies.length) await ctx.addCookies(s.cookies);
    if (Array.isArray(s.origins)) {
      for (const o of s.origins) {
        const items = Object.fromEntries((o.localStorage || []).map((x) => [x.name, x.value]));
        await ctx.addInitScript(({ origin, items }) => {
          try {
            if (location.origin === origin) {
              for (const k in items) localStorage.setItem(k, items[k]);
            }
          } catch {}
        }, { origin: o.origin, items });
      }
    }
    log('已恢复登录态：' + ((s.cookies || []).length) + ' cookies, ' + ((s.origins || []).length) + ' 个 origin');
  } catch {}
}

const LOCK = path.join(__dirname, 'portal-login.lock');
(function acquireLock() {
  try {
    if (fs.existsSync(LOCK)) {
      const pid = parseInt(fs.readFileSync(LOCK, 'utf8'), 10);
      if (pid) { try { process.kill(pid, 0); log('另一个实例正在运行(pid=' + pid + ')，跳过'); process.exit(0); } catch {} }
    }
    fs.writeFileSync(LOCK, String(process.pid));
    process.on('exit', () => {
      try { if (parseInt(fs.readFileSync(LOCK, 'utf8'), 10) === process.pid) fs.unlinkSync(LOCK); } catch {}
    });
  } catch {}
})();

// "立即登录"确认按钮是否可见（两种 UI 形态的最终动作）
async function confirmButtonVisible(t) {
  return t.evaluate(() =>
    [...document.querySelectorAll('.module-confirm-button')].some((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    })
  ).catch(() => false);
}

(async () => {
  if (!FORCE && (await isOnline())) {
    log('已联网，无需登录');
    clearMark();
    process.exit(0);
  }

  const ctx = await launchContext();
  await restoreState(ctx);

  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2000);

    if (!FORCE && /homepage|success/i.test(page.url())) {
      log('页面显示已登录: ' + page.url());
      await ctx.close();
      process.exit(0);
    }

    // 点钉钉图标（DOM 原生 click，规避兼容问题）
    const popP = ctx.waitForEvent('page', { timeout: 12000 }).catch(() => null);
    await page.evaluate(() => document.querySelector('div[mode-type="dingtalk"]')?.click());
    const t = (await popP) || page;
    await t.waitForLoadState('domcontentloaded').catch(() => {});
    await t.waitForTimeout(5000);
    log('钉钉页: ' + t.url());

    // 情况 A：授权页直接给出"立即登录"按钮，无需点头像
    let confirmReady = await confirmButtonVisible(t);
    if (confirmReady) log('页面直接提供"立即登录"按钮');

    // 情况 B：头像授权页 -> 点头像 -> 等确认按钮
    if (!confirmReady) {
      const hasAvatarHint = await t.evaluate(() => {
        const pages = [...document.querySelectorAll('.app-qr-login-page')];
        return pages.some((p) => {
          const r = p.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && /点击头像授权登录/.test(p.innerText || '');
        });
      });

      if (!hasAvatarHint) {
        log('既没有"立即登录"按钮也没有头像授权入口（需要扫码），按约定放弃本次。');
        await t.screenshot({ path: path.join(__dirname, 'need-scan.png') }).catch(() => {});
        markNeedScan('钉钉登录态已过期，需要到机器前运行 setup.bat 扫码一次');
        await ctx.close();
        process.exit(2);
      }

      // 点击头像：优先找背景图/图片容器（约 100~170px），找不到则坐标点击头像区
      let clicked = false;
      for (let i = 0; i < 10; i++) {
        const r = await t.evaluate(() => {
          const els = [...document.querySelectorAll('.app-qr-login-page div, .app-qr-login-page img')];
          const cand = els.find((el) => {
            const b = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            const bg = s.backgroundImage && s.backgroundImage !== 'none';
            return b.width >= 100 && b.width <= 170 && b.height >= 100 && b.height <= 170 && (bg || el.tagName === 'IMG');
          });
          if (cand) {
            const b = cand.getBoundingClientRect();
            cand.click();
            return { ok: true, tag: cand.tagName, cls: (cand.className || '').slice(0, 40), w: Math.round(b.width), x: Math.round(b.x), y: Math.round(b.y) };
          }
          return { ok: false };
        });
        if (r.ok) { clicked = true; log('点击头像(元素): ' + JSON.stringify(r)); break; }
        await t.waitForTimeout(1000);
      }
      if (!clicked) {
        log('元素未命中，改用坐标点击头像区域 (730,505)');
        await t.mouse.click(730, 505);
        clicked = true;
      }
    }

    // 等确认按钮出现（情况 A 立即就有；情况 B 点头像后出现）
    let found = confirmReady;
    for (let i = 0; i < 24 && !found; i++) {
      await t.waitForTimeout(500);
      found = await confirmButtonVisible(t);
    }
    log('确认按钮出现: ' + found);
    if (!found) {
      await t.screenshot({ path: path.join(__dirname, 'no-confirm.png') }).catch(() => {});
      await ctx.close();
      process.exit(5);
    }

    // 点"立即登录"
    await t.evaluate(() => {
      const btn = [...document.querySelectorAll('.module-confirm-button')].find((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      btn && btn.click();
    });
    log('已点击"立即登录"');

    // 验证
    let ok = false;
    for (let i = 0; i < 20; i++) {
      await t.waitForTimeout(1500);
      if (await isOnline()) { ok = true; break; }
      if (/homepage|success/i.test(t.url())) { ok = true; break; }
    }
    log(ok ? '认证成功' : '认证未确认成功');
    if (ok) clearMark();
    await ctx.close();
    process.exit(ok ? 0 : 3);
  } catch (e) {
    log('异常: ' + e.message);
    await ctx.close().catch(() => {});
    process.exit(1);
  }
})();
