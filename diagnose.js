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
  try {
    const r = await fetch('http://www.msftconnecttest.com/connecttest.txt', {
      redirect: 'manual', signal: AbortSignal.timeout(6000),
    });
    if (r.status !== 200) return false;
    return (await r.text()).includes('Microsoft Connect Test');
  } catch { return false; }
}

const RESULT_HINT = {
  ok: '认证成功',
  online_skip: '检测到已联网，未执行登录（正常）',
  page_logged_in: 'Portal 页面显示已登录',
  lock_skip: '另一个实例正在运行，本次跳过（正常）',
  need_scan: '登录态失效且未配置账密，需要扫码或配置 config.json 的 dingtalk 字段',
  account_fail: '账号密码登录失败——检查 config.json 的账号/密码是否正确',
  captcha: '钉钉触发滑块/安全验证——需要人工在浏览器登录一次钉钉',
  confirm_missing: '授权页确认按钮未出现——查看 no-confirm.png 截图分析页面形态',
  unconfirmed: '点击登录后未确认联网——可能是 AC 侧问题，打开 portal 页面看状态',
  auth_incomplete: '账密登录后授权未完成——查看 need-scan.png 截图分析',
  error: '脚本运行异常——结合日志尾部定位',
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
