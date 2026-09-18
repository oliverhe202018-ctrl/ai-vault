# SOP：DSH Web UI 开机自启动配置与后台部署

- **创建时间**：2026-09-04
- **分类**：运维/部署
- **关联标签**：#dsh #deepseek-harness #自启动 #windows #部署 #SOP

## 1. 背景与目标
在 Windows 宿主机上部署 DeepSeek Harness (DSH) Web UI，实现：
1. 开机后用户登录时静默自启动，无需手动启动命令行。
2. 绑定在 `http://127.0.0.1:3080/`，不弹黑框、不占用可见终端。
3. 自带防多开/端口检测机制与日志轮转。

## 2. 关键组件与路径
- **核心启动脚本**：`C:\Users\a2515\.dsh\scripts\start-dsh-web.ps1`
  - 启动前自动检查 3080 端口占用；若已在运行则跳过，避免冲突。
  - 调用 `C:\Users\a2515\AppData\Local\hermes\node\dsh.ps1 web --port 3080 --no-open`。
  - 输出与错误重定向至 `C:\Users\a2515\.dsh\dsh-web.log`。
- **无黑框自启动包装**：`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\DSH-Web-UI.vbs`
  - 使用 Windows Script Host (`WScript.Shell`) 的 `Run command, 0, False` 参数实现完全静默。
- **运行日志文件**：`C:\Users\a2515\.dsh\dsh-web.log`

## 3. 前置依赖与插件配置
在 `~/.dsh/profiles/web/package.json` 中配置插件时，注意若已加载聚合包 `@linxin666/dsh-web-ui-all`，不可在 `bundles` 中重复引入单体包（如 `@linxin666/dsh-client-ui-skin-center`），否则会触发 `duplicate loader entry id` 致命错误。
