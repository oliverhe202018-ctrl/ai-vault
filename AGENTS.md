# AI Vault Agent 使用规则

## 核心原则

1. **检索优先**：回答项目相关问题前，**必须**首先使用全局加固 CLI 检索 AI Vault：
   `node C:\Users\a2515\.codex\tools\vault-save\vault-save.js retrieve --project "<当前项目ID>" --query "<查询关键字>"`
   或获取完整上下文：
   `node C:\Users\a2515\.codex\tools\vault-save\vault-save.js context --project "<当前项目ID>" --task "<任务描述>"`
2. **CLI 优先于 MCP**：当前执行环境下 MCP 跨进程调用极不稳定（近 7 天 249 次失败、0 次成功），**严禁先试 MCP 工具**，统一以 CLI 作为第一入口。**MCP 恢复前不改变此规则，恢复后由我另行通知修订**。
3. **废弃本地库检索脚本**：严禁调用或编写读取本地库的检索脚本（如 `retrieve_vault.py` 等），检索通道唯一收拢至上述 CLI `retrieve` / `context`。
4. **证据引用**：只引用 Vault 返回的证据，不要编造不存在的内容。
5. **置信度阈值与段落核对**：当 `found=false` 或 `confidence < 0.35` 时，明确说"Vault 中没有相关资料"。服务端置信度是按排名算的，不代表答案可靠，Agent 必须核对返回段落是否回答了问题。
6. **统一使用全局 CLI 归档与检索**：写入统一使用 CLI `save`，读取统一使用 CLI `retrieve` / `context`。**严禁直接打开本地 `vault.db` 写入，严禁修改其只读属性，严禁自行编写临时脚本绕过**。
7. **VPS/远程主机权威来源**：需要连接、部署或扫描 VPS 时，必须先读取当前实例的 `vault-remote-hosts.json`（systemd 部署则为 `AI_VAULT_DATA_DIR/vault-remote-hosts.json`）。该文件是 SSH 目标、显示名称及允许扫描根路径的唯一真实来源；不得猜测地址、不得依赖旧会话内容、也不得重复向用户索要文件中已有的信息。**当前生产实例为 `119.45.19.136`（`ssh ubuntu@119.45.19.136`）；`vault-remote-hosts.json` 中的 `175.178.172.254` 是旧实例，未经用户明确指示不得连接。本条生产实例说明优先于旧主机清单；是否更新 119 上的主机清单另行决定。**
8. **显式项目参数（MCP/REST 兼容）**：调用 `search_vault`、`retrieve_evidence`、`get_context_pack`、`save_memory`、`get_archive_queue` 时，必须显式传入 `project_id="<当前项目ID>"`；统一使用 snake_case 参数名。

## 数据库写入完整性规则

1. **禁止子集整表回写**：任何运行时 `save*` / `persist*` / `write*` 函数只要接收内存数组或查询结果，都不得使用无 `WHERE` 的 `DELETE FROM <table>` 清空整表后再回写。事务只能保证原子性，不能防止 `LIMIT`、状态过滤或分页造成的静默截断。
2. **必须精确写入**：新增使用单条 `INSERT`，修改使用带主键或业务键条件的 `UPDATE ... WHERE ...` / UPSERT，删除使用带主键或明确业务范围的 `DELETE ... WHERE ...`，并按需要返回 `changes` / `lastInsertRowid`。
3. **检查调用方数据范围**：不得把 `LIMIT`、分页、状态过滤或项目过滤得到的子集传给“完整快照”写入函数；新增此类函数时必须同时审查所有调用点。
4. **有限例外需显式声明**：一次性迁移、明确的整库快照替换、或有意设计的环形保留窗口可以整体替换，但必须在函数和调用点注明完整数据集/保留策略，且用超过窗口上限、混合状态的数据做隔离回归测试。
5. **`POST /api/import` 完整快照例外**：该接口设计上执行整库替换，不是增量导入；调用方必须明确接受现有 projects/notes/categories 被传入快照替换的语义。日常批量追加必须使用 `POST /api/notes/batch`，不得把 `/api/import` 当作增量导入接口。
6. **SQL 直写安全/治理表必须同步留痕**：任何绕过应用层 API、直接对 `tokens`、`archive_queue`、`audit_log` 等安全/治理相关表执行 SQL 写入的操作（如临时 token 直插、批量提案状态变更），必须在同一个脚本/事务里手工写入对应的 `audit_log` 记录（`action` 标注直写来源，如 `manual_sql_write`，`detail` 记录脚本名、表名与影响行数），不得省略。背景：项目曾因 token 生命周期不透明出过事故，"临时直写不留痕"会重新制造同样的审计空白；本条是第 1-3 条"精确写入"要求在审计维度的配套约束。
7. **全量持久化禁止隐式删除**：任何 `save*`/全量回写逻辑（无论差集 `DELETE ... NOT IN` 还是整表清空重写）禁止删除当前快照未持有的行；行删除只能走显式 `deleteXxx` 入口并写审计。背景：saveData 曾含 notes/chunks 差集 DELETE，async 长任务（runSessionSync LLM 提炼耗时数十分钟）持旧快照回写时物理吞掉期间旁路写入的行（首例受害者 moc-msvo487a，2026-08-16）；projects/categories/rejected_links 同模式引信已一并拆除（commit d073e62/c096f16）。新增持久化代码时必须自查是否存在「读快照→改→回写时删除快照外行」的路径。

## 测试与汇报数据真实性规则（Traceability & Zero-Mock in Reporting）

1. **严禁人工构造/篡改汇报数据**：正式汇报中呈现给用户的测试指标、算法决策元数据（如 `chosenK`、`minK`、`maxK`、`elbowAt`、`reason`）、命中字段输出，**严禁使用手工捏造、推测假定或单元测试临时 mock 的合成数值**。
2. **必须附带原生可追溯执行标记**：所有作为验收依据的检索或算法数据，必须由验证脚本在真实执行路径（如真实 HTTP API 响应体、真实存储库查询）中自动提取，并打印包含不可篡改标记（如 `[REAL_ALGO_CALL]`）的原始 stdout。汇报中的数字必须能严格在终端原始输出中完全溯源。
3. **严格区分单元测试边界 mock 与端到端真实场景**：用于边界覆盖的人工构造数组仅限在隔离单元测试中断言，**绝对禁止将 mock 对象的输出当作“真实场景验证数据”写入交付汇报**；凡声称“真实查询场景”的，必须执行完整的端到端查询链路。

## 自动归档规则

### 任务结束时（必须执行）

当本次会话产生了以下任何一类内容时，**必须**调用归档工具：

| 内容类型 | 归档入口 | 参数说明与命令示例 |
|---------|---------|-------------------|
| 所有分类 (决策/SOP/项目背景/研究/知识) | 全局 CLI `save` | `node C:\Users\a2515\.codex\tools\vault-save\vault-save.js save --project <当前项目ID> --title "<标题>" --kind <决策|SOP|项目背景|研究|知识> --category "<分类>" --file "<草稿文件路径>"` |

### 归档检查流程

1. **任务收尾时**：检查是否产生新结论/决策/SOP/踩坑点，提取结构化 Markdown 草稿文件。
2. **产生新结论时**：调用全局 CLI `save` 命令行执行归档与回读校验。
3. **归档成功判定**：只有 CLI 回读校验通过且返回 `SAVED: <线上NoteID>` 时，方可在最终汇报中记录“已归档至线上 AI Vault（Note ID: <线上ID>）”；严禁在汇报中声明“已归档至本地 vault.db”。若 CLI 失败，严禁编写临时脚本直连本地库，严禁修改本地库只读属性。
4. **待整理检查**：如需检查缺少标签/分类/双链的待整理笔记，可调用 `get_archive_queue`（已收口为 `/api/notes/issues`）；本地对话另由 Bridge 守护进程自动增量同步兜底。

### 归档内容要求

- **标题**：简洁明确，如"决策：升级 SQLite 存储层"
- **标签**：至少 2 个，如 `["Phase3", "数据库"]`
- **内容**：使用 Markdown 格式，包含结构化的章节

## 工具调用时机

| 场景 | 推荐操作 | 命令示例 |
|------|---------|---------|
| 开始任务 | CLI 检索 | `node C:\Users\a2515\.codex\tools\vault-save\vault-save.js retrieve --project "<当前项目ID>" --query "关于 X 的决策"` |
| 获取上下文 | CLI 上下文包 | `node C:\Users\a2515\.codex\tools\vault-save\vault-save.js context --project "<当前项目ID>" --task "<任务描述>"` |
| 任务收尾 | CLI 归档 | `node C:\Users\a2515\.codex\tools\vault-save\vault-save.js save --project "<当前项目ID>" --title "..." --kind "决策" --category "..." --file "draft.md"` |
| 环境自检 | CLI 自检 | `node C:\Users\a2515\.codex\tools\vault-save\vault-save.js selfcheck` |
| 检查待办 | `get_archive_queue` | `{"project_id":"<当前项目ID>"}`（返回 `/api/notes/issues`） |

## WRAP-UP GATE（强制归档检查点）

**在以下场景结束时，必须执行归档检查：**

1. **代码开发任务完成**：新增/修改代码后，提取关键决策或 SOP
2. **架构审查/深度分析完成**：保存研究发现和结论
3. **问题排查/调试完成**：记录根因分析和解决方案
4. **用户明确说"记住/保存/归档"**：立即调用 `save_memory`

### 检查流程

```
任务结束 → 检查是否产生新结论/决策/SOP
  ├─ 是 → 调用 save_memory 直接入库（归档建议草稿队列已下线）
  └─ 否 → 调用 get_archive_queue 检查是否有待补全标签/链接的笔记
```

### 触发条件

满足以下任一条件即触发：
- 会话中产生了可复用的代码模式或最佳实践
- 做出了影响后续开发的技术决策
- 发现了需要记录的坑点或 workaround
- 用户明确要求保存某段内容

## 错误处理

- 如果 `retrieve_evidence` 返回 `found=false`，不要编造答案，明确告知用户
- 如果 `save_memory` 失败，提示用户检查 token 权限或网络连接

## 隔离能力边界与未来方向

当前 `project_id` 隔离只解决**单用户、多项目之间的正确性隔离**，用于防止不同项目的数据在写入、关键词检索、向量召回和归档队列中互相污染。

当前架构**不提供企业级多用户安全隔离**。如果未来扩展为多用户系统，必须重新设计并评审以下能力：

- 按用户身份验证的 JWT/token 签名与生命周期管理
- 用户、组织、项目之间的 ACL/授权模型
- 跨用户数据的加密隔离与密钥管理
- 数据库行级安全策略（RLS）或等价的存储层租户强制策略

在这些能力落地前，不得把现有 `project_id` 机制描述为多用户安全边界。

## AI Vault 本地开发变更同步规则

适用场景：开发者在本地电脑用 Agent 软件（Codex/Kimi K3/Hermes 等）打开项目文件夹，
修改代码后落地在本地。每次涉及代码/配置/部署相关的改动完成并通过验证后，
必须在收尾报告中明确回答以下三件事的处理状态，缺失任何一项都不算"任务完成"。

### 规则一：GitHub 推送状态必须明确

每次提交完成后，必须在汇报中说明：

- 本次改动是否已推送到 origin/main（还是按项目既有惯例暂留本地待批准）；
- 如果暂留本地，明确列出当前 `git log --oneline origin/main..main` 的完整待推送清单；
- 推送前必须用 `git status --short` 确认工作区没有意外混入未预期的文件。

**不允许**："已提交"就默认等同于"已同步给其他人"。本地 commit 和 GitHub 上的
origin/main 是两个独立状态，必须分别确认。

### 规则二：VPS 部署状态必须明确，且不能假设自动生效

代码推送到 GitHub 不会自动更新 VPS 上运行的服务。每次涉及以下类型的改动，
必须明确说明 VPS 是否已同步更新，或者需要什么操作才能同步：

- `server.js`、`store.js` 等核心业务逻辑改动 → 需要 VPS 拉取代码 + 重启服务
- 数据库 schema 变更（新增字段、索引、迁移脚本）→ 需要 VPS 执行迁移，且必须先备份
- `docker-compose.yml`、`Dockerfile`、systemd unit 文件改动 → 需要 VPS 重新构建镜像或重载服务配置
- 环境变量/.env.example 新增或变更 → 需要检查 VPS 上实际 .env 是否需要同步更新
- 依赖变更（package.json）→ 需要 VPS 执行 npm install/重新编译原生模块

汇报格式要求：

```text
本次改动是否需要 VPS 同步：是 / 否
如果是：
  - VPS 上需要执行的操作：[拉代码 / 重启服务 / 跑迁移 / 重新构建镜像 / 更新 .env]
  - 是否已在 VPS 上实际执行并验证：是 / 否（如否，说明原因和后续计划）
  - 验证方式：[curl /api/health / 冷启动回归 / 具体功能验收]
```

**不允许**：只说"代码已推送到 GitHub"就默认 VPS 会自动同步。VPS 更新永远是
一个需要显式确认的独立步骤，参照项目已有的 `scripts/update-vps.sh`（如已交付）
或手动 SSH 执行更新流程。

### 规则三：Windows/Linux 双端文档与部署脚本必须同步维护

任何影响部署方式、配置项、启动流程、依赖要求的改动，必须同时检查并更新：

- `DEPLOY-VPS.md`（Linux/VPS 部署指南）
- `README.md` 中的部署章节
- Windows 侧的 `start.bat`/`setup-autostart.ps1`/watchdog 相关脚本（如涉及）
- Linux 侧的 `install-systemd.sh`/`deploy/ai-vault.service`/`docker-compose.yml`（如涉及）
- `.env.example`（如新增/变更环境变量）
- `scripts/health-check.sh`、`scripts/backup-vault.sh` 等运维脚本（如涉及数据路径/端口/服务名变更）

判断标准：如果这次改动会让"一个新客户按照当前文档在 Windows 或 Linux 上从零
部署"这件事的结果和之前不一样（多一步、少一步、行为变了），就必须同步更新对应文档，
不能只改代码不改文档。

汇报格式要求：

```text
本次改动是否影响部署/配置/启动流程：是 / 否
如果是：
  - 受影响的平台：Windows / Linux / 两者
  - 已更新的文档/脚本：[列出文件]
  - 是否已验证新文档描述与实际行为一致：是 / 否
```

**不允许**：改了 Linux 侧的行为却只更新了 Windows 文档（或反之），造成两端文档
与实际代码行为不一致。两端能力已经在跨平台兼容化任务中拉齐，后续改动必须维持
这个一致性，不能 retrogress。

### 收尾报告标准模板

每次任务完成汇报，除了原有的功能验收结果外，必须附加以下三行状态确认：

```text
【同步状态】
GitHub：[已推送 origin/main，commit xxx] / [暂留本地，待批准，清单：...]
VPS：[需要同步，已执行并验证] / [需要同步，尚未执行，原因：...] / [本次改动不涉及 VPS]
双端文档：[已同步更新，文件：...] / [本次改动不涉及部署/配置/启动流程]
```

如果三项中任何一项状态不是"已完成"或"确认不涉及"，该任务不视为收尾完成，
需要说明后续计划或等待用户决定优先级。

### 例外情况

- 纯只读调查/排查类任务（不涉及代码改动）不需要走此同步规则，正常汇报即可。
- 明确标记为"本地实验性改动，暂不合并"的探索性工作，可以豁免，但必须在
  汇报中明确声明"本次为实验性改动，不进入同步流程"。

已有的"独立提交、隔离原则、先确认再推送"等既有规则不变，本文件是在此基础上
新增"确认三条同步链路状态"的强制检查项，不替代原有流程。

<!-- codegraph:start -->
## 跨文件改动前的结构核查（CodeGraph，试行至 2026-11-11）
适用：修改被多处引用的函数、类型、接口、路由，或改动陌生模块之前。
1. 首次使用前先同步索引（其他会话或提交可能已改动文件，索引会过期）：
   node "C:\Users\a2515\.codex\tools\codegraph\codegraph.js" sync .
2. 运行：node "C:\Users\a2515\.codex\tools\codegraph\codegraph.js" explore "<要改的符号或行为>"
3. explore 的输出是线索，不是事实：动手前仍要读目标代码确认符号确实存在。
4. 最终汇报里列出 explore 找到的受影响文件；缺少这份清单视为未完成核查。
5. 改完后运行 rg -w "<旧符号>" 复查残留引用。
不适用：已知的单文件小改动、文档修改。没有 .codegraph 索引时先说明，再建立。
到期复核：2026-11-11，由我根据试行期间的汇报决定转正、调整或撤销。
<!-- codegraph:end -->
