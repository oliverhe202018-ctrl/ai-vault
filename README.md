# AI Vault

本地优先的 AI 长期记忆层：将多个项目的关键背景、决策、SOP、研究结论和会话归档为可检索、可关联的知识库，让 Agent 在执行任务前只读取最相关的证据，而不是重读整个项目。

## 核心能力

- **项目归档**：扫描工作区中的项目目录，只读取可读的文本与代码文件；自动跳过 `node_modules`、构建产物、密钥文件和二进制文件。Linux 下通过 `AI_VAULT_PROJECTS_ROOT` 环境变量指定项目根目录。
- **GitHub 导入**：输入公开仓库 URL（`https://github.com/user/repo`），浅克隆到临时目录后复用同一套扫描/入库规则，来源记录为 GitHub URL；仅支持公开仓库，限制仓库约 <500MB、克隆超时 60 秒。
- **结构化记忆**：将项目背景、决策、SOP、研究和知识笔记放入独立项目，并通过标签与 `[[双向链接]]` 建立关系。
- **三阶段索引检索**：先查本地索引，再锁定少量候选，最后只返回相关段落，提供已避免读取字节数的 A/B 证明。
- **Live Map**：以中心 Vault、彩色分类节点、按类型/环形/放射/力导向布局展示知识网络；默认 Rings 环形轨道支持平滑可辨的自动旋转（45~90s/圈），支持鼠标悬停、节点详情、面板操作等多原因暂停与无缝续播，提供独立自动旋转开关与减弱动态模式（prefers-reduced-motion）自适应。
- **自动桥接与三层项目路由**：本机常驻桥接守护进程（`bin/ai-vault-bridge.js`）增量采集 Codex CLI/Desktop、Trae CN / TRAE SOLO CN、Hermes Desktop、Antigravity 会话，经 `POST /api/sync/bridge/ingest` 与三层项目路由引擎（`routing-engine.js` + `config/project-aliases.json`）自动归属项目并幂等直入库；首页总览卡片实时展示直连入库统计与最近批次（`GET /api/sync/bridge/status`）。归档建议草稿队列已下线（写接口返回 `410 Gone`，保留历史 `archive_queue` 表只读留痕不删表）。
- **模型接口**：兼容 OpenAI Chat Completions 风格的上游或反向代理，可拉取 `/models`、选择模型、测试连接，并将 API Key 仅保存在本机。
- **会话同步**：从本地 `session-inbox/` 导入允许的 AI 会话导出文本，按来源和日期去重，生成待审核的记忆建议。
- **MCP 工具**：提供检索、上下文包、项目列表、归档队列与保存记忆工具，供支持 MCP 的 Agent 在任务前调用。
- **SQLite 存储（P3）**：`better-sqlite3` + WAL 模式，统一管理 projects/notes/chunks/links/audit_log/tokens；取代原 JSON 文件全量读写。
- **远程访问（P3）**：HTTPS + 多 token 认证（read/write/admin scope）+ 审计日志 + 滑动窗口限流。
- **Discord Bot（P3）**：slash 命令远端检索/保存/归档队列；guild 白名单；调用入审计。
- **Git 跨设备同步（P3）**：导出为 Markdown 文件树 → 私有仓库 → 冲突改 `.conflict.md` → 双向同步。
- **外部 Agent 桥接（P3）**：Open WebUI Function、Hermes Skill、通用 REST 客户端文档。

## 架构

```text
浏览器 UI (public/index.html)
        │ HTTP API (X-Vault-Token)
        ▼
Node.js 服务 (server.js)
 ├─ store.js (better-sqlite3 + WAL)
 │   ├─ vault.db                              # SQLite，统一存储
 │   │   └─ projects / notes / chunks (embedding BLOB)
 │   │   └─ links / tokens / audit_log / archive_queue / sync_config
 │   └─ vault_secrets.json                    # 模型 API Key，独立文件
 ├─ embedder.js + vector-store.js             # 向量索引（内存 hnswlib / 线性降级）
 ├─ 倒排索引（内存，从 SQLite chunks 重建）
 ├─ 会话收件箱：session-inbox/                 # 本机，不提交
 ├─ vault-export/                              # git 同步导出目录
 ├─ HTTPS + TLS（AI_VAULT_TLS_CERT/KEY）
 ├─ 限流：每 token 每 IP 60 req/min
 └─ 审计日志：写操作 / 认证失败 / 限流

MCP Server (mcp-server.js)         # HTTP API 客户端，无文件直写
 └─ search_vault / retrieve_evidence / get_context_pack /
    list_projects / get_archive_queue / save_memory

Discord Bot (discord-bot.js)       # 独立进程，slash 命令
 └─ /vault-search / /vault-save / /vault-queue

外部 Agent
 ├─ integrations/openwebui_ai_vault.py   # Open WebUI Function
 ├─ integrations/hermes_bridge.js          # Hermes Skill 协议
 └─ integrations/REST_API.md               # 通用 REST 文档
```

## 快速开始

### 1. 启动

要求：Node.js 18 或更高版本（better-sqlite3 需原生编译，Windows 需 Visual Studio Build Tools）。

```bash
cd ai-vault
npm install
npm start
```

打开 `http://localhost:3000`。Windows 也可以直接运行 `start.bat`（支持 `AI_VAULT_NODE` 环境变量指定解释器）。

**Linux 守护进程**：使用 systemd 替代看门狗轮询，安装方式见 [DEPLOY.md §10](DEPLOY.md#10-linux-systemd-守护接入)：

```bash
bash scripts/install-systemd.sh
systemctl enable --now ai-vault
```

**首次从 Phase 1/2 升级**：先跑 `npm run migrate`（dry-run 校验）→ `npm run migrate:apply`（写入 SQLite 并备份原 JSON）→ `npm start`（控制台打印一次性 admin token）。

### 2. 建立项目知识库

1. 在页面中点击 **扫描项目库** 或 **导入项目**，先选择本地或已配置的远程位置，再逐级进入要归档的目录。
2. 确认扫描结果后点击归档；系统按“机器/部署 + 绝对路径”建立项目，并只提取白名单中的文本/代码内容。
3. 在 **索引** 页重建索引；在 **证据 A/B** 或“查询 Vault”中验证只读取候选段落的节省量。
4. 在 **Brain · Live Map** 中按 `Rings`、`Force`、`Radial` 或 `By kind` 浏览关联关系。

#### 远程项目扫描

在 **设置 → 远程扫描位置** 添加 SSH 主机、显示名称和允许根目录。配置只保存在本机的 `vault-remote-hosts.json`，不会提交到 Git；远程命令固定通过 `ssh <target> sudo bash -s` 执行，且 UI/API 只能浏览配置过的根目录。目标主机需要可用的 `node`、免交互 SSH 和免密 `sudo`。每个实例首次启动会生成 `.ai-vault-instance-id`，同一路径位于不同机器时仍会得到不同项目身份。

#### 浏览器本地文件夹后台归档（待批准发布）

Windows / Linux 共用同一流程：预览按顶层目录显示候选文件数，可取消勾选目录；默认排除 `lib/`、`.github/`、`vendor/`、`third_party/`、依赖和构建目录。浏览器先按共用路径优先级选择最多 36 个文件，上传前显示“将归档 N 篇”；仅上传选定正文，每批最多 20 个、目标 JSON ≤1 MiB（单文件允许独立批次），服务端接收后返回，封存清单后后台串行归档，前端轮询进度与失败列表。全目录仍最多选择 36 篇来源笔记，另加一篇项目档案；未选中文件不会记为已归档。

断线或 524 后先查询任务状态；重新选择相同文件夹和相同候选清单即可续传，已接收文件不再上传，已归档内容按 SHA-256 去重。25 秒超时后先查询回执，仅对确认未接收文件按文件数及字节预算减半重试，最多降批 4 次。服务重启会把未完成的执行任务标记为中断，可点击重试继续。上传中的任务保留接收进度。已处理正文立即逻辑清除；闲置未完成任务 7 天过期，完成/过期后的元数据保留 30 天。接口需 write/admin 权限，任务归属创建令牌，每令牌最多 2 个未完成任务。旧 `/api/fs/scan-client` 同步入口返回 410，旧页面需刷新。

启动时幂等新增四张 `client_archive_*` 表，需要数据库目录可写；升级已有实例前须备份数据库。两端均无新增依赖或环境变量，`start.bat`、Windows watchdog、systemd 和 Docker 启动参数不变。接口、数据结构及本地验收见 [设计与测试记录](docs/client-archive-release-20261104.md)。当前仅本地实现，尚未部署。

### 3. 配置模型（可选）

在 **设置 → 大模型接口** 中添加一个 OpenAI 兼容连接：

- Base URL：例如 `http://127.0.0.1:8045/v1`；系统会补全 `/chat/completions`。
- API Key：只写入本机 `vault_secrets.json`，页面与导出均不会返回明文。
- 点击“从上游获取模型”，选择模型后保存并测试连接。

### 4. 接入 Agent（MCP）

将项目中的 `.mcp.json` 配置导入支持 MCP 的客户端，或手动以 `node mcp-server.js` 启动（跨平台配置可运行 `AI_VAULT_TOKEN=<token> node scripts/setup-mcp.js`，自动解析 node 路径并写入各工具配置）。建议的 Agent 流程：

1. 先调用 `retrieve_evidence`，检查索引并取得最相关的段落与节省量。
2. 仅依据返回证据完成任务；资料不足时明确说明 Vault 没有该信息。
3. 用户确认新的决策、SOP、背景或研究结论有长期价值后，先用 `list_projects` 确认目标，再调用 `save_memory`；必须传 `project_id`（精确 ID 或项目名称）。只有明确要写入个人 Vault 时才传 `personal-vault`，省略或无法匹配会报错，绝不会自动错投。
4. 在重要任务结束前调用 `get_archive_queue`（已收口为返回 `/api/notes/issues` 笔记质量与缺失字段问题清单），补齐缺失的类型、标签和链接；`propose_archive` 已随草稿队列一并下线。

## 远程访问（Phase 3）

### 独立数据盘（Linux/VPS）

可将整个 `/opt/ai-vault` 迁移到独立数据盘，保持代码、数据库、日志和备份路径不变。需要停服备份、复制校验、按 UUID 配置绝对挂载路径，并为 systemd 增加挂载依赖；只购买并挂载新盘不会释放系统盘空间。详见 [VPS 部署指南](DEPLOY-VPS.md)。此选项不改变 Windows 启动流程或环境变量。

### 启用 HTTPS

未配置 TLS 时服务仅绑 `127.0.0.1`；配置后自动绑 `0.0.0.0` 可被外部访问。

```powershell
# Windows：一键生成自签证书
pwsh -File scripts/gen-cert.ps1
# 跨平台：openssl
openssl req -x509 -newkey rsa:2048 -nodes -keyout certs/vault.key -out certs/vault.crt -days 825 -subj '/CN=vault.example.com'

# 启用 TLS
$env:AI_VAULT_TLS_CERT="$PWD\certs\vault.crt"
$env:AI_VAULT_TLS_KEY="$PWD\certs\vault.key"
node server.js
```

### Token 管理

启动时控制台打印一次性 admin token；在 Web UI **设置 → 远程访问与安全** 创建更多 token（read/write/admin scope），调用 `/api/*` 时需带 `X-Vault-Token` 头。详见 [REST_API.md](integrations/REST_API.md)。

### Discord Bot

```bash
export DISCORD_BOT_TOKEN=<bot token>
export DISCORD_ALLOWED_GUILD_IDS=<guild id>      # 白名单，逗号分隔
export AI_VAULT_SERVER=http://localhost:3000     # 或远程 https 地址
export AI_VAULT_TOKEN=<write scope token>
npm run discord
```

Slash 命令：`/vault-search`、`/vault-save`、`/vault-queue`。详见 [DEPLOY.md](DEPLOY.md)。

### Git 跨设备同步

```bash
# 配置远程仓库（admin scope）
curl -X POST "http://localhost:3000/api/sync/git/config" \
  -H "X-Vault-Token: $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"remoteUrl":"https://github.com/your/private-vault.git","branch":"main"}'

# 触发同步
npm run sync            # CLI 入口
# 或 POST /api/sync/git（admin scope）
```

冲突文件自动改名为 `*.conflict.md`，不丢数据；目标设备重建索引与向量。

### 外部 Agent 接入

| 框架 | 接入方式 |
|---|---|
| Open WebUI | [integrations/openwebui_ai_vault.py](integrations/openwebui_ai_vault.py) |
| Hermes / 自研 Agent | [integrations/hermes_bridge.js](integrations/hermes_bridge.js) |
| 任意 REST 客户端 | [integrations/REST_API.md](integrations/REST_API.md) |

## 数据与安全

运行数据、索引、会话导入、远程扫描配置和 API 密钥均为本机文件，已被 `.gitignore` 排除。请不要将 `vault.db`、`vault_secrets.json`、`vault-remote-hosts.json`、`.ai-vault-instance-id`、`session-inbox/`、`vault-export/`、`certs/` 上传到公共仓库。

### 审计与限流

- 所有写操作（save/delete/import/archive confirm/sync）与认证失败均入 `audit_log` 表
- admin scope 可通过 `GET /api/audit?limit=100&offset=0` 分页查询
- 每 token 每 IP 60 req/min 滑动窗口限流，超限返回 429

## 部署

- **通用部署手册**：[DEPLOY.md](DEPLOY.md) — TLS 证书生成、Discord 应用创建与权限、git 同步仓库配置、防火墙建议、Docker 部署
- **VPS 部署指南**：[DEPLOY-VPS.md](DEPLOY-VPS.md) — Linux VPS 完整部署流程（systemd 裸机部署 / Docker 部署），含 Caddy 反向代理、日志轮转、自动备份
- **部署检查清单**：[DEPLOY-CHECKLIST.md](DEPLOY-CHECKLIST.md) — 部署前后逐项检查，确保不遗漏关键步骤
- **部署经验记录**：[docs/deployment-notes.md](docs/deployment-notes.md) — 部署过程中的坑点、解决方案和经验教训

## 每日维护与自检（P0 治理）

服务内置每日维护调度（默认本地时间 04:00 起，每 10 分钟检查，当天只执行一次，重启后自动补跑）：

- **低价值扫描 + 新鲜度扫描**：自动执行并生成按日指纹幂等的复核提案（此前两个扫描脚本从未被任何调度器执行）。
- **每日自检告警**：近 24h 新增笔记数、同名标题簇占比、pending 提案积压三项阈值告警，写入 `audit_log`（action=`daily_maintenance_scan`），也可通过 `GET /api/maintenance/self-check`（admin）手动触发。
- **写入幂等**：`POST /api/notes/batch` 与 `POST /api/notes/import` 按 `project_id + contentHash` 精确去重，重复内容跳过或复用；所有写入路径强制计算 `notes.hash`。
- **标题簇折叠**：`POST /api/maintenance/title-cluster-collapse`（admin，默认 dry-run）对"会话 · "高置信快照簇自动标记 `supersedes_id`（原文不删、可回滚），其他同名簇仅生成复核提案；`GET /api/notes` 默认隐藏已折叠笔记（`includeCollapsed=1` 查看）。

相关环境变量（见 `.env.example`）：`AI_VAULT_DAILY_SCAN_HOUR`、`AI_VAULT_ALERT_MAX_DAILY_NOTES`、`AI_VAULT_ALERT_DUP_TITLE_RATIO`、`AI_VAULT_ALERT_PENDING_BACKLOG`。

## 全局项目进程地图（Progress Map）

服务内置按 `project_id + date` 聚合的进程地图：每日 04:30（`AI_VAULT_TIMEZONE`，默认 `Asia/Shanghai`）自动提炼当日归档活动为 1–3 句摘要，并支持人工编辑锁定、后续计划项五态（待启动/进行中/部分完成/阻塞/已完成）、`remaining_gaps` 维护与 `PROGRESS_MAP.md` 导出。

- 读取：`GET /api/progress-map?days=7|14|30|90`；导出：`GET /api/progress-map/export`
- 刷新：`POST /api/progress-map/refresh`；回填：`POST /api/progress-map/backfill`（admin，默认 dry-run，按 31 天分块入 jobs）
- 写入：`PUT /api/progress-map/daily/:projectId/:date`、`DELETE .../lock`、计划项 CRUD、建议 apply/dismiss
- MCP：`get_progress_map`、`list_plan_items`（只读）；`upsert_plan_item`、`update_daily_progress`（write scope）；`AI_VAULT_MCP_READONLY=1` 可隐藏并拒绝写工具
- 配额：全局 100 次/日、定时单项目 1 次/日、手动单项目 3 次/日；`is_locked=1` 的日摘要不会被定时任务覆盖

完整设计与接口契约见 [`docs/progress-map-design.md`](docs/progress-map-design.md)。

存量库升级到本版本后执行一次 hash 回填（**必须先重启服务到新代码**，否则旧进程的内存快照回写会把 hash 冲回空）：

```bash
node scripts/backfill-content-hash.js --dry-run  # 预览待回填数量
node scripts/backfill-content-hash.js            # 执行回填
# 数据目录分离的部署（如 VPS 的 /opt/ai-vault/data）需带前缀，否则误写代码目录默认库：
# AI_VAULT_DATA_DIR=/opt/ai-vault/data node scripts/backfill-content-hash.js
```

## 未来工作

更多平台连接器（Codex/Cursor/Windsurf 原生集成）、移动端友好界面、加密备份，详见 [ROADMAP.md](ROADMAP.md)。


## 自动桥接本地开发会话到云端 (Bridge Agent)

当 AI Vault 主服务部署在远程 VPS 时，通过本地常驻桥接代理增量采集 **Codex CLI/Desktop**、**Trae CN / TRAE SOLO CN**、**Hermes Desktop**、**Antigravity** 四类会话源，经三层项目自动路由推送至 `POST /api/sync/bridge/ingest` 直入库：

```bash
# 预览待推送会话（不写入）
node bin/ai-vault-bridge.js --dry-run --target https://avv.6543666.xyz

# 单次增量同步
node bin/ai-vault-bridge.js --once --target https://avv.6543666.xyz

# 后台常驻轮询（默认每 5 分钟一次，带单实例锁、指数退避与 5MB 日志轮转）
node bin/ai-vault-bridge.js --daemon
```

- **私有配置与游标目录**：Windows 默认位于 `%LOCALAPPDATA%\AIVault-bridge`（Linux/macOS 为 `~/.ai-vault-bridge`），包含 `config.json`、`bridge.token`（仅需 `write` scope）、`state.json`、`bridge.lock` 与 `logs/bridge-daemon.log`。旧版仓库根目录 `bridge-config.json` 已在 `.gitignore` 中排除。
- **Windows 开机/登录自启**：运行 `powershell -ExecutionPolicy Bypass -File scripts/setup-bridge-autostart.ps1` 注册计划任务 `AI Vault Bridge Daemon`（隐藏窗口后台常驻、自动解析绝对 `node.exe` 路径、异常自动重启）。
- **Linux 定时/守护选项**：可通过 `systemd --user` 常驻运行 `node bin/ai-vault-bridge.js --daemon` 或 crontab 定时执行 `--once`。
- **模型额度门禁与去重**：按 `project_id + contentHash` 幂等去重；内容增幅 >= 600 字符且冷却 >= 6h 才触发提炼（每日上限 80 次，Layer 2 灰区裁决每日上限 30 次），超额自动降级为仅存清洗正文，不丢会话。

## 向量诊断与修复（Windows / Linux）

启动只检查 SQLite 持久化向量，状态 `deferred` 表示模型按需加载，不代表索引丢失；不在启动时把所有向量载入 JS 内存或自动全量重建。两端均通过已认证的 `GET /api/system/vector-health` 查看扩展、512 维表结构、影子表行数、有效覆盖、孤立向量、未分块笔记、资源及最近失败。

“索引 → 检查/修复向量”先干跑，再以 SQLite backup 备份后分批回填，显示进度，可中断后重试续跑。API 干跑为 `POST /api/index/rebuild-vectors`，请求体 `{"dryRun":true}`；`coverage.missing` 只统计已有有效分块，`chunkPlan` / `plannedNewChunks` 另外列出待分块笔记。执行请求为 `{}`，可传 `batchSize`（1–64）及 `maxBatches`。保留失效笔记与孤立向量，不将全表向量数等同于有效覆盖；不支持 `force` 全量重嵌入。嵌入不可用返回 500 并写入失败记录，不能用 HTTP 200 当成功而忽略数量。

开发验证必须显式将 `AI_VAULT_DB`、`AI_VAULT_DATA_DIR`、`AI_VAULT_CACHE_DIR`、`AI_VAULT_INSTANCE_ID_FILE` 指向隔离目录。Windows 大副本建议放有足够空间的 D 盘；备份需要额外可用空间。`AI_VAULT_DATA_DIR` 同时承载遗留向量文件；模型缓存仍由 `AI_VAULT_CACHE_DIR` 指定。Node 与本机 better-sqlite3 原生 ABI 必须匹配；换 Node 后，应在使用同一运行时的隔离环境安装/验证依赖。Windows 可通过既有 `AI_VAULT_NODE` 明确启动解释器，Linux 使用 systemd 的实际 ExecStart 解释器。不得以删除校验或触发器绕过启动错误。

本次诊断及真实副本验收见 [诊断报告](docs/vector-diagnosis-2026-10-07.md) 和 [验证报告](docs/vector-verification-2026-10-07.md)。生产回填、VPS 路径恢复和服务重启需要另行批准；当前报告中的回填均已在副本执行。
# Linux 定时备份

Linux 定时备份使用 `scripts/backup-vault.sh`，依赖 sqlite3、gzip 和 util-linux 的 flock。新备份完成并通过压缩校验后才清理，按修改时间保留最新至少三份；源库不存在、空间不足、锁冲突或执行失败时保留全部旧备份并返回非零。`MIN_BACKUPS` 默认 3 且不能更小；日常/发布前快照的其余文件分别按 7/30 天轮转。`--dry-run` 只预览，不落文件。Windows 启动与守护脚本没有变更，Node 原生 ABI 必须与所选运行时一致。详细备份步骤见 [DEPLOY-VPS.md](DEPLOY-VPS.md)。

# 多模型池配置（Windows / Linux）

模型业务回复只读取 `message.content`；缺失、null 或空白内容按可重试错误交给路由处理，不显示推理文本。失败尝试仍统计上游报告的 completion/total token，reasoning token 单独记录且不重复相加。此行为两端一致，无新增启动配置。Linux 观察期的令牌 stdin 与备份权限命令见 [VPS 部署指南](DEPLOY-VPS.md)，核查与验证见 [2026-10-09 报告](docs/reasoning-memory-20261009.md)。

“设置 → 大模型连接”支持模型卡片、当前模型、启用和优先级、每日调用/Token 软上限及自动切换。自动切换默认关闭；单模型测试始终只测试选定模型。密钥仍仅保存在 `AI_VAULT_DATA_DIR/vault_secrets.json`，不进入数据库和导出。

首次访问模型配置时先以 SQLite backup 备份 `AI_VAULT_DB`（包含 WAL），随后幂等迁移旧配置；Windows/Linux 均需要数据库目录可写并预留一份数据库空间。没有新增依赖或启动环境变量。VPS 拉取新代码后需要重启；本次开发没有推送或部署。完整设计、用量计量边界和验证见 [多模型池说明](docs/model-pool-20261007.md)。
