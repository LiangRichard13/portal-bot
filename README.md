# portal-bot

深信服 AC 上网认证的自动登录工具（钉钉免扫码版）。

当单位网络在夜间被强制下线、需要每天重新用钉钉认证时，这个小工具可以在断网后自动完成认证，让你在外也能用 ToDesk / 远程桌面连回来。

> 纯本地运行：不需要大模型、不调用任何 AI 服务，断网时也能工作。

## 工作原理

深信服 AC 的钉钉登录本质是 OAuth。本工具用 Playwright 驱动 Edge（独立 `profile-edge/`），按以下优先级自动完成认证：

1. **专用 profile + session 保活（主要路径）**：初始化时用**有头 Edge** 扫码登录一次；关闭前给 profile 写入"上次异常退出"标记，Edge 下次启动会保留 session 级 cookie（`account` / `deviceid` / `stayLogin` 等）。自动任务以 headless 模式启动同一 profile，钉钉授权页会直接出现「立即登录」按钮，点击即完成认证；
2. **头像 + 客户端窗口兜底（仅在授权页出现头像时可用）**：如果授权页显示「点击头像授权登录」，脚本会切换到**有头浏览器**，点头像唤起钉钉客户端的「扫码授权登入」窗口，再由 `click-dingtalk-dialog.ps1` 自动点窗口里的「登录」，网页随即跳转 AC 回调完成认证。**前提：钉钉客户端在线并已登录、电脑未锁屏**；
3. **扫码兜底（人工，一次性）**：登录态真正失效时运行 `node setup.js`，会弹出有头 Edge 窗口和二维码，手机扫码确认一次即可恢复。

> **兜底的真实边界（2026-12-09 实测）**：登录态 cookie 自然到期后（约 27 天），钉钉授权页是**纯扫码页**——没有头像、没有「立即登录」，「自动登录」只是记住登录的勾选框，**没有任何可自动点击的授权入口**，第 2 条不会触发。服务端提前失效时页面虽有「立即登录」，但点击会被钉钉拒绝。两种情况都需要人工跑一次 `node setup.js`。第 2 条保留，只覆盖"有会话但设备未受信"的少数中间态。
>
> 好消息是正常情况下用不到兜底：cookie 有效期约 27 天，且每次认证成功都会刷新，每晚的自动任务在滚动续期。

**全程不需要账号密码**（账密方案实测在钉钉侧不可用：失效设备会被拒绝"请先登录"，代码已移除）。

如果页面只剩二维码且无法自动处理，脚本会**直接放弃**并在桌面生成 `PORTAL_BOT_FAIL.txt`，不会卡住。

> **为什么初始化必须有头浏览器**：实测 headless 浏览器在钉钉授权页只能拿到扫码页，拿不到「立即登录」快速授权按钮；但有头浏览器点头像时能唤起钉钉客户端的授权窗口。所以扫码初始化、以及登录态失效后的头像兜底，都需要有头窗口。

> **兜底的两个现实限制**：① 钉钉客户端必须在线并已登录；② 夜间运行时有头窗口会显示在桌面上，且点击依赖真实鼠标事件。**电脑锁屏时点击无法送达，脚本会检测到并直接返回 `locked` 失败**（不会白等），失败标记里会提示"确认客户端在线、电脑未锁屏"。建议夜间不要锁屏，或接受登录态过期那天需要早上手动扫码。**另外：夜间必须关闭 VPN/代理**，否则 `isOnline()` 会被 VPN 出口骗成"已联网"而跳过认证。

## 整体流程

```
┌─ 初始化（只做一次）─────────────────────────────┐
│  node setup.js                                  │
│  → 弹出有头 Edge 二维码                         │
│  → 手机钉钉扫码 + 确认                          │
│  → 导出 login-state.json，写入 crash 标记       │
└─────────────────────────────────────────────────┘
                      ↓
┌─ 日常（计划任务，每天 00:05 起每 15 分钟）──────┐
│  1. 检测联网（NCSI）→ 已联网就跳过，零打扰      │
│  2. 启动 Edge headless + profile-edge           │
│  3. 打开 Portal → 点钉钉图标 → 授权页           │
│  4. 有「立即登录」→ 点击 → 成功（2 秒）         │
│  5. 没有 → 启动有头 Edge 兜底：                 │
│       · 有头像 → 点头像 → 自动点客户端「登录」  │
│       · 纯扫码 → 失败，提示扫码                  │
│  6. 结果写入 events.log + 桌面失败标记          │
└─────────────────────────────────────────────────┘
                      ↓
┌─ 登录态失效后（正常情况下约 27 天，且每次成功都刷新）──┐
│  先自动走「头像 + 客户端窗口」兜底（仅在出现头像时）    │
│  ├─ 成功 → 会话重建，继续自动                          │
│  └─ 失败（纯扫码页 / 服务端拒绝 / 客户端离线 / 锁屏）  │
│       → 桌面写 PORTAL_BOT_FAIL.txt，手动 `node setup.js`│
└─────────────────────────────────────────────────────────┘
```

**每轮运行的判定顺序是"结果门"**：只要第一轮快速授权没有真正完成（无论是没按钮、点击无效、还是纯扫码），都会尝试有头兜底，最终以**实际联网**（`verifyOnline`，6 次探测）为准，而不是信任页面上某个按钮的点击结果。

## 前置条件

- Windows 10 / 11
- [Node.js 20+](https://nodejs.org/zh-cn)（官网安装包一路下一步即可；装完用 `node -v` 验证。playwright-core 1.65 要求 Node >= 20）
- **Microsoft Edge**（Windows 10/11 自带，无需额外安装；若被卸载请装回）
- 单位使用深信服 AC 的 Portal 认证，登录方式为钉钉
- **钉钉 PC 客户端保持在线并已登录**（登录态失效时的自动兜底依赖它）
- **不需要钉钉账号密码**

## 安装

```bash
git clone https://github.com/LiangRichard13/portal-bot.git
cd portal-bot
npm install          # 国内网络慢可改用: npm install --registry=https://registry.npmmirror.com
```

## 配置

复制示例配置：

```bash
copy config.example.json config.json
```

编辑 `config.json`：

```json
{
  "portalUrl": "http://2.2.2.2/ac_portal/<模板ID>/pc.html?template=<模板ID>&tabs=dingtalk&vlanid=0",
  "browserChannel": "msedge",
  "schedule": {
    "startTime": "00:05",
    "intervalMinutes": 15,
    "durationHours": 8
  }
}
```

> **Portal 地址怎么拿**：断网后随便访问一个网页，浏览器会跳转到认证页，复制地址栏里 `http://2.2.2.2/ac_portal/...` 开头的完整 URL。

也可以不写 `config.json`，改用环境变量 `PORTAL_URL`。

`browserChannel` 固定填 `msedge`（初始化扫码依赖有头 Edge；改成 chrome 会导致扫码初始化不可用）。

> **不需要配置钉钉账号密码。** 账密方案实测在钉钉侧不可用（失效设备会被拒绝"请先登录"），相关代码已移除。

> `schedule` 控制夜间自动检查：`startTime`（HH:MM，默认 **00:05**，避开 0 点整的全网批量下线瞬间）、`intervalMinutes`（重试间隔，默认 15）、`durationHours`（持续时长，默认 **8**，即到 08:05）。断网后约 10 分钟内尝试恢复，整夜每隔 15 分钟重试一次，早上还有充足的兜底机会。修改后需以管理员重新运行 `install-admin-task.ps1`（方式一）或重启 daemon（方式二）才生效。

## 从旧版升级（之前用过 Chrome 版必读）

新版把浏览器从 Chrome 换成了 **Edge**，profile 目录也从 `profile/` 换成了 `profile-edge/`。旧版的登录态不能沿用：

1. **必须重新扫码一次**：`profile-edge/` 是全新的，旧 `profile/` 和 `login-state.json` 里的 cookie 对新 profile 无效
2. **`config.json` 的 `browserChannel` 改成 `msedge`**（不改也能跑——新版会忽略旧值并在日志里告警——但建议改掉）
3. 计划任务**不需要重注册**（脚本每次启动都读 `config.json`）；但想启用新增的 `WakeToRun`（睡眠时唤醒），需要以管理员重新运行一次 `install-admin-task.ps1`。WakeToRun 依赖电源计划允许唤醒计时器，且**不会解锁屏幕**。
4. 升级后按顺序验证：

```bash
node setup.js                  # 扫码一次，看到"初始化完成"
node portal-login.js --force   # 日志第一行应为"已恢复登录态：N cookies"（N 通常 10-13）
```

> **`online_skip`（已联网，跳过认证）不能作为验证成功的依据**——它只说明当时网络是通的，不代表登录态可用。
> 真正有效的验证标志是两个：`已恢复登录态：N cookies`（N>0）+ `页面直接提供"立即登录"按钮`。

确认新版正常工作后，旧的 `profile/` 目录可以删掉（里面是旧版 Chrome 的登录 cookie）。

## 初始化与验证

首次使用（或登录态失效后）运行：

```bash
node setup.js
```

会弹出一个**有头 Edge 窗口**，里面是钉钉扫码页：

- 如果提示「已有有效登录态」，说明无需扫码，脚本会自动点「立即登录」并保存；
- 否则用手机钉钉扫码，并在手机上点「确认登录」；页面跳转即成功。

成功后脚本会导出 `login-state.json`，并写入 crash 标记（保证下次 headless 启动时 session cookie 还在）。

> 扫码只需一次。之后计划任务在每次认证时都会更新登录态，正常情况下不需要再扫。

验证：

```bash
node portal-login.js --force
```

看到日志 `认证成功` 即已就绪。

登录态保存在 `profile-edge/` 目录，**不要提交、不要分享**（里面是钉钉登录 cookie）。

## 部署为自动任务

两种方式**只能选一种**，不要同时开，否则断网时会争抢同一个浏览器 profile。

### 方式一：Windows 计划任务（推荐，不依赖常驻进程）

以**管理员身份**运行 PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File .\install-admin-task.ps1
```

会创建 `PortalAutoLogin` 任务：**登录时检查一次 + 每天晚上 00:05 起每 15 分钟检查一次（持续 8 小时到 08:05，由 config.json 的 `schedule` 控制）**。避开 0 点整的批量下线瞬间，断网后约 10 分钟内恢复，整夜持续重试；其余时间零运行。

### 方式二：守护进程（不需要管理员）

```bat
cscript start-daemon.vbs
```

并把 `start-daemon.vbs` 和 `watchdog.vbs` 复制到启动文件夹：

```
%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\
```

- `daemon.js`：常驻进程；**启动时检查一次**，之后仅在 `schedule` 配置的窗口内按间隔检查（默认 00:05 起 8 小时），其余时间零活动
- `watchdog.vbs`：看门狗，daemon 挂掉后自动拉起

## 文件说明

| 文件 | 作用 |
|---|---|
| `portal-login.js` | 核心登录逻辑 |
| `avatar-client-auth.js` | 登录态失效时的有头兜底：点头像 + 自动点钉钉客户端窗口 |
| `click-dingtalk-dialog.ps1` | 定位并点击钉钉客户端「扫码授权登入」窗口的「登录」按钮 |
| `run-hidden.vbs` | 计划任务的隐藏运行入口（勿删，方式一依赖） |
| `setup.js` | 一次性初始化：打开有头 Edge，扫码登录并保活 session |
| `setup.bat` | 双击运行 `setup.js` 的批处理包装 |
| `daemon.js` | 常驻守护（方式二） |
| `start-daemon.vbs` | 方式二：隐藏启动 daemon |
| `watchdog.vbs` | 看门狗（方式二） |
| `install-admin-task.ps1` | 创建计划任务（方式一） |
| `diagnose.js` | 诊断：汇总最近运行情况，排查"昨晚为什么没连上" |
| `config.example.json` | 配置模板 |
| `exp/` | 开发用验证脚本（复现实验用，正常运行不需要） |
| `profile-edge/` | Edge 登录态，**切勿提交** |

运行时自动生成的文件（均在 `.gitignore` 中）：`events.log`（每次运行的结构化记录）、`portal-login.log` / `daemon.log`（文本日志）、`login-state.json`（登录态）、`PORTAL_BOT_FAIL.txt`（桌面上的人工处理提醒）。

## 排查：昨晚为什么没连上

早上手动联网后运行：

```bash
node diagnose.js
```

会生成 `diagnosis-report.txt`，包含：

- 当前网络状态、`PORTAL_BOT_FAIL.txt` 待办
- 最近 7 天运行统计与**每次失败的原因**
- 日志尾部、计划任务上次/下次运行时间
- 对应的排查建议

把它整个复制给 AI 分析，或按报告里的「排查建议」自行处理即可。

脚本每次运行都会向 `events.log` 追加一条结构化记录（时间、模式、结果、失败原因），这是诊断的核心数据源。

## 开着 VPN / 代理能用吗

**实测结论（2026-12-04）：开着 VPN/代理时自动认证会失败；关闭后一次成功。**

原因：`2.2.2.2` 是公网 IP（不是私有地址），代理软件容易把它当公网流量转发给代理节点，而代理节点到不了单位内网的 Portal，表现为 `ERR_CONNECTION_RESET`、点钉钉图标无响应或页面空白。

- **系统代理模式**：工具已加 `--no-proxy-server` 可绕过；
- **TUN / 全局模式**：会劫持所有流量，`--no-proxy-server` 无效，必须处理：
  1. **跑计划任务的时段（每晚 0 点后）确保 VPN 关闭**（最可靠）；
  2. 或在代理软件 `rules` 最前面加直连条目，让 Portal 和内网永远直连：

```yaml
rules:
  - IP-CIDR,2.2.2.2/32,DIRECT,no-resolve
  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve
  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve
  - DOMAIN-SUFFIX,dingtalk.com,DIRECT
  - DOMAIN-SUFFIX,oauthservice.net,DIRECT
```

> 最后一条 `oauthservice.net` 很关键：它是深信服认证的**回调域名**。如果它被代理转发，钉钉授权会成功但授权码永远送不回 AC——表现为“点击了立即登录、没报错、但一直不联网”（`unconfirmed`）。2026-12-04 的夜间失败复盘即为此原因。

- `node portal-login.js` 每次运行前都会直连探测 Portal 可达性，被代理劫持时会在 `PORTAL_BOT_FAIL.txt` 归因；`node diagnose.js` 的报告里也有「代理 / TUN 环境检测」段落。

## 常见问题

**钉钉账号没有密码？**
**不需要密码**。工具全程不用账号密码：初始化扫码一次，之后靠登录态和「头像 + 客户端窗口」兜底。

**日志出现「纯扫码形态」/ 需要扫码**
钉钉登录态失效。运行 `node setup.js`（或双击 `setup.bat`）扫码一次即可恢复。

**登录态能保持多久**
实测 `stayLogin` / `account` / `deviceid` / `pub_uid` 的 cookie 有效期约 **27 天**，且**每次认证成功都会重新刷新**。单位每晚断网、脚本每晚认证一次，所以正常情况下登录态会滚动续期、一直有效，不需要定期扫码。

**登录态失效时会发生什么？**
自动任务会先尝试快速授权，失败后切有头兜底。实测边界（2026-12-09）：

- **cookie 自然到期** → 授权页是**纯扫码页**（没有头像、没有「立即登录」），兜底直接判 `no_avatar`；
- **服务端提前失效** → 页面虽显示「立即登录」，但点击会被钉钉拒绝，兜底判 `confirm_no_nav` 或 `avatar_client_fail`；
- 只有授权页出现「点击头像授权登录」的中间态，兜底才可能自动完成（`authPath: "avatar_client"`）。

前两种都会在桌面写 `PORTAL_BOT_FAIL.txt`，手动运行 `node setup.js` 扫码一次即可。

**为什么必须扫码，不能全自动**
钉钉对「无头浏览器」不提供「立即登录」快速授权入口，只给扫码页；有头 Edge 扫码一次后，后续 headless 运行才能复用这个已授权会话。所以这是"一次人工 + 长期自动"的方案。

**为什么账密没有成为主要兜底？**
实测（2026-12-08，用真实过期的 profile）：在登录态已失效的设备上提交账号密码，钉钉直接返回「请先登录」并拒绝，连授权环节都到不了。即使偶尔登录成功，授权页仍只给「扫码/点头像」，不会出现「立即登录」。所以**账密方案已从代码中移除**，真正的兜底是「头像 + 自动点客户端窗口」。

**为什么不能提交 `profile-edge/`**
里面是钉钉登录 cookie，泄露等于账号被登录。`.gitignore` 已排除，请勿 `git add -f`。

**找不到 Portal 地址**
断网后打开任意网页，跳转后的地址就是。

**启动 msedge 失败**
确认已安装 Microsoft Edge（Windows 10/11 自带）；`config.json` 里 `browserChannel` 必须为 `msedge`。

**重启后没有自动运行**
方式一依赖用户登录（Interactive）；方式二依赖启动文件夹。机器要能登录进桌面。

**调试截图会包含我的头像吗？**
失败时的调试截图（`need-scan.png` 等）包含钉钉页面内容。这些截图已被 `.gitignore` 排除、不会上传；认证成功后会**自动删除**。`setup.js` 现在直接在 Edge 窗口里显示二维码，不生成截图文件。

## 免责声明

本工具只用于自动化**本人账号**的认证操作，不改变网络结构、不绕过审计。请确认单位允许此类自动化脚本后再使用，风险自负。

## License

MIT
