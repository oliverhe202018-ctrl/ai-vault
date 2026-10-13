# AI Vault 借鉴 OpenKnowledge 升级方案设计与规范指南

## 1. 架构定位对比

| 核心维度 | AI Vault（治理内核） | OpenKnowledge（借鉴价值） | 升级融合后的定位 |
|---|---|---|---|
| **权威存储源** | **SQLite (WAL 模式)**<br>强 ACID、外键、约束、触发器 | 文件系统 Markdown 树<br>易散落、弱并发约束 | **SQLite 唯一权威真理源 (Single Source of Truth)**<br>保留权威底库地位，杜绝直接以纯文件树为权威库 |
| **生态互操作性** | 主要是 HTTP / MCP API<br>外部 Git/编辑器工具难以直观预览 | **Markdown 友好的文件呈现**<br>原生支持 Obsidian、VS Code、Git 查看 | **受控单向只读投影 (P0)**<br>从 SQLite 导出带 YAML Frontmatter 的 Markdown 镜像文件，供外部生态只读检视与 Git Diff |
| **版本与历史** | 扁平字段、隐式覆盖或零碎合并 | **版本演进清晰可见**<br>可追溯知识变迁链 | **显式取代动作与版本链 (P1)**<br>专设 `supersedeNote` API，构建有向无环图 (DAG)，常规检索自动排除历史版本 |
| **Agent 编辑模式** | 部分接口直接写入权威库<br>缺乏人机协同前置审查 | **提案与可视 Diff**<br>Agent 改动需审查并提供清晰并排 Diff | **提案式 AI 编辑流转 (P2)**<br>Agent 提交编辑提案入待审表，UI 并排 Diff 审查，通过基准时间戳防竞态盲覆盖 |
| **安全与审计** | **不可变 audit_log 表**<br>SQL 触发器拦截 UPDATE/DELETE | 依靠 Git Commit 记录<br>缺乏应用层细粒度审计元数据 | **双重安全网**<br>权威 SQL 不可变审计日志 + Git 投影 commit 历史追踪 |

---

## 2. 治理红线 (Architectural Non-Negotiables)

1. **绝对禁止将权威存储切换为目录或纯 Markdown**：
   - 知识库需要精细的生命周期管理（有效区间 `valid_from` / `valid_until`、分块切片 `chunks`、向量索引 `sqlite-vec`、多租户/项目隔离 `project_id`）。
   - 文件系统缺少原子事务和行级锁，在高并发 MCP 工具调用或网络写入场景下极易产生脏写、半写和死锁。
2. **绝对禁止外部 Agent 无审核盲写权威底库**：
   - 外部 Agent 或自动化流水线对永久知识 (`permanent`) 的修改，必须通过提案模式 (`note_edit_proposals`) 提交，严禁绕过人工审查直接执行全量覆盖。
3. **Markdown 导出严格单向受控**：
   - 导出的 Markdown 文件及目录树是**权威数据库的派生产物**，具有只读属性；
   - 严格禁止“从导出文件夹反向监听/写回底库”，避免将本地文件编辑器的脏数据或损坏格式同步进权威库。
4. **排除敏感与临时数据**：
   - MCP 临时会话、瞬态速记 (`literature` / `fleeting`)、已过期笔记、已取代的历史版本，严禁泄露至永久公开投影中。
5. **严格的提议与决断权限分离**：
   - 普通写入权限（`write` scope）仅允许提交修改建议 (`POST /api/notes/:id/proposals`)；
   - 任何更改正式知识库生命周期状态的操作（包括取代笔记 `supersedeNote`、采纳提案 `acceptEditProposal`、拒绝提案 `rejectEditProposal`、以及 HTTP Markdown 导出）强制要求管理员权限 (`admin` scope)；
   - HTTP Markdown 导出通过环境变量 `AI_VAULT_ENABLE_MARKDOWN_EXPORT_API=true` 显式 opt-in，默认保持禁用状态。

---

## 3. 核心功能规范与接口定义

### 3.1 P0: 正式知识受控单向 Markdown 投影

#### 3.1.1 导出准入条件 (Whitelist Filters)
仅满足以下全部条件的笔记允许投影导出：
1. `kind_tier = 'permanent'`（正式永久知识）；
2. 笔记 ID 合法且不属于 MCP 会话生成记录（`!id.startsWith('session-')` 且 `!title.startsWith('会话 · ')`）；
3. 笔记当前处于有效期内（`valid_until IS NULL OR valid_until > nowIso`）；
4. 笔记未被历史版本取代（`supersedes_id IS NULL OR supersedes_id = ''`）；
5. 笔记未被废弃合并（`merged_to IS NULL OR merged_to = ''`）。

#### 3.1.2 文件命名与目录结构
- 相对根路径：`<outputDir>/<projectId>/<category>/<slug>.md`
- 安全 Slug 算法：过滤非法路径字符与控制字符（`\ / : * ? " < > |` 及 `\0-\x1f`），连续空白缩减为单横杠，空值兜底采用 `note-<id>`。
- frontmatter 规范：
  ```yaml
  ---
  id: "sop-deploy-v3"
  title: "SOP：服务部署与交付流程 V3"
  project_id: "p1-demo"
  kind: "SOP"
  category: "部署运维"
  tags:
    - SOP
    - 部署
    - GitOps
  created_at: "2026-10-13T15:15:00.000Z"
  updated_at: "2026-10-13T15:15:00.000Z"
  export_schema: 1
  ---
  ```
- 投影完整性清单 (`manifest.json`)：
  记录 `exportTimestamp`、`notesCount`、`files` 清单及每份文件的 `sha256`。
- 幂等性保证：
  内容无变动的文件保持原样，保留文件系统 `mtime`，确保 `git diff` 零冗余抖动。

#### 3.1.3 CLI 与 HTTP 接口
- CLI 用法：
  ```bash
  node scripts/export-markdown.js --out artifacts/markdown-export [--project proj-id]
  ```
- HTTP 接口：`POST /api/export/markdown`
  - 严格路径白名单限制：仅允许输出至 `artifacts/` 目录，防止任意路径穿越覆写。

---

### 3.2 P1: 专用取代笔记动作与版本演进链

#### 3.2.1 专用取代接口
- **路由**：`POST /api/notes/:oldId/supersede`
- **请求体**：
  ```json
  {
    "newNoteId": "sop-deploy-v3",
    "reason": "规范平滑过渡至云原生 GitOps 标准",
    "allowCrossProject": false
  }
  ```
- **核心校验规则**：
  1. `oldId` 存在且当前有效（`supersedes_id` 必须为空）；
  2. `newNoteId` 存在、未过期、未被取代，且不等于 `oldId`；
  3. **环路死锁防御**：沿取代链路前向追溯，若 `newNote` 的后续取代链指向 `oldId`（A -> B -> A 环路），抛出 400 立即拒绝；
  4. 跨项目隔离：默认拒绝跨项目取代，必须显式 `allowCrossProject=true`；
  5. **原子事务更新**：旧笔记标记 `supersedes_id = newNoteId`、`valid_until = nowIso`，且记录操作员、时间戳与不可变 `audit_log`（触发器严密防护）。

#### 3.2.2 版本链追溯算法
- **路由**：`GET /api/notes/:id/version-chain`
- **算法实现**：
  - 双向拓扑展开：沿 `supersedes_id` 前向寻找最新替代版本，沿反向引用收集所有历史旧版；
  - 排序呈现：按版本更迭顺序输出完整的 `A -> B -> C` 演进链，各节点标注 `isCurrent`、`validUntil` 等生命周期状态。

#### 3.2.3 全链路召回隔离
- **常规检索排除**：
  - 关键词过滤：`AND (supersedes_id IS NULL OR supersedes_id = '')`
  - 向量 KNN 检索 (`searchVecKnn`)：自动过滤已取代笔记的分块；
  - 混合检索 (RRF)：仅将有效笔记及其切块送入融合打分通道；
  - Markdown 导出：已取代笔记不输出至只读投影中。

---

### 3.3 P2: 提案式 AI 编辑与并排 Diff 审查 (MVP)

#### 3.3.1 数据库结构
```sql
CREATE TABLE IF NOT EXISTS note_edit_proposals (
  id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL,
  base_updated_at TEXT NOT NULL,
  proposal_type TEXT NOT NULL, -- 'revise' | 'supersede'
  proposed_title TEXT,
  proposed_content TEXT,
  proposed_metadata_json TEXT,
  rationale TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'accepted' | 'rejected' | 'stale'
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  reviewed_by TEXT,
  content_hash TEXT,
  FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_edit_proposals_note ON note_edit_proposals(note_id, status);
CREATE INDEX IF NOT EXISTS idx_edit_proposals_status ON note_edit_proposals(status, created_at DESC);
```

#### 3.3.2 提案流转与 API 规范
1. **创建提案**：`POST /api/notes/:id/proposals`
   - 记录提出时刻基准时间戳 `base_updated_at`；
   - 记录 `proposal_type`（就地修订 `revise` 或 生成新版取代 `supersede`）；
   - 记录修改理由 `rationale` 及内容 SHA256 哈希。
2. **列表查询**：`GET /api/notes/:id/proposals`
3. **获取提案与 Diff**：`GET /api/proposals/:id`
   - 服务端返回提案详情与即时差异（标题变动、分类变动、标签增删、正文 Markdown LCS 逐行对比、统一补丁 Unified Patch）。
4. **采纳提案**：`POST /api/proposals/:id/accept`
   - **Stale 竞态校验**：比对基准笔记的当前 `updated_at` 与提案中的 `base_updated_at`；若不一致，**拒绝更新并置提案为 `stale`**，防止并发冲突覆盖；
   - `revise` 模式：精确更新原笔记字段，写入 `proposal_accept_revise` 审计日志；
   - `supersede` 模式：创建新笔记，自动级联调用 P1 `supersedeNote` 建立版本链，写入审计日志。
5. **拒绝提案**：`POST /api/proposals/:id/reject`
   - 标记为 `rejected`，只改状态不删记录，原笔记完全不受影响。

---

## 4. 威胁模型与安全防御 (Threat Modeling)

### 4.1 竞态条件与脏写盲覆盖 (Stale Proposal Race Condition)
- **威胁**：用户 A 针对版本 V1 提交了提案，在此期间用户 B 已对笔记进行更新（推进到 V2）。若用户 A 的提案被直接采纳，将静默抹掉用户 B 的更新。
- **防御**：
  采用类似乐观锁的**基准时间戳检验 (`base_updated_at`)**。采纳时若 `note.updated_at !== proposal.base_updated_at`，系统原子终止采纳动作，提案直接标记为 `stale`，UI 抛出醒目红框警告并禁用采纳按钮，必须人工基于最新版本重新发起提案。

### 4.2 环路取代死锁 (Circular Supersession)
- **威胁**：若攻击者或逻辑缺陷发起循环取代操作（如 A 取代 B，B 取代 C，C 又取代 A），版本拓扑退化为环，导致版本链遍历进入死循环或检索全部漏召回。
- **防御**：
  `supersedeNote` 在执行前强制执行深度前向链循环检测。一旦发现目标节点的下游包含发起节点（`curr === cleanOldId`），立即抛出 400 异常拒绝执行。

### 4.3 路径穿越攻击 (Path Traversal in Export)
- **威胁**：调用 Markdown 导出接口时传入包含 `../../` 的绝对或相对路径，试图覆写系统关键配置或代码文件。
- **防御**：
  服务端接口 `POST /api/export/markdown` 严格限制输出路径必须位于 `artifacts/` 目录树内（通过 `path.resolve` 规范化校验，非 `artifacts` 前缀直接拒绝并返回 403）。

### 4.4 审计日志篡改
- **威胁**：外部脚本试图删除或篡改历史记录中的取代或采纳日志。
- **防御**：
  数据库内建触发器 `trg_prevent_audit_log_delete` 与 `trg_prevent_audit_log_update`，任何非法的 `UPDATE`/`DELETE` 语句将被 SQLite 引擎层直接抛出异常拒绝。

---

## 5. 部署与回滚方案 (Deployment & Rollback)

### 5.1 部署流程 (零停机纯增量迁移)
1. **备份数据库**：
   在 VPS 部署前使用 SQLite WAL 备份命令复制 `vault.db` 快照。
2. **拉取代码**：
   执行 `git pull origin main`。
3. **幂等 Schema 迁移**：
   `store.js` 初始化阶段自动通过 `CREATE TABLE IF NOT EXISTS note_edit_proposals` 与 `PRAGMA table_info` 执行轻量化增量迁移。不执行任何破坏性字段修改或全量重写。
4. **服务平滑重载**：
   重启 Node.js 守护进程或 systemd 服务单元。

### 5.2 回滚方案
- **回滚操作**：若需回滚代码，直接检出上一稳定 commit 并重启服务。
- **数据兼容性**：新增的 `note_edit_proposals` 表为独立辅助表，对旧版本代码零侵入；`notes` 表中使用的 `supersedes_id` 字段自建库初期即已存在，旧版服务可正常读取并忽略新增提案数据。

### 5.3 分批上线策略 (Phased Rollout)
- **第一批次 (Batch 1)**：仅上线 P0（受控单向 Markdown 投影 CLI，HTTP API 默认关闭）与 P1（显式取代动作与版本链追溯），实现零 Schema 变更的平滑治理；
- **第二批次 (Batch 2)**：在第一批次稳定运行 24 小时且通过次日全量自动备份门禁后，再行部署 P2（提案流转表 `note_edit_proposals` 与并排 Diff 审查）。

---

## 6. 后续演进建议 (Roadmap)

1. **Git 双向同步边界探索**：
   - 现阶段保持单向受控导出；
   - 未来若探索 Git 双向回写，建议通过**Git Webhook 接收 PR 合并事件**，并在进入数据库前转化为 `note_edit_proposals` 提案，通过同样的提案审查引擎入库，绝不开放 Git 直写底库通道。
2. **静态文档站自动化构建 (SSG)**：
   - 结合导出的只读 Markdown 目录，可在 CI/CD 流水线中配合 VitePress 或 Quartz 自动生成只读知识库站点，供非 Agent 用户检索浏览。
3. **多 Agent 提案仲裁机制**：
   - 当多个自主 Agent 针对同一永久 SOP 提交冲突提案时，引入仲裁 Agent 或打分模型，自动比对并标注推荐合并建议，减少人工审查负担。
