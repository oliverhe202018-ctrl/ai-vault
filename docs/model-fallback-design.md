# 模型调用层：同源多模型降级 + 跨 API 源自动兜底（阶段 1 设计）

> 状态：只读调研与方案设计，未修改任何业务代码，未连接/写入/重启 119 与 175。
> 适用代码基线：`main` @ `b7482af`（本地工作区含一处既有的 `public/model-pool-ui.js` 未提交改动，见 §1.3）。
> 本文所有“现状”结论均来自对仓库文件的直接读取；未使用任何线上探测或数据库写入。

---

## 0. 调研范围与证据

| 文件 | 读取内容 | 关键行 |
| --- | --- | --- |
| `model-pool.js` | 全文 204 行 | `DEFAULTS` L6、`classifyError` L12、`normalize` L59、`usage` L73、`settings` L78、`save` L93、`record` L124、`route` L128、`attempt` L170 |
| `server.js` | 模型调用段与路由段 | `publicModelConnection` L885、`modelSettings` L889、`modelEndpoint` L895、`classifyModelError` L899、`callConfiguredModel` L934、`callSingleConfiguredModel` L940、`/api/model-config*` L3489–3527、`/api/usage/*` L3359–3385 |
| `store.js` | `usage_events` DDL 与计量函数 | 表 L396–415、`recordUsageEvent` L3628、`getRecentUsageEvents` L3696 |
| `public/model-pool-ui.js` | 全文 + `git diff` | 未提交改动 38 增 7 删，见 §1.3 |
| `public/index.html` | 模型配置弹窗与内联编辑器 | 弹窗 L174、内联编辑器 L175–177、上游模型选择 L185–311、脚本加载 L1290 |
| `tests/regression/*` | 模型池既有回归 | `model-pool.test.js`、`model-empty-content.js`、`test-channel-failover-local.js` |

CodeGraph 索引已过期（`server.js` 标记 changed on disk），explore 只给出 `server.js`、`model-pool.js` 与若干无关符号；实际影响面以直接读取与 `Select-String` 为准。受影响文件清单见 §8。

---

## 1. 现状核查（真实代码行为）

### 1.1 `model-pool.js`

#### 连接数据结构

`normalize()`（L59–72）是唯一的配置白名单入口，返回固定字段：

```js
{
  id, name, baseUrl, model,
  enabled: c.enabled !== false,
  priority: Number.isFinite(Number(c.priority)) ? Number(c.priority) : index,
  dailyLimit: number|null,
  limitUnit: 'calls' | 'tokens'
}
```

**关键结论**：任何未列出的字段（包括未来要加的 `fallbackModels`、`enabledForFallback`）都会在 `save()` 时被静默丢弃。阶段 2 必须扩展该白名单，否则 UI 保存后字段消失。

配置持久化在 `chat_model_pool(id, config_json, cooldown_until, last_error, last_error_at, updated_at)`；全局选项在 `chat_model_router(id=1, active_id, options_json, last_switch_json)`。`model_settings` 表是整池的兼容镜像（L117–118 附近），供旧导出/旧客户端读取。

#### 排序/优先级

`settings()`（L78–91）按 `priority` 升序、同优先级按 `id` 字典序排序（L90）。`route()` 的候选顺序为：

```js
const probe = config.autoSwitch ? config.connections.find(c => c.id !== selectedId && c.enabled
  && c.status === 'available' && c.lastErrorAt) : null;
const ordered = [...(probe ? [probe] : []), selected, ...其余连接];
const candidates = (config.autoSwitch ? ordered : [selected])
  .filter(c => c.enabled && c.status === 'available');
```

即：**一个**曾失败且冷却已过期的连接优先探测 → 当前连接 → 其余按 `priority`。没有“同源多模型”的概念，一个连接只对应一个 `model` 字符串。

#### 冷却/熔断的 key 粒度与存储

- 粒度：**连接级**。`attempt()` 捕获可重试错误后执行
  `UPDATE chat_model_pool SET cooldown_until=?, last_error=?, last_error_at=? WHERE id=?`（L186–192 附近）。
- 存储：`chat_model_pool.cooldown_until`（ISO 字符串），进程内无独立熔断器；`inFlight` 仅用于配额估算，key 也是 `connectionId`（L4、L175）。
- 判定：`Date.parse(row.cooldown_until) > now` → `status='cooldown'`（L88）。

**关键结论**：当前任意一个模型级错误（429、空响应、模型不存在）都会冷却**整个连接**，同源其他模型不会被尝试。这正是“同源多模型降级”要拆开的地方。

#### 配额统计口径

`usage(id, now)`（L73–77）按北京时间日界（`beijingDay`，UTC+8）统计 `usage_events` 中 `event_type='model_call' AND connection_id=?` 的：

- `calls = COUNT(*) + inFlight(connectionId)`
- `tokens = SUM(json_extract(metadata_json,'$.totalTokens'))`

`dailyLimit` 与 `limitUnit` 都是**连接级**；`softThreshold`（默认 0.9）是软阈值，达到后该连接被判 `exhausted` 并跳过（`route()` 内还会再查一次，L146–148）。上游未返回 usage 时记录 0，不估算。

#### `autoSwitch` 的实际行为

- `autoSwitch=false`：`candidates=[selected]`，只尝试当前连接；失败直接抛出。冷却仍会写入（`attempt()` 不判断 `autoSwitch`），但不会再尝试其他连接。
- `autoSwitch=true`：允许跨连接按优先级顺延；成功切换后把 `chat_model_router.active_id` 与 `model_settings.active_connection_id` **持久化**为新连接（L157–164 附近），并写 `audit_log('model_pool_switch')`。
- 冷却到期后的“按需探测”：一次请求最多探测一个曾失败连接；探测成功即恢复并复用该次响应，同时清空该连接的 `cooldown_until/last_error`（L180–186 附近）。
- `/api/model-config/test` 走 `single:true`：不切换、不写冷却、不改 `active_id`。

### 1.2 `server.js` 的 `callConfiguredModel()` / `callSingleConfiguredModel()`

`callConfiguredModel()`（L934–938）：

```js
async function callConfiguredModel(data, connectionId, messages, options = {}) {
  const single = options.single || Boolean(options.overrideBaseUrl);
  const routedOptions = single ? options : { ...options, overrideModel: undefined,
    overrideApiKey: undefined, overrideBaseUrl: undefined };
  return modelPool.route(connectionId,
    connection => callSingleConfiguredModel(data, connection.id, messages,
      { ...routedOptions, poolConnection: connection }),
    { ...routedOptions, single });
}
```

要点：

1. 非 single 请求会清空 `overrideModel/overrideApiKey/overrideBaseUrl`，避免测试覆盖污染所有候选。
2. `invoke` 只把 `connection` 传给 `callSingleConfiguredModel`，实际模型名取自 `options.poolConnection.model`。**这是同源降级的关键接缝**：要按“本次尝试的模型”调用，必须让 pool 传入 `{...connection, model: attemptModel}`（或新增 `attemptModel` 选项），否则同一连接内永远只请求主模型。

`callSingleConfiguredModel()`（L940–1012）：

- 超时：`AbortController` + `setTimeout(..., options.timeoutMs || 45000)`，仅覆盖“整个请求”，没有独立的连接建立超时。
- 请求：`POST modelEndpoint(baseUrl)`，body 为 `{model, messages, temperature ?? 0.2, max_tokens ?? 800, response_format?}`。
- 非 2xx：读取 `payload.error.message / error / message`，构造 `Error` 并附 `error.status = response.status`。
- 空响应：`choices[0].message.content` 为 `undefined/null/空白` → `Error.code='MODEL_EMPTY_CONTENT'`，并把已拿到的 `tokenUsage` 挂到 `error.usage`。
- 成功：返回 `{ connection: publicModelConnection(...), content, durationMs, usage }`。
- 计量：仅当 `!options.poolConnection` 时调用 `store.recordUsageEvent({eventType:'model_call', ...})`；正常路由由 `modelPool.record()` 直接 INSERT，避免双写。

`classifyModelError()`（L899–915）是**另一套**分类器，只用于 `usage_events.error_code`（`empty_content / validation / timeout / model_error / upstream_error / db_error / unknown_error`），与 `model-pool.classifyError()` 的 `{retry, reason}` 不共享代码，但语义大致对应。

`modelSettings(data)`（L889–894）把当前 `activeConnectionId` 强制视为 `enabled:true`，其余字段原样透传；因此只要 `modelPool.settings()` 返回新字段，调用链会自动带上。

`usage_events` 记录字段（`store.js` L396–415）：

```
id, schema_version, event_type, source, project_id, note_id,
connection_id, model, success, duration_ms, result_count,
error_code, metadata_json, created_at
```

路由路径由 `model-pool.record()`（L124–126）**直接 INSERT**，`metadata_json` 不受白名单限制，当前已写入 `inputTokens/outputTokens/totalTokens/reasoningTokens/switched/switchReason/singleTest/error/httpStatus`。而 `store.recordUsageEvent()`（L3628 起）对 `metadata` 有固定 allowlist（只保留 token 计数、`addedTags` 等），未知键会被丢弃——single 测试走的是后者，这是可观测性设计要注意的差异。

### 1.3 `public/model-pool-ui.js` 未提交改动（只读 `git diff`）

`git diff --stat`：`38 insertions(+), 7 deletions(-)`。改动只有三处，**与降级功能无关**：

1. **空配置防御**（`@@ -44,14 +44,14 @@`）：`config.connections` → `(config?.connections || [])`，`config.autoSwitch` → `!!config?.autoSwitch`，`config.cooldownSeconds` → `config?.cooldownSeconds ?? 60`，`softThreshold` → `?? 0.9`，`activeConnectionId` 同理。解决 `/api/model-config` 返回空/异常时 `render()` 直接抛错。
2. **打开配置的加载态与错误处理**（`@@ -60,7 +60,38 @@`）：给 `#openModelConfig` 加 `disabled + “加载中…”`，`try/catch/finally` 恢复按钮；失败时区分 token/401/未认证并聚焦 `#vaultTokenInput`，其他错误 `toast`。
3. 仅此两项，没有新增 `fallbackModels` 或跨源 UI。

该改动属于工作区既有状态，阶段 1 未触碰，阶段 2 必须保留、不要回退。

### 1.4 UI 结构现状（决定新入口放哪）

`public/index.html` 里存在**两层**编辑器：

- 内联层（L174–311）：`#modelConfigDialog` 的 DOM、`renderModelEditor()`、`collectModelEditor()`、`persistVisibleModelConnection()`、`testVisibleModelConnection()`、上游模型列表/分页选择。
- 扩展层（`public/model-pool-ui.js`，在 L1290 加载）：用 `insertAdjacentHTML` 在 `#modelName` 后插入“优先级 / 每日用量上限 / 用量单位”，并重写 `#saveModelConfig`、`#openModelConfig`、`#modelConnectionPicker` 等事件。

加载顺序很关键：`model-pool-ui.js` 在 L1290，晚于内联脚本（L288 的 `saveModelConfig.onclick`），所以扩展层的事件处理器最终生效。新增 UI 应继续放在 `model-pool-ui.js`，不要挪到内联层。

现有卡片 `#modelPoolCards` 已展示：名称·模型、状态、今日调用/Token、优先级、`lastError`、`设为当前使用`。全局项已有：自动切换、冷却期、每日软阈值。

---

## 2. 差距分析（阶段 2 必须改的接缝）

| 目标能力 | 当前阻碍 | 改造点 |
| --- | --- | --- |
| 同源多模型降级 | 连接只有一个 `model`；`normalize` 丢弃新字段 | `normalize` 增加 `fallbackModels`；`route` 把 `[primary, ...fallbacks]` 展开为尝试序列；`invoke` 接收本次模型 |
| 模型级冷却 | 冷却只写 `chat_model_pool.cooldown_until`（整连接） | 新增 `chat_model_cooldown(connection_id, model, ...)`；`settings()` 返回每模型状态 |
| 连接级熔断 | 无法区分“模型坏”与“源不可达” | `classifyError` 增加 `scope: 'model'|'connection'`；连接级错误写 `cooldown_until` |
| 不可达快速失败 | 只有 45s 总超时，DNS/TCP 挂起要等满 | 识别 `error.cause.code`；对近期连接失败的源做 3s TCP 探活；指数退避 |
| 跨源兜底顺序 | `autoSwitch` 已能按优先级跨连接，但没有“源内降级”与“源级跳过” | 计划构建器：按 `[primary,...fallbacks]` × 连接优先级展开；连接冷却直接跳过整源 |
| 预算控制 | 无总耗时/总次数上限 | `maxAttempts`、`maxAttemptsPerSource`、`requestBudgetMs`、`attemptTimeoutMs` |
| 可观测性 | 只有 `switched/switchReason`，没有 requested vs actual | `usage_events.metadata_json` 增加 `requestId/requested*/actual*/attemptIndex/tier/scope`；`/api/model-config` 返回冷却明细 |
| UI 配置 | 只有优先级/上限 | 连接级降级模型列表、参与跨源兜底开关；全局跨源开关/预算 |

---

## 3. 数据结构扩展

### 3.1 连接级配置（`chat_model_pool.config_json`）

```jsonc
{
  "id": "model-2222",
  "name": "2222 网关",
  "baseUrl": "https://gateway.example/v1",
  "model": "deepseek-v4.1-flash",
  "enabled": true,
  "priority": 0,
  "dailyLimit": null,
  "limitUnit": "calls",

  // 新增
  "fallbackModels": ["deepseek-v4.1-flash-sg"],
  "enabledForFallback": true
}
```

规则：

- `fallbackModels: string[]`，默认 `[]`；最多 5 个；逐个 `trim`；长度 1–160；去重；**移除与 `model` 相同的项**；非字符串丢弃。
- `enabledForFallback: boolean`，默认 `true`。语义：**是否允许本连接作为“其他连接的兜底目标”**。被显式请求的连接（`connectionId` 或 `active_id`）即使为 `false` 也照常尝试；`false` 只影响它出现在别人的候选链里。
- `priority` 复用现有字段，跨源顺序仍按 `priority` 升序、同值按 `id`。不新增 `fallbackPriority`，避免两套排序。
- 配额仍是连接级：同源降级模型的调用都计入该连接的 `dailyLimit`；模型级用量从 `usage_events.model` 聚合，不新增配额表。

### 3.2 全局配置（`chat_model_router.options_json`）

沿用 `DEFAULTS` + `{...DEFAULTS, ...JSON.parse(options_json)}` 的合并方式，旧实例缺字段自动取默认值：

```js
const DEFAULTS = {
  // 既有
  autoSwitch: false,
  cooldownSeconds: 60,          // 保留：作为 modelCooldownSeconds 的兼容别名
  softThreshold: 0.9,

  // 新增
  sameSourceFallback: true,     // 同源降级总开关
  crossSourceFallback: true,    // 跨源兜底总开关（仅 autoSwitch=true 时生效）
  maxAttempts: 6,               // 单次请求最大尝试次数（所有源、所有模型合计）
  maxAttemptsPerSource: 3,      // 单个源最多尝试几个模型（primary + 2 个 fallback）
  requestBudgetMs: 60000,       // 单次请求总耗时预算
  attemptTimeoutMs: 45000,      // 单次尝试上限，实际取 min(它, 剩余预算-保留)
  connectProbeTimeoutMs: 3000,  // 连接级快速熔断的 TCP 探活超时
  modelCooldownSeconds: 60,     // 429 / 渠道无货等模型级错误
  modelCooldown5xxSeconds: 120, // 5xx / 超时 / 空响应
  connectionCooldownSeconds: 300, // 401/403/余额不足
  connectCooldownSeconds: 30,   // 连接级故障初始冷却
  connectCooldownMaxSeconds: 300, // 指数退避上限
  stickyFailover: true          // 跨源成功后是否持久化 active_id
};
```

兼容关系：

| `autoSwitch` | `sameSourceFallback` | `crossSourceFallback` | 行为 |
| --- | --- | --- | --- |
| `false` | 任意 | 任意 | 只尝试请求的连接与主模型；失败即抛错（与今天完全一致） |
| `true` | `false` | `false` | 只尝试请求的连接与主模型（`autoSwitch` 打开但不降级） |
| `true` | `true` | `false` | 请求源内 `[primary,...fallbacks]`；源内全挂即抛错 |
| `true` | `true` | `true` | 请求源 → 其他健康源（各自 `[primary,...fallbacks]`） |
| `true` | `false` | `true` | 请求源只试主模型；失败后直接跨源（每源只试主模型） |

`cooldownSeconds` 继续写回，作为 `modelCooldownSeconds` 的旧字段别名；读取时 `modelCooldownSeconds = options.modelCooldownSeconds ?? options.cooldownSeconds ?? 60`。这样旧 UI/旧客户端保存不会把新字段清空（`save()` 对未提交的全局字段沿用 `before`）。

### 3.3 新增冷却表（只增不改）

```sql
CREATE TABLE IF NOT EXISTS chat_model_cooldown (
  connection_id   TEXT NOT NULL,
  model           TEXT NOT NULL,
  cooldown_until  TEXT NOT NULL,
  reason          TEXT,
  last_error      TEXT,
  last_error_at   TEXT,
  fail_count      INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (connection_id, model)
);
CREATE INDEX IF NOT EXISTS idx_chat_model_cooldown_until
  ON chat_model_cooldown(cooldown_until);
```

连接级冷却继续用 `chat_model_pool.cooldown_until`（语义从“任意错误冷却整连接”收窄为“连接级故障冷却整连接”）。为支持指数退避，增加两个**可空、带默认值**的列（幂等 `PRAGMA table_info` 检查后 `ALTER TABLE ... ADD COLUMN`）：

```sql
ALTER TABLE chat_model_pool ADD COLUMN connect_fail_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_model_pool ADD COLUMN cooldown_reason TEXT;
```

迁移约束（对齐 AGENTS.md 数据库规则）：

- 只 `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN`，不做任何整表 `DELETE` 或回写。
- 迁移前仍走现有 `db.backup()` 模式（`model-pool.initialize()` 已有“先备份再建表”的先例，L33–55）。
- 冷却行清理只按主键 `DELETE FROM chat_model_cooldown WHERE connection_id=? AND model=?`；过期行可按 `cooldown_until < now` 精确清理，不做无 `WHERE` 清空。
- 新增 `pool.clearCooldowns({connectionId?, model?})` 仅用于测试/运维，带明确 `WHERE`，并写 `audit_log('model_pool_cooldown_clear')`。

### 3.4 兼容镜像规则（保护既有测试与旧行为）

当连接**没有** `fallbackModels`（`[]`）时，模型级冷却同时镜像写入 `chat_model_pool.cooldown_until/last_error/last_error_at`。原因：

- 单模型连接里“模型冷却”与“连接冷却”等价，旧代码/旧测试/旧 UI 继续看到 `status='cooldown'`。
- 既有测试直接 `UPDATE chat_model_pool SET cooldown_until=...` 来模拟“冷却到期”，镜像规则让这些测试继续有效。

当连接**有** `fallbackModels` 时，只写 `chat_model_cooldown`，连接状态变为 `partial`（部分模型冷却），不写 `cooldown_until`。这样 429 不会连坐同源备模。

---

## 4. 两级熔断与双层降级状态机

### 4.1 错误分类表（`classifyError` 扩展为 `{retry, reason, scope}`）

| 上游表现 | `reason` | `scope` | 是否重试 | 冷却对象/时长 |
| --- | --- | --- | --- | --- |
| HTTP 429 | `rate_or_quota` | `model` | 是 | `connection::model`，`modelCooldownSeconds`（60s） |
| HTTP 5xx | `upstream` | `model`（默认） | 是 | `connection::model`，`modelCooldown5xxSeconds`（120s） |
| 同一源内**所有**模型本次都 5xx | `upstream_all_5xx` | `connection` | 是 | 连接级，`connectCooldownSeconds` 起（30s） |
| 同一源连续 3 次请求出现 5xx | `upstream_streak` | `connection` | 是 | 连接级，指数退避 |
| 本地计时器触发 `AbortError`（等待响应超时） | `timeout` | `model` | 是 | `connection::model`，120s |
| DNS/TCP/TLS 失败：`error.cause.code` ∈ `ENOTFOUND/EAI_AGAIN/ECONNREFUSED/ECONNRESET/EHOSTUNREACH/ENETUNREACH/UND_ERR_CONNECT_TIMEOUT/ETIMEDOUT` | `connect` | `connection` | 是 | 连接级，`connectCooldownSeconds` 指数退避（30→60→120→240→300 封顶） |
| HTTP 401/403 | `credentials` | `connection` | 是 | 连接级，`connectionCooldownSeconds`（300s） |
| `MODEL_EMPTY_CONTENT` | `empty_content` | `model` | 是 | `connection::model`，`modelCooldown5xxSeconds`（120s） |
| `No available channel for model ...` | `channel_or_balance` | `model` | 是 | `connection::model`，60s（模型不存在/渠道无货是模型级） |
| `insufficient balance / 余额不足 / 额度耗尽` | `balance` | `connection` | 是 | 连接级，300s（账户级问题，换模型无用） |
| HTTP 400/404/422（普通请求错误） | `request` | `none` | 否 | 不冷却，直接抛错 |
| JSON 解析/响应格式错误 | `validation_or_response` | `none` | 否 | 不冷却 |

实现要点：

1. 现有正则把 `no available channel` 与 `insufficient balance` 合并为 `channel_or_balance`（L18），阶段 2 必须拆成两条，否则“余额不足”会错误地只冷却一个模型。
2. `error.cause` 目前完全没读；Node 24 的 undici 会把连接级错误放在 `cause.code`。先读 `cause.code`，再读 `cause.cause?.code`。
3. `AbortError` 默认按 `timeout`（模型级）处理；若 `Date.now()-began < 0.5 * attemptTimeoutMs` 且 `cause` 是连接级错误，则升级为 `connect`。
4. 5xx 的“全源”判定只统计**本次请求内该源已尝试的模型**；`maxAttemptsPerSource` 截断时不算“全源”，避免误熔断。

### 4.2 冷却键与时长

- 模型级 key：`${connectionId}::${model}`，存 `chat_model_cooldown`。
- 连接级 key：`connectionId`，存 `chat_model_pool.cooldown_until`。
- 连接级冷却时，该源下**所有模型**立即跳过，不再发请求；`settings()` 中该连接 `status='cooldown'`。
- 模型级冷却时，同源其他模型仍可用；连接 `status`：
  - 所有已知模型（`[model,...fallbackModels]`）都在冷却 → `cooldown`（兼容旧 UI）；
  - 部分冷却 → `partial`（新增状态，UI 文案“部分模型冷却”）；
  - 否则 `available`。
- 配额 `exhausted`、`disabled` 优先级高于 `partial/cooldown`，与现有一致。

### 4.3 候选计划构建（单次请求只构建一次）

```text
buildPlan(config, requestedConnectionId):
  requested = config.connections.find(id == requestedConnectionId || active)
  orderedConnections =
      [probe?] + [requested] + 其余连接
      过滤: enabled && (id == requested || enabledForFallback !== false)
      排序: priority 升序, id 字典序
  for each connection in orderedConnections:
      models = [connection.model]
      if sameSourceFallback: models += connection.fallbackModels
      models = dedupe(models).slice(0, maxAttemptsPerSource)
      yield { connection, models, tier:
          connection.id == requested.id
            ? (index == 0 ? 'primary' : 'same_source_fallback')
            : (index == 0 ? 'cross_source' : 'cross_source_fallback') }
```

说明：

- `probe` 沿用现有“一个曾失败连接优先探测”的策略，但探测也只走该连接的计划链。
- 被显式请求的连接永远排在第一位，即使 `priority` 更大；这与现有 `[selected, ...其余]` 一致。
- 计划阶段不查冷却；执行阶段逐项查，避免计划与执行之间的时间差导致误判。
- 跨源兜底只使用目标连接**自己的** `fallbackModels`；不允许把 A 源的 `fallbackModels` 拿到 B 源上调用（模型名可能只对 A 源有效）。

### 4.4 执行状态机（伪代码，阶段 2 可直接落成 JS）

```js
const RESERVE_MS = 3000;

async function route(requestedConnectionId, invoke, options = {}) {
  const started = Date.now();
  const requestId = crypto.randomUUID();
  const config = await settings();
  const requestedId = requestedConnectionId || config.activeConnectionId;
  const requested = config.connections.find(c => c.id === requestedId);
  if (options.single) { /* 保持现有：只试指定连接/主模型，不冷却、不切换 */ }
  if (!requested) throw new Error('未配置启用中的大模型连接');

  const plan = buildPlan(config, requested, options);
  const attempts = [];
  let lastError;

  for (const step of plan) {
    if (attempts.length >= config.maxAttempts) break;
    if (remaining(started, config) <= RESERVE_MS) break;

    const connCool = connectionCooldown(step.connection, Date.now());
    if (connCool) { attempts.push({ ...skip, reason: 'connection_cooldown' }); continue; }

    let attemptedModels = 0;
    let all5xx = true;

    for (const model of step.models) {
      if (attempts.length >= config.maxAttempts) break;
      const left = remaining(started, config);
      if (left <= RESERVE_MS) break;

      const modelCool = modelCooldown(step.connection.id, model, Date.now());
      if (modelCool) { attempts.push({ ...skip, reason: 'model_cooldown' }); continue; }

      attemptedModels++;
      try {
        const result = await attempt(step.connection, model, {
          requestId, tier: step.tier, attempts,
          timeoutMs: Math.min(config.attemptTimeoutMs, left - RESERVE_MS)
        });
        if (step.connection.id !== requested.id && config.stickyFailover) persistSwitch(...);
        return { ...result, requestId, switched: step.connection.id !== requested.id,
                 switchReason: attempts.at(-1)?.reason || null,
                 fallback: { requestedConnectionId: requested.id, requestedModel: requested.model,
                             actualConnectionId: step.connection.id, actualModel: model,
                             attempts } };
      } catch (error) {
        lastError = error;
        const c = classifyError(error);
        if (!c.retry) throw error;
        if (c.scope === 'connection') {
          coolConnection(step.connection, c, error);
          attempts.push({ connectionId: step.connection.id, model, reason: c.reason, scope: c.scope });
          all5xx = false;
          break; // 直接跳到下一个源
        }
        coolModel(step.connection.id, model, c, error);
        attempts.push({ connectionId: step.connection.id, model, reason: c.reason, scope: c.scope });
        if (c.reason !== 'upstream') all5xx = false;
      }
    }

    if (all5xx && attemptedModels === step.models.length && attemptedModels > 0) {
      coolConnection(step.connection, { reason: 'upstream_all_5xx' }, lastError);
    }
  }

  const err = new Error(`全部模型不可用${lastError ? '：' + redact(lastError.message) : ''}`);
  err.code = attempts.length >= config.maxAttempts ? 'MODEL_FALLBACK_ATTEMPT_LIMIT'
           : remaining(started, config) <= RESERVE_MS ? 'MODEL_FALLBACK_BUDGET_EXHAUSTED'
           : 'MODEL_POOL_EXHAUSTED';
  err.attempts = attempts;
  throw err;
}
```

关键不变量：

1. 同一个 `(connectionId, model)` 在一次请求内最多尝试一次。
2. 连接级冷却一旦写入，立即 `break` 当前源，不再尝试该源剩余模型。
3. 模型级冷却只影响该模型；同源备模继续。
4. 跨源成功才改 `active_id`；同源备模成功**不**改连接的 `model` 字段（主模型仍是主模型）。
5. 所有失败都写 `usage_events`（每次尝试一行），最终抛出聚合错误。

### 4.5 预算与上限

- `maxAttempts`（默认 6）：所有源、所有模型合计；达到即停。
- `maxAttemptsPerSource`（默认 3）：单源最多 `primary + 2` 个模型；防止一个源配置 5 个 fallback 把预算吃光。
- `requestBudgetMs`（默认 60000）：从 `route()` 开始计时；`RESERVE_MS=3000` 留给响应组装/落库。
- `attemptTimeoutMs`（默认 45000）：每次实际超时 = `min(attemptTimeoutMs, remaining - RESERVE_MS)`；小于 5s 直接不再发起新尝试。
- 错误码：`MODEL_FALLBACK_ATTEMPT_LIMIT`、`MODEL_FALLBACK_BUDGET_EXHAUSTED`、`MODEL_POOL_EXHAUSTED`，写入 `usage_events.error_code` 与最终错误消息。

推荐默认链路示例（2222 主 + 1 备，agnes 主 + 1 备）：

```
2222/deepseek-v4.1-flash (429, model cooldown 60s)
2222/deepseek-v4.1-flash-sg (200)  ← 同源降级成功，active 仍是 2222
```

全挂时：

```
2222/deepseek-v4.1-flash (429)
2222/deepseek-v4.1-flash-sg (503)
agnes/agnes-3.0-flash (connect error → 连接级熔断)
agnes/agnes-3.0-flash-sg (跳过，连接已熔断)
→ 抛出 MODEL_POOL_EXHAUSTED，attempts 里带完整链
```

### 4.6 不可达源快速熔断（119 → agnes 场景）

目标：不要让每次请求都在一个 TCP 都连不上的源上等满 45s。

三层信号，按成本从低到高：

1. **错误码直判**（零额外成本）：`fetch` 失败时读 `error.cause.code`；命中连接级错误码立即写连接级冷却并 `break`，本次请求不再碰该源。
2. **近期失败源的 TCP 探活**（仅对“有过连接级失败”的源）：在执行计划前，对 `connect_fail_count > 0` 且不在冷却中的源做一次 `net.connect`/`tls.connect`，超时 `connectProbeTimeoutMs`（3s）。失败 → 直接连接级冷却，跳过该源；成功 → 正常请求。结果缓存 30s，避免每个请求都探。
3. **半开恢复**：冷却到期后不后台轮询；下一次真实请求允许**一次**探测（沿用现有“按需 probe”模式）。成功则清空 `cooldown_until/last_error/connect_fail_count` 并写 `audit_log('model_pool_recovered')`；失败则 `connect_fail_count++`，冷却时长指数退避 `30→60→120→240→300` 封顶。

`connect_fail_count` 只在连接级成功后清零；模型级 429 不影响它。

### 4.7 与现有 `autoSwitch`/probe 的关系

- `autoSwitch` 仍是跨源总闸；关闭时 `sameSourceFallback/crossSourceFallback` 都不生效（保持“完全手动”语义）。
- 现有 probe 逻辑保留：冷却到期、`lastErrorAt` 非空的连接在一次请求中优先探测。新增“模型级 probe”：某模型冷却到期后，下一次请求若轮到该源，先试该模型；成功即清模型冷却。
- `stickyFailover=true` 时跨源成功写 `active_id`（与今天一致）；`false` 时只在本次请求内使用备源，下次仍从请求源开始（适合“主源只是短暂 429”的场景）。

---

## 5. 可观测性

### 5.1 `usage_events`（每次尝试一行）

列保持不变：`connection_id`/`model` 记录**本次实际尝试**的连接与模型；`success`、`duration_ms`、`error_code` 照旧。

`metadata_json` 由 `model-pool.record()` 直接 INSERT（不受 `store.recordUsageEvent` 白名单限制），新增：

```jsonc
{
  // 既有
  "inputTokens": 0, "outputTokens": 0, "totalTokens": 0, "reasoningTokens": 0,
  "switched": true, "switchReason": "rate_or_quota", "singleTest": false,
  "error": "[REDACTED]...", "httpStatus": 429,

  // 新增
  "requestId": "uuid",
  "requestedConnectionId": "model-2222",
  "requestedModel": "deepseek-v4.1-flash",
  "actualConnectionId": "model-2222",
  "actualModel": "deepseek-v4.1-flash-sg",
  "attemptIndex": 1,
  "attemptTotal": 2,
  "tier": "same_source_fallback",
  "scope": "model",
  "cooldownUntil": "2026-12-08T12:00:00.000Z",
  "chain": "model-2222/deepseek-v4.1-flash:rate_or_quota -> model-2222/deepseek-v4.1-flash-sg:ok"
}
```

同一请求的多行通过 `requestId` 关联；`/api/usage/recent` 已返回 `metadata`（`store.getRecentUsageEvents` L3696 起），无需改接口即可看到链路。

注意：`store.recordUsageEvent()` 的 allowlist 会丢弃未知键。single 测试路径（`!options.poolConnection`）走的是它，因此：

- 方案 A（推荐）：把 `requestedConnectionId/requestedModel/tier/scope/attemptIndex/switchReason/httpStatus/requestId` 加入 allowlist；
- 方案 B：single 测试也改走 `model-pool.record()`。

阶段 2 选 A，改动最小且不改变现有调用方。

### 5.2 日志

- 每次降级/熔断写一条结构化 `console.warn`，字段固定：`requestId, from, to, tier, reason, scope, elapsedMs, cooldownUntil`。
- 绝不打印 `apiKey`、`Authorization`、带凭据的 URL；错误文本继续走 `redact()`（`model-pool.js` L24–31）。
- `audit_log` 新增动作：`model_pool_model_cooldown`、`model_pool_connection_cooldown`、`model_pool_fallback_success`、`model_pool_budget_exhausted`、`model_pool_cooldown_clear`。

### 5.3 `/api/model-config` 响应扩展

```jsonc
{
  "activeConnectionId": "model-2222",
  "connections": [{
    "id": "model-2222",
    "model": "deepseek-v4.1-flash",
    "fallbackModels": ["deepseek-v4.1-flash-sg"],
    "enabledForFallback": true,
    "status": "partial",
    "cooldownUntil": null,
    "cooldownReason": null,
    "modelCooldowns": [
      { "model": "deepseek-v4.1-flash", "status": "cooldown",
        "cooldownUntil": "...", "reason": "rate_or_quota", "lastError": "..." }
    ]
  }],
  "lastSwitch": { "from": "...", "to": "...", "reason": "...", "chain": ["..."] }
}
```

`settings()` 增加一次 `SELECT * FROM chat_model_cooldown WHERE cooldown_until > ?`，按 `connection_id` 分组，避免每连接一次查询（现有 `usage()` 已是每连接一次，暂不改）。

---

## 6. 前端配置方案

### 6.1 入口位置

全部放在 `public/model-pool-ui.js`（L1290 加载，晚于内联脚本，事件最终生效）：

1. 在 `#modelPriority` 之后插入：

```html
<label class="field">同源降级模型（每行一个，按顺序尝试）
  <textarea id="modelFallbackModels" rows="3"
    placeholder="deepseek-v4.1-flash-sg&#10;deepseek-v4.1-flash-lite"></textarea>
  <small class="muted">最多 5 个；主模型失败（429/5xx/超时/空响应）后依次尝试。</small>
</label>
<label class="switch"><span>允许作为跨源兜底目标</span>
  <input type="checkbox" id="modelEnabledForFallback"></label>
```

2. 在全局区（`#modelAutoSwitch` 附近）插入：

```html
<label class="switch"><span>跨源自动兜底</span><input type="checkbox" id="modelCrossSourceFallback"></label>
<label class="field">单次请求最大尝试次数<input type="number" id="modelMaxAttempts" min="1" max="12"></label>
<label class="field">单次请求总预算（毫秒）<input type="number" id="modelRequestBudgetMs" min="5000" max="300000"></label>
<label class="field">连接级冷却（秒）<input type="number" id="modelConnectionCooldownSeconds" min="1" max="86400"></label>
```

3. 卡片增加一行：`主：X · 降级：Y,Z`；状态标签增加 `partial: '部分模型冷却'`；若 `modelCooldowns` 非空，显示每个冷却模型的剩余时间。

### 6.2 `fill()` / `collect()` 改动

```js
function fill() {
  const c = modelConnections.find(c => c.id === editingId);
  // 既有
  $('modelPriority').value = c?.priority ?? modelConnections.indexOf(c);
  $('modelDailyLimit').value = c?.dailyLimit ?? '';
  $('modelLimitUnit').value = c?.limitUnit || 'calls';
  // 新增
  $('modelFallbackModels').value = (c?.fallbackModels || []).join('\n');
  $('modelEnabledForFallback').checked = c?.enabledForFallback !== false;
}

function collect() {
  collectModelEditor();
  const c = currentModelConnection();
  if (c) {
    c.priority = Number($('modelPriority').value);
    c.dailyLimit = $('modelDailyLimit').value || null;
    c.limitUnit = $('modelLimitUnit').value;
    c.fallbackModels = [...new Set($('modelFallbackModels').value
      .split(/\r?\n|,/).map(s => s.trim()).filter(Boolean))]
      .filter(m => m !== c.model).slice(0, 5);
    c.enabledForFallback = $('modelEnabledForFallback').checked;
  }
  // 全局
  config.crossSourceFallback = $('modelCrossSourceFallback').checked;
  config.maxAttempts = Number($('modelMaxAttempts').value);
  config.requestBudgetMs = Number($('modelRequestBudgetMs').value);
  config.connectionCooldownSeconds = Number($('modelConnectionCooldownSeconds').value);
  // ...既有 autoSwitch/cooldownSeconds/softThreshold
}
```

服务端 `normalize()` 必须做同样的清洗与校验（UI 只是第一道）：

```js
const fallbackModels = Array.isArray(c.fallbackModels)
  ? [...new Set(c.fallbackModels.map(v => String(v).trim()).filter(Boolean))]
      .filter(m => m !== model).slice(0, 5)
  : [];
if (fallbackModels.some(m => m.length > 160)) throw new Error('降级模型名称过长');
```

### 6.3 保存链路

- `#saveModelConfig` 最终由 `model-pool-ui.js` 绑定 → `collect()` → `persist()` → `POST /api/model-config`（全量 `connections` + 全局字段）。
- `public/index.html` 的 `persistVisibleModelConnection()` 用 `existing.connections.map(c => ({...c}))`，会保留新字段；它只提交 `{activeConnectionId, connections}`，`save()` 对未提交的全局字段沿用 `before`，不会清空。
- `#testModelConnection` 仍走 `single:true` 的主模型测试；建议阶段 3 增加“测试降级链”按钮：`POST /api/model-config/test-chain`，按 `[primary,...fallbacks]` 逐个 `single` 调用，**不写冷却、不切 active**，返回每模型结果与耗时。阶段 1 只设计，不实现。

---

## 7. 测试方案（本地 mock 上游，零真实供应商调用）

### 7.1 自动化用例清单

统一使用 `http.createServer` 模拟 `/v1/chat/completions`，按请求 body 的 `model` 决定响应；断言 `seen` 序列、`chat_model_cooldown` 行、`chat_model_pool.cooldown_until`、`usage_events`。

| # | 场景 | mock 行为 | 期望 |
| --- | --- | --- | --- |
| 1 | 同源 429 → 备模成功 | `deepseek-v4.1-flash` 429，`...-sg` 200 | `seen=['flash','flash-sg']`；`active_id` 不变；`chat_model_cooldown` 有 `2222::flash`；`usage_events` 两行，第二行 `tier=same_source_fallback`、`success=1` |
| 2 | 同源全挂 → 跨源成功 | 2222 两个模型 429/503，agnes 主模型 200 | 3 次尝试；`active_id` 变 agnes（`stickyFailover=true`）；`switched=true`；`tier=cross_source` |
| 3 | 跨源不可达快速熔断 | agnes 指向 `127.0.0.1:1`（ECONNREFUSED） | 只发 1 次 agnes 请求（或 0 次，若探活先失败）；`cooldown_until` 写入；`connect_fail_count=1`；总耗时 < 预算 |
| 4 | 连接级冷却跳过整源 | 接 #3 后立刻再请求 | `seen` 不含 agnes；无新 socket；`attempts` 中 `reason=connection_cooldown` |
| 5 | 401 连接级 | agnes 返回 401 | 不尝试 agnes 的 fallbackModels；连接级冷却 300s |
| 6 | 空响应同源降级 | 主模型返回空 content，备模 200 | 主模型 `error_code=empty_content`；备模成功；主模型 `chat_model_cooldown` 写入 |
| 7 | 预算耗尽 | 3 个源都 200ms 超时，`requestBudgetMs=150` | 尝试次数 ≤2；错误码 `MODEL_FALLBACK_BUDGET_EXHAUSTED`；总耗时 ≤ 预算 + 容差 |
| 8 | 次数上限 | 4 个源，`maxAttempts=2` | 只尝试 2 次；错误码 `MODEL_FALLBACK_ATTEMPT_LIMIT` |
| 9 | 配置清洗 | `fallbackModels=['x','x','',primary,'y']` | 保存后 `['x','y']`；主模型不重复 |
| 10 | 旧配置兼容 | 无 `fallbackModels` 的旧 `model_settings` | 迁移后 `[]`；429 时连接状态仍 `cooldown`（镜像规则） |
| 11 | 持久化往返 | `save()` → `settings()` → 再 `save()` | `fallbackModels/enabledForFallback/全局预算字段` 不丢 |
| 12 | 单模型测试隔离 | `/api/model-config/test` 对冷却中的模型 | 不写冷却、不改 `active_id`、不触发跨源 |
| 13 | 并发配额 | 同连接 3 个并发请求 + `dailyLimit=2` | `inFlight` 计入；达到软阈值后跳过；不超发 |
| 14 | 跨源回切 | 2222 恢复后（清冷却） | probe 成功，`active_id` 回 2222，`audit_log('model_pool_recovered')` |

### 7.2 现有测试的兼容改动

| 测试 | 影响 | 处理 |
| --- | --- | --- |
| `tests/regression/model-pool.test.js` | 断言 429 后连接 `status='cooldown'`；手动 `UPDATE chat_model_pool SET cooldown_until` 模拟到期 | 单模型连接走镜像规则，断言不变；`reset()` 增加 `DELETE FROM chat_model_cooldown` |
| `tests/regression/model-empty-content.js` | `reset()` 只清 `chat_model_pool` 冷却列；新增模型级冷却会残留 | `reset()` 增加清理 `chat_model_cooldown`；其余断言不变 |
| `tests/regression/test-channel-failover-local.js` | 断言 400 "No available channel" 后连接 `status='cooldown'` | 单模型连接镜像规则下仍为 `cooldown`；断言不变 |
| `tests/regression/model-config-test-button.js` | 依赖 `single:true` 不冷却 | 保持 `single` 分支不变 |

新增测试文件建议：`tests/regression/model-fallback.test.js`（用例 1–14），全部使用临时目录 + mock HTTP，禁止真实 API Key。

### 7.3 浏览器/手工验收

1. 打开“配置模型接口”，确认新增字段渲染、滚动正常、保存后重开值不丢。
2. 卡片显示“主/降级/部分冷却”，冷却模型显示剩余时间。
3. 用 mock 上游（本地 `http://127.0.0.1:PORT/v1`）配置 2222/agnes 两个连接，触发 429 → 观察 `usage-panel` 最近事件里的 `tier/chain`。
4. 断网/关端口模拟 agnes 不可达，确认第二次请求不再等待该源。

---

## 8. 迁移、发布与回滚

### 8.1 代码影响面

| 文件 | 改动 |
| --- | --- |
| `model-pool.js` | `DEFAULTS`、`normalize`、`settings`、`save`、`route`、`attempt`、`classifyError`、新增冷却表读写与计划构建 |
| `server.js` | `callConfiguredModel` 传入本次模型；`callSingleConfiguredModel` 支持 `attemptModel`；`publicModelConnection` 可选透出 `fallbackModels`；`/api/model-config` 响应；`classifyModelError` 对齐新错误码 |
| `store.js` | `usage_events` 迁移（仅新增表/列）；`recordUsageEvent` metadata allowlist 扩展 |
| `public/model-pool-ui.js` | 新增字段、卡片状态、全局配置；保留既有未提交改动 |
| `public/index.html` | 仅当需要新增“测试降级链”按钮时改动；阶段 2 可不动 |
| `tests/regression/*` | 新增 `model-fallback.test.js`；三个既有测试的 `reset()` 清理新表 |

### 8.2 发布顺序（阶段 2 之后）

1. 本地：迁移 + 单测 + mock 回归，使用临时 `AI_VAULT_DB`。
2. 本地真实库副本：先 `db.backup()`，再启动验证迁移幂等。
3. 119：`git pull` + 重启服务（**需用户明确批准**；阶段 1 不执行）。
4. 175：不触碰（按 AGENTS.md，旧实例未经指示不连接）。

### 8.3 回滚

- 新表/新列均为 additive，旧代码可忽略；回滚代码后冷却表残留不影响运行。
- 旧代码的 `normalize()` 会丢弃 `fallbackModels`：**回滚后若再保存配置，降级字段会丢失**。回滚前应导出 `/api/model-config` 备份。
- `options_json` 新键对旧代码无影响（旧代码只读已知键）。

---

## 9. 风险与对策

| 风险 | 说明 | 对策 |
| --- | --- | --- |
| 链路变长 | 每源 3 个模型 × N 源，最坏 45s×多次 | `maxAttempts` + `requestBudgetMs` + `attemptTimeoutMs` 三层截断 |
| 5xx 误判 | 单模型 5xx 被当成源故障，误熔断整源 | 默认模型级；仅“本次全模型 5xx”或“连续 3 次 5xx”升级连接级 |
| 冷却抖动 | 429 短冷却导致频繁探测 | 指数退避 + 半开单次探测；模型级冷却不连坐 |
| 跨源粘住 | 备源成功后一直用备源 | `stickyFailover` 可关；保留 probe 回切；`lastSwitch` 可观测 |
| 配额口径 | 同源备模共享连接配额 | 文档明确；模型级统计从 `usage_events.model` 聚合 |
| 多进程 | `inFlight` 仅进程内，冷却在 SQLite 共享 | 现有局限；冷却以 DB 为准，配额仍是软阈值 |
| 密钥泄露 | 错误文本/日志可能带 key | 继续 `redact()`；`normalize` 拒绝带凭据 URL；测试用假 key |
| UI 覆盖 | `index.html` 内联与 `model-pool-ui.js` 双层绑定 | 新字段只加在 `model-pool-ui.js`；不改 L1290 之前的加载顺序 |

---

## 10. 需要拍板的关键问题（4 个）

1. **默认开关**
   - 推荐：`autoSwitch=false` 时全部关闭（完全手动）；`autoSwitch=true` 时 `sameSourceFallback=true`、`crossSourceFallback=true`。
   - 备选：跨源默认关闭，只开同源降级，避免“悄悄换供应商”。

2. **单次请求预算**
   - 推荐：`maxAttempts=6`、`maxAttemptsPerSource=3`、`requestBudgetMs=60000`、`attemptTimeoutMs=45000`、`RESERVE_MS=3000`。
   - 备选：更激进（4 次 / 40s），适合交互式问答；后台长任务可单独放宽。

3. **冷却时长**
   - 推荐：模型级 429=60s、5xx/超时/空响应=120s；连接级 401/403/余额=300s；连接故障 30s 起指数退避到 300s。
   - 备选：统一 60s（简单，但不可达源恢复慢）。

4. **跨源成功后的粘性**
   - 推荐：`stickyFailover=true`（沿用现有“切换即持久化”），保留 probe 回切。
   - 备选：`false`（每次请求都从请求源开始，适合主源只是短暂 429）。

附带确认项（不单独占问题名额）：`fallbackModels` 是否允许填写“另一个源的模型名”？推荐**不允许**——同源列表只在本连接 `baseUrl` 下调用；跨源由连接优先级完成。

---

## 11. 阶段 1 零改动确认

- 业务代码：`model-pool.js`、`server.js`、`store.js`、`public/index.html` 均未修改。
- `public/model-pool-ui.js`：保持工作区既有未提交改动（38+/7-），本阶段未触碰。
- 119 节点 / `https://avv.6543666.xyz`：未连接、未写入、未重启、未部署。
- 175 节点：未连接。
- 数据库：未打开/写入任何本地或线上 `vault.db`；未创建/修改 token、`usage_events`、`audit_log`。
- 本文是阶段 1 唯一新增文件。
