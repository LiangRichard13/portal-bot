# portal-bot

深信服 AC 上网认证的自动登录工具（钉钉免扫码版）。

当单位网络在夜间被强制下线、需要每天重新用钉钉认证时，这个小工具可以在断网后自动完成认证，让你在外也能用 ToDesk / 远程桌面连回来。

> 纯本地运行：不需要大模型、不调用任何 AI 服务，断网时也能工作。

## 工作原理

深信服 AC 的钉钉登录本质是 OAuth。本工具用 Playwright 驱动一个无头浏览器（独立 `profile/`），按以下优先级自动完成认证：

1. **本机 SSO（最常见）**：PC 钉钉客户端在线时，钉钉网页通过本机登录状态直接识别用户，授权页通常直接出现「立即登录」按钮——无需扫码、无需密码；
2. **保存的登录态**：恢复 `profile/` 与 `login-state.json` 中的 cookie/localStorage；
3. **头像授权**：授权页出现「点击头像授权登录」时，点头像 → 点「立即登录」；
4. **账号密码重登**：以上都失效时，若配置了 `config.json` 的 `dingtalk.account/password`，自动切「账号登录」填手机号密码重新登录（授权页直接给「立即登录」或头像两种形态都支持）。

如果页面只剩二维码（登录态彻底失效且未配置账密），脚本会**直接放弃**并在桌面生成 `PORTAL_BOT_FAIL.txt`，不会卡住。

## 前置条件

- Windows 10 / 11
- [Node.js 18+](https://nodejs.org/zh-cn)（官网安装包一路下一步即可；装完用 `node -v` 验证）
- Chrome 或 Edge（Windows 一般自带 Edge，没有 Chrome 也能跑）
- 单位使用深信服 AC 的 Portal 认证，登录方式为钉钉
- **钉钉账号已设置过密码**（用于自动重登；从没设置过的，在钉钉手机端「设置 → 账号与安全 → 密码」里设置一次）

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
  "browserChannel": "chrome",
  "schedule": {
    "startTime": "07:00",
    "intervalMinutes": 15,
    "durationHours": 1.5
  },
  "dingtalk": {
    "account": "手机号",
    "password": "钉钉密码"
  }
}
```

> **Portal 地址怎么拿**：断网后随便访问一个网页，浏览器会跳转到认证页，复制地址栏里 `http://2.2.2.2/ac_portal/...` 开头的完整 URL。

也可以不写 `config.json`，改用环境变量 `PORTAL_URL`。

`checkIntervalMinutes` 为检查间隔（分钟），`browserChannel` 可填 `chrome` 或 `msedge`。

> `dingtalk` 字段用于登录态失效时的**自动重新登录**（账号密码方式，无需人工扫码）。密码以明文保存在本地 `config.json`——该文件已被 `.gitignore` 排除，请勿提交或分享给他人。

> `schedule` 控制夜间自动检查：`startTime`（HH:MM，默认 **07:00**）、`intervalMinutes`（重试间隔，默认 15）、`durationHours`（持续时长，默认 **1.5**，即到 08:30）。**为什么默认早上 7 点而非零点后立即重试**：0 点整是全网批量下线风暴，且凌晨时段钉钉服务端对"异常重连"的风控最严——实测凌晨多次快速登录会被拒绝并回退扫码页，成功率极低；早上 7 点后接近正常作息，成功率显著提高。权衡：凌晨至 7 点之间网络不会自动恢复（如需整夜恢复，可把 `startTime` 改回 `00:05` 并把 `durationHours` 设为 8）。修改后需以管理员重新运行 `install-admin-task.ps1`（方式一）或重启 daemon（方式二）才生效。

## 初始化与验证

先直接试一次（PC 钉钉客户端在线时，本机 SSO 会让它直接成功，**大概率无需扫码**）：

```bash
node portal-login.js --force
```

看到日志 `认证成功` 即已就绪。

如果日志显示「需要扫码」，再运行初始化：

```bash
node setup.js
```

- 若提示已检测到登录态，直接可用；
- 若提示需要扫码，桌面会**自动弹出**二维码图片，用手机钉钉扫它并在手机上点「确认登录」（每 45 秒自动刷新，共 6 轮，扫最新那张）。

登录态保存在 `profile/` 目录，**不要提交、不要分享**（里面是钉钉登录 cookie）。

## 验证

```bash
node portal-login.js --force
```

看到日志 `认证成功` 即正常。

## 部署为自动任务

两种方式**只能选一种**，不要同时开，否则断网时会争抢同一个浏览器 profile。

### 方式一：Windows 计划任务（推荐，不依赖常驻进程）

以**管理员身份**运行 PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File .\install-admin-task.ps1
```

会创建 `PortalAutoLogin` 任务：**登录时检查一次 + 每天早上 07:00 起每 15 分钟检查一次（持续 1.5 小时到 08:30，由 config.json 的 `schedule` 控制）**。默认早上 7 点而非凌晨，是为了避开凌晨时段钉钉对异常重连的严格风控（实测凌晨快速登录成功率极低）；其余时间零运行。

### 方式二：守护进程（不需要管理员）

```bat
cscript start-daemon.vbs
```

并把 `start-daemon.vbs` 和 `watchdog.vbs` 复制到启动文件夹：

```
%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\
```

- `daemon.js`：常驻进程；**启动时检查一次**，之后仅在 `schedule` 配置的窗口内按间隔检查（默认 07:00 起 1.5 小时），其余时间零活动
- `watchdog.vbs`：看门狗，daemon 挂掉后自动拉起

## 文件说明

| 文件 | 作用 |
|---|---|
| `portal-login.js` | 核心登录逻辑 |
| `dingtalk-login.js` | 钉钉账号密码登录模块（登录态失效时的自动重登） |
| `run-hidden.vbs` | 计划任务的隐藏运行入口（勿删，方式一依赖） |
| `setup.js` | 一次性初始化钉钉登录态 |
| `daemon.js` | 常驻守护（方式二） |
| `watchdog.vbs` | 看门狗（方式二） |
| `install-admin-task.ps1` | 创建计划任务（方式一） |
| `diagnose.js` | 诊断：汇总最近运行情况，排查"昨晚为什么没连上" |
| `config.example.json` | 配置模板 |
| `profile/` | 登录态，**切勿提交** |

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
很多人只用手机端钉钉，账号可能从未设置过密码。在钉钉手机端「设置 → 账号与安全 → 设置密码」设置一次即可，之后 `config.json` 的 `dingtalk.account/password` 自动重登才会生效。

**日志出现「需要扫码」**
钉钉登录态过期。运行 `node setup.js`（或双击 `setup.bat`）扫一次码即可。

**登录态无法长期保持、经常要求重新扫码**
钉钉除了 cookie，还会核对浏览器环境（设备指纹）。本工具每次启动的是新的浏览器实例，指纹与上次可能存在差异，因此钉钉可能仍要求重新验证。常见诱因：

- 开着 VPN / 代理，出口 IP 或网络环境发生变化；
- 钉钉自身的风控策略变化。

处理办法：在 `config.json` 里配置 `dingtalk.account/password`，登录态失效时脚本会自动用账密重新登录；若触发钉钉滑块/安全验证，仍需人工处理一次。若仍然频繁失效，建议走单位网络的 MAC 免认证或延长认证有效期。

脚本启动浏览器时已加 `--no-proxy-server` 直连，但若系统启用了 TUN / 全局代理，仍可能受影响。

**找不到 Portal 地址**
断网后打开任意网页，跳转后的地址就是。

**启动 chrome / msedge 失败**
确认已安装浏览器；或在 `config.json` 里把 `browserChannel` 改为 `msedge`。

**重启后没有自动运行**
方式一依赖用户登录（Interactive）；方式二依赖启动文件夹。机器要能登录进桌面。

**为什么不能提交 `profile/`**
`profile/` 里是钉钉登录 cookie，泄露等于账号被登录。`.gitignore` 已排除，请勿 `git add -f`。

**调试截图会包含我的头像吗？**
失败时的调试截图（`need-scan.png` 等）包含钉钉页面内容。这些截图已被 `.gitignore` 排除、不会上传；认证成功后会**自动删除**；扫码初始化完成后也会自动清理桌面与项目目录的二维码截图。

## 免责声明

本工具只用于自动化**本人账号**的认证操作，不改变网络结构、不绕过审计。请确认单位允许此类自动化脚本后再使用，风险自负。

## License

MIT
