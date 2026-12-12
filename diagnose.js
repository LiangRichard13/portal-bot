// 诊断工具：汇总最近的运行情况，回答"昨晚为什么没连上"
// 用法：node diagnose.js   （生成 diagnosis-report.txt，可直接复制给 AI 分析）
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const EVENTS = path.join(__dirname, 'events.log');
const LOG = path.join(__dirname, 'portal-login.log');
const STATE = path.join(__dirname, 'login-state.json');
const REPORT = path.join(__dirname, 'diagnosis-report.txt');
const FAIL_MARK = path.join(process.env.USERPROFILE || '.', 'Desktop', 'PORTAL_BOT_FAIL.txt');
const LEGACY_MARK = path.join(process.env.USERPROFILE || '.', 'Desktop', 'NEED_SCAN.txt');

const lines = [];
const add = (s = '') => lines.push(s);

async function isOnline() {
  // HTTP 明文可能被运营商/反诈 302 劫持（2026-12-09 实测），失败时用 HTTPS 探测点复核
  try {
    const r = await fetch('http://www.msftconnecttest.com/connecttest.txt', {
      redirect: 'manual', signal: AbortSignal.timeout(6000),
    });
    if (r.status === 200 && (await r.text()).includes('Microsoft Connect Test')) return true;
  } catch {}
  try {
    const r = await fetch('https://connect.rom.miui.com/generate_204', { signal: AbortSignal.timeout(6000) });
    if (r.status === 204) return true;
  } catch {}
  try {
    const r = await fetch('https://www.msftconnecttest.com/connecttest.txt', { signal: AbortSignal.timeout(6000) });
    if (r.status === 200 && (await r.text()).includes('Microsoft Connect Test')) return true;
  } catch {}
  return false;
}

const RESULT_HINT = {
  ok: '认证成功',
  online_skip: '检测到已联网，未执行登录（正常）',
  page_logged_in: 'Portal 页面显示已登录',
  lock_skip: '另一个实例正在运行，本次跳过（正常）',
  need_scan: '需要人工扫码——运行 node setup.js（配了账密会先自动尝试账密兜底，断网场景 2026-12-12 已实证）',
  account_fail: '账密兜底失败记录（现役可选兜底；检查 config.json 的 dingtalk 账密是否正确、服务端会话是否过期）',
  captcha: '钉钉触发滑块/安全验证——需要人工在浏览器登录一次钉钉',
  confirm_missing: '授权页确认按钮未出现——查看 no-confirm.png 截图分析页面形态',
  unconfirmed: '点击登录后未确认联网——可能是 AC 侧问题，打开 portal 页面看状态',
  auth_incomplete: '账密流程未完成记录（现役可选兜底；若反复出现，查看 account-auth 日志定位）',
  avatar_client_fail: '有头兜底失败——实测 cookie 到期后授权页是纯扫码页（no_avatar），需人工运行 node setup.js；客户端离线/锁屏也会失败',
  portal_fail: '未能打开钉钉授权页（Portal 加载异常或 get_auth_url 无响应）——检查 Portal 可达性，稍后会自动重试',
  timeout: '单次运行超时（页面/浏览器卡死）——查看日志尾部定位卡住的步骤',
  error: '脚本运行异常——结合日志尾部定位',
  portal_unreachable: 'Portal 不可达——代理 TUN/全局模式劫持，或网络异常',
};

(async () => {
  add('===== portal-bot 诊断报告 =====');
  add('生成时间: ' + new Date().toISOString());

  // 1. 当前网络
  const online = await isOnline();
  add('当前网络: ' + (online ? '✅ 已联网' : '❌ 未联网/需要认证'));

  // 2. 人工处理标记
  const markFile = fs.existsSync(FAIL_MARK) ? FAIL_MARK : (fs.existsSync(LEGACY_MARK) ? LEGACY_MARK : null);
  if (markFile) {
    add('');
    add('⚠️ 桌面存在 ' + path.basename(markFile) + '（自动登录失败，待人工处理）:');
    for (const l of fs.readFileSync(markFile, 'utf8').split(/\r?\n/).filter(Boolean)) add('  ' + l);
  } else {
    add('失败标记文件: 无（无待人工处理项）');
  }

  // 3. 登录态文件
  if (fs.existsSync(STATE)) {
    const st = fs.statSync(STATE);
    add('login-state.json: 存在，更新于 ' + st.mtime.toISOString());
  } else {
    add('login-state.json: 不存在（尚未初始化过登录态）');
  }

  // 4. 事件统计（最近 7 天）
  let events = [];
  if (fs.existsSync(EVENTS)) {
    for (const line of fs.readFileSync(EVENTS, 'utf8').split('\n').filter(Boolean)) {
      try { events.push(JSON.parse(line)); } catch {}
    }
  }
  const since = Date.now() - 7 * 24 * 3600 * 1000;
  const recent = events.filter((e) => new Date(e.ts).getTime() >= since);
  add('');
  add('===== 最近 7 天运行统计 =====');
  add('总运行: ' + recent.length + ' 次');
  const byResult = {};
  for (const e of recent) byResult[e.result] = (byResult[e.result] || 0) + 1;
  for (const k of Object.keys(byResult)) {
    add('  ' + k + '（' + (RESULT_HINT[k] || k) + '）: ' + byResult[k] + ' 次');
  }
  const lastOk = [...events].reverse().find((e) => e.result === 'ok');
  add('最近一次认证成功: ' + (lastOk ? lastOk.ts : '（7 天内无成功记录）'));

  const fails = recent.filter((e) => !['ok', 'online_skip', 'lock_skip', 'page_logged_in'].includes(e.result));
  if (fails.length) {
    add('');
    add('❌ 失败/异常事件（最近 10 条）:');
    for (const f of fails.slice(-10)) {
      add('  ' + f.ts + ' [' + f.mode + '] ' + f.result + ' → ' + (RESULT_HINT[f.result] || '') + (f.reason ? '（' + f.reason + '）' : ''));
    }
  } else {
    add('最近 7 天无失败事件 ✅');
  }

  // 5. 日志尾部
  if (fs.existsSync(LOG)) {
    add('');
    add('===== portal-login.log 尾部 40 行 =====');
    const content = fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean);
    for (const l of content.slice(-40)) add(l);
  } else {
    add('portal-login.log: 不存在');
  }

  // 6. 计划任务状态
  add('');
  add('===== 计划任务 PortalAutoLogin =====');
  try {
    const info = execSync(
      'powershell -NoProfile -Command "Get-ScheduledTaskInfo -TaskName PortalAutoLogin | Select-Object LastRunTime,LastTaskResult,NextRunTime | Format-List"',
      { encoding: 'utf8', timeout: 20000 }
    );
    add(info.trim());
  } catch (e) {
    add('计划任务查询失败: ' + e.message);
    add('（若未创建任务，以管理员运行 install-admin-task.ps1）');
  }

  // 6.5 代理 / TUN 环境检测（同事常见痛点：开着代理导致 Portal 打不开）
  add('');
  add('===== 代理 / TUN 环境检测 =====');
  try {
    const reg = execSync(
      'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable',
      { encoding: 'utf8', timeout: 10000 }
    );
    const enabled = /0x1/.test(reg);
    let server = '';
    try {
      server = (execSync(
        'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyServer',
        { encoding: 'utf8', timeout: 10000 }
      ).match(/REG_SZ\s+(\S+)/) || [])[1] || '';
    } catch {}
    add('系统 HTTP 代理: ' + (enabled ? '开启（' + server + '）——本工具已 --no-proxy-server 直连，不受影响' : '关闭'));
  } catch { add('系统 HTTP 代理: 查询失败'); }
  try {
    const ad = execSync(
      'powershell -NoProfile -Command "Get-NetAdapter | Where-Object {$_.InterfaceDescription -match \'TUN|Wintun|Clash|Meta\' -or $_.Name -match \'TUN|Clash|Meta\'} | Select-Object -First 3 Name,InterfaceDescription,Status | Format-Table -AutoSize"',
      { encoding: 'utf8', timeout: 20000 }
    );
    const clean = ad.replace(/\u001b\[[0-9;]*m/g, '').trim();
    if (clean) add('疑似 TUN/代理虚拟网卡（开着 TUN 会让 Portal 打不开）:\n' + clean);
    else add('TUN/代理虚拟网卡: 未检测到');
  } catch { add('TUN 网卡查询失败'); }
  try {
    const portalUrl = (() => {
      try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')).portalUrl || ''; } catch { return ''; }
    })();
    if (portalUrl) {
      const okPortal = await fetch(portalUrl, { signal: AbortSignal.timeout(10000) }).then(() => true).catch(() => false);
      add('Portal 直连可达: ' + (okPortal ? '是' : '否（开着 TUN/全局代理时请把 2.2.2.2 与 192.168.0.0/16 设为直连）'));
    }
  } catch {}

  // 7. 排查建议
  add('');
  add('===== 排查建议 =====');
  if (!online) add('当前未联网：先手动完成认证（浏览器打开任意网页跳转登录），再重跑本诊断。');
  if (markFile) add('桌面有 ' + path.basename(markFile) + '：按其中提示处理。');
  if (fails.length) {
    const last = fails[fails.length - 1];
    add('最近一次失败 [' + last.result + ']: ' + (RESULT_HINT[last.result] || last.reason || ''));
    if (last.result === 'captcha') add('  → 人工登录一次钉钉网页后，下次自动授权即可恢复。');
    if (last.result === 'account_fail') add('  → 检查 config.json 的 dingtalk.account/password 是否正确。');
    if (['confirm_missing', 'auth_incomplete', 'unconfirmed'].includes(last.result)) {
      add('  → 保留的调试截图（no-confirm.png / need-scan.png）可用于分析页面形态变化。');
    }
  }
  if (!fails.length && online) add('一切正常，无需处理 ✅');

  const report = lines.join('\r\n');
  fs.writeFileSync(REPORT, report, 'utf8');
  console.log(report);
  console.log('');
  console.log('报告已保存到 ' + REPORT + '（可直接复制给 AI 分析）');
})();
