# AI Vault 部署手册（Phase 3）

本手册覆盖：TLS 证书生成、Discord 应用创建与权限、Git 同步仓库配置、防火墙建议。

---

## 1. 前置准备

### 1.1 Node.js 与依赖

- Node.js ≥ 18（内置 `fetch`；推荐 20 LTS）
- Windows 需安装 [windows-build-tools](https://github.com/felixrieseberg/windows-build-tools) 或 Visual Studio Build Tools（better-sqlite3 原生编译用）
- 首次启动前安装依赖：

  ```bash
  npm install
  # Windows 若 sharp 加载失败（Phase 2 已知问题）：
  npm rebuild sharp
  ```

### 1.2 从 Phase 1/2 迁移到 SQLite（一次性）

```bash
# 1. 先 dry-run 校验
npm run migrate
# 输出示例：DRY-RUN 校验通过：将写入 2 projects, 47 notes

# 2. 确认无误后执行实际迁移
npm run migrate:apply
# 原 vault_data.json 重命名为 vault_data.json.migrated（备份）
# vault_index.json / vault_vectors.* 废弃，由 SQLite 统一接管

# 3. 启动服务
npm start
# 控制台打印：[AI Vault] admin token (首次显示，请保存): <32位hex>
```

---

## 2. TLS 证书生成

### 2.1 Windows（PowerShell）

```powershell
# 一键生成自签证书到 ./certs/
pwsh -File scripts/gen-cert.ps1
# 或指定参数
pwsh -File scripts/gen-cert.ps1 -CommonName vault.example.com -Days 825 -AltNames @('vault.example.com','10.0.0.5')
```

### 2.2 跨平台（openssl）

```bash
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout certs/vault.key -out certs/vault.crt -days 825 \
  -subj '/CN=vault.example.com' \
  -addext 'subjectAltName=DNS:vault.example.com,IP:10.0.0.5'
chmod 600 certs/vault.key
```

### 2.3 启用 TLS

```bash
# Linux/macOS
export AI_VAULT_TLS_CERT=$PWD/certs/vault.crt
export AI_VAULT_TLS_KEY=$PWD/certs/vault.key
# 配置后自动绑 0.0.0.0；未配置则绑 127.0.0.1（仅本机）
npm start

# Windows PowerShell
$env:AI_VAULT_TLS_CERT="$PWD\certs\vault.crt"
$env:AI_VAULT_TLS_KEY="$PWD\certs\vault.key"
node server.js
```

### 2.4 生产环境推荐

- 内网：使用内网 CA 签发证书，避免自签警告
- 公网：使用 [Let's Encrypt](https://letsencrypt.org/)（配合 certbot）或反向代理（nginx/Caddy 自动 TLS）
- Caddy 一行配置示例：

  ```caddyfile
  vault.example.com {
    reverse_proxy 127.0.0.1:3000
    # Caddy 自动申请并续期 Let's Encrypt 证书
  }
  ```

---

## 3. Token 管理

### 3.1 首次启动

控制台打印一次性 admin token 明文，立即保存。该 token 用于：

- 创建更多 token（write/read scope）
- 查询审计日志
- 吊销 token
- 触发 Git 同步

### 3.2 创建新 Token

```bash
# 创建 write scope token（用于 Discord bot / Open WebUI / Hermes）
curl -X POST "https://vault.example.com/api/tokens" \
  -H "X-Vault-Token: $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"discord-bot","scope":"write"}'
# 返回：{ "id":"tok-...", "name":"discord-bot", "plaintext":"<32位hex>", "scope":"write" }
# 明文仅此一次显示，请立即保存
```

### 3.3 在前端管理

进入 Web UI → 设置 → 远程访问与安全 → Token 管理（需在 localStorage 保存 admin token，UI 会自动注入到请求头）。

---

## 4. Discord Bot 部署

### 4.1 创建 Discord 应用

1. 访问 [Discord Developer Portal](https://discord.com/developers/applications)
2. New Application → 填写名称（如 `AI Vault Bot`）
3. Bot 选项卡 → Add Bot → 复制 **Token**（即 `DISCORD_BOT_TOKEN`）
4. Bot 选项卡 → 关闭 `PUBLIC BOT`（避免被陌生服务器拉入），勾选 `MESSAGE CONTENT INTENT`（slash 命令必需）
5. OAuth2 → URL Generator：
   - Scopes: `bot`、`applications.commands`
   - Bot Permissions: `Send Messages`、`Embed Links`、`Use Slash Commands`
   - 复制生成的 URL，在浏览器打开 → 选择目标服务器 → 授权

### 4.2 获取 Guild ID

1. Discord 设置 → 高级 → 启用「开发者模式」
2. 右键目标服务器 → 复制 ID（即 `DISCORD_ALLOWED_GUILD_IDS`，可逗号分隔多个）

### 4.3 启动 Bot

```bash
# 与 server 同机
export DISCORD_BOT_TOKEN=<bot token>
export DISCORD_ALLOWED_GUILD_IDS=<guild id>
export AI_VAULT_SERVER=http://localhost:3000
export AI_VAULT_TOKEN=<write scope token>
npm run discord
```

### 4.4 分离部署

若 bot 与 server 不同机，将 `AI_VAULT_SERVER` 改为远程地址（需配置 TLS）：

```bash
export AI_VAULT_SERVER=https://vault.example.com
export AI_VAULT_TOKEN=<write scope token>
```

### 4.5 Slash 命令

| 命令 | 参数 | 说明 |
|---|---|---|
| `/vault-search` | `query`, `project?`, `mode?` | 混合检索 Top-3 + 段落摘要 + confidence |
| `/vault-save` | `kind`, `title`, `content`, `tags?` | 写入并触发语义自动连线 |
| `/vault-queue` | — | 列出归档建议队列，按钮确认/丢弃 |

> 全局命令注册后需 ~1 小时生效；测试可用 guild 命令立即生效。

---

## 5. Git 同步配置

### 5.1 创建远程仓库

推荐使用 **私有** GitHub / GitLab / Gitea 仓库作为同步中枢：

```bash
# GitHub 示例
# Web 创建空仓库：https://github.com/new
# 私有仓库！公开仓库会泄露笔记内容
git clone git@github.com:your/private-vault.git
```

### 5.2 配置 sync_config

在 server.js 启动后，通过 UI 设置 → Git 同步填写：

- 远程仓库 URL：`https://github.com/your/private-vault.git`
- 分支：`main`
- 提交者名称：`vault-sync`
- 提交者邮箱：`vault@example.com`

或通过 API：

```bash
curl -X POST "https://vault.example.com/api/sync/git/config" \
  -H "X-Vault-Token: $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"remoteUrl":"https://github.com/your/private-vault.git","branch":"main","authorName":"vault-sync","authorEmail":"vault@example.com"}'
```

### 5.3 认证（HTTPS 仓库）

```bash
 # 推荐使用 Personal Access Token 而非密码
git config --global credential.helper store
echo "https://vault-sync:<PAT>@github.com" > ~/.git-credentials
chmod 600 ~/.git-credentials
```

或使用 SSH URL（`git@github.com:your/private-vault.git`），需在机器上配置 SSH key。

### 5.4 触发同步

```bash
# 通过 API
curl -X POST "https://vault.example.com/api/sync/git" \
  -H "X-Vault-Token: $ADMIN_TOKEN" -d '{}'

# 或直接 CLI
npm run sync
# 或带参数：node scripts/vault-sync.js --no-push  # 只 commit + pull
#          node scripts/vault-sync.js --import-only # 只从 vault-export 导回
#          node scripts/vault-sync.js --dry-run     # 只打印计划
```

### 5.5 冲突处理

`pull --rebase` 失败时，冲突文件会改名为 `*.conflict.md`（保留双方内容），不丢数据。
人工合并后删除 `.conflict.md` 即可，下次同步会重新纳入。

### 5.6 多设备同步流程

1. 设备 A：写入新笔记 → 触发 `sync/git` → push 到远程
2. 设备 B：启动前先 `git pull` vault-export（或通过 API 触发 `sync/git`）
3. 设备 B：触发 `sync/git` → 自动 pull + 导回 SQLite + push
4. 双方新增的笔记最终一致；冲突生成 `.conflict.md` 交人工合并

---

## 6. 防火墙建议

### 6.1 仅本机访问（默认）

未配置 TLS 时，server.js 绑定 `127.0.0.1`，外部完全无法访问。

### 6.2 内网访问（TLS 启用后）

```bash
# Linux ufw
ufw allow from 10.0.0.0/24 to any port 3000 proto tcp
ufw deny 3000/tcp  # 显式拒绝公网

# Windows 防火墙（PowerShell 管理员）
New-NetFirewallRule -DisplayName "AI Vault HTTPS" -Direction Inbound -LocalPort 3000 -Protocol TCP -Action Allow -RemoteAddress 10.0.0.0/24
```

### 6.3 公网访问（不推荐直连）

若必须公网，强烈建议：

- 反向代理（nginx/Caddy）+ 自动 TLS
- 仅暴露 443，不直接暴露 3000
- 限制 IP 白名单（云厂商安全组）
- 启用 audit_log 监控（`/api/audit`）
- 定期备份 vault.db

### 6.4 限流

内置每 token 每 IP 60 req/min 滑动窗口；超限返回 429 并入审计。
无需额外配置，但可在 server.js 顶部调整 `RATE_LIMIT_PER_MIN`。

---

## 7. 备份与恢复

### 7.1 数据备份

```bash
# SQLite 在线备份（不停服）
sqlite3 vault.db ".backup vault.db.bak.$(date +%Y%m%d)"

# 或简单复制（停服或低峰期）
cp vault.db vault.db.bak.$(date +%Y%m%d)
cp vault_secrets.json vault_secrets.json.bak.$(date +%Y%m%d)
```

### 7.2 同步仓库即异地备份

定期触发 `npm run sync`，vault-export/ 会推到远程私有仓库，作为天然异地备份。

### 7.3 恢复

```bash
# 关闭服务
# 用备份覆盖
cp vault.db.bak.20260731 vault.db
npm start
```

---

## 8. 健康检查与监控

### 8.1 健康端点

```bash
curl https://vault.example.com/api/tls-status
# { "tls": true, "host": "0.0.0.0", "port": 3000, "protocol": "https" }
```

### 8.2 审计日志监控

```bash
# 查看最近 50 条
curl "https://vault.example.com/api/audit?limit=50" -H "X-Vault-Token: $ADMIN_TOKEN" | jq '.entries[] | {ts: .timestamp, action, ip, token: .token_name}'
```

可定期拉取审计日志到外部 SIEM（ELK / Splunk / Loki）做异常告警。

---

## 9. Docker 部署

仓库已内置多阶段 `Dockerfile`（node:22，builder 编译原生依赖 + 预热嵌入模型，runtime 精简镜像非 root 运行）：

```bash
# 1. 构建并启动（构建期需访问 npm registry 与 HuggingFace，模型经 sha256 校验）
docker compose up -d --build

# 2. 获取初始 admin token（首启自动生成，写入数据卷）
cat ./data/.vault-token
# 或：docker exec ai-vault-server cat /data/.vault-token

# 3. 验证
curl http://127.0.0.1:3000/api/health
```

要点：

- **数据持久化**：`./data` 目录整体挂载为 `/data`（`AI_VAULT_DATA_DIR`），内含 vault.db / vault_secrets.json / .vault-token / logs / session-inbox / vault-export。不要单独文件挂载 vault.db——WAL 伴生文件（-wal/-shm）会因此留在容器层，强杀即丢数据。
- **网络暴露**：compose 默认 `127.0.0.1:3000:3000`，公网入口必须经 Nginx/Caddy 反代终止 TLS。容器内绑 `0.0.0.0` 是端口映射的技术前提，不代表直接暴露；无 TLS 绑非回环地址时服务启动日志会打印显著安全警告。
- **Discord bot**：服务块以注释保留在 compose 文件中，按需启用（token 走环境变量，勿写入文件）。
- **镜像卫生**：`.dockerignore` 已排除全部密钥/数据/本地配置文件；`docker history ai-vault:latest` 可随时抽查镜像层。

---

## 10. Linux systemd 守护接入

与 Windows 看门狗（`scripts/vault-watchdog.ps1`）共用同一份判定核心 `scripts/watchdog-core.js`，无 systemd 轮询脚本：

| systemd 钩子 | core 模式 | 语义（与 Windows 看门狗对齐） |
|---|---|---|
| `ExecStartPre` | `prestart` | 端口被占用即阻断启动、unit 记失败并留 journal；**不杀任何进程**（外来/残留一视同仁） |
| `ExecStartPost` | `verify` | 指数退避就绪探测：同一份路由契约 + 版本钉（`--expected-version git` 每次运行解析 HEAD，等价任务B版本钉死） |
| `Restart=on-failure` | — | 崩溃/契约失败自动拉起，替代看门狗轮询循环 |

安装（会先用 `watchdog-core resolve-node` 权威解析 node 路径再渲染 unit）：

```bash
# 系统级（需 sudo）
bash scripts/install-systemd.sh
# 或用户级（免 sudo；开机自启需 loginctl enable-linger $USER）
bash scripts/install-systemd.sh --user
# 自定义端口 / 数据目录
bash scripts/install-systemd.sh --port 3000 --data-dir /var/lib/ai-vault
# 卸载
bash scripts/install-systemd.sh --uninstall
```

安装后：

```bash
systemctl enable --now ai-vault
journalctl -u ai-vault -f          # 用户级: journalctl --user -u ai-vault -f
cat /var/lib/ai-vault/.vault-token # 首次启动生成的 admin token（数据目录下）
```

注意：unit 中的 `@VAULT_ROOT@` 等占位符由安装器渲染；手改 `deploy/ai-vault.service` 后需重跑安装器。

### 10.1 会话自动桥接（auto-bridge）在 Linux 上的行为

`bin/ai-vault-bridge.js`（及 `lib/bridge-parsers.js`）增量扫描本机 **Codex**、**Trae CN / TRAE SOLO CN**、**Hermes Desktop**、**Antigravity** 四类会话源，并经 `POST /api/sync/bridge/ingest` 直连入库。在 Linux 上：

- **Codex**（`~/.codex`）、**Trae memory**（`~/.trae-cn/memory`）与 **Antigravity**（`~/.gemini/antigravity`）使用 dotfile 路径，跨平台可用。
- **Hermes Desktop**（`%LOCALAPPDATA%/hermes` / `~/.hermes`）与 Windows `AppData` 路径在无对应目录时由 `existsSync` 守卫静默跳过，不崩溃。
- 服务端（Linux VPS）通常不运行这些桌面工具，由开发机（Windows 通过 `scripts/setup-bridge-autostart.ps1` 注册计划任务 `AI Vault Bridge Daemon`，或 Linux 通过 `node bin/ai-vault-bridge.js --daemon`）向远程 `https://<domain>/api/sync/bridge/ingest` 推送。

---

## 11. 故障排查

| 症状 | 排查 |
|---|---|
| 启动报错 `better-sqlite3 未安装` | `npm install better-sqlite3`；Windows 需 Build Tools |
| 控制台不打印 admin token | 已存在 token；查 `sqlite3 vault.db "SELECT * FROM tokens"` |
| API 返回 401 | token 缺失/无效；前端设置页重新粘贴；后端查 audit_log |
| API 返回 403 | scope 不足；read token 不能写，需创建 write/admin token |
| API 返回 429 | 触发限流；等待 1 分钟或调整 `RATE_LIMIT_PER_MIN` |
| Discord bot 无响应 | 检查 `DISCORD_BOT_TOKEN` / `DISCORD_ALLOWED_GUILD_IDS`；确认 guild ID 在白名单 |
| Git 同步失败 | 检查 `sync_config.remote_url`；确认本机有 git 凭证；查看 `.conflict.md` |
| 向量检索不可用 | `npm run` rebuild-vectors；检查 sharp 是否加载成功（Windows 常见） |
