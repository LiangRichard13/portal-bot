// 常驻守护：按 config.schedule 的间隔调用 portal-login.js（带心跳、防卡死、异常兜底）
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const SCRIPT = path.join(__dirname, 'portal-login.js');
const LOG = path.join(__dirname, 'daemon.log');
const PIDFILE = path.join(__dirname, 'daemon.pid');
const HEARTBEAT = path.join(__dirname, 'heartbeat.txt');
const MAX_LOG = 5 * 1024 * 1024;
const MAX_RUNNING = 5 * 60 * 1000;

// 调度参数从 config.json 读取（与计划任务一致；缺省 00:20 起每 15 分钟，持续 8 小时）
const CFG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { return {}; }
})();
const SCHED = (CFG.schedule && CFG.schedule.startTime) ? CFG.schedule : {};
const START_MIN = (() => {
  const [h, m] = String(SCHED.startTime || '00:20').split(':').map(Number);
  return (isFinite(h) ? h : 0) * 60 + (isFinite(m) ? m : 20);
})();
const DURATION_MIN = (SCHED.durationHours || 8) * 60;
const INTERVAL = (SCHED.intervalMinutes || 15) * 60 * 1000;

function log(m) {
  const line = `[${new Date().toISOString()}] ${m}`;
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > MAX_LOG) fs.renameSync(LOG, LOG + '.old');
    fs.appendFileSync(LOG, line + '\n');
  } catch {}
}

process.on('uncaughtException', (e) => log('uncaughtException: ' + (e && e.message)));
process.on('unhandledRejection', (e) => log('unhandledRejection: ' + e));

// 单实例锁
if (fs.existsSync(PIDFILE)) {
  const old = parseInt(fs.readFileSync(PIDFILE, 'utf8'), 10);
  if (old && old !== process.pid) {
    try { process.kill(old, 0); log('已有 daemon 实例 pid=' + old + '，退出'); process.exit(0); } catch {}
  }
}
fs.writeFileSync(PIDFILE, String(process.pid));
process.on('exit', () => { try { fs.unlinkSync(PIDFILE); } catch {} });

function beat() {
  try { fs.writeFileSync(HEARTBEAT, new Date().toISOString()); } catch {}
}

let running = false;
let runningSince = 0;

// Keep in sync with scheduled-task mode: only check inside the configured window
// (plus one unconditional check at startup, covering "after reboot/login")
function inNightlyWindow() {
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  return mins >= START_MIN && mins <= START_MIN + DURATION_MIN;
}

function tick(force) {
  if (running && Date.now() - runningSince > MAX_RUNNING) {
    log('上一轮超过 ' + MAX_RUNNING / 60000 + ' 分钟未结束，强制复位');
    running = false;
  }
  if (running) { log('上一轮未结束，跳过'); beat(); return; }
  if (!force && !inNightlyWindow()) { beat(); return; } // daytime: zero activity
  running = true;
  runningSince = Date.now();
  execFile(process.execPath, [SCRIPT], { windowsHide: true, timeout: 780000 }, (err, stdout, stderr) => {
    running = false;
    beat();
    const out = (stdout || '').trim();
    if (out) log('portal-login: ' + out.replace(/\r?\n/g, ' | '));
    if (err) log('portal-login 退出码 ' + (err.code ?? '?') + ' ' + ((stderr || err.message || '').trim().slice(0, 300)));
  });
}

log('daemon 启动 pid=' + process.pid + '，间隔 ' + INTERVAL / 1000 + 's（仅 ' + (SCHED.startTime || '00:20') + ' 起 ' + DURATION_MIN / 60 + ' 小时窗口内检查）');
beat();
tick(true); // 启动时无条件检查一次
setInterval(() => tick(false), INTERVAL);
