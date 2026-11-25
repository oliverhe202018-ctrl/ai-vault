# AI Vault 本地多工具自动桥接、三层项目自动路由与草稿下线改造设计方案

> 状态：阶段 1 设计稿（只读调研完成，待拍板后进入阶段 2 实施）
> 适用范围：Windows 本机多工具会话采集 + 生产站点 `https://avv.6543666.xyz`（119 节点）
> 安全基线：不触碰 175 节点；不回退 `http://localhost:3000`；不输出或提交任何令牌明文；不直接裸 SQL 修改生产数据库业务数据。

---

## 1. 只读调研基线（事实盘点）

### 1.1 本机 AI 工具会话源盘点（Windows 本机）

#### A. 现有桥接代码缺陷（`bin/ai-vault-bridge.js` 与 `scripts/auto-bridge.js`）

1. **`bin/ai-vault-bridge.js`（本地 CLI 推送器）**
   - 仅做非递归 `fs.readdirSync`，且扩展名过滤为 `/\.(json|txt|md|log)$/i`，漏掉 `.jsonl` 与 `.jsonl.zst`（Codex 实际格式）。
   - 目录配置已过时或与本机真实路径不匹配：`%APPDATA%\TRAE SOLO CN\sessions` 与 `%APPDATA%\TRAE CN\sessions` 不存在；`%LOCALAPPDATA%\Hermes\sessions` 仅存 2026-06 遗留的 `request_dump_*.json`，未读取现行 `state.db`；完全未支持 Antigravity。
   - 无客户端增量游标与内容哈希缓存，每次重扫全部文件。
   - 推送至 `POST /api/sync/bridge/push` 时，服务端 `server.js:4047` 对 `item.filename` 执行 `path.basename(...)` 并直接写入 `session-inbox/{source}/{safeFilename}`，导致工作区路径和项目提示信息彻底丢失。
2. **`scripts/auto-bridge.js`（服务端/本地共用的桥接脚本）**
   - 仅在同机部署时有意义（依赖本机 `HOME`），无法作为远程 VPS 的采集端。
   - 解析 Codex `.jsonl` 与 `memories/`，但不支持 `.jsonl.zst` 与 `state_5.sqlite`。
   - 写入路径固定为 `session-inbox/{source}/{file}.md`（2 层），而 `server.js:2166` 的 `sessionSourceAndProject` 要求 `parts.length > 2` 才会提取 `projectHint`，导致所有桥接文件在 `runSessionSync` 中退化为 `projectHint=''` 并落入 `personal-vault`。
   - 不支持 Antigravity 与 Hermes `state.db`。

#### B. 四类本机工具真实存储盘点

| 工具 | 真实存储位置 | 文件格式 | 可用元数据与解析可行性 | 最近活跃时间与体量 |
| --- | --- | --- | --- | --- |
| **Codex CLI / Desktop** | `~\.codex`（软链接至 `G:\DevCache\.codex`）<br>`sessions\YYYY\MM\DD\rollout-*.jsonl(.zst)`<br>`archived_sessions\*.jsonl.zst`<br>`session_index.jsonl`<br>`state_5.sqlite` | JSONL + Zstd 压缩 JSONL + SQLite | `state_5.sqlite` 的 `threads` 表含 `id, title, cwd, rollout_path, created_at, updated_at, archived, git_branch, git_origin_url, first_user_message, model, project_id`。本机 Node `v24.15.0` 原生 `zlib.zstdDecompressSync` 可直接解压 `.zst`。 | 截至 `2026-11-25`；`threads` 共 **536** 条，`session_index.jsonl` **468** 行，active **8** `.jsonl` + **4** `.zst`，archived **2** `.zst`，`memories/` **9** `.md`。 |
| **Trae CN / TRAE SOLO CN** | `~\.trae-cn\memory\projects\<encoded-workspace>\YYYYMMDD\session_memory_*.jsonl`、`topics.md`、`project_memory.md`<br>`%APPDATA%\Trae CN\User\workspaceStorage\<id>\workspace.json` 与 `state.vscdb`<br>`%APPDATA%\TRAE SOLO CN\User\workspaceStorage\` | JSONL + Markdown + SQLite (`state.vscdb`) | `~/.trae-cn/memory/projects/*` 目录名即编码后的工作区路径（如 `-d-project-ai-vault--p2-...`），`session_memory_*.jsonl` 含 `intent, actions, outcome, learned, message_summary_time`；`workspace.json` 含 `folder` URI。注意：`TRAE SOLO CN\ModularData\ai-agent\database.db` 为加密库（普通 SQLite 打开报 `file is not a database`），不作为明文解析源。 | 截至 `2026-11-04`；`memory/projects` 共 **255** 个 `.jsonl`/`.md` 文件；`Trae CN` 9 个工作区，`TRAE SOLO CN` 8 个工作区。 |
| **Hermes Desktop** | `%LOCALAPPDATA%\hermes\state.db`<br>`%LOCALAPPDATA%\hermes\profiles\<name>\state.db`<br>`%LOCALAPPDATA%\hermes\desktop\sessions.json`<br>`%LOCALAPPDATA%\hermes\memories\MEMORY.md`<br>`%LOCALAPPDATA%\hermes\sessions\request_dump_*.json`（历史） | SQLite + JSON + Markdown | 主库 `state.db` 的 `sessions` 表含 `id, source, model, started_at, ended_at, message_count, cwd, title, git_repo_root, profile_name`，`messages` 表含 `session_id, role, content, tool_name, timestamp`。多 profile（如 `trader`, `agm`, `citylord`, `qwen-coder`）各自有独立 `state.db`。 | 主库截至 `2026-11-24`：**1,537** 个会话（`has_cwd=498`, `has_title=714`）、**138,415** 条消息；`trader` profile 截至 `2026-11-25`（50 个会话）、`agm` (3)、`citylord` (1)、`qwen-coder` (1)；旧 `request_dump` 156 个（至 2026-06）。 |
| **Antigravity** | `~\.gemini\antigravity\conversation_summaries.db`<br>`~\.gemini\antigravity\conversations\*.db`（及 `.pb`）<br>`~\.gemini\antigravity\brain\<conversation_id>\*.md` | SQLite + Protobuf BLOB + Markdown | **可稳定解析**：`conversation_summaries.db` 含 `conversation_id, title, preview, step_count, last_modified_time, workspace_uris`（JSON 数组如 `["file:///d%3A/project/by"]`）, `status, project_id, last_user_input_time`。单个 `conversations\<id>.db` 的 `steps` 表含 `idx, step_type, status, metadata, step_payload`；实测纯 JS protobuf wire 解析器可从 `step_type` 14/15/132 的 `step_payload` 稳定提取 UTF-8 用户输入、助手 Markdown 回复与文件路径；`brain\<id>\` 下另有结构化工件（`task.md`、`implementation_plan.md`、`walkthrough.md`）。 | 截至 `2026-11-24`：`conversation_summaries.db` **200** 条；`conversations\` **165** 个 `.db` + 35 个 `.pb`；`brain\` 201 个目录（107 个含 `.md` 工件）。 |

### 1.2 线上 119 节点现状盘点（只读统计）

1. **`archive_queue` 总量与分布（总计 1,995 条）**
   - 按 `status`：`accepted = 1,200`、`superseded = 432`、`pending = 362`（跨度 `2026-08-04` ~ `2026-11-25`）、`confirmed = 1`（`2026-08-04`, `onboarding-check`）、`rejected = 0`。
   - **`pending`（362 条）按用途与 `source` 细分（关键发现）**：
     - **运维巡检建议（`should_archive = 0`，共 211 条）**：`auto-low-value-scan = 172`、`auto-freshness-scan = 37`、`auto-title-cluster-scan = 1`、`ai-agent-archive = 1`。此类并非会话知识草稿，而是周期性低价值清理/时效性复核提示，**不应直接转为正式知识笔记**。
     - **知识归档草稿（`should_archive = 1`，共 151 条 `pending` + 1 条 `confirmed` = 152 条）**：`agent-propose = 108`、`auto-trigger = 40`、`idle = 2`、`onboarding-check = 2`（1 pending + 1 confirmed）。
   - **`pending` 字段完整度（362 条）**：`title` 362 条、`summary` 349 条、`project_id` 非空 345 条（`null` 17 条，另有 1 条指向无效/别名 ID `ai-vault`，**27 条指向已合并项目 `workspace-24415956b727` (`city-lord-app`, `merged_into='workspace-3a79b2006565'`)**）、`inferred_project_id` 19 条（high 15 / medium 2 / low 2）、`trigger_event` 253 条、`queries_json` 253 条、`tags` 362 条。

2. **`projects` 现状与画像数据基础（共 22 条记录：20 个活跃项目 + 2 个已合并项目）**
   - **已有充分笔记基础的项目（17 个，37 ~ 3,667 条笔记）**：
     `personal-vault` (3,667)、`ai-trader` (481)、`抗衰` (199)、`city-lord` (194)、`by` (120)、`Sanya-project` (120)、`wwtp-ai-copilot` (103)、`多agent交易桌` (99)、`wangsheng-monorepo` (86)、`earthgame` (76)、`majiang-copilot` (62)、`fangyan-yuyin` (51)、`eth-ol` (51)、`公众号` (40)、`sb` (39)、`AI-直播` (37)、`dajing-drama-studio` (37)。
     注：`majiang-copilot` 虽有 62 条笔记，但当前 `bg_count=0`、`pin_count=0`、`description=""`，其画像需退化为高频标签 + 标题关键词 + 质心向量。
   - **已标记合并的零笔记项目（2 个）**：`wangsheng`（`project-1787335804615`, `merged_into = workspace-ac306bc59bfb` 即 `wangsheng-monorepo`）、`city-lord-app`（`workspace-24415956b727`, `merged_into = workspace-3a79b2006565` 即 `city-lord`）。路由与历史消化必须透传 `merged_into` 到规范目标项目，避免写入已废弃壳项目。
   - **活跃零笔记项目（3 个）**：`tongtu`（`project-1787154631852`）、`ai标注`（`project-1790170722396`）、`Foundry`（`project-1793708641935`）。这 3 个项目均无历史笔记、无 `description`、无 `location_json`，无法从历史笔记提取高频词画像，第二层比对需显式标注冷启动保护，主要依赖第一层硬信号（路径/别名）入库。

3. **远程同步与模型配置现状**
   - `sync_settings`：`enabled = 1`，`ai_refinement = 1`；`sync_state.last_run_at = 2026-11-25T02:40:33.880Z`，`files_json` 约 45KB，`session-inbox/` 现有 18 个历史文件。
   - `chat_model_pool` 已启用 2 个模型（`gemini-4-hydrogen-high`、`agnes-3.0-flash`），供 `refineSessionSummary`（`server.js:2202`）调用。
   - **架构隐患**：`runSessionSyncInner`（`server.js:2279`）在有新增/更新时直接调用全量快照回写 `saveData(data)`，不仅大库开销高，且违反 `AGENTS.md` 数据库写入完整性原则（异步长耗时期间若旁路写入新笔记，旧快照回写会带来状态不一致风险）。改造时必须切换为单条/小批 `store.saveNote(...)` + 增量索引/向量更新。

### 1.3 归档建议草稿功能全链路影响面盘点

| 层级 | 涉及文件与位置 | 依赖点说明 |
| --- | --- | --- |
| **前端 UI (`public/`)** | `public/index.html` (`100-144`, `756-1048`, `1174-1180`)<br>`public/system-overview.js` (`218-226`) | 首页系统总览卡片拉取 `/api/archive/proposals/summary` 与 `/api/archive/proposals`；右侧 `#openArchiveInbox` 按钮与 `#archiveInboxDialog` 弹窗；顶部 `#lowValueReviewBadge`；`#/archive?...` hash 路由；`copyMcp` 文案提及草稿队列；`system-overview.js` 健康检查读取 `/api/archive/proposals`。 |
| **后端路由与任务 (`server.js` 等)** | `server.js` (`2185-2189`, `2931-2934`, `3631-3896`, `4478-4510`, `4656-4663`, `4721-4780`, `5089-5283`, `5286-5302`, `5403-5486`)<br>`low-value-scan.js`、`freshness-scan.js`、`title-cluster-collapse.js`、`onboarding.js` | `/api/archive/proposals*` 全套 CRUD/accept/accept-batch/review-candidates 路由；`buildSystemOverview` 返回 `proposals`；`maybeTriggerArchiveProposal`（30s hook）与 `archiveTriggerSweep`（60s 巡检）；`runScheduledArchiveQueueMaintenance`；`maybeRunDailyMaintenanceScans` 调低价值/新鲜度扫描写入 `archive_queue`；`/api/notes/distill-sop` 与 `/api/onboarding/check` 写入 `archive_queue`；`runDailySelfCheck` 统计 `pendingProposals`。 |
| **存储层 (`store.js`)** | `store.js` (`241-260`, `419-460`, `1284-2175`) | `archive_queue` 与 `archive_review_candidates` 建表、索引与全套读写/去重/审阅状态机函数。 |
| **MCP 与外部集成** | `mcp-server.js` (`268-297`, `330-332`, `385-396`, `440`)<br>`discord-bot.js` (`195-243`)<br>`integrations/hermes_bridge.js` (`106`) | `mcp-server.js` 暴露 `propose_archive`（写 `POST /api/archive/proposals`）和 `get_archive_queue`（聚合 `/api/notes/issues` 与 `/api/archive/proposals`），并在 `initialize.instructions` 中要求 Wrap-up 调用；`discord-bot.js` `/vault-queue` 与 `hermes_bridge.js` `vault_queue` 调用上述 API。 |
| **文档与 Agent 规则** | `AGENTS.md`、`README.md`、`AGENT_API.md`、`AI_VAULT_INTEGRATIONS.md`、`integrations/REST_API.md`、`integrations/codex-mcp-config.toml`、`onboarding.js` | 指导 Agent 在不确定时调用 `propose_archive`、结束时调用 `get_archive_queue`。注：`C:\Users\a2515\.codex\AGENTS.md` 已以 `vault-save.js` 直写为主，未依赖 `propose_archive`。 |

---

## 2. 总体架构与核心改造原则

```text
[本机 4 类 AI 工具存储]
  Codex (.jsonl / .zst / state_5.sqlite)
  Trae CN / SOLO (memory/*.jsonl + workspace.json)
  Hermes (state.db + profiles/*/state.db)
  Antigravity (conversation_summaries.db + conversations/*.db protobuf + brain/*.md)
          │
          ▼  (Windows 常驻桥接代理: 增量游标 + 结构化提取 + 元数据保留)
  HTTPS POST /api/sync/bridge/ingest  (独立 write token + batchId)
          │
          ▼  (线上 119 节点服务端管道)
  [低价值/寒暄预过滤] ──► [三层项目自动路由引擎] ──► [内容/会话幂等去重]
                                │                         │
                                ├─ 命中 Layer1 (硬信号)    ├─ 已有同 sourceSessionId → 原地增量更新(若内容变化)
                                ├─ 命中 Layer2 (画像比对)  └─ 命中 project_id+hash → 跳过/复用
                                └─ 兜底 Layer3 (personal-vault + auto-routed:fallback)
                                                          │
                                                          ▼
                                          [AI 提炼 refineSessionSummary (按增量触发)]
                                                          │
                                                          ▼
                                          [store.saveNote + 增量向量/实体入队 + 审计日志]
```

核心原则：
1. **元数据不丢失**：桥接端与接收端全程保留 `sourceTool`、`sourceSessionId`、`workspacePath`、`folderName`、`title`、`sessionUpdatedAt`、`clientBatchId`，不再将文件扁平化为 `basename`。
2. **解析一次、提炼一次**：统一在客户端完成二进制/压缩/Protobuf/SQLite 提取并规范化为纯文本 Markdown 与结构化元数据；服务端只在内容实质增长（满足最小增量字符阈值与冷却窗口）时才调用一次 `refineSessionSummary`，杜绝重复解析与重复扣模型额度。
3. **直入库替代草稿队列**：新会话与 Agent 主动总结统一通过三层路由与幂等机制直接写入 `notes`（带上精确 `source`、`auto-routed:*` 标签与可回滚 `batchId`），不再经过 `archive_queue` 人工积压。

---

## 3. 本机常驻桥接代理方案（Local Bridge Daemon）

### 3.1 独立令牌与安全配置
- **专用令牌**：在生产库单独签发 `write` scope 令牌（命名如 `local-bridge-daemon-20261125`），**绝不复用** `codex-mcp-20261125` 或 `web-admin-20261125`。
- **凭据存储**：保存于 `%LOCALAPPDATA%\AIVault-bridge\bridge.token`（或 Windows Credential Manager / 严格 NTFS ACL 仅当前用户可读，禁用继承），禁止写入仓库目录、禁止通过命令行参数 `--token` 传递（防止进程列表与日志泄露），禁止在 stdout/stderr 打印任何前/后缀或明文。
- **配置分离**：非敏感配置写入 `%LOCALAPPDATA%\AIVault-bridge\config.json`（含 `targetServer: "https://avv.6543666.xyz"`、扫描周期、静默冷却窗口、别名映射文件路径、开启的适配器列表）。

### 3.2 四类工具适配器与增量游标

客户端状态统一持久化至 `%LOCALAPPDATA%\AIVault-bridge\state.json`（按 `{sourceTool}:{sourceSessionId}` 记录 `lastSourceUpdatedAt`、`lastMessageCount`、`lastExtractedHash`、`lastPushedAt`、`remoteNoteId`）：

1. **Codex 适配器 (`codex`)**
   - 读取 `~\.codex\state_5.sqlite`（只读 `file:...?mode=ro` 打开，避免锁冲突）获取 `threads` 元数据（`id`, `title`, `cwd`, `rollout_path`, `updated_at`, `git_origin_url`, `first_user_message`），并补充读取 `session_index.jsonl`。
   - 对 `rollout_path` 支持普通 `.jsonl` 与 `.jsonl.zst`（使用 Node 内置 `zlib.zstdDecompressSync` 解压，超过 5MB 单文件流式截取或分块提取对话文本，忽略大段工具原始 stdout 噪音，保留用户指令、关键助手结论与文件变更列表）。
   - 仅当 `updated_at` 推进或 `rollout_path` 的 `mtime/size` 变化且距上次推送超过活跃会话防抖窗口（默认 5 分钟，避免敲字过程每分钟触发远程 LLM）时才入队。
2. **Trae CN / TRAE SOLO CN 适配器 (`trae`)**
   - 扫描 `~\.trae-cn\memory\projects\<encoded-dir>\`：
     - 优先读取每个项目文件夹中的工作区还原信息：结合 `%APPDATA%\Trae CN\User\workspaceStorage\*\workspace.json` 与 `TRAE SOLO CN\User\workspaceStorage\*\workspace.json` 建立 `<encoded-dir>` 到真实 `folder` URI（如 `D:\project\ai-vault`）的映射；无法反查时通过编码规则解析末段项目目录名。
     - 增量读取 `YYYYMMDD\session_memory_*.jsonl`（提取 `intent` / `actions` / `outcome` / `learned`）以及变更后的 `project_memory.md` / `topics.md`。
   - 明确跳过加密的 `TRAE SOLO CN\ModularData\ai-agent\database.db`，避免无效报错噪音。
3. **Hermes Desktop 适配器 (`hermes`)**
   - 只读连接 `%LOCALAPPDATA%\hermes\state.db` 及所有 `%LOCALAPPDATA%\hermes\profiles\*\state.db`（排除测试/临时空库）。
   - 按 `sessions.ended_at / started_at / message_count` 做增量水位扫描，关联 `messages` 表按时间顺序聚合 `user`/`assistant` 对话（对 `tool` 消息仅保留工具名与精简结果，防止 13.8 万条消息全量膨胀）。
   - 元数据直接提取 `cwd`、`git_repo_root`、`title`、`profile_name`（如 `trader` 可作为高权重项目线索）。
   - `%LOCALAPPDATA%\hermes\sessions\request_dump_*.json` 作为一次性历史冷归档源（推完即标记游标跳过）。
4. **Antigravity 适配器 (`antigravity`)**
   - 只读读取 `~\.gemini\antigravity\conversation_summaries.db` 获取 `conversation_id`, `title`, `preview`, `step_count`, `last_modified_time`, `workspace_uris`（解码 `file:///d%3A/...` 为 `D:\...`）。
   - 对 `step_count` 或 `last_modified_time` 有增长的会话，只读打开 `conversations\<conversation_id>.db`：使用经验证的纯 JS Protobuf Wire Reader 解析 `steps` 表中 `step_type IN (14, 15, 132)` 的 `step_payload` BLOB，提取用户输入、助手 Markdown 回复与引用的工作区路径。
   - 若 `brain\<conversation_id>\` 下存在 `task.md` / `implementation_plan.md` / `walkthrough.md`，将其作为结构化摘要附录合并进同一会话文档（高信息密度，可显著提升后续检索质量）。

### 3.3 常驻保活、防重入与日志轮转（Windows Task Scheduler）

沿用仓库已有 `scripts/vault-watchdog.ps1` 与 `scripts/setup-autostart.ps1` 的成熟范式：
1. **单实例防重入**：桥接守护进程启动时申请 Windows 命名互斥锁 `Local\AI-Vault-Bridge-Daemon`（或 Node 侧互斥锁文件 + PID 存活探测），若已有实例运行则静默退出，防止计划任务重复拉起。
2. **计划任务配置（`scripts/setup-bridge-autostart.ps1`）**：
   - Trigger：`AtLogOn`（当前用户登录后自启，交互会话/后台隐藏窗口 `-WindowStyle Hidden`）。
   - Action：固定解析 Node 24 绝对路径（`C:\Program Files\nodejs\node.exe`）运行 `bin\ai-vault-bridge.js --daemon`。
   - Settings：`AllowStartIfOnBatteries`、`DontStopIfGoingOnBatteries`、`StartWhenAvailable`、`ExecutionTimeLimit = 0`、`MultipleInstances = IgnoreNew`、`RestartCount = 3`、`RestartInterval = 1m`。
3. **内部调度与退避**：
   - 常驻循环每 **5 分钟**（可配置）扫描一次本地增量；当单次网络异常（如 5xx/超时）时按指数退避（30s -> 1m -> 5m -> 15m 上限）；遇到 `401/403` 立即熔断告警并暂停推送，等待修复，避免无效刷屏。
   - 使用原生 `http/https` 分批推送，单批限制 `<= 10` 条且 `<= 1.5MB`（远低于服务端 50MB 与 30MB/min 限流阈值），并支持 gzip 压缩请求体。
4. **日志轮转**：日志写入 `%LOCALAPPDATA%\AIVault-bridge\logs\bridge-daemon.log`，单文件超过 **5MB** 时按 `.1`、`.2`、`.3` 自动滚动覆盖，严禁输出任何 token 或完整会话隐私正文。

### 3.4 与远程「会话同步与每日记忆优化」的衔接（防重复解析与防重复扣额度）

当前线上 `maybeRunDailySync` 每 24 小时扫描 `session-inbox/` 并执行 `runSessionSyncInner`，同时 `POST /api/sync/bridge/push` 在写入 `session-inbox/` 后也会异步触发 `runSessionSync`。为避免**双重解析、双重存储、双重模型扣费**：

1. **新增结构化直入接口 `POST /api/sync/bridge/ingest`**（同时保留 `/api/sync/bridge/push` 兼容旧调用并内部转发至统一入库引擎）：
   - 桥接端直接提交结构化条目：`{ source, sourceSessionId, title, workspacePath, folderName, gitOriginUrl, profileName, content, contentHash, sessionUpdatedAt, rawMessageCount }`。
   - 服务端**不再先把原始 JSONL 落盘到 `session-inbox/` 再交给 `runSessionSync` 二次解析**，而是直接走「过滤 -> 路由 -> 幂等比对 -> 可选 AI 提炼 -> `store.saveNote`」。
2. **活跃会话增量提炼防抖与模型额度控制**：
   - 对同一个 `(source, sourceSessionId)`，在服务端 `sync_state` 或 `notes` 来源锚点（`derived_from` / `source_session_key`）记录上次入库时的 `rawContentHash` 与 `lastRefinedAt`。
   - **跳过提炼条件**：① 纯内容无变化（hash 一致）直接跳过；② 内容增幅 `< 600` 字符且距上次提炼 `< 6` 小时时，仅更新原始会话正文或延后处理，不触发 `refineSessionSummary`；③ 单日全局桥接 `refineSessionSummary` 调用设软上限（例如 `AI_VAULT_BRIDGE_DAILY_LLM_CAP=80`），超额后仍保留清洗后的结构化会话文本入库，不阻断采集，也不再额外扣费。
3. **`session-inbox/` 遗留目录与 `runSessionSync` 收口**：
   - `runSessionSync` 仅保留处理手工放入 `session-inbox/` 的遗留文件（当前 18 个），不再作为桥接主链路；同步修改 `runSessionSyncInner` 放弃全量 `saveData(data)`，改用 `store.saveNote` + 增量向量更新，消除异步提炼期间覆盖并发写入的隐患。

---

## 4. 三层项目自动路由引擎设计（Three-Tier Routing Engine）

路由引擎封装为独立服务端模块（如 `routing-engine.js`，可同时被 `bridge/ingest` 和历史草稿消化脚本调用，也支持离线 `--dry-run` 模拟）。路由结果必须可解释，产出 `{ projectId, tier, confidence, score, margin, reason, matchedSignal }`。

### 4.1 第一层：硬信号精准匹配（Tier 1 — Deterministic Hard Signals）

按优先级从高到低匹配，命中即直接确定目标项目（`confidence = 'high'`）：

1. **显式/可配置别名映射表（`config/project-aliases.json` 或库内配置）**：
   - 将本机常见历史路径、别名、缩写、多目录工作区映射到真实线上 `project.id`，例如：
     - `ai-vault` -> `personal-vault`（或明确配置的对应项目，针对历史 `archive_queue` 中 1 条 `project_id='ai-vault'` 异常值与本机 `D:\project\ai-vault`）
     - `wangsheng` -> `wangsheng-monorepo`
     - `city-lord-app` / `citylord-app`（根据 `cwd` 区分 `city-lord` 与 `city-lord-app`）
     - Hermes `profile_name = "trader"` -> `ai-trader`
   - 支持前缀路径规则（如 `D:\project\ai-trader*` -> `ai-trader`、`C:\Users\a2515\ai-trader` -> `ai-trader`）。
2. **工作区路径与 `sourceRoot` 精准匹配**：
   - 归一化 `workspacePath` / `cwd` / `gitRepoRoot`（统一小写、斜杠转换、去除尾随分隔符与 `--p2-...` Trae 后缀）。
   - 与每个活跃项目的 `project.location.rootPath` / `sourceRoot` 完整路径或末段文件夹名（如 `by`、`earthgame`、`wwtp-ai-copilot`、`fangyan-yuyin`、`dajing-drama-studio`、`majiang-copilot`）做严格比对（短目录名如 `by`、`sb` 必须完整路径段匹配，禁止子串误判）。
3. **对话标题/文本显式项目 ID 或强标识匹配**：
   - 若 `title` 明确以 `[projectId]` 或 `projectId:` 开头，或匹配到唯一项目的完整英文 ID（词边界匹配，排除停用词与 `by` 等短介词误判）。

> 注：路由结果在返回前统一解析 `merged_into` 链路（例如 `wangsheng -> wangsheng-monorepo`、`city-lord-app -> city-lord`）。对于 3 个活跃零笔记项目（`tongtu`、`ai标注`、`Foundry`），只要在 `project-aliases.json` 或 `location_json.rootPath` 中配置绑定路径，第一层即可精准命中。

### 4.2 第二层：项目画像语义与特征比对（Tier 2 — Cached Project Profile Matching）

当第一层未命中（如无 `cwd` 的纯讨论会话、早期历史草稿或跨目录咨询）时，进入第二层比对：

1. **缓存版「项目归纳摘要（Project Profile Cache）」**：
   - 避免每次路由扫描全库 5,000+ 条笔记。按项目维护轻量内存+表缓存（仅在项目新增 `>= 5` 条笔记或超过 `24h` 时懒刷新，或由后台每日任务刷新），每个项目画像包含：
     - **基础元信息**：`id`, `name`, `description`, `rootPath`
     - **项目背景核（Core Summary）**：优先抽取该项目的 `kind='项目背景'` 或 `pin=1` 核心笔记前 600 字；若无背景笔记，拼接高频标签 Top 15 与高命中笔记标题关键词 Top 20。
     - **项目质心向量（Profile Centroid Vector）**：复用线上已有的本地 BGE/向量 embedder，对「项目归纳摘要 + 高权重笔记向量均值」预计算一个 1 条/项目的定长向量（22 个项目仅占几十 KB，**零外部 LLM 成本**）。
     - **冷启动保护标记 (`isColdStart`)**：对已合并项目直接排除候选池；对笔记数 `< 5` 的活跃零笔记项目（`tongtu`、`ai标注`、`Foundry`），标记 `profileEligible = false`（除非后续补充非空 `description` 且描述词强命中），避免因缺乏特征向量或通用词重合而误吸无关会话。
2. **两级打分与置信度门禁**：
   - **Step A（零外部成本本地打分）**：复用并升级 `project-resolver.js` 的多维特征打分（项目名独立出现权重 + 历史特有标签重合度 + 关键词重合度 + **本地嵌入向量余弦相似度 `cosineSim * 40`**）。
   - **阈值与领先差值（Margin）**：
     - 计算最高分 `bestScore` 与次高分 `secondScore`，`margin = bestScore - secondScore`。
     - **直接路由阈值**：`bestScore >= 28` 且 `margin >= 10`（且向量相似度部分 `>= 0.55` 或多信号交叉验证成立），直接归入 `bestProject`。
     - **灰区裁决（仅边界样本可选调用小模型）**：当 `18 <= bestScore < 28` 或 `margin < 10` 时，进入灰区：
       - 若配置了模型且当日路由模型预算未耗尽（默认上限 **30 次/天**，仅传「标题 + 前 800 字摘要 + Top 3 候选项目名称与一句话画像」），由模型在 Top 3 候选与 `personal-vault` 中四选一；返回结构化 JSON 且置信度 `>= 0.75` 方采纳。
       - 若预算耗尽、模型不可用或模型判定不确定，则不强行归入业务项目，转入第三层兜底。

### 4.3 第三层：兜底归属（Tier 3 — Personal Vault Fallback）

- 前两层均无法达到阈值时，统一路由至 `personal-vault`。
- 强制打上可追溯元数据与标签：
  - 标签：`auto-routed:fallback`、`auto-routed:tier3`、`来源:<tool>`
  - 正文元数据头保留：`> 路由：Tier3 兜底 -> personal-vault（原因：<topCandidate/score/margin>）`
- 便于后续用户在 Web UI 中通过标签 `auto-routed:fallback` 一键筛选、复核或迁移项目。

### 4.4 防污染、低价值过滤与批次幂等回滚机制

1. **低价值/纯寒暄预过滤（Pre-Ingest Filter）**：
   - 在写入任何项目前执行确定性过滤（零 LLM 成本）：
     - 过滤空会话、纯系统心跳/报错堆栈无对话、有效用户+助手净文本 `< 120` 字符、消息轮次 `< 2` 且无代码块/文件路径/决策关键词的寒暄会话（如“你好”、“在吗”、“测试”）。
     - 过滤纯重复读取/无产出空轮次；被过滤条目仅在本地游标标记 `skipped_low_value` 并写入桥接统计，不污染远程知识库。
2. **双层幂等去重**：
   - **会话级增量锚点**：以 `(source, sourceSessionId)` 作为稳定标识；当同一长会话继续对话产生新增内容时，通过 `notes` 元数据或 `sync_state` 定位原 `noteId` 执行**原地更新**，防止同一会话每天产生一条近似笔记形成标题簇膨胀。
   - **内容级哈希兜底**：入库前计算规范化正文 SHA-256（`store.computeContentHash`），校验 `store.findNoteIdByHash(projectId, hash)`；完全一致直接跳过并复用既有 ID。
3. **批次审计 ID（`batchId`）与可回滚设计**：
   - 每次桥接推送或历史消化均生成唯一 `batchId`（如 `bridge-20261125T1400-a1b2`、`digest-20261125-01`）。
   - 笔记打标 `batch:<batchId>`，并在 `audit_log` 记录 `action='bridge_ingest_batch'`（含 `batchId`、`createdNoteIds`、`updatedNoteIds`、`routeSummary`）。
   - 提供纯应用层回滚脚本/管理指令（通过 `DELETE /api/notes/:id` 或 `store.deleteNote(id)` 按 `batchId` 清单逆向清理新增笔记并写入 `audit_log` 回滚记录），绝不使用裸 SQL 直接篡改库文件。

---

## 5. 历史积压草稿批量消化方案（362 `pending` + 1 `confirmed`）

线上 `archive_queue` 现有 362 条 `pending` + 1 条 `confirmed`（共 363 条未完结记录），不能一刀切全部转为正式笔记，必须先按 `should_archive` 分流：

### 5.1 分类处置策略

| 类别 | 数量 | `source` 构成 | 处置策略 |
| --- | --- | --- | --- |
| **A 类：知识归档草稿** (`should_archive = 1`) | **152 条** (151 pending + 1 confirmed) | `agent-propose` (108)<br>`auto-trigger` (40)<br>`idle` (2)<br>`onboarding-check` (2) | 1. 若已有有效 `project_id`，先执行别名与 `merged_into` 解析（`ai-vault` -> 确认目标项目；`workspace-24415956b727` (`city-lord-app`) -> `workspace-3a79b2006565` (`city-lord`)），确认规范目标项目；<br>2. 若 `project_id` 为空（含历史 17 条 unassigned 中属于 `should_archive=1` 的条目），运行**三层自动路由引擎**分配目标项目；<br>3. 对极短/空 `summary` 或无实质内容的 `auto-trigger`（仅几条关键词查询记录、无上下文价值）先做低价值门禁判定，低价值者标记 `rejected`/`superseded`（理由 `low_value_auto_trigger`），其余通过应用层事务转为正式笔记（`source='archive-digest'`，打标签 `migrated-from-archive-queue`、`batch:<batchId>`），原草稿状态更新为 `accepted`。 |
| **B 类：运维巡检建议** (`should_archive = 0`) | **211 条** (全 pending) | `auto-low-value-scan` (172)<br>`auto-freshness-scan` (37)<br>`auto-title-cluster-scan` (1)<br>`ai-agent-archive` (1) | **严禁直接转为知识笔记**（否则会把 172 份待清理清单污染成正文笔记）。<br>处理方式：<br>1. 导出为一份按项目聚合的只读 Markdown 体检报告（如 `reports/legacy-maintenance-proposals-20261125.md` 或可选汇总为 1 条 `运维巡检归档`）；<br>2. 将这 211 条在应用层标记为 `superseded`（`superseded_by = 'maintenance-retired'` 或 `rejected` 备注 `retired_maintenance_proposal`）并写入 `audit_log`。 |

### 5.2 标准执行步骤（先预演、后备份、再批处理、最后核验）

1. **Step 1：`--dry-run` 预演报告**
   - 编写消化脚本 `scripts/digest-archive-queue.js --dry-run`（通过只读连接或只读 API 拉取 363 条未完结记录，零写入）。
   - 输出完整分布报告至 `reports/archive-digest-dryrun-YYYYMMDD.json` 与可读 Markdown 摘要：
     - A 类 152 条 vs B 类 211 条清单；
     - A 类按路由层级（已有项目 / Tier 1 / Tier 2 / Tier 3 兜底 / 建议丢弃低价值 `auto-trigger`）的分布计数；
     - 每类抽取 10–15 条仅含标题、原 `project_id`、新路由结果与命中理由的抽样表供人工拍板确认。
2. **Step 2：人工确认与库备份**
   - 确认抽样准确率和阈值后，在 119 节点执行 `scripts/backup-vault.sh`（在线 `.backup` 热备份 + 校验备份可读性），留存还原点。
3. **Step 3：分批应用层入库**
   - 以 `batchSize = 25` 分批执行（非 `--dry-run`）：
     - 复用应用层 `archiveProposalToNote` + `store.acceptArchiveProposalWithNote` + `store.computeContentHash` 幂等查重；
     - 每条记录附带统一 `batch:<batchId>` 标签，并写入 `audit_log`（`action = 'archive_queue_batch_digest'`，记录数量与 `batchId`）；
     - 全部批次结束后统一触发一次增量索引刷新与 `scheduleVectorAndLinksUpdate`（避免每条触发一次全图重建）。
4. **Step 4：核验与收口**
   - 核验 SQL 计数：`pending = 0`、`confirmed = 0`（或仅剩 0 条未决）、新增笔记数 + 幂等跳过数 + B 类收口数 + 低价值过滤数 === 总未完结数（基准 363 条），且 `PRAGMA integrity_check` 通过。

---

## 6. 归档建议草稿功能平滑下线方案

遵循「先停新写入、再切流量与入口、最后清理 UI 与只读封存表结构，绝不裸删表」原则，分阶段执行：

### 6.1 模块级下线清单

| 模块 | 具体变更项 | 兼容/平滑策略 |
| --- | --- | --- |
| **定时与后台触发器 (`server.js`)** | 1. 永久停用 `maybeTriggerArchiveProposal`（30s hook）与 `archiveTriggerSweep`（60s 巡检）；<br>2. 停止 `runScheduledArchiveQueueMaintenance`；<br>3. `maybeRunDailyMaintenanceScans` 中的 `lowValueScan` / `freshnessScan` 不再调用 `createArchiveProposalIfAbsent` 写 `archive_queue`，改为直接输出只读统计/审计日志或独立健康报告接口；<br>4. `runDailySelfCheck` 移除 `pending-backlog` 告警。 | 通过特性开关/直接移除定时器，立即可止血停止新增积压。 |
| **业务 API (`server.js`)** | 1. `POST /api/notes/distill-sop`：从写入 `archive_queue` 改为校验后直接调用 `store.saveNote`（带 `dedupe: true` + `kind='SOP'` + `kindTier='permanent'`），立即生效；<br>2. `POST /api/onboarding/check`：直接返回缺失项检查报告，不再生成 `onboarding-check` 草稿；<br>3. `/api/archive/proposals*`（GET/POST/PATCH/DELETE/accept/accept-batch/review-candidates）：下线阶段返回 `410 Gone`（提示 `"Archive proposal queue is retired; use POST /api/notes or /api/sync/bridge/ingest"`），`GET /api/archive/proposals/summary` 在过渡期（或彻底移除前）可返回 `{ retired: true, total: 0, ... }` 防止旧缓存前端报错。 | 保留 1 个版本窗口的清晰 `410 Gone` 提示，避免静默 404 导致客户端难以排查。 |
| **前端 UI (`public/`)** | 1. `public/index.html`：移除「待处理归档提案」总览卡片（`sysArchiveCard` 可替换为「自动同步与入库健康」统计）、移除 `#openArchiveInbox` 按钮、`#archiveInboxDialog` 弹窗、`#lowValueReviewBadge` 徽标与 `#/archive` hash 路由，更新 `copyMcp` 引导文案；<br>2. `public/system-overview.js`：将 `loadSysHealth()` 中的 `sysProposalHealth`（原请求 `/api/archive/proposals`）改为展示最近桥接同步状态或向量索引健康度。 | UI 干净下线，不留死链或 401/410 红字报错。 |
| **MCP 与外部集成** | 1. `mcp-server.js`：<br>   - `get_archive_queue`：去掉对 `/api/archive/proposals` 的调用，保留或重命名为仅返回 `/api/notes/issues`（已有笔记缺少标签/分类/双链的治理清单）；<br>   - `propose_archive`：提供两个阶段选项——过渡期内部直接透传为 `saveMemory`（写入 `notes` 并带 `auto-routed` / `agent-saved` 标签）或直接从 `tools` 列表移除并更新 `initialize.instructions` 为直写 `save_memory`；<br>2. `discord-bot.js` (`/vault-queue`) 与 `integrations/hermes_bridge.js` (`vault_queue`)：同步改为查询 `/api/notes/issues` 或最近自动同步记录，移除 `/api/archive/proposals/accept`。 | 建议在过渡期保留 `propose_archive` 短暂兼容或直接移除（见第 8 节待拍板问题）。 |
| **数据库表 (`store.js`)** | **`archive_queue` 与 `archive_review_candidates` 保留表结构与历史只读数据，严禁 `DROP TABLE`**。 | 应用层停止一切 `INSERT/UPDATE`（仅历史消化脚本完成后封存），作为只读审计历史库保留在 `vault.db` 中。 |
| **文档与规则** | 更新 `AGENTS.md`（去除 `propose_archive` / `WRAP-UP GATE` 对草稿队列的依赖，统一收口为 `save_memory` / `vault-save.js` + 自动桥接兜底）、`README.md`、`AGENT_API.md`、`AI_VAULT_INTEGRATIONS.md`、`integrations/REST_API.md`、`integrations/codex-mcp-config.toml`。 | 保持客户端与文档指令一致，避免 Agent 再次调用已下线接口。 |

---

## 7. 阶段 2 实施路线图与验收标准

1. **M1 — 历史积压清理与数据库封存**：完成 `digest-archive-queue.js --dry-run` 预演 -> 人工确认 -> 生产库备份 -> 分批消化 363 条未完结记录 -> 核验 `pending = 0` 与 `confirmed = 0`。
2. **M2 — 服务端三层路由与入库端点上线**：落地 `routing-engine.js`、`config/project-aliases.json`、缓存项目画像（含质心向量）、`POST /api/sync/bridge/ingest` 及去重/批次审计与回滚脚本，补全单元测试与本地集成回归。
3. **M3 — 本机常驻桥接代理部署**：升级 `bin/ai-vault-bridge.js`（4 工具适配器 + 客户端游标 + 守护进程模式 + 日志轮转），签发独立 `write` token 写入严格 ACL 文件，注册 Windows Task Scheduler 任务并验证增量直入库。
4. **M4 — 草稿功能下线与文档收口**：下线定时扫描写草稿、前端草稿弹窗、API `410` 收口、更新 `mcp-server.js` / `AGENTS.md` / 双端文档，推送至 `origin/main` 并部署验证 119 节点服务健康（`/api/health`、`https://avv.6543666.xyz`、冷启动回归）。

---

## 8. 待用户拍板的关键设计问题

在启动阶段 2 编码前，请确认以下 4 个关键决策：

1. **`propose_archive` 与 `get_archive_queue` MCP 工具的处置方式**：
   - 方案 A（推荐）：直接从 `mcp-server.js` 移除 `propose_archive`，并将 `get_archive_queue` 仅保留 `/api/notes/issues`（或改名为 `get_note_issues` 并保留旧名别名一段时间），同步修改 `AGENTS.md` 与 `initialize.instructions` 要求 Agent 直接用 `save_memory` / `vault-save.js`；
   - 方案 B：保留 `propose_archive` 工具名作为过渡兼容，内部直接透传为 `save_memory` 写正式笔记。
2. **当前 `D:\project\ai-vault` 与历史 `ai-vault` 别名归属**：
   - 线上当前没有独立的 `ai-vault` 项目 ID（`archive_queue` 中有 1 条记录写了无效 ID `ai-vault`），且过往 `ai-vault` 相关笔记多数存放在 `personal-vault` 中。请确认：本地 `D:\project\ai-vault` 产生的会话与历史 `ai-vault` 记录，是**继续路由归入 `personal-vault`**，还是**单独新建一个 `ai-vault` 正式项目**？
3. **3 个活跃零笔记项目的本地路径绑定与 `city-lord-app` 归属确认**：
   - 经只读核查，`wangsheng` 与 `city-lord-app` 线上均已标记 `merged_into`（分别合并至 `wangsheng-monorepo` 与 `city-lord`），仅剩 3 个活跃零笔记项目：`tongtu`、`ai标注`、`Foundry`。请确认这 3 个项目在本机对应的真实文件夹路径（或是否需要合并/保留），以便写入 `project-aliases.json` 供 Layer 1 精准匹配；同时确认指向已合并 `city-lord-app` 的 27 条 pending 草稿是否直接透传至 `city-lord`。
4. **Layer 2 灰区裁决与日常 AI 提炼的额度上限**：
   - 设计中建议：仅对 Layer 2 置信度处于灰区（18~27 分或差值 `< 10`）的条目才调用 `chat_model_pool` 裁决（上限 **30 次/天**），并对会话 `refineSessionSummary` 设置增量字符门禁（`>= 600` 字符且冷却 `>= 6h`，上限 **80 次/天**），超额后仍保存清洗后正文入库不丢失数据。该配额策略是否符合你的成本预期？
