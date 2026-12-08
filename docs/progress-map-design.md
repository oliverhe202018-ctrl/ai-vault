# AI Vault 全局项目进程地图（Progress Map）设计方案

> 状态：阶段 1 只读调研与方案设计（未改业务代码、未改数据库、未触碰线上）
> 调研基线：本地仓库 `D:\project\ai-vault`，`main` @ `da979f7`
> 生产实例：119 节点 `https://avv.6543666.xyz`（本阶段严格零写入、零重启、零部署；未连接 175 节点）
> 本地库：`vault.db`（只读打开；最后写入时间 `2026-11-16T01:45:35`，数据截至 `2026-10-27`，属于历史快照，不能代表 119 当前体量）

---

## 0. 结论摘要

1. 现有数据层已经具备做“按项目 + 按日”聚合的全部基础字段：`projects.id`、`notes.project_id`、`notes.created_at`、`notes.updated_at`、`notes.source`、`notes.kind`。**不需要修改 `projects` / `notes` 任何存量表结构**。
2. 迁移体系是“启动时 `migrateSchema()` + `CREATE TABLE IF NOT EXISTS` + `PRAGMA table_info` 补列 + `CREATE INDEX IF NOT EXISTS`”，没有 `user_version` 版本号机制。新增两张表可以完全沿用该模式，做到幂等、纯增量、不影响存量数据。
3. 服务内已有成熟的每日调度范式（`maybeRunDailyMaintenanceScans`，10 分钟轮询 + 当天只跑一次 + 启动 15 秒后补跑）和 LLM 封装（`callConfiguredModel` / `callSingleConfiguredModel`，45 秒超时、`usage_events` 计量、模型池故障切换）。Progress Map 应复用这两者，而不是另起一套。
4. 前端是单文件 SPA（`public/index.html`，约 255 KB，`data-view` 页签 + `section.view`），没有 Markdown 渲染库，编辑用 `<dialog>` + `<textarea>`，输出统一走 `esc()`。新增“进程地图”页应沿用“追加 nav 按钮 + 追加 section + 独立 `public/progress-map.js`”的现有模式。
5. MCP 是 HTTP 桥（`mcp-server.js`，静态 `tools` 数组 + `callTool` if 链），服务端在 `server.js` 按 HTTP 方法统一做 `read` / `write` / `admin` scope 拦截。新增三个工具不需要改认证模型；但必须在工具层明确 read/write 边界，并建议支持只读 token 配置。
6. 最大设计风险不是表结构，而是**日期口径**：本地 5,227 条笔记中 5,188 条是 ISO 时间（`2026-10-27T...Z`），39 条是 `YYYY-MM-DD HH:MM:SS` 无时区格式，另有 1 条是 epoch 毫秒字符串 `1791921738960`。按日聚合必须在 JS 侧统一解析并按配置时区归日，不能直接 `substr(created_at,1,10)`。

---

## 1. 只读调研事实盘点

### 1.1 数据层：`store.js` 与 SQLite schema

#### 1.1.1 迁移入口与写法

- 入口：`store.js:97 function migrateSchema(conn = getDb())`。
- 调用时机：`store.js:84`，在 `getDb()` 首次建立连接后立即执行；服务启动、脚本、MCP 后端首次取库都会触发。
- 重试包装：`execWithRetry(operation, label)`（`store.js:105` 起），对 `SQLITE_BUSY` / `SQLITE_LOCKED` 做 3 次指数退避，支持 SQL 字符串和函数回调两种形式。
- 现有幂等模式：
  - 建表：`CREATE TABLE IF NOT EXISTS ...`（`projects` 在 `store.js:133`，`notes` 在 `store.js:146`）。
  - 补列：先 `PRAGMA table_info(table)` 取列名，再按需 `ALTER TABLE ... ADD COLUMN`（如 `store.js:171-192` 的 `projects.location_json`、`notes.hash` 等）。
  - 建索引：`CREATE INDEX IF NOT EXISTS ...` / `CREATE UNIQUE INDEX IF NOT EXISTS ...`（如 `store.js:198-202`、`store.js:428`）。
  - 没有 `PRAGMA user_version`，也没有独立 migration 文件；所有 schema 演进集中在 `migrateSchema`。
- 另一个可参考的模块级迁移：`model-pool.js:35 initialize()`，用 `sqlite_master` 判断表是否存在，迁移前先 `db.backup()`。该模式适合“新模块自带表”，但 Progress Map 与核心笔记强相关，建议仍放进 `store.migrateSchema`，保证一次启动全部就绪。

#### 1.1.2 现有表结构（真实 `PRAGMA table_info` 结果）

`projects`：

```text
id TEXT PRIMARY KEY
name TEXT NOT NULL
description TEXT
color TEXT
brain_enabled INTEGER
continuous_archive INTEGER
model_preference TEXT
settings_json TEXT
created_at TEXT NOT NULL
location_json TEXT
merged_into TEXT
code_index_status TEXT
code_index_last_synced_at TEXT
code_index_node_count INTEGER
code_index_edge_count INTEGER
```

`notes`：

```text
id TEXT PRIMARY KEY
project_id TEXT NOT NULL
title TEXT NOT NULL
kind TEXT
category TEXT
content TEXT
tags_json TEXT
source TEXT
bytes INTEGER
hash TEXT
created_at TEXT NOT NULL
updated_at TEXT NOT NULL
valid_from TEXT
valid_until TEXT
supersedes_id TEXT
pin INTEGER
hit_count INTEGER
last_hit_at TEXT
kind_tier TEXT
merged_to TEXT
auto_generated INTEGER
derived_from TEXT
source_location_json TEXT
helpful_count INTEGER
unhelpful_count INTEGER
last_feedback_at TEXT
```

`notes` 现有索引：`idx_notes_project(project_id)`、`idx_notes_project_hash(project_id, hash)`、`idx_notes_updated(updated_at DESC)`、`idx_notes_valid(valid_from, valid_until)`、`idx_notes_kind_tier(kind_tier)`。**没有 `(project_id, created_at)` 组合索引**，按项目 + 日期范围扫描时会走 `idx_notes_project` 后回表过滤；阶段 2 建议补一个纯增量索引。

其他相关表：

- `usage_events`（`store.js:396`）：`event_type`、`source`、`project_id`、`connection_id`、`model`、`success`、`duration_ms`、`error_code`、`metadata_json`、`created_at`。LLM 调用计量已经落在 `callSingleConfiguredModel` 的 `finally` 里（`server.js:922` 起）。
- `jobs`（`store.js:374`）：`id`、`type`、`payload_json`、`status`、`retry_count`、`error`、`created_at`、`started_at`、`completed_at`，并有 `attempts`、`max_attempts`、`run_after`、`locked_at`、`last_error` 补列（`store.js:434-439`）。这是历史回填的天然载体。
- `audit_log`（`store.js:304`）：append-only，带 `trg_prevent_audit_log_update` 触发器。所有人工编辑、刷新、回填都应写审计。

#### 1.1.3 项目标识与时间字段的真实情况

- 项目标识：`projects.id` 是唯一主键；**没有 `slug` 字段**。ID 形态混合：
  - 语义 ID：`personal-vault`、`majiang-copilot`、`ai-trader`（`ai-trader` 实际是 `project-1785849495736` 的 `name`）。
  - 工作区哈希：`workspace-6ebdb4125c4d`、`workspace-3a79b2006565`。
  - 时间戳：`project-1785849495736`。
  - 合并项目：`projects.merged_into` 非空，`activeProjects()`（`project-resolver.js:20`）会过滤掉。Progress Map 默认只展示活跃项目；合并项目的笔记应通过 `merged_into` 映射到保留项目，或显式排除。
- 笔记归属：`notes.project_id`，`saveNote` 默认 `personal-vault`（`store.js:854`）。
- 时间字段：
  - `created_at`：首次归档时间。
  - `updated_at`：最近变更时间。
  - 本地实测格式分布：`iso=5188`、`space=39`、异常 epoch 文本 `1791921738960` 一条。
  - 本地实测时间范围：`2026-07` 25 条、`2026-08` 3,098 条、`2026-09` 2,062 条、`2026-10` 41 条；最近一条 `2026-10-27 14:14:06`；不同活跃日期 30 天。
  - 本地共 5,227 条笔记；`personal-vault` 4,804 条，`project-1785849495736`（ai-trader）121 条，`workspace-3a79b2006565`（city-lord）63 条，其余项目均小于 50 条。
  - 来源前缀：空来源 3,183 条、`session-sync` 1,703 条、`idle` 207 条、`agent-propose` 53 条、`save-memory-manual` 26 条等；本地 `bridge-ingest:*` 为 0（119 上可能不同，不能以本地推断线上）。

#### 1.1.4 现有读写函数（可复用/需避开）

- `listProjects()`（`store.js:545`）：`SELECT * FROM projects ORDER BY created_at`。
- `loadData()`（`store.js:549`）：一次性加载 projects / notes / categories / proofRuns / modelSettings / syncSettings / rejectedLinks。**Progress Map 禁止用它做写路径的全量快照回写**，只可用于只读展示或小库本地测试。
- `saveNote(note)`（`store.js:854`）：单条 UPSERT，`ON CONFLICT(id) DO UPDATE`，是新增笔记的正确入口。
- `rowToProject`（`store.js:716`）、`rowToNote`（`store.js:735`）：行到 camelCase 对象的映射，可参考新增 `rowToDailyProgress` / `rowToPlanItem`。
- `enqueueJob` / `claimJob` / `completeJob` / `failJob` / `recoverStaleJobs`（`store.js:2193-2262`）：现有异步任务队列，适合回填。
- `saveData(data)`（`store.js:767`）：整体覆写。**本功能不得调用**；所有写入走单条 INSERT / 带主键或业务键的 UPDATE / UPSERT，符合 AGENTS.md “禁止子集整表回写、禁止隐式删除”的要求。

### 1.2 定时任务与模型调用：`server.js` / `model-pool.js` / `routing-engine.js`

#### 1.2.1 现有调度方式

| 调度 | 位置 | 机制 | 可复用点 |
| --- | --- | --- | --- |
| 会话同步 | `server.js:5246 maybeRunDailySync()`；`server.js:5582` | `setInterval(..., 30 * 60 * 1000).unref()`；用 `sync_state.last_run_at` 判断是否满 24 小时 | 24 小时节流 + `.unref()` 不阻塞退出 |
| 每日维护扫描 | `server.js:5634 maybeRunDailyMaintenanceScans()`；`server.js:5655` / `5657` | 10 分钟轮询 + 启动 15 秒后补跑；`DAILY_SCAN_HOUR = AI_VAULT_DAILY_SCAN_HOUR || 4`；`dailyScanDoneDate` 保证当天只跑一次（含失败） | **Progress Map 每日生成应直接复用这个范式** |
| 每日自检 | `server.js:5592 runDailySelfCheck()` / `5610 runDailySelfCheckAsync()` | 被每日维护扫描调用 | 只读查询 + 审计的模式 |
| 异步任务 worker | `server.js:5488 jobWorkerTick()`；`server.js:5585` | `setInterval(..., 5000).unref()`；`claimJob()` 单飞、`recoverStaleJobs()`、`JOB_HANDLERS` Map | **历史回填应注册为新的 job type** |
| 归档 Hook | `server.js:5255 maybeTriggerArchiveProposal()` | 已 retired，直接返回 `reason: 'retired'` | 不作为依赖 |

关键约束：`maybeRunDailyMaintenanceScans` 用 `now.toISOString().slice(0, 10)` 取“今天”，这是 **UTC 日期**，与业务时区（北京）可能差一天。Progress Map 不应复制这个缺陷；应显式使用配置时区计算日期。

#### 1.2.2 LLM 封装

- `callConfiguredModel(data, connectionId, messages, options)`（`server.js:916`）：走 `modelPool.route()`，支持模型池、故障切换、单连接覆盖。
- `callSingleConfiguredModel(...)`（`server.js:922`）：
  - `modelEndpoint()` 自动补 `/chat/completions`。
  - `AbortController` 超时，默认 `options.timeoutMs || 45000`。
  - `temperature` 默认 `0.2`，`max_tokens` 默认 `800`，`options.json` 时传 `response_format: { type: 'json_object' }`。
  - 成功/失败都会 `store.recordUsageEvent({ eventType: 'model_call', source, projectId, connectionId, model, success, durationMs, errorCode, metadata })`。
- `refineSessionSummary(data, source, title, content)`（`server.js:2228`）：现有“会话提炼”封装，`maxTokens: 700`、`temperature: 0.1`，系统提示明确“只根据会话内容提炼、不要编造”。Progress Map 的每日摘要应复用同样的谨慎提示风格。
- 现有最接近的业务范式：`POST /api/project-digest/generate`（`server.js:4535` 起）：
  - 取项目基础笔记 → `setHash` 幂等 → 拼材料（每篇最多 1,800 字符，总预算 48,000 字符）→ `callConfiguredModel` → 存为 `project-digest-generated` 笔记 → 写审计。
  - Progress Map 不存成普通笔记（避免污染检索/归档），但“材料裁剪 + setHash 幂等 + 审计”的结构可以直接借鉴。

#### 1.2.3 配额与防刷

- 模型池 `model-pool.js`：
  - 每个连接可配 `dailyLimit` + `limitUnit`（`calls` 或 `tokens`），`usage()` 从 `usage_events` 统计当日用量；`softThreshold` 默认 0.9。
  - `route()` 按优先级选择连接，失败按 `classifyError()` 决定是否切换；冷却时间 `cooldownSeconds` 默认 60。
  - 日界线用 `beijingDay()`（`model-pool.js:8`，UTC+8），这是现有代码里唯一明确的业务时区实现。
- `routing-engine.js`：
  - `TIER2_DAILY_LLM_CAP = 30`、`REFINE_DAILY_CAP = 80`（`routing-engine.js:24-25`）。
  - `DailyQuotaTracker`（`routing-engine.js:408`）按日重置，提供 `canConsume` / `consume` / `snapshot`。
- 归档 Hook 另有一套 `ARCHIVE_HOOK_PROJECT_DAILY_LIMIT=20`、`ARCHIVE_HOOK_GLOBAL_DAILY_LIMIT=100`、`ARCHIVE_HOOK_GLOBAL_DAILY_TOKEN_LIMIT=50000`（`server.js:93-95`）。
- 结论：Progress Map 应新增独立的 `AI_VAULT_PROGRESS_DAILY_LLM_CAP`（默认 100 次/日）和单项目每日 1 次，并在调用前查 `usage_events` 的 `source='progress_map_daily'` 计数；不要复用 `DailyQuotaTracker` 的 bridge 配额，避免互相挤占。

#### 1.2.4 回填成本评估

- 粒度：1 个“项目 × 活跃日” = 1 次 LLM 调用。
- 本地快照：30 个活跃日，10 个项目有笔记；按项目日估算约 100–300 次调用。
- 119 生产体量未知（本阶段未连接）。按 20 个活跃项目 × 90 天、其中 40% 有活动估算：约 720 次调用；每次输入约 1,200–1,800 token、输出约 120–200 token，总计约 100–150 万 token。
- 分批策略：
  - 以“项目 + 月份”为一个 job，单 job 内按日期串行，调用间 `await sleep(1500)`。
  - 全局每日上限 100 次；超限后 job 进入 `run_after` 次日继续，不丢任务。
  - 先 `dryRun` 统计“有活动的项目日”数量与预估 token，再由人工确认。
  - 只回填有笔记的日期；无活动日不建行、不调用模型。

### 1.3 前端与 MCP：`public/` 与 `mcp-server.js`

#### 1.3.1 前端结构

- `public/index.html` 是单文件 SPA（约 255 KB，1,231 行但大量长行）。
- 顶部导航：`<nav class="nav">` + `<button data-view="system|overview|sources|brain|settings">`（`index.html:4`）；后续脚本又追加 `index`、`proof` 两个页签（`index.html:67`）。
- 视图容器：`<section class="view" id="system|overview|sources|brain|settings|index|proof">`；切换逻辑是 `selectView(view)`（`index.html:135`），通过 `data-view` 与 `section.id` 对应，给 `.active` 加类。
- 编辑器：`<dialog id="editor">` + `<form id="editorForm">` + `<textarea id="content">`（`index.html:11`）；保存走 `POST/PUT /api/notes`，成功后 `await load()`。
- 渲染：没有 `marked` / `markdown-it` / `DOMPurify`；笔记正文和摘要都用 `white-space: pre-wrap` 的纯文本展示，动态 HTML 统一 `esc()` 转义。Progress Map 应沿用“纯文本 + pre-wrap”，不要引入未审计的 Markdown 库。
- 独立脚本加载模式：`<script src="/usage-panel.js?v=__ASSET_VERSION_usage-panel.js__"></script>`（`index.html:1011`）；`renderVersionedIndex()`（`server.js:3120`）会把 `__ASSET_VERSION_<file>__` 替换为文件版本。新增 `public/progress-map.js` 应使用同样写法。
- 静态服务：`serveStatic()`（`server.js:3128`）只允许 `PUBLIC_DIR` 下的文件，未知路径回退 `index.html`。

#### 1.3.2 MCP 结构

- `mcp-server.js` 是 HTTP API 客户端桥，不直接读写 SQLite；`apiRequest()` 统一注入 `X-Vault-Token` 和 `X-Vault-Source: ai-vault-mcp/1.4.0`。
- 工具注册：静态 `const tools = [...]`（`mcp-server.js:308`），每项由 `tool(name, description, inputSchema)`（`mcp-server.js:304`）生成；没有 `annotations` 字段。
- 工具分发：`async function callTool(name, args)`（`mcp-server.js:330`），一串 `if (name === ...)`。
- 现有工具：`search_vault`、`retrieve_evidence`、`read_evidence`、`get_context_pack`、`list_projects`、`get_archive_queue`、`save_memory`、`record_feedback`、`create_handoff`、`get_handoff`。
- 权限模型：
  - MCP 进程只有一个 `AI_VAULT_TOKEN`（`mcp-server.js:16`），读工具和写工具共用。
  - 真正的 scope 拦截在服务端：`server.js:3288-3315`，`findTokenByValue(token)` 后按 `method === POST/PUT/DELETE` 判定 `isWrite`，要求 `write`/`admin`；`/api/tokens`、`/api/audit` 等要求 `admin`。
  - 因此新增 `get_progress_map` 天然只需 read token；`upsert_plan_item` / `update_daily_progress` 天然需要 write token。MCP 层不需要另造权限系统，但应加 `AI_VAULT_MCP_READONLY=1` 的本地防线，避免只读 Agent 误调写工具。

---

## 2. 双轨数据模型设计

### 2.1 轨道 A：`project_daily_progress`（自动每日推进）

```sql
CREATE TABLE IF NOT EXISTS project_daily_progress (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL,
  date               TEXT NOT NULL
                     CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  auto_summary       TEXT,
  edited_summary     TEXT,
  is_locked          INTEGER NOT NULL DEFAULT 0 CHECK (is_locked IN (0, 1)),
  source_note_ids    TEXT NOT NULL DEFAULT '[]',
  source_fingerprint TEXT,
  source_count       INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'ok'
                     CHECK (status IN ('ok', 'empty', 'error')),
  model              TEXT,
  generated_at       TEXT,
  edited_at          TEXT,
  edited_by          TEXT,
  error              TEXT,
  updated_at         TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_progress_daily_project_date
  ON project_daily_progress(project_id, date);

CREATE INDEX IF NOT EXISTS idx_progress_daily_date
  ON project_daily_progress(date DESC);
```

字段说明：

| 字段 | 作用 | 规则 |
| --- | --- | --- |
| `id` | 行主键 | `pdp-` + `sha256(project_id + '|' + date)` 前 16 位；稳定、可重复计算 |
| `project_id` | 项目 ID | 必须是 `projects.id`；写入前用 `resolveProjectId` 校验 |
| `date` | 归属日期 | `YYYY-MM-DD`，按配置时区（默认 `Asia/Shanghai`）计算，不是 UTC 日期 |
| `auto_summary` | 自动摘要 | 1–3 句，≤ 600 字符；只由定时/手动刷新写入 |
| `edited_summary` | 人工摘要 | 人工编辑后写入；展示优先级最高 |
| `is_locked` | 人工锁定 | 人工编辑后置 1；定时任务 `UPDATE ... WHERE is_locked = 0`，永不覆盖 |
| `source_note_ids` | 证据笔记 | JSON 数组，保存本次摘要实际使用的 note id；用于“查看依据”和导出 |
| `source_fingerprint` | 幂等指纹 | `sha256(project_id|date|sorted(id:updated_at:hash))`；相同则跳过 LLM |
| `source_count` | 证据数量 | 便于 UI 显示“基于 N 条笔记” |
| `status` | 生成状态 | `ok` 正常；`empty` 当日无新增（可选写入）；`error` 生成失败 |
| `model` | 模型标识 | 记录 `connection.model`，不记录 API Key |
| `generated_at` | 生成时间 | ISO 时间 |
| `edited_at` / `edited_by` | 人工编辑审计 | `edited_by` 存 token id 或 `tokenName`，**绝不存 token 明文** |
| `error` | 失败原因 | 经 `model-pool.redact()` 清洗后的短文本 |
| `updated_at` | 行更新时间 | 任何写入都更新 |

展示值统一取：

```sql
COALESCE(NULLIF(edited_summary, ''), auto_summary, '')
```

### 2.2 轨道 B：`project_plan_items`（后续推进计划）

```sql
CREATE TABLE IF NOT EXISTS project_plan_items (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL,
  title          TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'planned'
                 CHECK (status IN ('planned', 'in_progress', 'partial', 'blocked', 'done')),
  progress_note  TEXT,
  remaining_gaps TEXT,
  priority       INTEGER NOT NULL DEFAULT 3,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  target_date    TEXT,
  completed_at   TEXT,
  source         TEXT NOT NULL DEFAULT 'manual'
                 CHECK (source IN ('manual', 'suggested')),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE INDEX IF NOT EXISTS idx_progress_plan_project_status
  ON project_plan_items(project_id, status, sort_order);

CREATE INDEX IF NOT EXISTS idx_progress_plan_project_sort
  ON project_plan_items(project_id, sort_order, created_at);
```

字段说明：

- `status`：严格五态 `planned | in_progress | partial | blocked | done`，与需求一致。
- `progress_note`：当前进展，人工维护，≤ 2,000 字符。
- `remaining_gaps`：“还需要哪些条件/步骤才能完成”，人工维护，≤ 4,000 字符；这是本功能的核心字段，UI 必须显式展示，不能折叠隐藏。
- `priority`：1–5，1 最高；默认 3。
- `sort_order`：同项目内排序，越小越靠前；新增默认 `MAX(sort_order)+10`，重排时按 10 的间隔写回。
- `target_date` / `completed_at`：可选；`status='done'` 时自动补 `completed_at`，改回其他状态时清空（仅在该字段由系统维护时）。
- `source`：`manual` 人工创建；`suggested` 由“建议采纳”创建。**计划状态永远不会被自动改写**。

### 2.3 辅助表：`project_plan_suggestions`（只提示，不自动改）

```sql
CREATE TABLE IF NOT EXISTS project_plan_suggestions (
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL,
  plan_item_id      TEXT NOT NULL,
  suggested_status  TEXT NOT NULL
                    CHECK (suggested_status IN ('planned', 'in_progress', 'partial', 'blocked', 'done')),
  reason            TEXT,
  evidence_note_ids TEXT NOT NULL DEFAULT '[]',
  created_at        TEXT NOT NULL,
  applied_at        TEXT,
  dismissed_at      TEXT,
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (plan_item_id) REFERENCES project_plan_items(id)
);

CREATE INDEX IF NOT EXISTS idx_progress_suggestion_pending
  ON project_plan_suggestions(project_id, plan_item_id, created_at DESC);
```

建议生成策略（阶段 2 先做规则，阶段 3 可选 LLM 复核）：

- 当日摘要命中“完成 / 上线 / 已解决 / 已修复”且计划为 `in_progress` 或 `partial` → 建议 `done` 或 `partial`。
- 命中“阻塞 / 卡住 / 等待 / 失败 / 未通过”且计划为 `in_progress` → 建议 `blocked`。
- 命中“开始 / 启动 / 进入”且计划为 `planned` → 建议 `in_progress`。
- 每个计划项每日最多 1 条建议；同状态不重复生成。
- 采纳动作由用户点击触发：`POST /api/progress-map/suggestions/:id/apply`，内部调用计划状态更新并写 `applied_at` 与审计；忽略写 `dismissed_at`。

### 2.4 迁移与幂等创建

新增 DDL 全部追加到 `store.js migrateSchema()` 的现有 `CREATE` 块之后、审计触发器之前：

```js
execWithRetry(`
  CREATE TABLE IF NOT EXISTS project_daily_progress (...);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_progress_daily_project_date ...;
  CREATE INDEX IF NOT EXISTS idx_progress_daily_date ...;
  CREATE TABLE IF NOT EXISTS project_plan_items (...);
  CREATE INDEX IF NOT EXISTS idx_progress_plan_project_status ...;
  CREATE TABLE IF NOT EXISTS project_plan_suggestions (...);
  CREATE INDEX IF NOT EXISTS idx_progress_suggestion_pending ...;
`, 'progress_map_tables');
```

幂等性保证：

1. `CREATE TABLE IF NOT EXISTS`：重复启动不报错、不重建。
2. `CREATE UNIQUE INDEX IF NOT EXISTS`：重复启动不报错；唯一约束防止同一项目同一天出现两行。
3. 不 `ALTER` 任何存量表；不 `DROP`；不 `DELETE`；不重建 `projects` / `notes`。
4. 可选补一个纯增量索引，提升按项目 + 日期扫描：

```sql
CREATE INDEX IF NOT EXISTS idx_notes_project_created
  ON notes(project_id, created_at);
```

该索引只增加写放大，不改变数据语义；对 5k–10k 笔记量可忽略。

5. 若需要迁移审计，可加一张极小的 `schema_migrations(id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`，用 `INSERT OR IGNORE` 记录 `progress_map_v1`。现有代码没有这个表，**不是必需项**；建议阶段 2 先不加，保持与现有风格一致。

### 2.5 日期归属口径（关键决策）

#### 2.5.1 时区

- 新增 `AI_VAULT_TIMEZONE`，默认 `Asia/Shanghai`（与 `model-pool.beijingDay()` 一致）。
- 所有“今天”“某日范围”“日界线”都用该时区计算；**禁止**用 `new Date().toISOString().slice(0,10)` 直接取业务日期。
- SQLite 侧不做 `date(created_at)` 转换；SQL 只做宽范围过滤，最终归日由 JS 完成。

#### 2.5.2 时间解析

新增 `parseNoteTimestamp(value, timeZone)`：

1. `value` 匹配 `^\d{4}-\d{2}-\d{2}T` → 按 ISO 解析（带 `Z` 或 offset）。
2. 匹配 `^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$` → 视为配置时区的墙上时间，补 offset 后解析。
3. 匹配 `^\d{13}$` → 按 epoch 毫秒解析。
4. 其他 → 返回 `null`，计入 `invalidDateCount`，不参与日聚合，并在审计/日志中记录一次样本。

#### 2.5.3 某日 D 的“推进活动”定义

对项目 P、日期 D：

- 新归档：`created_at` 落在 D 的笔记。
- 有更新：`created_at < D` 且 `updated_at` 落在 D 的笔记。
- 按 `note.id` 去重；同一笔记当天既新建又更新，只算一次，标记 `new` 优先。
- 排除：
  - `merged_to` 非空、`supersedes_id` 非空（已被折叠/取代）。
  - `auto_generated = 1`。
  - `source` 为 `project-digest-generated`、`progress-map-%`、`moc-%` 等生成物。
  - 解析不出日期的笔记。
- 包含：
  - `session-sync:*` 会话笔记。
  - `bridge-ingest:*` 桥接笔记。
  - 人工 `save_memory` / `api-notes` 笔记。

口径说明：Bridge/会话笔记的 `created_at` 是**入库时间**，不一定等于对话发生时间；`bridge-ingest` 的 `rawItem.createdAt` 若存在会优先使用（`server.js:3789` 附近）。文档中应明确写“按归档活动日统计”，避免用户误解为“对话发生日”。

#### 2.5.4 空日

- 默认不插入空行。UI 在日期范围内对没有行的日期显示“— / 无新增”。
- 若某日已有未锁定行，后续重算发现无笔记：**不删除、不清空**，保留历史摘要；仅在 `status` 上标记 `empty`（可选）。
- 人工可以为空日创建 `edited_summary`（例如“当天休息/等外部依赖”），此时插入锁定行，定时任务永不覆盖。

---

## 3. 自动生成与防覆盖机制

### 3.1 每日定时提炼

新增 `maybeRunDailyProgressMap()`，挂在现有每日维护扫描同一套范式上：

```text
AI_VAULT_PROGRESS_ENABLED=true          # 默认 true；false 时完全不调度
AI_VAULT_PROGRESS_HOUR=4                # 默认 4 点（Asia/Shanghai）
AI_VAULT_PROGRESS_MINUTE=30             # 默认 30 分，即 04:30
AI_VAULT_PROGRESS_DAILY_LLM_CAP=100     # 全局每日最多 100 次 progress_map_daily 调用
AI_VAULT_PROGRESS_PROJECT_DAILY_CAP=1   # 单项目每日最多 1 次
AI_VAULT_PROGRESS_MANUAL_PROJECT_DAILY_CAP=3 # 手动刷新单项目每日最多 3 次
AI_VAULT_PROGRESS_MAX_PROJECTS=50       # 单轮最多处理项目数
AI_VAULT_PROGRESS_SUMMARY_MAX_CHARS=600 # 摘要长度上限
AI_VAULT_PROGRESS_INPUT_CHARS=24000     # 单次材料总字符预算
```

执行流程：

1. 计算配置时区的 `today`。
2. 若 `progressDoneDate === today` 或当前小时 < `AI_VAULT_PROGRESS_HOUR`，直接返回。
3. 先写 `progressDoneDate = today`（当天只跑一次，失败也不反复重试；手动刷新可补）。
4. 取活跃项目（`activeProjects`），按 `AI_VAULT_PROGRESS_MAX_PROJECTS` 截断。
5. 对每个项目调用 `generateDailyProgress(projectId, today, { trigger: 'daily' })`。
6. 汇总 `{generated, skippedUnchanged, skippedLocked, empty, errors}`，写审计 `progress_map_daily_run`。

调度挂载点：

- `setInterval(() => maybeRunDailyProgressMap().catch(() => {}), 10 * 60 * 1000).unref();`
- `setTimeout(() => maybeRunDailyProgressMap().catch(() => {}), 20000).unref();`
- 与 `maybeRunDailyMaintenanceScans` 并列，互不阻塞。

### 3.2 单日生成算法

```text
generateDailyProgress(projectId, date, { force, trigger, tokenInfo }):
  1. 校验 projectId 存在且未 merged。
  2. 读取当日笔记（宽范围 SQL + JS 归日 + 过滤）。
  3. 若 0 条：
       - 不新建行；
       - 若已有未锁定行，保持原样；
       - 返回 { status: 'empty' }。
  4. 计算 sourceFingerprint。
  5. 读现有行：
       - 若 is_locked = 1 → 返回 { status: 'locked' }，不调用模型。
       - 若 fingerprint 相同且 !force → 返回 { status: 'unchanged' }。
  6. 组装材料：
       - 项目名 + description；
       - 当日笔记按 kind 优先级排序：决策/SOP > 项目背景 > 研究 > 知识；
       - 每篇标题 + kind + tags + updatedAt + 正文前 800 字符；
       - 总预算 AI_VAULT_PROGRESS_INPUT_CHARS。
  7. 调 callConfiguredModel(..., { source: 'progress_map_daily', projectId, json: true, maxTokens: 500, temperature: 0.1, timeoutMs: 30000 })。
  8. 解析 JSON：{ summary, usedNoteIds }。
       - summary 去换行、去 Markdown 标题、截断到 600 字符；
       - usedNoteIds 必须是当日候选 note id 的子集，否则丢弃；
       - summary 为空 → 视为失败。
  9. UPSERT，WHERE is_locked = 0；写审计 progress_map_daily_generate。
 10. 失败：保留旧 auto_summary，仅更新 status='error' + error 文本；无旧行则插入 status='error' 的空行。
```

防覆盖 SQL（核心）：

```sql
INSERT INTO project_daily_progress
  (id, project_id, date, auto_summary, edited_summary, is_locked,
   source_note_ids, source_fingerprint, source_count, status,
   model, generated_at, updated_at)
VALUES
  (@id, @project_id, @date, @auto_summary, NULL, 0,
   @source_note_ids, @source_fingerprint, @source_count, @status,
   @model, @generated_at, @updated_at)
ON CONFLICT(project_id, date) DO UPDATE SET
  auto_summary       = excluded.auto_summary,
  source_note_ids    = excluded.source_note_ids,
  source_fingerprint = excluded.source_fingerprint,
  source_count       = excluded.source_count,
  status             = excluded.status,
  model              = excluded.model,
  generated_at       = excluded.generated_at,
  error              = NULL,
  updated_at         = excluded.updated_at
WHERE project_daily_progress.is_locked = 0;
```

SQLite 3.49.2 已确认支持 `ON CONFLICT ... DO UPDATE ... WHERE`。执行后检查 `changes`：0 表示被锁定或没有变化，不能误报成功。

### 3.3 手动刷新

- “刷新今日”：`POST /api/progress-map/refresh { projectId?, date? }`，默认今天、全部活跃项目。
- “重算某日”：同一接口传 `date` + `force: true`。
- `force` 只绕过 fingerprint，**不绕过 `is_locked`**。
- 返回逐项目结果，UI 显示“已生成 / 无变化 / 已锁定跳过 / 无新增 / 失败”。
- 审计：`progress_map_refresh`，detail 记录 `{ projectId, date, force, generated, skippedLocked, empty, errors }`。

### 3.4 人工编辑与锁定

- `PUT /api/progress-map/daily/:projectId/:date` body `{ editedSummary, isLocked? }`。
- 默认 `isLocked = true`（人工编辑即锁定）。
- SQL：

```sql
INSERT INTO project_daily_progress
  (id, project_id, date, edited_summary, is_locked, edited_at, edited_by, updated_at)
VALUES (@id, @project_id, @date, @edited_summary, @is_locked, @edited_at, @edited_by, @updated_at)
ON CONFLICT(project_id, date) DO UPDATE SET
  edited_summary = excluded.edited_summary,
  is_locked      = excluded.is_locked,
  edited_at      = excluded.edited_at,
  edited_by      = excluded.edited_by,
  updated_at     = excluded.updated_at;
```

- `DELETE /api/progress-map/daily/:projectId/:date/lock`：只解锁，不清空 `edited_summary`；下一次定时任务会重新生成 `auto_summary`，但展示仍优先 `edited_summary`。
- 审计：`progress_daily_edit` / `progress_daily_lock` / `progress_daily_unlock`。

### 3.5 计划状态建议

- 建议只写 `project_plan_suggestions`，不改 `project_plan_items.status`。
- 每日生成后，对当日有摘要且有未完成计划的项目跑一次规则匹配；每项目最多 5 条。
- UI 在计划行显示“建议：blocked（理由）”，提供“采纳 / 忽略”。
- 采纳才调用 `PUT /api/progress-map/plans/:id { status }`，并写 `applied_at`。
- 审计：`progress_plan_suggestion_apply` / `progress_plan_suggestion_dismiss`。

---

## 4. 单文档聚合与交互设计

### 4.1 数据聚合接口

`GET /api/progress-map?from=&to=&project=&days=&includeEmpty=&includeMarkdown=`

返回结构：

```json
{
  "generatedAt": "2026-12-08T03:30:00.000Z",
  "timezone": "Asia/Shanghai",
  "range": { "from": "2026-11-25", "to": "2026-12-08", "days": 14 },
  "totals": {
    "projects": 10,
    "activeDays": 42,
    "planItems": 37,
    "blocked": 3,
    "done": 12
  },
  "projects": [
    {
      "id": "workspace-3a79b2006565",
      "name": "city-lord",
      "color": "#55b8ff",
      "description": "……",
      "lastActivityDate": "2026-12-07",
      "plan": {
        "total": 6,
        "byStatus": { "planned": 1, "in_progress": 2, "partial": 1, "blocked": 1, "done": 1 },
        "completionPct": 17
      },
      "planItems": [
        {
          "id": "plan-...",
          "title": "完成领地结算回归",
          "status": "in_progress",
          "progressNote": "已覆盖 3 个边界场景",
          "remainingGaps": "还差并发写入冲突的回归用例；需要一台 4C8G 测试机",
          "priority": 1,
          "sortOrder": 10,
          "updatedAt": "2026-12-07T12:00:00.000Z",
          "suggestions": [
            { "id": "sug-...", "suggestedStatus": "partial", "reason": "当日摘要提到“主体完成，剩余并发用例”" }
          ]
        }
      ],
      "days": [
        {
          "date": "2026-12-07",
          "summary": "完成领地结算主流程，修复两处边界；并发写入仍待验证。",
          "isLocked": false,
          "status": "ok",
          "sourceCount": 4,
          "sourceNoteIds": ["note-a", "note-b"],
          "updatedAt": "2026-12-08T03:30:05.000Z"
        }
      ]
    }
  ],
  "markdown": "# PROGRESS_MAP\n..."
}
```

规则：

- `project` 支持项目 ID 或名称，走 `resolveProjectId`；不传则全部活跃项目。
- `days` 默认 14，最大 365；`from`/`to` 优先于 `days`。
- `includeEmpty=false` 默认不返回无活动日；`true` 时补 `summary: ""` 的占位。
- `includeMarkdown=false` 默认不返回大字段；导出接口单独返回。

### 4.2 单文档渲染模板

`PROGRESS_MAP.md` 由服务端 `renderProgressMapMarkdown(model)` 生成，保证 Web 预览、复制、下载三处一致：

```markdown
# PROGRESS_MAP

> 生成时间：2026-12-08 03:30 (Asia/Shanghai)
> 统计范围：2026-11-25 ~ 2026-12-08（14 天）
> 口径：按归档活动日统计；人工编辑过的日摘要已锁定，不会被自动覆盖。

## 全局总览

| 项目 | 最近活动 | 计划完成 | 进行中 | 阻塞 | 最近 7 日推进 |
| --- | --- | --- | --- | --- | --- |
| city-lord (`workspace-...`) | 2026-12-07 | 1/6 (17%) | 2 | 1 | 完成领地结算主流程；并发写入待验证 |
| ai-trader (`project-...`) | 2026-12-06 | 4/9 (44%) | 3 | 0 | 修复合约精度；回测通过 |

## city-lord (`workspace-3a79b2006565`)

### 后续推进计划

| 状态 | 优先级 | 事项 | 当前进展 | 还差什么 |
| --- | --- | --- | --- | --- |
| 进行中 | P1 | 完成领地结算回归 | 已覆盖 3 个边界场景 | 还差并发写入冲突回归；需要 4C8G 测试机 |
| 阻塞 | P2 | 接入地图 SDK | 接口已对接 | 等待第三方配额审批 |
| 已完成 | P3 | 修复登录态丢失 | 已上线 | — |

### 每日推进记录

#### 2026-12-07（周一）

完成领地结算主流程，修复两处边界；并发写入仍待验证。

- 依据：4 条笔记（`note-a`、`note-b`、…）
- 状态：自动生成

#### 2026-12-06（周日）

调整结算配置，补充两个回归用例。

- 依据：2 条笔记（`note-c`、`note-d`）
- 状态：人工编辑（已锁定）

## ai-trader (`project-1785849495736`)
...
```

模板决策：

- **全局总览表放最前**，让用户一眼看到所有项目状态。
- 每个项目固定“后续推进计划 → 每日推进记录”顺序；计划是“未来”，日记录是“过去”。
- 每日摘要保持 1–3 句，不展开长文；证据用一行 note id 链接，不把正文塞进文档。
- 状态中文映射：`planned=待启动`、`in_progress=进行中`、`partial=部分完成`、`blocked=阻塞`、`done=已完成`。
- 无活动的日期在 Markdown 中直接省略；Web 端可选择显示占位。

### 4.3 Web 端交互

新增页签：

```html
<button data-view="progress">进程地图</button>
<section class="view" id="progress">...</section>
<script src="/progress-map.js?v=__ASSET_VERSION_progress-map.js__"></script>
```

页面结构：

1. 顶部工具条：日期范围（7/14/30/90 天）、项目筛选、状态筛选（全部/阻塞/进行中/待启动）、刷新今日、导出 Markdown。
2. 全局总览表：项目名、最近活动、计划完成度、阻塞数、最近 7 日一句话。
3. 分项目卡片：
   - “后续推进计划”表：状态 `<select>`、优先级、标题、进展、还差什么、上移/下移、删除。
   - “＋ 添加计划”按钮：行内展开表单（标题必填，状态默认待启动，优先级默认 P3）。
   - “每日推进记录”列表：按日期倒序；每条显示摘要、锁定图标、证据数、编辑按钮。
4. 行内编辑：
   - 点击摘要 → 替换为 `<textarea>`；`Ctrl+Enter` 保存，`Esc` 取消，失焦保存可选。
   - 保存后立即锁定，显示 🔒；提供“解锁”按钮。
   - 计划字段同理；`remaining_gaps` 用独立 `<textarea>`，不藏在弹窗里。
5. 状态切换：
   - `<select>` 变更即 `PUT`；失败回滚 UI 并 toast。
   - `done` 时显示完成时间；`blocked` 时高亮并置顶（可按 `sort_order` 或筛选）。
6. 导出/复制：
   - “复制 Markdown”调用 `GET /api/progress-map/export?format=md` 后 `navigator.clipboard.writeText`。
   - “下载 PROGRESS_MAP.md”用 `Blob` + `a.download`，或直接打开导出 URL。
7. 空态：
   - 没有任何项目：提示先创建项目。
   - 项目无计划：显示“还没有后续计划，点击添加”。
   - 项目无日记录：显示“统计范围内没有归档活动”。

渲染安全：

- 摘要、计划标题、进展、`remaining_gaps` 全部 `esc()` 后插入；换行用 `white-space: pre-wrap`。
- 不引入 `innerHTML` 拼接未转义内容；不引入第三方 Markdown 库。
- 导出文件是纯文本，不做 HTML 渲染。

### 4.4 编辑权限与并发

- 所有写操作走 `write`/`admin` token；GET 走 `read`。
- 每次写带 `updated_at` 作为乐观锁：请求体可带 `expectedUpdatedAt`；不匹配返回 `409`，避免两个页面互相覆盖。
- 计划项删除为硬删除还是软删除？建议硬删除 + 审计（计划项不是历史知识，不需要保留墓碑）；若用户要求可加 `archived_at`。**本设计默认硬删除**，但删除前 UI 二次确认。
- 日摘要解锁不会清空人工内容；重新生成只改 `auto_summary`，展示仍优先 `edited_summary`。

---

## 5. API 与 MCP 接口契约

### 5.1 REST API 路由清单

所有路由挂在 `/api/progress-map` 下，放在 `server.js` 现有 `if (pathname === ...)` 链中、`serveStatic()` 之前。认证、限流、scope 由现有 `/api/` 前置逻辑统一处理。

| 方法 | 路径 | scope | 作用 |
| --- | --- | --- | --- |
| GET | `/api/progress-map` | read | 读取单文档聚合数据 |
| GET | `/api/progress-map/export` | read | 导出 `PROGRESS_MAP.md`（`Content-Disposition: attachment`） |
| POST | `/api/progress-map/refresh` | write | 刷新今日/重算某日 |
| POST | `/api/progress-map/backfill` | admin | 启动历史回填 job |
| GET | `/api/progress-map/backfill/:jobId` | read | 查询回填进度 |
| PUT | `/api/progress-map/daily/:projectId/:date` | write | 编辑日摘要并锁定 |
| DELETE | `/api/progress-map/daily/:projectId/:date/lock` | write | 解锁日摘要 |
| GET | `/api/progress-map/plans` | read | 列出计划项 |
| POST | `/api/progress-map/plans` | write | 新建计划项 |
| PUT | `/api/progress-map/plans/:id` | write | 更新计划项（含状态） |
| DELETE | `/api/progress-map/plans/:id` | write | 删除计划项 |
| GET | `/api/progress-map/suggestions` | read | 列出待处理建议 |
| POST | `/api/progress-map/suggestions/:id/apply` | write | 采纳建议（显式改计划状态） |
| POST | `/api/progress-map/suggestions/:id/dismiss` | write | 忽略建议 |

#### 5.1.1 `GET /api/progress-map`

Query：

```text
project=workspace-3a79b2006565   # 可选，ID 或名称
from=2026-11-25                  # 可选
to=2026-12-08                    # 可选
days=14                          # 可选，默认 14，最大 365
includeEmpty=0|1                 # 可选，默认 0
includeMarkdown=0|1              # 可选，默认 0
```

响应：见 4.1。错误：

- `400`：日期格式非法、`from > to`、`days` 超限。
- `404`：项目不存在。

#### 5.1.2 `GET /api/progress-map/export`

Query 同 GET，额外 `format=md`（默认）。响应：

```http
Content-Type: text/markdown; charset=utf-8
Content-Disposition: attachment; filename="PROGRESS_MAP.md"
```

Body 为 4.2 模板。服务端不写文件，直接流式返回字符串。

#### 5.1.3 `POST /api/progress-map/refresh`

Body：

```json
{ "projectId": "workspace-...", "date": "2026-12-08", "force": false }
```

- `projectId` 省略：全部活跃项目。
- `date` 省略：配置时区的今天。
- `force` 省略：false。

响应：

```json
{
  "success": true,
  "date": "2026-12-08",
  "results": [
    { "projectId": "workspace-...", "status": "generated", "sourceCount": 4 },
    { "projectId": "project-...", "status": "locked" },
    { "projectId": "majiang-copilot", "status": "empty" }
  ]
}
```

`status` 枚举：`generated | unchanged | locked | empty | error`。

#### 5.1.4 `POST /api/progress-map/backfill`

Body：

```json
{
  "from": "2026-09-01",
  "to": "2026-12-08",
  "projectIds": ["workspace-..."],
  "dryRun": true,
  "maxCallsPerDay": 100
}
```

- `admin` scope。
- `dryRun=true` 只统计“有活动的项目日”和预估 token，不写库、不调模型。
- 实际执行：按“项目 + 月份”拆分 job，`store.enqueueJob('progress-map-backfill', payload, { dedupeKey })`。
- 响应：`{ success, dryRun, jobIds: [...], estimated: { projectDays, calls, inputTokens, outputTokens } }`。

#### 5.1.5 `GET /api/progress-map/backfill/:jobId`

读取 `jobs` 表：

```json
{
  "id": "job-...",
  "status": "running",
  "attempts": 0,
  "createdAt": "...",
  "startedAt": "...",
  "completedAt": null,
  "lastError": null,
  "progress": { "done": 12, "total": 31 }
}
```

`progress` 通过 `payload_json` 中的 `totalDays` 与已生成的 `project_daily_progress` 行数计算，或 job handler 每完成一天写一次审计，由接口聚合。

#### 5.1.6 `PUT /api/progress-map/daily/:projectId/:date`

Body：

```json
{ "editedSummary": "……", "isLocked": true, "expectedUpdatedAt": "2026-12-08T03:30:05.000Z" }
```

- `editedSummary` 必填，≤ 2,000 字符。
- `isLocked` 默认 true。
- `expectedUpdatedAt` 可选；不匹配返回 `409`。
- 响应：更新后的日记录。

#### 5.1.7 `DELETE /api/progress-map/daily/:projectId/:date/lock`

无 body。响应 `{ success: true, isLocked: false }`。不清空 `edited_summary`。

#### 5.1.8 计划项 CRUD

`POST /api/progress-map/plans`：

```json
{
  "projectId": "workspace-...",
  "title": "完成领地结算回归",
  "status": "planned",
  "progressNote": "",
  "remainingGaps": "需要 4C8G 测试机",
  "priority": 1,
  "sortOrder": 10,
  "targetDate": "2026-12-20"
}
```

`PUT /api/progress-map/plans/:id`：只更新传入字段；`status` 变更时：

- `done` → 自动写 `completed_at`（若未传）。
- 非 `done` → 清空 `completed_at`。
- 写审计 `progress_plan_update`，detail 记录旧状态/新状态。

`DELETE /api/progress-map/plans/:id`：硬删除 + 审计 `progress_plan_delete`。

校验：

- `title` 非空，≤ 200 字符。
- `status` 必须在五态枚举内。
- `priority` 1–5。
- `remaining_gaps` ≤ 4,000 字符。
- `projectId` 必须存在且未 merged。

#### 5.1.9 建议接口

- `GET /api/progress-map/suggestions?project=&status=pending`：返回未处理建议。
- `POST /api/progress-map/suggestions/:id/apply`：body `{ expectedUpdatedAt? }`；内部更新计划状态，写 `applied_at`。
- `POST /api/progress-map/suggestions/:id/dismiss`：写 `dismissed_at`。

### 5.2 MCP 工具契约

在 `mcp-server.js` 的 `tools` 数组中新增：

```js
tool('get_progress_map',
  'Read the global project progress map (daily summaries + plan items) as one document. Read-only.',
  {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      days: { type: 'number', minimum: 1, maximum: 365 },
      include_markdown: { type: 'boolean' }
    }
  })

tool('list_plan_items',
  'List plan items for a project, including status, progress note and remaining gaps. Read-only.',
  {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      status: { type: 'string', enum: ['planned','in_progress','partial','blocked','done'] }
    },
    required: ['project_id']
  })

tool('upsert_plan_item',
  'Create or update a plan item. Requires write scope. Never changes status automatically; status is explicit.',
  {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      id: { type: 'string' },
      title: { type: 'string' },
      status: { type: 'string', enum: ['planned','in_progress','partial','blocked','done'] },
      progress_note: { type: 'string' },
      remaining_gaps: { type: 'string' },
      priority: { type: 'number', minimum: 1, maximum: 5 },
      sort_order: { type: 'number' },
      target_date: { type: 'string' }
    },
    required: ['project_id']
  })

tool('update_daily_progress',
  'Edit a daily progress summary and lock it against automatic overwrite. Requires write scope.',
  {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      date: { type: 'string', description: 'YYYY-MM-DD' },
      edited_summary: { type: 'string' },
      is_locked: { type: 'boolean' }
    },
    required: ['project_id', 'date', 'edited_summary']
  })
```

可选：

```js
tool('refresh_progress_day',
  'Regenerate one day of automatic progress. Requires write scope; locked days are skipped.',
  { type: 'object', properties: { project_id: { type: 'string' }, date: { type: 'string' }, force: { type: 'boolean' } } })
```

`callTool` 分发：

```js
if (name === 'get_progress_map') {
  const payload = await apiRequest('GET', '/api/progress-map', {
    query: { project: args.project_id, from: args.from, to: args.to, days: args.days, includeMarkdown: args.include_markdown ? 1 : 0 }
  });
  return toolResult(payload.markdown || JSON.stringify(payload, null, 2), payload);
}
if (name === 'list_plan_items') {
  const payload = await apiRequest('GET', '/api/progress-map/plans', {
    query: { project: args.project_id, status: args.status }
  });
  return toolResult(JSON.stringify(payload, null, 2), payload);
}
if (name === 'upsert_plan_item') {
  const path = args.id
    ? `/api/progress-map/plans/${encodeURIComponent(args.id)}`
    : '/api/progress-map/plans';
  const payload = await apiRequest(args.id ? 'PUT' : 'POST', path, {
    body: {
      projectId: args.project_id,
      title: args.title,
      status: args.status,
      progressNote: args.progress_note,
      remainingGaps: args.remaining_gaps,
      priority: args.priority,
      sortOrder: args.sort_order,
      targetDate: args.target_date
    }
  });
  return toolResult(payload.item ? `Plan item ${payload.item.id} saved.` : 'Plan item saved.', payload);
}
if (name === 'update_daily_progress') {
  const payload = await apiRequest('PUT',
    `/api/progress-map/daily/${encodeURIComponent(args.project_id)}/${encodeURIComponent(args.date)}`,
    { body: { editedSummary: args.edited_summary, isLocked: args.is_locked !== false } });
  return toolResult(`Daily progress ${args.date} updated and locked.`, payload);
}
```

权限边界：

| 工具 | 服务端方法 | 最低 scope | 说明 |
| --- | --- | --- | --- |
| `get_progress_map` | GET | read | 只读聚合，可给只读 Agent |
| `list_plan_items` | GET | read | 只读 |
| `upsert_plan_item` | POST/PUT | write | 创建/更新计划；不自动改状态 |
| `update_daily_progress` | PUT | write | 人工编辑并锁定 |
| `refresh_progress_day` | POST | write | 重算；锁定日跳过 |

建议增强：

1. 扩展 `tool(name, description, inputSchema, annotations)`，为写工具加 `{ readOnlyHint: false, destructiveHint: true }`，为读工具加 `{ readOnlyHint: true }`。
2. 新增 `AI_VAULT_MCP_READONLY=1`：在 `mcp-server.js` 启动时过滤掉写工具，并在 `callTool` 入口拒绝写工具；服务端 scope 仍是最终防线。
3. 文档中明确：只读 Agent 配置 read token；需要写计划/日摘要的 Agent 配置 write token。不要把一个 write token 分发给所有只读场景。

---

## 6. 分阶段实施与验收计划

### 6.1 阶段 2：后端 + 本地测试（不改线上）

范围：

1. `store.js`：
   - `migrateSchema` 增加三张表 + 索引。
   - 新增 `rowToDailyProgress`、`rowToPlanItem`。
   - 新增 `listDailyProgress`、`getDailyProgress`、`upsertAutoDailyProgress`、`saveEditedDailyProgress`、`unlockDailyProgress`。
   - 新增 `listPlanItems`、`createPlanItem`、`updatePlanItem`、`deletePlanItem`、`reorderPlanItems`。
   - 新增 `listPlanSuggestions`、`createPlanSuggestion`、`applyPlanSuggestion`、`dismissPlanSuggestion`。
   - 所有写操作使用单条 SQL / UPSERT / 带 `WHERE` 的 UPDATE / DELETE；**禁止 `saveData`**。
2. 新文件 `progress-map.js`（建议）：
   - `resolveTimezone()`、`parseNoteTimestamp()`、`localDateOf()`、`dateRange()`。
   - `collectDailyNotes(projectId, date)`。
   - `generateDailyProgress(...)`。
   - `renderProgressMapMarkdown(model)`。
   - `estimateBackfill(...)`。
3. `server.js`：
   - 路由：5.1 全部。
   - 调度：`maybeRunDailyProgressMap()` + `setInterval` / `setTimeout`。
   - `JOB_HANDLERS.set('progress-map-backfill', ...)`。
   - 审计动作：`progress_map_daily_run`、`progress_map_daily_generate`、`progress_map_refresh`、`progress_map_backfill`、`progress_daily_edit`、`progress_daily_lock`、`progress_daily_unlock`、`progress_plan_create/update/delete`、`progress_plan_suggestion_apply/dismiss`。
4. 环境变量：`.env.example` 增加 3.1 中的 `AI_VAULT_PROGRESS_*`。

本地测试（使用临时 `AI_VAULT_DATA_DIR`，不碰 `vault.db`）：

| 用例 | 断言 |
| --- | --- |
| 迁移幂等 | 对同一临时库连续执行 `migrateSchema()` 两次，无异常；三张表存在；存量 `projects`/`notes` 行数不变 |
| 唯一约束 | 同 `(project_id, date)` 插入两次，第二次走 UPSERT，不产生两行 |
| 锁定防覆盖 | 人工写 `edited_summary` + `is_locked=1`；自动 UPSERT 的 `changes=0`，`auto_summary` 不变 |
| 指纹跳过 | 同一批笔记重复生成，第二次 `status='unchanged'`，不调用模型 |
| 空日 | 无笔记日期不插入行；已有未锁定行不被清空 |
| 日期解析 | ISO、`YYYY-MM-DD HH:MM:SS`、epoch 毫秒三种样本归日正确；非法值被排除并计数 |
| 计划 CRUD | 创建/更新/删除/排序；非法 status、priority、超长字段返回 400 |
| 建议不自动改 | 生成建议后 `project_plan_items.status` 不变；采纳后才变 |
| Markdown 快照 | 固定输入生成稳定 `PROGRESS_MAP.md`，字段/顺序/中文状态映射正确 |
| 权限 | read token GET 200、POST 403；write token POST 200；backfill 非 admin 403 |
| 无全表删除 | 代码审查 + `rg "DELETE FROM (project_daily_progress|project_plan_items)"` 只允许带 `WHERE` |

验收命令（示例）：

```powershell
node --check store.js
node --check server.js
node --check progress-map.js
node tests/regression/test-progress-map.js
```

阶段 2 结束条件：本地临时库全部用例通过；`vault.db` 未被修改；119 未连接、未部署。

### 6.2 阶段 3：前端 + 119 部署 + 历史回填

范围：

1. `public/index.html`：追加 `progress` 页签、section、脚本引用。
2. 新文件 `public/progress-map.js`：4.3 的渲染与交互。
3. `mcp-server.js`：新增 4 个工具 + `AI_VAULT_MCP_READONLY`。
4. 文档：`DEPLOY-VPS.md`、`README.md` 部署章节、`.env.example`；如涉及运维脚本则同步 `scripts/health-check.sh` / `scripts/backup-vault.sh`。

部署前检查：

- `git status --short` 确认没有意外文件。
- 备份 119 的 `vault.db`（使用现有 `sqlite3 .backup` / `scripts/backup-vault.sh`，不要裸拷贝 WAL）。
- 确认 `AI_VAULT_DATA_DIR`、`PORT`、systemd unit 路径。
- 先本地/预发跑迁移，再 119 重启。

119 部署步骤（阶段 3 执行，本阶段不执行）：

1. 拉代码到 119。
2. 备份数据库。
3. 重启 `ai-vault` systemd 服务；`migrateSchema` 自动建表。
4. `curl /api/health` 验证 `ok=true`、`db.ok=true`、`apiContractVersion=1`。
5. 用 read token 调 `GET /api/progress-map?days=1`，确认空表不报错。
6. 手动刷新今日，检查一行数据。

历史回填：

1. 先 `POST /api/progress-map/backfill { dryRun: true, from, to }`，记录预估调用数与 token。
2. 人工确认后，按 30 天一批启动；默认只回填最近 30 天，90 天作为可选。
3. 观察 `usage_events` 中 `source='progress_map_daily'` 的调用数、失败率、`audit_log` 的 `progress_map_backfill`。
4. 回填完成后抽查 5 个项目 × 3 天，确认摘要与来源笔记一致，无编造。

回滚：

- 代码回滚：恢复上一版 `server.js` / `store.js` / `public/*`。
- 功能开关：`AI_VAULT_PROGRESS_ENABLED=false` 停止调度；路由仍可读，避免前端 404。
- 数据：三张表是纯增量，不删也不影响旧功能；如需彻底回退，保留表即可，旧代码不会读取。

验收：

- Web 端能在一页看到所有项目、计划、日记录。
- 行内编辑后刷新页面仍保留，且定时任务不覆盖。
- 计划状态五态可切换，`remaining_gaps` 可维护。
- 复制/下载的 `PROGRESS_MAP.md` 与页面一致。
- MCP `get_progress_map` 可读；`upsert_plan_item` / `update_daily_progress` 在 read token 下 403、write token 下成功。

---

## 7. 风险、边界与不做的事

1. **不修改 `notes` / `projects` 存量结构**：所有新能力通过新表 + 查询聚合实现；避免 `ALTER` 大表带来的锁表风险。
2. **不把 Progress Map 存成普通笔记**：否则会进入检索、向量、归档队列，污染知识库；导出是文件/字符串，不是 note。
3. **不使用 `saveData` 全量回写**：遵守 AGENTS.md 数据库写入完整性规则；所有写操作单条、带条件、带审计。
4. **不自动改人工计划状态**：建议只写建议表；采纳必须人工点击。
5. **不覆盖人工日摘要**：`is_locked=1` 是硬闸门；SQL 层 `WHERE is_locked=0`，不是只在应用层判断。
6. **不伪造数据**：LLM 摘要只基于给定笔记；`usedNoteIds` 必须来自候选集；失败时保留旧值并标记 `error`，不写“成功”。
7. **不把 token 明文写入任何表/日志**：`edited_by` 存 token id/name；模型错误经 `model-pool.redact()`。
8. **时区风险**：现有 `maybeRunDailyMaintenanceScans` 用 UTC 日期；新功能必须独立使用 `AI_VAULT_TIMEZONE`，不要复用它的 `toISOString().slice(0,10)`。
9. **Bridge 时间语义**：会话笔记的 `created_at` 是入库时间；文档明确写“按归档活动日”，不承诺“对话发生日”。
10. **大体量风险**：119 笔记量可能远大于本地快照；回填必须分批、限流、可暂停；单次聚合接口限制 `days<=365`、项目数上限、返回字段裁剪。

---

## 8. 已拍板确认的设计决策（2026-12-08）

1. **每日执行时间与时区**：每天 `04:30` 执行，错开 04:00 维护扫描；`AI_VAULT_TIMEZONE` 默认 `Asia/Shanghai`，可随时通过环境变量切为 `America/Chicago` 等 IANA 时区。
2. **历史回填默认天数**：默认最近 **30 天**；90 天作为显式参数可选；`all` 仅手动触发且走 jobs 队列分批限流。
3. **单文档默认展示天数**：默认 **14 天**；接口支持 `days=7|14|30|90`，并通过 `cursor` 返回 `nextCursor` 加载更早记录。
4. **每日 LLM 上限与摘要风格**：全局 **100 次/日**；定时任务单项目 **1 次/日**；手动刷新单项目最多 **3 次/日**；摘要 1–3 句、≤600 字符，固定包含“结论 + 阻塞 + 下一步”。

---

## 9. 阶段 1 写入清单与零改动声明

本次阶段 1 仅新增/更新以下文件：

```text
docs/progress-map-design.md
```

明确未做：

- 未修改 `server.js`、`store.js`、`mcp-server.js`、`public/*`、`package.json`、`.env.example` 或任何业务代码。
- 未修改 `vault.db`、`vault.db-wal`、`vault.db-shm` 或任何数据库文件；数据库仅以 `readonly: true` 打开做 schema/计数核查。
- 未创建/修改任何计划任务、systemd unit、cron、Windows 计划任务。
- 未连接 119 节点，未执行任何 SSH / curl / 部署 / 重启 / 写入；未触碰 175 节点。
- 未输出任何令牌、API Key、密码或密钥明文。

阶段 2 已按第 8 节确认的 4 项决策实施，见第 10 节。

---

## 10. 阶段 2 实施记录（2026-12-08）

### 10.1 文件清单

```text
store.js                          # 三张新表 DDL + 单条读写封装 + 导出
progress-map.js                   # 时区归日、指纹、LLM prompt/parse、Markdown 渲染
server.js                         # 04:30 调度、REST 路由、backfill job handler、审计
mcp-server.js                     # 4 个 Progress Map 工具 + AI_VAULT_MCP_READONLY
tests/regression/test-progress-map.js
.env.example                      # Progress Map 环境变量说明
README.md                         # 功能入口与接口摘要
DEPLOY-VPS.md                     # Linux/VPS 环境变量说明
docs/progress-map-design.md       # 本文件
```

### 10.2 已实现要点

- `migrateSchema()` 新增 `project_daily_progress`、`project_plan_items`、`project_plan_suggestions`，以及 `idx_notes_project_created`；全部 `IF NOT EXISTS`，不改存量表。
- 日进展写入使用 `ON CONFLICT(project_id,date) DO UPDATE ... WHERE project_daily_progress.is_locked = 0`；人工编辑走独立 UPSERT 并置 `is_locked=1`。
- `source_fingerprint` 由 `note.id + updated_at + hash` 计算；相同则跳过 LLM。
- 计划项五态 `planned | in_progress | partial | blocked | done`；`remaining_gaps` 独立字段；删除计划项时同事务清理其建议。
- 建议只写 `project_plan_suggestions`；`apply` 是显式人工动作，`dismiss` 只标记忽略。
- `GET /api/progress-map` 默认 14 天，支持 `days=7|14|30|90`、`from/to`、`cursor`、`includeEmpty`、`includeMarkdown`。
- `GET /api/progress-map/export` 返回 `text/markdown` 附件；与 Web 预览共用 `renderProgressMapMarkdown()`。
- 调度：10 分钟轮询 + 启动 20 秒补跑；`AI_VAULT_TIMEZONE` 的 04:30 后当天只执行一次；`AI_VAULT_PROGRESS_ENABLED=false` 可停调度。
- 配额：全局 100/日（`progress_map_*` 合计）、定时单项目 1/日、手动单项目 3/日；回填走 `jobs` 队列并按项目逐日串行。
- MCP：`get_progress_map`、`list_plan_items` 为只读；`upsert_plan_item`、`update_daily_progress` 需要 write scope；`AI_VAULT_MCP_READONLY=1` 同时隐藏并拒绝 `save_memory` / `create_handoff` 等写工具。

### 10.3 本地测试结果

```text
node tests/regression/test-progress-map.js
[SUMMARY] 13/13 passed
```

覆盖：幂等迁移、混合时间戳归日（含带偏移 ISO）、按日过滤、指纹跳过、锁不覆盖、解锁保留人工摘要、计划五态/排序/删除、建议规则、建议 apply/dismiss、生成时只写建议不改状态、Markdown 渲染、MCP 只读拦截。

本地 HTTP 冒烟（临时 SQLite，端口 3199/3198/3197）通过：`/api/health`、`GET /api/progress-map`、计划创建/更新、日摘要锁定、`includeMarkdown=1`、`/export`、空日期 refresh、backfill dryRun、read token 403 写拒绝、backfill job 完成。

---

## 11. 阶段 3A 前端实施记录（2026-12-08）

- `public/index.html`：新增 `data-view="progress-map"` 导航项与 `#progress-map` 视图；`selectView()` 接入 `window.ProgressMapUI.init()`；新增 `progress-map-ui.css/js` 的 `__ASSET_VERSION_*__` 引用。
- `public/progress-map-ui.js`：时间范围 7/14/30/90、加载更早、刷新今日、复制/下载 Markdown、交互编辑/纯文档预览切换；全局总览表；计划项行内编辑、五态切换、排序、删除、新增；suggestions 采纳/忽略；日摘要编辑/锁定/解锁/刷新单日。
- `public/progress-map-ui.css`：与现有深色主题一致的 `pm-*` 样式。
- `server.js`：新增 `POST /api/progress-map/plans/reorder`；`VERSIONED_PUBLIC_ASSETS` 纳入 `progress-map-ui.js/css`，确保 `?v=<hash>` 生效。
- 本地 headless Edge 验收：页面 `readyState=complete`、导航存在、资源版本为 `?v=<hash>`、无 progress-map JS 异常、计划状态写回 `blocked`、日摘要编辑后 `isLocked=true`。
