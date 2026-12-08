// 深信服 AC Portal 自动认证（钉钉免扫码 + 头像客户端兜底版）
// 用法：
//   node portal-login.js          # 自动：先测网络，未联网才登录
//   node portal-login.js --force  # 不论是否联网，强制走一遍登录（调试用）
// 每次运行结果都会追加到 events.log（JSONL），供 node diagnose.js 汇总排查。
const { chromium } = require('playwright-core');
const { accountPasswordLogin } = require('./dingtalk-login');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const CFG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { return {}; }
})();
const PORTAL = process.env.PORTAL_URL || CFG.portalUrl ||
  'http://2.2.2.2/ac_portal/REPLACE_WITH_TEMPLATE_ID/pc.html?template=REPLACE_WITH_TEMPLATE_ID&tabs=dingtalk&vlanid=0';
const PROFILE = path.join(__dirname, 'profile-edge');
const LOG = path.join(__dirname, 'portal-login.log');
const EVENTS = path.join(__dirname, 'events.log');
const STATE = path.join(__dirname, 'login-state.json');
const FORCE = process.argv.includes('--force');
// 测试钩子：PORTAL_TEST_ACCOUNT=1 时跳过 SSO/登录态，强制验证账密登录路径
const TEST_ACCOUNT = process.env.PORTAL_TEST_ACCOUNT === '1';
const FAIL_MARK = path.join(process.env.USERPROFILE || '.', 'Desktop', 'PORTAL_BOT_FAIL.txt');
const ACCT = (CFG.dingtalk && CFG.dingtalk.account && CFG.dingtalk.password) ? CFG.dingtalk : null;

const DEBUG_SHOTS = ['need-scan.png', 'no-confirm.png', 'captcha.png', 'acct-login-fail.png'];

function clearFailMark() { try { fs.unlinkSync(FAIL_MARK); } catch {} }
// 在桌面生成失败归因文件 PORTAL_BOT_FAIL.txt：写明类别、具体原因、恢复建议
function markFail(category, reason, advice) {
  try {
    const content = [
      '===== portal-bot 自动登录失败 =====',
      '时间: ' + new Date().toISOString(),
      '失败类别: ' + category,
      '具体原因: ' + reason,
      '',
      '处理建议: ' + advice,
      '',
      '更多信息:',
      '  运行日志: portal-bot/portal-login.log',
      '  诊断报告: 在 portal-bot 目录运行 node diagnose.js（生成 diagnosis-report.txt）',
      '',
      '恢复后本文件可手动删除；下次认证成功也会自动清除。',
    ].join('\r\n');
    fs.writeFileSync(FAIL_MARK, content, 'utf8');
  } catch {}
}

function log(m) {
  const line = `[${new Date().toISOString()}] ${m}`;
  console.log(line);
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 2 * 1024 * 1024) fs.renameSync(LOG, LOG + '.old');
    fs.appendFileSync(LOG, line + '\n');
  } catch {}
}

function cleanupDebugShots() {
  for (const n of DEBUG_SHOTS) {
    try { const p = path.join(__dirname, n); if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
  }
  // unconfirmed-*.png 可能含头像/手机号/二维码，认证成功后同样要清理
  try {
    for (const f of fs.readdirSync(__dirname)) {
      if (/^unconfirmed-.*\.png$/.test(f)) fs.unlinkSync(path.join(__dirname, f));
    }
  } catch {}
}

// —— 结构化事件记录：供 diagnose.js 汇总 ——
let EVENT = null;
function done(code, event) {
  try {
    EVENT = Object.assign({ ts: new Date().toISOString(), mode: FORCE ? 'force' : 'auto' }, event);
  } catch {}
  process.exit(code);
}
process.on('exit', () => {
  if (!EVENT) return;
  try {
    fs.appendFileSync(EVENTS, JSON.stringify(EVENT) + '\n');
    if (fs.statSync(EVENTS).size > 2 * 1024 * 1024) fs.renameSync(EVENTS, EVENTS + '.old');
  } catch {}
});

// 有头兜底：spawnSync 捕获子进程 stdout/stderr（stderr 写日志），超时杀整棵进程树后清理残留浏览器。
function runAvatarClient(oauthUrl) {
  const { spawnSync } = require('child_process');
  const args = [path.join(__dirname, 'avatar-client-auth.js')];
  if (oauthUrl) args.push(oauthUrl);
  let r;
  try {
    r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 135000 });
  } catch (e) {
    return { ok: false, reason: 'exec_error', detail: String(e.message || e).slice(0, 150) };
  }
  if (r.stderr) {
    const tail = String(r.stderr).trim().split('\n').slice(-10).join(' | ');
    log('[avatar] ' + tail);
  }
  if (r.error) {
    killStrayBrowsers();
    return { ok: false, reason: r.error.code === 'ETIMEDOUT' ? 'timeout' : 'exec_error', detail: String(r.error.message || r.error).slice(0, 150) };
  }
  const lines = String(r.stdout || '').trim().split('\n').filter(Boolean);
  if (lines.length) {
    try { return JSON.parse(lines[lines.length - 1]); } catch {}
  }
  killStrayBrowsers();
  return { ok: false, reason: 'no_output' };
}

// 杀掉使用本项目 profile-edge 的残留浏览器（只匹配命令行，不碰用户日常浏览器）
function killStrayBrowsers() {
  try {
    const ps = 'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like \'*profile-edge*\' -and ($_.Name -eq \'msedge.exe\' -or $_.Name -eq \'chrome.exe\') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"';
    execSync(ps, { timeout: 30000, windowsHide: true });
    log('已清理 profile-edge 残留浏览器进程');
  } catch {}
}

async function launchContext() {
  // 关键反检测：UA 不能带 HeadlessChrome 标识；排除 --enable-automation 让 navigator.webdriver=false
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
  const opts = {
    headless: true,
    viewport: { width: 1280, height: 900 },
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled', '--no-proxy-server', '--disable-session-crashed-bubble', '--user-agent=' + UA],
  };
  // 新版固定 msedge：profile-edge 是 Edge 的 profile，用其它浏览器读会拿不到登录态。
  // 旧配置（browserChannel: "chrome"）直接忽略并告警，避免升级后静默失败。
  const cfgChannel = process.env.BROWSER_CHANNEL || CFG.browserChannel;
  if (cfgChannel && cfgChannel !== 'msedge') {
    log('忽略 browserChannel=' + cfgChannel + '：新版固定使用 msedge + profile-edge（从旧版升级后需要重新运行 node setup.js 扫码）');
  }
  const channels = ['msedge'];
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

// 多次探测联网，给 AC 回调留出时间（有头兜底成功的最终判据）
async function verifyOnline(tries = 6, intervalMs = 3000) {
  for (let i = 0; i < tries; i++) {
    if (await isOnline()) return true;
    if (i < tries - 1) await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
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
      const raw = fs.readFileSync(LOCK, 'utf8').trim();
      const parts = raw.split(':');
      const pid = parseInt(parts[0], 10);
      const ts = parseInt(parts[1], 10) || 0;
      const ageMin = ts ? (Date.now() - ts) / 60000 : 999;
      let alive = false;
      if (pid) {
        try { process.kill(pid, 0); alive = true; }
        catch (e) {
          // Windows 上 EPERM 表示进程存在但无权探测（例如提权实例）——按存活处理，避免双开
          if (e && (e.code === 'EPERM' || e.code === 'EACCES')) alive = true;
        }
      }
      if (alive && ageMin < 20) {
        log('另一个实例正在运行(pid=' + pid + '，' + Math.round(ageMin) + ' 分钟)，跳过');
        done(0, { result: 'lock_skip', reason: '另一个实例正在运行(pid=' + pid + ')' });
      }
      if (alive && ageMin >= 20) log('锁已存在 ' + Math.round(ageMin) + ' 分钟（超过 20 分钟视为过期），继续');
      else if (!alive) log('清理残留锁（pid ' + pid + ' 已不存在）');
    }
    fs.writeFileSync(LOCK, process.pid + ':' + Date.now());
    process.on('exit', () => {
      try {
        const cur = fs.readFileSync(LOCK, 'utf8').trim();
        if (parseInt(cur.split(':')[0], 10) === process.pid) fs.unlinkSync(LOCK);
      } catch {}
    });
  } catch (e) {
    // 锁 I/O 失败必须明确退出，不能在无锁状态下继续跑
    log('实例锁异常: ' + (e && e.message));
    markFail('实例锁异常', String((e && e.message) || e).slice(0, 120), '检查项目目录是否可写、是否有残留 portal-login.lock');
    done(1, { result: 'error', reason: '实例锁异常' });
  }
})();

// —— 页面元素 helpers ——

// 钉钉页把多个模板放在同一 DOM 里，隐藏元素也有尺寸——只按 rect 判断会把隐藏的
// 「立即登录」按钮和隐藏输入框当成可见元素（实测点到的位置被“免密登录”提示文字盖住）。
// 一律用 elementFromPoint 验证元素中心点真的能点到。
async function confirmButtonVisible(t) {
  return t.evaluate(() => {
    for (const el of document.querySelectorAll('.module-confirm-button')) {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') continue;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) continue;
      const top = document.elementFromPoint(cx, cy);
      if (top && (top === el || el.contains(top) || top.contains(el))) return true;
    }
    return false;
  }).catch(() => false);
}

async function avatarHintVisible(t) {
  return t.evaluate(() => {
    for (const p of document.querySelectorAll('.app-qr-login-page')) {
      const r = p.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      const s = getComputedStyle(p);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') continue;
      if (!/点击头像授权登录/.test(p.innerText || '')) continue;
      return true;
    }
    return false;
  }).catch(() => false);
}

async function clickAvatar(t) {
  for (let i = 0; i < 10; i++) {
    const pos = await t.evaluate(() => {
      for (const p of document.querySelectorAll('.app-qr-login-page')) {
        const pr = p.getBoundingClientRect();
        const ps = getComputedStyle(p);
        if (!(pr.width > 0 && pr.height > 0)) continue;
        if (ps.visibility === 'hidden' || ps.display === 'none' || ps.opacity === '0') continue;
        if (!/点击头像授权登录/.test(p.innerText || '')) continue;
        const cand = [...p.querySelectorAll('div,img')].find((el) => {
          const b = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          const bg = s.backgroundImage && s.backgroundImage !== 'none';
          return b.width >= 100 && b.width <= 170 && b.height >= 100 && b.height <= 170 &&
            (bg || el.tagName === 'IMG') && s.visibility !== 'hidden' && s.opacity !== '0';
        });
        if (!cand) continue;
        const b = cand.getBoundingClientRect();
        const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
        if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) continue;
        // 头像可能被同页面的透明层覆盖；只要点击点在同一个可见页面内就算命
        const top = document.elementFromPoint(cx, cy);
        const clickable = top && (cand === top || cand.contains(top) || top.contains(cand) ||
          (top.closest && top.closest('.app-qr-login-page') === p));
        if (!clickable) continue;
        return { x: cx, y: cy };
      }
      return null;
    }).catch(() => null);
    if (pos) {
      await t.mouse.click(pos.x, pos.y); // 真实可信点击（isTrusted=true）
      log('点击头像(坐标): ' + JSON.stringify(pos));
      return true;
    }
    await t.waitForTimeout(1000);
  }
  log('未找到可见的头像元素');
  return false;
}

async function clickConfirmButton(t) {
  const pos = await t.evaluate(() => {
    for (const el of document.querySelectorAll('.module-confirm-button')) {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') continue;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) continue;
      const top = document.elementFromPoint(cx, cy);
      if (!top || !(top === el || el.contains(top) || top.contains(el))) continue;
      return { x: cx, y: cy };
    }
    return null;
  }).catch(() => null);
  if (!pos) { log('未找到可见的"立即登录"按钮'); return false; }
  await t.mouse.click(pos.x, pos.y); // 真实可信点击（isTrusted=true）
  log('已点击"立即登录"（坐标 ' + Math.round(pos.x) + ',' + Math.round(pos.y) + '）');
  return true;
}

// 打开钉钉授权页（带 popup 重试：0 点断网时 get_auth_url 可能慢/失败，导致点击后停留在 portal 页）
async function openDingTalkPage(ctx, page) {
  for (let i = 0; i < 3; i++) {
    const popP = ctx.waitForEvent('page', { timeout: 15000 }).catch(() => null);
    await page.evaluate(() => document.querySelector('div[mode-type="dingtalk"]')?.click());
    const pop = await popP;
    if (pop) {
      await pop.waitForLoadState('domcontentloaded').catch(() => {});
      await pop.waitForTimeout(5000);
      const url = pop.url();
      // 必须是钉钉授权页域名（portal 子页 URL 含 tabs=dingtalk，不能用关键词误判）
      if (/login\.dingtalk\.com/i.test(url)) return { t: pop, url };
      log('popup 不是钉钉授权页（第 ' + (i + 1) + ' 次）: ' + url.slice(0, 60) + '，重试...');
      await pop.close().catch(() => {});
    } else {
      await page.waitForTimeout(3000);
      if (/login\.dingtalk\.com/i.test(page.url())) return { t: page, url: page.url() };
      log('未捕获 popup 且主页面未跳转（第 ' + (i + 1) + ' 次），重试点击钉钉图标...');
    }
    await page.waitForTimeout(2000);
  }
  return { t: page, url: page.url() };
}

// —— 主流程 ——

(async () => {
  // 总超时看门狗：page.evaluate 在 Playwright 中没有超时，页面/浏览器卡死会一直挂住，
  // 而 portal-login.lock 会让之后每一轮都误以为"另一个实例在运行"而跳过。
  const WATCHDOG_MS = 12 * 60 * 1000;
  const watchdog = setTimeout(() => {
    log('执行超过 ' + WATCHDOG_MS / 60000 + ' 分钟，强制退出');
    try {
      markFail('执行超时', '单次运行超过 ' + WATCHDOG_MS / 60000 + ' 分钟，疑似页面或浏览器卡死',
        '查看 portal-login.log 最后一行定位卡住的步骤；稍后自动重试');
    } catch {}
    done(9, { result: 'timeout', reason: '单次运行超时' });
  }, WATCHDOG_MS);
  if (watchdog.unref) watchdog.unref();

  if (!FORCE && (await isOnline())) {
    log('已联网，无需登录');
    clearFailMark();
    done(0, { result: 'online_skip', reason: '已联网' });
  }

  const ctx = await launchContext();
  // 隐藏 navigator.webdriver 自动化标志（钉钉风控会检测）
  await ctx.addInitScript(() => {
    try {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    } catch {}
  }).catch(() => {});
  await restoreState(ctx);

  try {
    const page = ctx.pages()[0] || (await ctx.newPage());

    // 先用 Node 直连探测 Portal 可达性（Node fetch 不走系统代理）。
    // 若不可达：多半是代理软件开着 TUN/全局模式把 2.2.2.2 也劫持了——快速归因，不白等超时。
    const reachable = await fetch(PORTAL, { signal: AbortSignal.timeout(10000) })
      .then(() => true).catch(() => false);
    if (!reachable) {
      log('Portal 不可达: ' + PORTAL);
      markFail('Portal 不可达（代理/TUN 劫持或网络异常）',
        '无法连接 Portal 地址 ' + PORTAL,
        '常见原因：代理软件开启 TUN/全局模式把 2.2.2.2 也代理了出去。处理：关闭 TUN 模式，或在代理软件规则最前面加直连条目（IP-CIDR,2.2.2.2/32,DIRECT 和 IP-CIDR,192.168.0.0/16,DIRECT，见 README）');
      done(6, { result: 'portal_unreachable', reason: 'Portal 不可达（代理/TUN 劫持或网络异常）' });
    }

    await page.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2000);

    if (!FORCE && /homepage|success\.html/i.test(page.url())) {
      log('页面显示已登录: ' + page.url());
      await ctx.close().catch(() => {});
      done(0, { result: 'page_logged_in', reason: 'portal 页面显示已登录' });
    }

    const opened = await openDingTalkPage(ctx, page);
    let t = opened.t;
    log('钉钉页: ' + opened.url);
    // 3 次点击后仍可能返回 Portal 页 / chrome-error:// / about:blank，
    // 之后在上面找「账号登录」必然失败，会误归因为账密问题。
    if (!/login\.dingtalk\.com/i.test(opened.url)) {
      log('未打开钉钉授权页（Portal 加载异常或 get_auth_url 无响应），本轮放弃');
      markFail('Portal 授权入口异常', '点击钉钉图标 3 次仍未打开授权页：' + String(opened.url).slice(0, 100),
        '检查 Portal 是否可达；若反复出现，手动打开任意网页确认 Portal 形态，或稍后重试');
      done(5, { result: 'portal_fail', reason: '未打开钉钉授权页' });
    }

    // 最多两轮：第一轮尝试现有登录态；若不可用且配置了账密，账密登录后再试一轮
    for (let attempt = 0; attempt < 2; attempt++) {
      let authPath = 'none';

      // 第二轮：账密登录已建立新会话，旧授权页的 state 已被处理，
      // 必须重新走一次 Portal 拿新的授权页（实测：重开后才会出现"立即登录"按钮）
      if (attempt === 1) {
        log('重新打开 Portal 获取新的钉钉授权页...');
        await t.close().catch(() => {});
        const pg = await ctx.newPage();
        await pg.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
        await pg.waitForTimeout(2500);
        const reopened = await openDingTalkPage(ctx, pg);
        t = reopened.t;
        log('钉钉页(新): ' + reopened.url);
        if (!/login\.dingtalk\.com/i.test(reopened.url)) {
          log('第二轮仍未打开钉钉授权页，本轮放弃');
          markFail('Portal 授权入口异常', '账密登录后重新打开 Portal 仍未出现授权页：' + String(reopened.url).slice(0, 100),
            '检查 Portal 是否可达；稍后自动重试');
          done(5, { result: 'portal_fail', reason: '账密登录后未打开钉钉授权页' });
        }
      }

      // 测试钩子：PORTAL_TEST_ACCOUNT=1 时跳过 SSO/登录态，强制验证账密路径
      if (TEST_ACCOUNT) log('测试模式：跳过 SSO/登录态路径，直接走账密登录');

      // 测试模式第一轮（attempt=0）：跳过 A/B（无登录态），直接走账密；第二轮正常检测授权结果
      const skipAB = TEST_ACCOUNT && attempt === 0;

      // 情况 A：授权页直接给出"立即登录"按钮
      let confirmReady = skipAB ? false : await confirmButtonVisible(t);
      if (confirmReady) {
        log('页面直接提供"立即登录"按钮');
        authPath = 'direct_button';
      }

      // 情况 B：头像授权页 -> 点头像
      if (!confirmReady && !skipAB) {
        const hasAvatarHint = await avatarHintVisible(t);
        if (hasAvatarHint) {
          authPath = 'avatar';
          if (await clickAvatar(t)) {
            // 点头像后确认按钮稍后出现
          }
        }
      }

      if (confirmReady || authPath === 'avatar') {
        // 等确认按钮出现（头像 SSO 在钉钉侧有 10~20 秒的握手，给足 24 秒）
        let found = confirmReady;
        for (let i = 0; i < 48 && !found; i++) {
          await t.waitForTimeout(500);
          found = await confirmButtonVisible(t);
        }
        log('确认按钮出现: ' + found);
        if (found) {
          await clickConfirmButton(t);

          // 验证：先等 30 秒；未确认则刷新 DNS（排除缓存误判）再等；再重试点击一次
          let ok = false;
          for (let i = 0; i < 20; i++) {
            await t.waitForTimeout(1500);
            if (await isOnline()) { ok = true; break; }
            if (/homepage|success/i.test(t.url())) { ok = true; break; }
          }
          if (!ok) {
            try {
              execSync('ipconfig /flushdns', { timeout: 15000, windowsHide: true });
              log('已刷新 DNS 缓存（排除劫持缓存误判）');
            } catch {}
            for (let i = 0; i < 10; i++) {
              await t.waitForTimeout(3000);
              if (await isOnline()) { ok = true; break; }
            }
          }
          if (!ok) {
            log('重试点击"立即登录"...');
            await clickConfirmButton(t);
            for (let i = 0; i < 20; i++) {
              await t.waitForTimeout(1500);
              if (await isOnline()) { ok = true; break; }
              if (/homepage|success/i.test(t.url())) { ok = true; break; }
            }
          }

          log(ok ? '认证成功' : '认证未确认成功');
          if (ok) {
            clearFailMark();
            cleanupDebugShots();
            await ctx.storageState({ path: STATE }).catch(() => {});
            log('登录态已更新到 login-state.json');
            done(0, { result: 'ok', authPath, reason: '认证成功' });
          }

          // —— 未确认：截图留证 + 真实可见的验证检测（钉钉隐藏模板文本会造成大量误报，一律用可见性判定）——
          const env = await t.evaluate(() => {
            const txt = (document.body.innerText || '').slice(0, 3000);
            const cur = document.querySelector('.app-page-curr');
            const curTxt = (cur ? cur.innerText : '') || '';
            const strictlyVisible = (el) => {
              const r = el.getBoundingClientRect();
              if (!(r.width > 0 && r.height > 0)) return false;
              const s = getComputedStyle(el);
              if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') return false;
              const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
              const top = document.elementFromPoint(cx, cy);
              return !!top && (top === el || el.contains(top) || top.contains(el));
            };
            const smsInput = [...document.querySelectorAll('input')].some((el) =>
              strictlyVisible(el) && /验证码|verification/i.test((el.placeholder || '') + (el.name || '')));
            const errEl = [...document.querySelectorAll('[class*="error"], [class*="toast"], [class*="msg"], [class*="tip"], [class*="alert"]')]
              .find((el) => strictlyVisible(el) && (el.innerText || '').trim());
            // 滑块/验证码：只认真正可见的元素 + 可见页文本。隐藏模板同样有尺寸/文本，不能直接用 body.innerText 或裸选择器。
            const sliderEl = [...document.querySelectorAll('iframe[src*="captcha"], iframe[src*="punish"], [class*="slider_verify"], [id*="nc_"]')]
              .some(strictlyVisible);
            return {
              slider: sliderEl || /拖动滑块|滑块验证|安全验证/.test(curTxt),
              sms: smsInput,
              qrPage: /使用钉钉扫码/.test(curTxt) && !/点击头像授权登录/.test(curTxt),
              avatarPage: /点击头像授权登录/.test(curTxt),
              curText: curTxt.replace(/\n+/g, ' / ').slice(0, 120),
              errText: errEl ? (errEl.innerText || '').trim().slice(0, 100) : '',
              bodySnippet: txt.slice(0, 100),
            };
          }).catch(() => ({}));
          await t.screenshot({ path: path.join(__dirname, 'unconfirmed-' + Date.now() + '.png') }).catch(() => {});
          log('未确认时页面状态: ' + JSON.stringify(env));

          if (env.slider) {
            markFail('钉钉风控滑块', '点击立即登录后出现滑块验证（0 点异常掉线触发风控）',
              '人工在浏览器打开任意网页跳认证页，拖动滑块登录一次即可恢复');
            done(4, { result: 'captcha', authPath, reason: '点击立即登录后触发滑块验证' });
          }
          if (env.sms) {
            markFail('钉钉短信/验证码验证', '点击立即登录后要求短信验证码',
              '人工在浏览器完成一次登录验证即可恢复');
            done(4, { result: 'captcha', authPath, reason: '点击立即登录后要求短信验证码' });
          }
          if (env.avatarPage) log('当前为头像授权形态（需要点击头像完成授权）');
          if (env.qrPage) log('页面为纯扫码形态（登录态已失效，需要账号密码或扫码）');
        } else {
          log('未出现确认按钮，进入账密兜底流程');
        }
      }

      // 第一轮快速授权未成功（头像 / 纯扫码 / 点击后未确认）→ 有头客户端兜底。
      // 改成"结果门"：不再用 quickAuthSettled 排除"看到按钮但点击失败"的场景；
      // 纯扫码也尝试有头（headless 只能扫码，有头可能给出头像）。
      // 账密在失效态会被钉钉拒绝（实测"请先登录"），因此正常模式优先有头兜底，账密仅保留在测试模式。
      if (!skipAB) {
        log('快速授权未成功（形态: ' + authPath + '），尝试有头客户端兜底...');
        let oauthUrl = t.url();
        if (!/login\.dingtalk\.com/i.test(oauthUrl)) {
          // URL 可能已跳到错误页/回调页：不能拿它重试，先重新取一次授权页
          log('当前 URL 不是钉钉授权页（' + String(oauthUrl).slice(0, 80) + '），重新获取...');
          const pg = await ctx.newPage().catch(() => null);
          if (pg) {
            await pg.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
            await pg.waitForTimeout(2500);
            const reopened = await openDingTalkPage(ctx, pg);
            if (/login\.dingtalk\.com/i.test(reopened.url)) {
              oauthUrl = reopened.url;
              t = reopened.t;
            }
          }
        }
        if (!/login\.dingtalk\.com/i.test(oauthUrl)) {
          log('无法获取有效的钉钉授权页，跳过有头兜底');
          await ctx.close().catch(() => {});
          markFail('Portal 授权入口异常', '兜底前无法取得钉钉授权页',
            '检查 Portal 可达性；若持续出现，运行 node setup.js 扫码一次');
          done(5, { result: 'portal_fail', reason: '兜底前无法取得钉钉授权页' });
        }
        await t.close().catch(() => {});
        await ctx.close().catch(() => {});
        markCrashed();
        const r = runAvatarClient(oauthUrl);
        // 最终以「实际联网」为准：子进程的 URL 判定可能被 oauthFailure 页欺骗，
        // 也可能在成功页上漏判（例如模板 ID 在路径中间）。
        const online = await verifyOnline();
        if (online) {
          log('有头兜底后已联网（子进程结论: ' + JSON.stringify(r) + '）');
          clearFailMark();
          cleanupDebugShots();
          const usedDirect = r && r.authPath === 'direct_button';
          done(0, { result: 'ok', authPath: usedDirect ? 'direct_button' : 'avatar_client', reason: '有头兜底完成认证' });
        }
        log('有头客户端兜底未成功（未联网）: ' + JSON.stringify(r));
        killStrayBrowsers();
        markFail('登录态失效且客户端兜底失败', JSON.stringify(r).slice(0, 150),
          '确认钉钉客户端在线且已登录、电脑未锁屏；或运行 node setup.js 扫码一次');
        done(2, { result: 'avatar_client_fail', authPath, reason: JSON.stringify(r).slice(0, 150) });
      }

      // 正常模式不再走账密：实测钉钉在失效态会拒绝密码登录（页面提示「请先登录」），
      // 有效兜底是上面的有头客户端路径。账号密码仅保留在 PORTAL_TEST_ACCOUNT=1 的测试模式。

      // 情况 C：账号密码登录（仅测试模式第一轮）
      if (skipAB && ACCT) {
        log('现有登录态不可用，尝试账号密码登录...');
        const r = await accountPasswordLogin(t, ACCT);
        if (r.captcha) {
          log('账密登录被安全验证拦截: ' + r.reason);
          await t.screenshot({ path: path.join(__dirname, 'captcha.png') }).catch(() => {});
          markFail('钉钉风控滑块', '账密登录触发滑块/安全验证：' + r.reason,
            '人工在浏览器打开任意网页跳认证页，完成一次登录（含滑块）即可恢复');
          done(4, { result: 'captcha', authPath: 'account', reason: r.reason });
        }
        if (!r.ok) {
          log('账密登录失败: ' + r.reason);
          await t.screenshot({ path: path.join(__dirname, 'acct-login-fail.png') }).catch(() => {});
          markFail('账号密码登录失败', r.reason,
            '检查 config.json 的 dingtalk.account/password 是否正确；修正后等待下次自动重试，或运行 node portal-login.js --force');
          done(2, { result: 'account_fail', authPath: 'account', reason: r.reason });
        }
        log('账密登录已提交，等待授权页...');
        await t.waitForTimeout(5000);
        try { await ctx.storageState({ path: STATE }); log('账密登录后的新会话已保存'); } catch {}
        continue; // 回到顶部，用登录好的会话走 A/B 授权
      }

      // 未配置账密，或第二轮仍失败
      if (!ACCT) {
        log('未配置钉钉账密（config.json 的 dingtalk 字段），按约定放弃本次。');
        await t.screenshot({ path: path.join(__dirname, 'need-scan.png') }).catch(() => {});
        markFail('登录态失效且未配置账密', 'config.json 中没有 dingtalk.account/password', '编辑 config.json 填入钉钉手机号和密码，之后即可全自动重登；或运行 node setup.js 扫码');
        done(2, { result: 'need_scan', authPath: 'none', reason: '登录态失效且未配置账密' });
      } else {
        log('账密登录后仍未能完成授权，按约定放弃本次。');
        const pageErr = await t.evaluate(() => {
          const els = [...document.querySelectorAll('[class*="error"], [class*="toast"], [class*="msg"], [class*="tip"], [class*="alert"]')];
          const texts = els.map((e) => (e.innerText || '').trim())
            .filter((x) => x && x.length > 0 && x.length < 120 && /错误|失败|不正确|不存在|重新输入|验证码|锁定|频繁/.test(x));
          return texts[0] || '';
        }).catch(() => '');
        await t.screenshot({ path: path.join(__dirname, 'need-scan.png') }).catch(() => {});
        const reason = pageErr ? ('页面提示: ' + pageErr) : '账密已提交但授权流程未走完';
        markFail('账密登录后授权未完成', reason, '根据页面提示处理；或查看 need-scan.png 截图分析；人工登录一次钉钉后等待自动恢复');
        done(2, { result: 'auth_incomplete', authPath: 'account', reason });
      }
    }
  } catch (e) {
    log('异常: ' + e.message);
    const brief = String(e.message || '').split('\n')[0].slice(0, 150);
    markFail('脚本异常', brief,
      '查看 portal-login.log 与 diagnose 报告；若为 ERR_CONNECTION_RESET 多为 portal 限流或网络异常，稍后自动重试即可');
    await ctx.close().catch(() => {});
    done(1, { result: 'error', reason: brief });
  }
})().catch((e) => {
  // launchContext / restoreState 在 try 之外，浏览器起不来时也要留下可诊断的记录
  const brief = String((e && e.message) || e).split('\n')[0].slice(0, 150);
  try { log('未捕获异常: ' + brief); } catch {}
  try {
    markFail('脚本异常（启动阶段）', brief,
      '常见原因：Edge 被占用/profile 残留锁/浏览器更新。查看 portal-login.log；运行 node portal-login.js --force 可复现');
  } catch {}
  done(1, { result: 'error', reason: brief });
});
