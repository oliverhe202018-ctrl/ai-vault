# 多模型配置与自动切换：2026-10-07

## 范围与隔离

本地开发、验证均使用临时数据库；真实 `vault.db` 未被本任务直接写入。未推送、未连接或写入 VPS。原始输出在 `artifacts/2026-10-07/task1/`，为避免带入运行数据库、密钥和历史资料，该目录不提交。归档内容先保存在本文，在线归档会写真实库，因此本次未调用在线保存。

检索已显式使用 `project_id="ai-vault"`；返回的会话证据与本次模型池设计无直接关系，Vault 中没有可用于本次设计的相关资料。

## 数据模型、迁移与兼容

`model-pool.js` 只负责 Chat Completions。`chat_model_pool` 的每行以 `id` 为主键，`config_json` 包含名称、Base URL、模型名、启用、优先级、每日上限与单位；冷却截止、最近错误及错误时间分别保存。`chat_model_router` 保存当前模型、自动切换开关、冷却秒数、软阈值与最近一次成功切换。

第一次调用模型配置或路由时，以 SQLite backup API 生成 `<AI_VAULT_DB>.backup-model-pool-<timestamp>`（包含 WAL），成功后才建表并从 `model_settings` 迁移。默认自动切换关闭，保持原当前模型。迁移可重复调用；历史空 URL 配置保留，实际调用时仍需有效 URL。任何备份失败会阻止迁移；模型 API 返回错误，不继续写。

密钥仍只写 `AI_VAULT_DATA_DIR/vault_secrets.json`。数据库、返回配置、旧导出都不带密钥，只返回 `hasApiKey`。配置更新使用主键 UPSERT；提交的子集不会删除其他行。删除必须传 `deletedConnectionIds`，只删指定模型配置并追加审计。不会调用 `saveData`、加载全部笔记或删除笔记。模型状态、恢复和切换均只追加 `audit_log`。

旧 `/api/model-config` 的 `connections` 与 `activeConnectionId` 字段及测试接口保持兼容；`model_settings` 是完整池的兼容镜像，旧 `/api/export` 仍包含 `modelSettings`。旧快照首次启动可迁移；已完成迁移的实例以后导入旧快照不会隐式替换已有模型池，需要通过配置接口明确更新。模型池的新增配置字段可由旧客户端忽略。安全触发器、空 ID 校验和有效期过滤没有放宽。

## 路由规则

手动设为当前模型后，当前模型先尝试，其余启用模型按数字优先级升序。只有打开自动切换才尝试后备模型。429、5xx、超时、网络错误、无可用模型渠道、余额不足以及 401/403 可切换；401/403 表示当前连接的凭据不可用，将其冷却以允许独立凭据的后备连接继续工作。普通请求 400/404/422 不切换；无渠道等明确供应侧错误即使以 4xx 返回，也按供应侧错误处理。

每个可重试失败进入配置的冷却期；冷却中的模型跳过。冷却到期后，每次正常请求至多优先探测一个曾失败的模型。探测使用这次请求本身，成功响应直接复用并恢复为当前模型；失败重新冷却再继续后备。没有后台轮询和无限重试。每轮最多尝试每个候选一次。

`/api/model-config/test` 永远仅测试指定模型，既不切换也不修改冷却状态。测试允许覆盖 URL、密钥和模型；常规路由清除这些覆盖，避免覆盖模型名污染所有后备候选。

按北京时间日边界从 `usage_events` 统计调用次数和上游真实返回的 token。没有新增用量表；为使每日计量不受产品遥测开关影响，模型调用仍强制追加到既有 `usage_events`。每次尝试记录真实连接、模型、成功、duration、token、switched、switchReason、singleTest、HTTP 状态和脱敏错误。达到软阈值后跳过（默认 90%），每次尝试重新读取用量，并计算当前进程进行中的调用数。

上限是软路由阈值：token 只能在上游响应后确认，不能保证一次请求或多个进程并发不会跨过硬额度。上游不返回 usage 时记录零个已报告 token，而不是估计或伪造；需要可靠额度控制时采用调用次数上限或供应商硬额度。

## 调用点核对

以下调用统一进入 `callConfiguredModel` → `modelPool.route` → `callSingleConfiguredModel`：

| 调用场景 | source / API | 行为 |
| --- | --- | --- |
| 会话同步提炼 | `session_sync_refine` | 正常路由 |
| 问答 | `/api/ask` | 正常路由 |
| 连接与模型测试 | `/api/model-config/test`、`/api/model-config/test-model` | 强制单模型 |
| 导入摘要 | `/api/model/analyze-import` | 正常路由 |
| 标签建议 | `/api/model/suggest-tags` | 正常路由 |
| 项目速览 | `/api/project-digest/generate` | 正常路由 |
| MOC | `/api/moc/generate` | 正常路由 |
| 自动归档评估 | 自动归档 hook 内模型调用 | 正常路由 |

嵌入使用 `embedder.js` 的固定模型及现有向量维度，完全独立于该路由。`model-config`、导入摘要与标签建议在读取笔记快照之前处理，只载入配置与提交文本。

## 验证与原始证据

单元和模拟 HTTP 边界：`node --test tests/regression/model-pool.test.js`；原始输出 `unit-output.txt`。覆盖分类、429/503/超时/200、优先级、冷却与自动恢复、日边界、手动选择、全部不可用、单模型测试、遥测关闭后的计量、显式删除、密钥脱敏与审计不可变。人工固定向量/数据不作为真实模型指标。

真实调用脚本：`node scripts/verify-model-pool.js <隔离基线副本.db>`。支持 `AI_VAULT_VERIFY_DIR` 复用隔离副本以及 `AI_VAULT_VERIFY_SKIP_SINGLE=1` 分开验证，防止免费上游短时间限流。脚本从真实 HTTP 返回和真实存储库取字段，日志有 `[REAL_MODEL_CALL]`、`[REAL_FAILOVER_CALL]`、`[REAL_USAGE_EVENTS]`、`[REAL_DB_HASH_BEFORE/AFTER]`。

`real-model-first-output.txt` 保存首次完整原始结果：真实测试 `status:200`、`reply:"ok"`、`durationMs:4157`；真实错误模型 503，后备实际 429。该轮只证明尝试故障转移，未证明成功。

`real-model-output.txt` 保存后续成功结果：`[REAL_FAILOVER_CALL]` 的 `status:200`；错误模型 `non-existent-model-xyz` 的原始错误为 `No available channel for model non-existent-model-xyz under group default (distributor) (request id: 20261007021503677437125X68H4KgZ)`，上游 `httpStatus:503`；后备实际模型 `agnes-2.0-flash`，真实 usage `inputTokens:380`、`outputTokens:352`、`totalTokens:732`、`switched:true`、`switchReason:"upstream"`。日志中字段未重命名或重新解释。

Edge 无头浏览器截取实际临时 API 状态：`model-normal.png`、`model-cooldown.png`、`model-switched.png`；截图无密钥。自适应与可解释性回归原始日志为 `adaptive-regression-output.txt` 和 `explainability-regression-output.txt`（最终默认独立空库，不使用 preload）；首次历史快照回归分别保存 `adaptive-historic-output.txt` / `explainability-historic-output.txt`。其中构造的算法单元数据只用于断言，不充当真实检索数据。

旧模型按钮回归最终使用 `create-model-test-snapshot.js` 从真实隔离基线只读提取 `model_settings` 到配置专用小副本（不载历史笔记），原始输出 `test-button-config-regression-output.txt`：`Case 1 response: { status: 200, success: true, durationMs: 10159, reply: 'ok' }`；`Case 2 response` 为原始 `No available channel for model non-existent-model-xyz under group default (distributor) (request id: 202610070239396350156sKmjedUB)`；Case 3 为 `Invalid token (request id: 20261007023939381305109csV5zqax)`；Case 4 为 `请先从上游选择或手动填写模型名称`；最终 `ALL 4 MODEL TEST BUTTON SCENARIOS VERIFIED SUCCESSFULLY!`。只扩大有界启动等待，不改变断言。此前空配置与大副本启动超时的失败均保留，未替换成假结果。

真实库前后 SHA256 的原始日志均为 `4ad203e1f4469d3b39b5d6d047001e504c85f3d037b2ce812f4291782f48d2b3`，`unchanged:true`。这证明本次脚本观察时的主库文件一致；脚本没有打开主库进行 SQL 写入。

一次额外副本迁移在 C 盘失败：原始 `sqlite-full-output.txt` 为 `SqliteError: database or disk is full`、`code:'SQLITE_FULL'`，后续改在 D 盘副本运行。该输出不是生产库索引根因。C 盘临时目录删除被自动审批拦截，未绕过；留待用户处理。运行目录可能包含临时密钥，整个 artifacts 目录不入 Git，不作为公开附件上传。

## 双平台部署操作与归档草稿

Windows 与 Linux 都沿用相同 `AI_VAULT_DB` / `AI_VAULT_DATA_DIR`。发布后首次读取模型配置会生成上述数据库备份，需要预留至少一份数据库空间并确保目录可写；随后在设置弹窗手动确认当前模型、自动切换、优先级和上限。没有依赖、环境变量或启动脚本新增要求。VPS 同步将需要拉取代码和重启服务，按用户指令本次不执行。

归档草稿（未写真实 Vault）：决策“Chat 模型池采用独立精确 UPSERT 与 usage_events 计量，嵌入路由保持独立”；SOP“新迁移先 SQLite backup，失败中止；模型提供方验证与免费限流窗口隔开，保存真实失败及成功输出”；坑点“临时副本加迁移备份需两份空间，磁盘不足不是向量算法失败证据”。至少标签：`多模型`、`故障转移`、`数据库迁移`。归档队列只读检查由主任务执行。

## 同步状态

GitHub：仅本地按功能提交，未推送；完整待批准提交清单由主任务输出。

VPS：需要同步（新增模型池模块、接口与幂等迁移），未执行，用户明确禁止部署与 VPS 写操作。

双端文档：本文说明 Windows/Linux 相同迁移行为；README 与 DEPLOY-VPS 将同步引用本文。无新增依赖、配置环境变量或启动脚本要求。
