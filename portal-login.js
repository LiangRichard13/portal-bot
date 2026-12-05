// 深信服 AC Portal 自动认证（钉钉免扫码 + 账密兜底版）
// 用法：
//   node portal-login.js          # 自动：先测网络，未联网才登录
//   node portal-login.js --force  # 不论是否联网，强制走一遍登录（调试用）
// 每次运行结果都会追加到 events.log（JSONL），供 node diagnose.js 汇总排查。
const { chromium } = require('playwright');
const { accountPasswordLogin } = require('./dingtalk-login');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const CFG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { return {}; }
})();
const PORTAL = process.env.PORTAL_URL || CFG.portalUrl ||
  'http://2.2.2.2/ac_portal/REPLACE_WITH_TEMPLATE_ID/pc.html?template=REPLACE_WITH_TEMPLATE_ID&tabs=dingtalk&vlanid=0';
const PROFILE = path.join(__dirname, 'profile');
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

async function launchContext() {
  // 关键反检测：UA 不能带 HeadlessChrome 标识；排除 --enable-automation 让 navigator.webdriver=false
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
  const opts = {
    headless: true,
    viewport: { width: 1280, height: 900 },
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled', '--no-proxy-server', '--disable-session-crashed-bubble', '--user-agent=' + UA],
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

// —— 页面元素 helpers ——

async function confirmButtonVisible(t) {
  return t.evaluate(() =>
    [...document.querySelectorAll('.module-confirm-button')].some((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    })
  ).catch(() => false);
}

async function avatarHintVisible(t) {
  return t.evaluate(() => {
    const pages = [...document.querySelectorAll('.app-qr-login-page')];
    return pages.some((p) => {
      const r = p.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && /点击头像授权登录/.test(p.innerText || '');
    });
  }).catch(() => false);
}

async function clickAvatar(t) {
  for (let i = 0; i < 10; i++) {
    const pos = await t.evaluate(() => {
      const els = [...document.querySelectorAll('.app-qr-login-page div, .app-qr-login-page img')];
      const cand = els.find((el) => {
        const b = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        const bg = s.backgroundImage && s.backgroundImage !== 'none';
        return b.width >= 100 && b.width <= 170 && b.height >= 100 && b.height <= 170 && (bg || el.tagName === 'IMG');
      });
      if (!cand) return null;
      const b = cand.getBoundingClientRect();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    }).catch(() => null);
    if (pos) {
      await t.mouse.click(pos.x, pos.y); // 真实可信点击（isTrusted=true）
      log('点击头像(坐标): ' + JSON.stringify(pos));
      return true;
    }
    await t.waitForTimeout(1000);
  }
  log('元素未命中，改用坐标点击头像区域 (730,505)');
  await t.mouse.click(730, 505).catch(() => {});
  return true;
}

async function clickConfirmButton(t) {
  const pos = await t.evaluate(() => {
    const btn = [...document.querySelectorAll('.module-confirm-button')].find((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }).catch(() => null);
  if (!pos) { log('未找到"立即登录"按钮'); return false; }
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

    if (!FORCE && /homepage|success/i.test(page.url())) {
      log('页面显示已登录: ' + page.url());
      await ctx.close();
      done(0, { result: 'page_logged_in', reason: 'portal 页面显示已登录' });
    }

    const opened = await openDingTalkPage(ctx, page);
    const t = opened.t;
    log('钉钉页: ' + opened.url);

    // 最多两轮：第一轮尝试现有登录态；若不可用且配置了账密，账密登录后再试一轮
    for (let attempt = 0; attempt < 2; attempt++) {
      let authPath = 'none';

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
        // 等确认按钮出现
        let found = confirmReady;
        for (let i = 0; i < 24 && !found; i++) {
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

          // —— 未确认：截图留证 + 真实可见的验证检测（避免隐藏模块文本误报）——
          const env = await t.evaluate(() => {
            const txt = (document.body.innerText || '').slice(0, 3000);
            const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const smsInput = [...document.querySelectorAll('input')].some((el) =>
              vis(el) && /验证码|verification/i.test((el.placeholder || '') + (el.name || '')));
            return {
              slider: /拖动滑块|滑块验证/.test(txt) || !!document.querySelector('iframe[src*="captcha"], [class*="slider_verify"], [id*="nc_"]'),
              sms: smsInput || /请输入验证码|输入短信验证码|获取验证码/.test(txt),
              qrPage: /使用钉钉扫码/.test(txt) && !/点击头像授权登录/.test(txt),
              errText: ((document.querySelector('[class*="error"], [class*="toast"], [class*="msg"], [class*="tip"], [class*="alert"]') || {}).innerText || '').trim().slice(0, 100),
              bodySnippet: txt.slice(0, 150),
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
          if (env.qrPage) log('快速授权被拒：页面已回退到扫码登录页（账号在线状态失效）');

          // 快速授权未生效 → 同轮内尝试账密兜底（0 点深夜快速登录大概率失败时的主要后备）
          if (attempt === 0 && ACCT) {
            log('快速授权未生效，尝试账号密码登录兜底...');
            const r = await accountPasswordLogin(t, ACCT);
            if (r.captcha) {
              log('账密兜底被风控拦截: ' + r.reason);
              await t.screenshot({ path: path.join(__dirname, 'captcha.png') }).catch(() => {});
              markFail('钉钉风控滑块', r.reason, '人工在浏览器完成一次登录（含滑块）即可恢复');
              done(4, { result: 'captcha', authPath: 'account', reason: r.reason });
            }
            if (!r.ok) {
              log('账密兜底失败: ' + r.reason);
              await t.screenshot({ path: path.join(__dirname, 'acct-login-fail.png') }).catch(() => {});
              markFail('账号密码登录失败', r.reason, '检查 config.json 的 dingtalk.account/password；或人工登录一次后等待自动恢复');
              done(2, { result: 'account_fail', authPath: 'account', reason: r.reason });
            }
            log('账密已提交，等待授权结果（下一轮检测）...');
            await t.waitForTimeout(5000);
            continue; // 进入第二轮，检测账密登录后的授权结果
          }

          done(3, { result: 'unconfirmed', authPath, reason: env.qrPage ? '快速授权被拒（回退扫码页）' : (env.errText || '点击后未确认联网') });
        }
        // 没出现确认按钮 → 继续往下（可能需要重新登录）
      }

      // 情况 C：账号密码登录（仅测试模式第一轮；正常模式在 A/B 均不可用时兜底）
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
})();
