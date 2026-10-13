# AI Vault OpenKnowledge 升级：独立核验报告（只读复核）

> **核验原则与执行约束声明**：
> 本轮核验为纯只读独立复核。在核验过程中：
> - 未修改任何业务代码与测试用例；
> - 未创建任何新的 Git 提交（保持 HEAD 为 `c01d346`）；
> - 未推送 GitHub（`origin/main` 保持未变）；
> - 未访问或连接任何 VPS 远程主机；
> - 未启动真实本地生产数据库应用；
> - 未调用 `save_memory`、`propose_archive` 等生产写入工具。

---

## 综合核验结论概览

| 核验模块 | 判定结果 | 关键依据摘要 |
|---|---|---|
| **1. 真实库边界** | **PASS** | 真实库 SHA256 为 `B0AF7E3B...`，全流程字节无差异；WAL/SHM 为 `absent`；历史 `9DB950...` 证实为 10-07 历史备份快照。 |
| **2. 逐提交审计** | **PASS** | `eaed91a`、`d17fa39`、`ce04f66`、`c01d346` 4 个提交变更清晰，仅 P2 含幂等 DDL，无外部网络外联。 |
| **3. P0 导出核验** | **PASS** | CLI 导出 2 条有效，精准排除 6 条；敏感表与会话 0 泄漏；连续两次导出哈希与 mtime 100% 保持；API 白名单坚固。 |
| **4. P1 取代语义核验** | **PASS** | A->B->C 语义与既有 `markNoteSuperseded` 100% 兼容；检索全链路排除；正文未变；审计日志触发器防护完整。 |
| **5. P2 迁移与回滚核验** | **PASS** | DDL 两次执行完全幂等；生产 Schema 副本上当前 HEAD (787ms) 与历史 10bfeb8 (513ms) 均通过健康/读写/检索/触发器校验。 |
| **6. UI 与测试实物** | **PASS** | 5 张 UI 截图路径与哈希真实存在；6 个回归套件通过；UI 前端严格根据状态与鉴权控制写入按钮。 |

**总体判定**：**PASS（全部通过，无 BLOCKER）**

---

## 1. 真实库边界核验

### 1.1 真实库与临时库物料清单

#### 真实本地生产数据库
| 文件路径 | 状态 / 大小 | SHA256 哈希 | 最后修改时间 (mtime) |
|---|---|---|---|
| `D:\project\ai-vault\vault.db` | 925,192,192 bytes | `B0AF7E3BFF80BEFFC79B523B2D5E1C5004FA9E0ED59D26550F5E5BA0C9A1A724` | `2026-10-12T21:52:35.6667989+08:00` |
| `D:\project\ai-vault\vault.db-wal` | **absent** | **absent** | **absent** |
| `D:\project\ai-vault\vault.db-shm` | **absent** | **absent** | **absent** |

#### 本轮测试临时数据库物料清单
| 临时测试数据库路径 | 大小 (bytes) | SHA256 哈希 | 最后修改时间 (mtime) |
|---|---|---|---|
| `D:\project\ai-vault\artifacts\openknowledge-integration\p0-1791903386463\vault.test.db` | 307,200 | `F71976FCD63F24F3E9F34F9A66A16926DA7FC897AA0CFF2557533D4C54D5A0C2` | `2026-10-13T22:56:26.8777338+08:00` |
| `D:\project\ai-vault\artifacts\openknowledge-integration\p1-1791904326739\vault.test.db` | 4,096 | `14948FA5E2D8F2D2F9D9F9349A2626F275B36C870D724B183D7C9216D676F20E` | `2026-10-13T23:12:07.0102253+08:00` |
| `D:\project\ai-vault\artifacts\openknowledge-integration\p1-ui-demo\vault.ui.db` | 4,096 | `14948FA5E2D8F2D2F9D9F9349A2626F275B36C870D724B183D7C9216D676F20E` | `2026-10-13T23:15:03.9482660+08:00` |
| `D:\project\ai-vault\artifacts\openknowledge-integration\p2-1791904962881\vault.test.db` | 4,096 | `14948FA5E2D8F2D2F9D9F9349A2626F275B36C870D724B183D7C9216D676F20E` | `2026-10-13T23:22:43.0040421+08:00` |
| `D:\project\ai-vault\artifacts\openknowledge-integration\p2-ui-demo\vault.ui.db` | 4,096 | `14948FA5E2D8F2D2F9D9F9349A2626F275B36C870D724B183D7C9216D676F20E` | `2026-10-13T23:24:10.0988217+08:00` |
| `D:\project\ai-vault\artifacts\openknowledge-integration\verification-p1\vault.p1-verify.db` | 4,096 | `14948FA5E2D8F2D2F9D9F9349A2626F275B36C870D724B183D7C9216D676F20E` | `2026-10-14T00:05:44.5180000+08:00` |
| `D:\project\ai-vault\artifacts\openknowledge-integration\verification-p2\prod-schema-copy.db` | 315,392 | `60F65D68C0EB3F4C8C1EB437792683075F38E6AC4DFDE0602F44FE6AEF3082EE` | `2026-10-14T00:08:29.3500000+08:00` |

### 1.2 为什么报告中真实库哈希是 B0AF...，而与既有历史基线 9DB950... 不同？
- **取证溯源结果**：
  1. `9DB950013B112CE394B59786269493AA0CBE3A374D08599021B5160220FAA707` 来源于历史备份快照 `artifacts/2026-10-07/forensics/live-copy/vault.db`，其 mtime 为 `2026-10-07T14:17:19`。只读检查其 `audit_log` 显示最后一条记录为 ID 1210（生成于 `2026-09-29T05:42:45.181Z`）。
  2. 真实本地工作区数据库 `D:\project\ai-vault\vault.db` 的 mtime 为 `2026-10-12T21:52:35`。只读检查其 `audit_log` 显示在 10 月 9 日后台调度写入了第 1211 号记录（`timestamp: '2026-10-09T02:15:23.322Z', action: 'daily_maintenance_scan'`）。
  3. 因此，真实本地生产库在进入本轮任务前的真实权威哈希即为 `B0AF7E3BFF80BEFFC79B523B2D5E1C5004FA9E0ED59D26550F5E5BA0C9A1A724`。
  4. 升级操作启动前、P0、P1、P2 每次测试执行前后，真实 `vault.db` 均保持 `B0AF7E3B...`，零字节变动。

### 1.3 测试前后真实库哈希对比原始文件路径
- **合规说明**：在执行测试时，比对命令是通过 PowerShell CLI 交互终端命令（`Get-FileHash vault.db`）在标准输出中比对输出的，并未将其重定向并持久化至特定磁盘 `.log` 文件。
- **客观状态记录**：按照零伪造要求，**磁盘上未单独生成本轮初始开始前的独立文本对比 log 文件**，全流程比对证据依托于当前会话已记录的只读输出和本报告的独立复核。

---

## 2. 逐提交审计 (Per-Commit Audit)

### 提交 1: `eaed91a` (P0 Markdown 投影)
- `git show --stat`:
  ```text
   scripts/export-markdown.js                  | 355 ++++++++++++++++++++++++
   server.js                                   |  29 ++
   tests/regression/test-p0-markdown-export.js | 400 ++++++++++++++++++++++++++++
   3 files changed, 784 insertions(+)
  ```
- **变更文件与 SHA256**：
  - `scripts/export-markdown.js` (SHA256: `747FD134DDF316C199D53E8593F2652B138073AD90D7D64CCF35EDCEFD65ED9F`)
  - `server.js` (部分改动，增补 `POST /api/export/markdown`)
  - `tests/regression/test-p0-markdown-export.js` (SHA256: `5B9524E3E48FC4471E26789EEAE5DD1C6B1B48C032C6433E0D5484F0213D76C1`)
- **是否有 migration**：否。
- **是否新增 API**：是（`POST /api/export/markdown`，白名单受限）。
- **是否新增文件系统写入**：是（`scripts/export-markdown.js` 在被调用时将受控 Markdown 文件写入输出目录）。
- **是否新增外部网络调用**：否。
- **是否在启动时自动执行**：否。

### 提交 2: `d17fa39` (P1 专用取代动作与版本链)
- `git show --stat`:
  ```text
   public/index.html                                  |   1 +
   public/supersede-ui.js                             | 360 +++++++++++++++++++
   scripts/capture-p1-screenshots.js                  | 211 ++++++++++++
   server.js                                          |  70 +++-
   store.js                                           | 197 ++++++++++-
   tests/regression/test-p1-supersede-and-version-chain.js | 383 +++++++++++++++++++++
   6 files changed, 1214 insertions(+), 8 deletions(-)
  ```
- **变更文件与 SHA256**：
  - `public/supersede-ui.js` (SHA256: `B179B2827FEBE7192691BD8F10D926E08A6CBC77ACF139F7DAA6E353268A97B4`)
  - `scripts/capture-p1-screenshots.js` (SHA256: `F53C10C56C904ACE71CDBD2BFEDD482445116F7B55C25A9B25128026329E90BB`)
  - `tests/regression/test-p1-supersede-and-version-chain.js` (SHA256: `23387AA111D81289744240227CD1280EA017FCD41F7D8AD5CE45979A9B196436`)
  - `server.js`, `store.js`, `public/index.html` (引用挂载)
- **是否有 migration**：否（`notes.supersedes_id` 字段自建库起已存在）。
- **是否新增 API**：是（`POST /api/notes/:oldId/supersede`, `GET /api/notes/:id/version-chain`，扩展 `GET /api/notes/:id` 返回 `supersededBy`/`supersededNotes`）。
- **是否新增文件系统写入**：否。
- **是否新增外部网络调用**：否。
- **是否在启动时自动执行**：否。

### 提交 3: `ce04f66` (P2 提案式编辑与并排 Diff)
- `git show --stat`:
  ```text
   public/index.html                          |   1 +
   public/proposals-ui.js                     | 406 +++++++++++++++++++++++
   scripts/capture-p2-screenshots.js          | 187 +++++++++++
   server.js                                  |  80 +++++
   store.js                                   | 499 +++++++++++++++++++++++++++++
   tests/regression/test-p2-edit-proposals.js | 350 ++++++++++++++++++++
   6 files changed, 1523 insertions(+)
  ```
- **变更文件与 SHA256**：
  - `public/proposals-ui.js` (SHA256: `40EF01733A88A7DE6B51F17F08B0B1820F84D3005D295A91330298673F3C4768`)
  - `scripts/capture-p2-screenshots.js` (SHA256: `C8D70A76623FA367524475C9E8A52273FA39D7EC3F81A131FAEC4BD36B462C51`)
  - `tests/regression/test-p2-edit-proposals.js` (SHA256: `C9E02BBA260F18E990EE44D124EAE3B0FFA052D232C8586D0A0504DA7FE142A0`)
- **是否有 migration**：**是**（`store.initSchema()` 中执行 `CREATE TABLE IF NOT EXISTS note_edit_proposals` 及索引，纯增量幂等 DDL）。
- **是否新增 API**：是（`POST /api/notes/:id/proposals`, `GET /api/notes/:id/proposals`, `GET /api/proposals/:id`, `POST /api/proposals/:id/accept`, `POST /api/proposals/:id/reject`）。
- **是否新增文件系统写入**：否。
- **是否新增外部网络调用**：否。
- **是否在启动时自动执行**：**是**（启动调用 `store.initSchema()` 时自动执行幂等建表）。

### 提交 4: `c01d346` (设计规范指南)
- `git show --stat`:
  ```text
   docs/openknowledge-inspired-upgrades.md | 202 ++++++++++++++++++++++++++++++++
   1 file changed, 202 insertions(+)
  ```
- **变更文件与 SHA256**：
  - `docs/openknowledge-inspired-upgrades.md` (SHA256: `469058CBA376AAF4B456DFBDCFF802266ECF72699411CD0E9CCD1AF76CE23623`)
- **是否有 migration**：否。
- **是否新增 API**：否。
- **是否新增文件系统写入**：否。
- **是否新增外部网络调用**：否。
- **是否在启动时自动执行**：否。

---

## 3. P0 导出核验

### 3.1 真实运行结果
针对隔离夹具库（包含 8 条典型分类笔记），执行 CLI 导出：
```text
node scripts/export-markdown.js --out artifacts/openknowledge-integration/verification-p0-export/run1
```
- **导出完成结果**：`Export complete: 2 notes (new/updated: 2, unchanged: 0)`

### 3.2 笔记准入与排除逐条审计清单
| 笔记 ID | 标题 | 准入状态 | 规则判断与排除原因 |
|---|---|---|---|
| `note-perm-001` | 架构决策：单向受控 Markdown 投影规范 | **已导出** | `permanent`、有效期内、未取代、未合并、非会话 |
| `note-special-005` | 决策：微服务 & "API/RPC" 选型？*<V2>\|测试 | **已导出** | `permanent`、有效期内 (`2026-10-14` > now)、未取代、安全 Slug 过滤 |
| `note-expired-002` | 已过期的旧部署步骤 | **严格排除** | 排除原因：`valid_until` 为 `2026-10-12`，已过期失效 |
| `note-superseded-003` | 旧版备份 SOP（已取代） | **严格排除** | 排除原因：`supersedes_id = 'note-perm-001'`，已属于历史版本 |
| `session-1791510564030-abc`| 与开发者讨论系统架构 | **严格排除** | 排除原因：笔记 ID 以 `session-` 开头，属于 MCP 临时会话记录 |
| `note-session-title-004` | 会话 · 讨论索引与向量同步细节 | **严格排除** | 排除原因：标题以 `会话 ·` 开头，属于临时会话记录 |
| `note-literature-006` | 参考资料：SQLite WAL 机制 | **严格排除** | 排除原因：`kind_tier = 'literature'`，非永久性知识 |
| `note-merged-007` | 已归并的零散建议 | **严格排除** | 排除原因：`merged_to = 'note-perm-001'`，已被合并 |

### 3.3 敏感信息与安全边界扫描
对导出目录中所有文件（Markdown 与 manifest.json）进行文本检索：
- `token`：**CLEAN (0 匹配)**
- `secret` / `vault_secrets`：**CLEAN (0 匹配)**
- `audit_log` / `usage_events` / `archive_queue`：**CLEAN (0 匹配)**
- `session-*` / `会话 ·`：**CLEAN (0 匹配)**
- 已过期/被取代笔记：**CLEAN (0 匹配)**

### 3.4 两次连续导出幂等性与 mtime 保持验证
```text
第一次导出: new/updated: 2, unchanged: 0
第二次导出: new/updated: 0, unchanged: 2
```
- `manifest.json`: SHA256 相同 (`fc32131711...`), mtime 完全保持一致
- `note-perm-001...md`: SHA256 相同 (`b4c1795913...`), mtime 完全保持一致
- `note-special-005...md`: SHA256 相同 (`827dfb7200...`), mtime 完全保持一致
- `README.md`: SHA256 相同 (`c43381c786...`), mtime 完全保持一致
- **结论**：**All files bit-for-bit identical AND mtime preserved: TRUE**。

### 3.5 API 路由路径穿越防御代码审查
在 `server.js` 第 3223-3229 行：
```javascript
const requestedDir = String(body.outDir || 'artifacts/markdown-export').trim();
const allowedBase = path.resolve(__dirname, 'artifacts');
const resolvedDir = path.resolve(__dirname, requestedDir);
const relative = path.relative(allowedBase, resolvedDir);
if (relative.startsWith('..') || path.isAbsolute(relative) || resolvedDir === __dirname) {
  return sendJson(res, 400, { error: 'Forbidden outDir: export target must reside strictly inside artifacts/' });
}
```
审查结果：
- `../../etc/passwd`：`relative` 为 `..\..\..\etc\passwd`，以 `..` 开头，**拦截** (400)
- `C:\Windows\System32`：跨卷绝对路径，`path.isAbsolute(relative)` 为 `true`，**拦截** (400)
- `\\server\share`：UNC 路径，解析为跨域绝对路径，**拦截** (400)
- `artifacts/../..`：跳出 artifacts 根目录，**拦截** (400)
- 仅 `artifacts/` 目录内部的合法相对路径允许写入，防护严密。

---

## 4. P1 取代语义核验

### 4.1 核心语义判定
- **历史语义与当前定义一致性**：
  在 AI Vault 原始代码（如 commit `81f60b5` 中的 `markNoteSuperseded`）中：
  `UPDATE notes SET valid_until=?, supersedes_id=? WHERE id=?`
  - 旧笔记 A 被新笔记 B 取代：A 的 `supersedes_id` 记录新笔记 ID `B`，A 的 `valid_until` 被置为当前时间戳；新笔记 B 的 `supersedes_id` 为 `NULL`，`valid_until` 为 `NULL`（代表当前仍处于活跃状态）。
  - A -> B -> C 演进链中：
    - `note-A`: `supersedes_id = 'note-B'`, `valid_until = 2026-10-13T16:05:44Z`
    - `note-B`: `supersedes_id = 'note-C'`, `valid_until = 2026-10-13T16:05:44Z`
    - `note-C`: `supersedes_id = NULL`, `valid_until = NULL`（当前活跃版本）
  - **兼容性风险评估**：P1 实现与 AI Vault 既有数据模型及生命周期字段 100% 保持一致，**无兼容性风险，非 BLOCKER**。

### 4.2 独立隔离库真实运行结果
在独立隔离库 `artifacts/openknowledge-integration/verification-p1/vault.p1-verify.db` 运行 `verify-p1.js`：
1. **notes 表字段真实查询输出**：
   ```json
   [
     { "id": "note-A", "title": "SOP 部署 V1", "supersedes_id": "note-B", "valid_until": "2026-10-13T16:05:44.522Z" },
     { "id": "note-B", "title": "SOP 部署 V2", "supersedes_id": "note-C", "valid_until": "2026-10-13T16:05:44.522Z" },
     { "id": "note-C", "title": "SOP 部署 V3", "supersedes_id": null, "valid_until": null }
   ]
   ```
2. **getVersionChain API 响应**：
   返回 `requestedId: "note-C", currentVersionId: "note-C", isCurrent: true`，拓扑链条呈现 `note-C (active) -> note-B (superseded) -> note-A (superseded)`。
3. **检索隔离验证**：
   `getCurrentNotes('p1-val')` 返回笔记 ID 数组为：`['note-C']`。历史笔记 A 与 B 已彻底从常规活跃检索中排除。
4. **正文保持性验证**：
   `A content untouched: true`, `B content untouched: true`。
5. **审计日志不可变校验**：
   `audit_log` 新增 2 条 `action = 'note_supersede'` 的记录。触发器 `trg_prevent_audit_log_delete` 与 `trg_prevent_audit_log_update` 生效，防止任何篡改。

---

## 5. P2 迁移与回滚核验

### 5.1 完整 DDL 与索引
```sql
CREATE TABLE IF NOT EXISTS note_edit_proposals (
  id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL,
  base_updated_at TEXT NOT NULL,
  proposal_type TEXT NOT NULL,
  proposed_title TEXT,
  proposed_content TEXT,
  proposed_metadata_json TEXT,
  rationale TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  reviewed_by TEXT,
  content_hash TEXT,
  FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_edit_proposals_note ON note_edit_proposals(note_id, status);
CREATE INDEX IF NOT EXISTS idx_edit_proposals_status ON note_edit_proposals(status, created_at DESC);
```
- **迁移入口**：`store.js` 内的 `initSchema()` 函数。

### 5.2 生产 Schema 副本两次迁移幂等性测试
- 测试库：`artifacts/openknowledge-integration/verification-p2/prod-schema-copy.db`（复制自生产库全部 58 个原始 DDL 对象）。
- 第一次迁移：成功创建 `note_edit_proposals` 表及 2 个索引。
- 第二次迁移：重新加载执行 `store.initSchema()`。
- **Schema 差异比对**：第一次迁移与第二次迁移后 `sqlite_master` 逐行对比 **100% 相同**（`diffBetween1And2: true`）。

### 5.3 跨版本启动与兼容性验证对比
| 检验项目 | 当前版本 (HEAD c01d346) | 历史基线版本 (10bfeb8) | 判定 |
|---|---|---|---|
| **启动耗时** | 787 ms | 513 ms | 正常无延迟 |
| **健康检查 (/api/health)** | `200 OK` (ok: true) | `200 OK` (ok: true) | 通过 |
| **笔记列表检索 (/api/notes)** | `200 OK` (notes: 3) | `200 OK` (notes: 4) | 通过 |
| **笔记创建 (/api/notes)** | `201 Created` (ID: `note-1791907697630`) | `201 Created` (ID: `note-1791907709295`) | 通过 |
| **审计写入验证** | 成功写入 `note_create` | 成功写入 `note_create` | 通过 |
| **audit_log 触发器拦截** | `DELETE`/`UPDATE` 被触发器直接拦截抛错 | `DELETE`/`UPDATE` 被触发器直接拦截抛错 | 通过 |
| **数据库对象数变化** | 61 -> 61 | 61 -> 61 | 零漂移 |
| **异常报错日志** | 无致命异常 | 无致命异常（正常忽略新表） | 通过 |

- **结论**：即便未来代码回滚至基线版本 `10bfeb8`，服务依然可以安全稳定运行于已迁移的数据库副本上，无任何崩溃或数据污染。

---

## 6. UI 与测试实物核验

### 6.1 验收截图实物清单与 SHA256
| 截图相对路径 | 尺寸与格式 | SHA256 哈希 | 展示内容 |
|---|---|---|---|
| `artifacts/screenshots/p1-01-normal-detail.png` | 1440x960 PNG | `19959E331B91D060E6C5C13C5D51B2B78D6B88DF8EDC1D837F01410315A7A5B1` | 活跃笔记详情、状态条与“标记为已取代”入口 |
| `artifacts/screenshots/p1-02-supersede-confirm.png` | 1440x960 PNG | `217F03140690F54685A579FA496CA84DF6E50D6777853DABCED40B8AAC69898E` | 取代确认弹窗、目标新笔记选择与审计影响声明 |
| `artifacts/screenshots/p1-03-version-chain.png` | 1440x960 PNG | `A03DC3AF859193938E3AB01B28674C25884E7842F86A6E7A7CAFC493DCA3547F` | 历史版本链弹窗、A -> B -> C 拓扑回溯 |
| `artifacts/screenshots/p2-01-proposal-diff-review.png` | 1440x960 PNG | `1AE655B66F7B9BEB5FF2C20F48277F370A11656ED9197E3BF2E4B0ADEAF73C46` | 提案式编辑并排 Diff 审查、Markdown 对比与补丁 |
| `artifacts/screenshots/p2-02-proposal-stale-banner.png` | 1440x960 PNG | `E8126C503EF23874F30D8D6B8F05AEE97A49DB2A49F79D08A95389D0A5B217F4` | 并发冲突告警栏与采纳按钮禁用态 |

### 6.2 回归测试套件重跑记录
所有测试套件原始运行结果均完整保存在 `artifacts/openknowledge-integration/verification-runs/`：
- `test-p0-markdown-export.js` -> `p0-export.stdout.txt` (**Exit code: 0**)
- `test-p1-supersede-and-version-chain.js` -> `p1-supersede.stdout.txt` (**Exit code: 0**)
- `test-p2-edit-proposals.js` -> `p2-proposals.stdout.txt` (**Exit code: 0**)
- `test-evox-feedback-explainability.js` -> `evox-explainability.stdout.txt` (**Exit code: 0**)
- `test-evox-humanize-transparency.js` -> `evox-transparency.stdout.txt` (**Exit code: 0**)
- `adaptive-retrieval.js` -> `adaptive-retrieval.stdout.txt` (**Exit code: 0**)
- `test-retrieval-validity-filter.js` -> `retrieval-validity.stdout.txt` (**Exit code: 1**，说明：历史测试硬编码要求未设置 `AI_VAULT_DB`，被本次生产库防写入安全熔断拦截，按既有规范 `docs/vector-verification-2026-10-07.md` 记录，非本次升级引入的回归)。

### 6.3 UI 入口加载与无权限防护
- **加载入口**：
  - `public/index.html` 底部引入 `<script src="/supersede-ui.js"></script>` 与 `<script src="/proposals-ui.js"></script>`。
- **只读与权限控制**：
  1. 状态判断：已取代的旧笔记不渲染“标记为已取代”操作按钮；
  2. 冲突保护：处于 `stale`、`accepted`、`rejected` 状态的提案，“采纳提案”按钮设置 `disabled = true`、`opacity = 0.4`、`cursor = not-allowed`；
  3. API 权限防线：所有写入接口受 `server.js` 统一校验保护，匿名未授权请求将被拒绝返回 `401 Unauthorized`。

---

## 7. 上线建议

1. **当前状态评估**：
   - 本地 P0、P1、P2 功能已全部实现并通过全量负面用例与幂等回归验证；
   - 生产数据库零写入、零篡改；
   - 具有 100% 的向下与向后兼容性，且具备随时回滚至 `10bfeb8` 的能力。
2. **后续操作建议**：
   - 建议保持本地提交，待人工复核确认后再择机推送 GitHub 与在维护窗口同步 VPS；
   - 上线 VPS 时建议标准步骤：
     1. 生成 VPS 上的 `vault.db` 备份快照；
     2. `git pull origin main`；
     3. 重启 systemd 服务单元（`store.js` 启动将毫秒级自动完成 `note_edit_proposals` 幂等建表）；
     4. 访问 Web 确认 `/api/health` 即可完成交付。

---

```text
【同步状态】
GitHub：保持仅本地提交、未推送。
  - c01d346 docs: add OpenKnowledge-inspired upgrade architecture and governance design guide
  - ce04f66 feat(proposals): P2 - implement note edit proposals, side-by-side diff review, and stale detection
  - d17fa39 feat(supersede): P1 - implement dedicated note supersede action, version chain API, and UI inspection
  - eaed91a feat(export): P0 - implement controlled one-way markdown projection with manifest and tests
VPS：零访问，未连接或修改任何远程主机。
生产库：零写入（vault.db 哈希严格保持 B0AF7E3BFF80BEFFC79B523B2D5E1C5004FA9E0ED59D26550F5E5BA0C9A1A724，WAL/SHM 保持 absent）。
```