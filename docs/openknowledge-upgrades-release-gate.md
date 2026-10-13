# AI Vault OpenKnowledge 升级：发布门禁与上线控制指南 (Release Gate)

> **当前阶段声明**：
> 本文件为上线发布前最终澄清与发布门禁规范，属于只读审查与部署规划。
> **严格禁止在未经明确人工批准前向 GitHub 推送代码或向 VPS 执行部署。**

---

## 1. P2 Schema 对象数深度澄清

### 1.1 对象计数与状态对比
在测试过程中，各阶段的 SQLite `sqlite_master`（排除 SQLite 内部 `sqlite_%` 表）对象计数如下：

| 数据库环境 / 阶段 | 对象总数 | 表 (tables) | 索引 (indexes) | 触发器 (triggers) | 说明 |
|---|---|---|---|---|---|
| **当前本地真实生产库 (`vault.db`)** | **59** | 29 | 25 | 5 | 包含 `chunk_embeddings` (vec0 虚拟表)，尚未执行 P2 DDL |
| **P2 Schema 副本：首次迁移前** | **58** | 28 | 25 | 5 | 提取自生产 DDL（未加载 vec0 扩展，故暂缺 chunk_embeddings 虚拟表） |
| **P2 Schema 副本：首次迁移后** | **61** | 29 | 27 | 5 | 成功新增 1 表 (`note_edit_proposals`) 与 2 索引 |
| **P2 Schema 副本：第二次迁移后** | **61** | 29 | 27 | 5 | 再次执行 `initSchema()`，对象数与 DDL 100% 相同（完全幂等） |

### 1.2 报告中“Schema 对象数均为 61”的具体比对时点
在前序验证报告的跨版本兼容性启动测试（`test-version-compat.js`）中：
1. **时点 A（当前 HEAD 版本启动）**：服务启动前，副本库已完成 P2 迁移（对象数 61）；当前版本完成启动、健康检查、执行查询与创建笔记后，再次统计对象数仍为 **61**（表明服务运行过程未产生意料外的临时表或表结构漂移）。
2. **时点 B（历史 10bfeb8 版本启动）**：服务启动前，副本库保持 P2 迁移后的状态（对象数 61）；10bfeb8 代码加载并在该库上启动、读写、检索后，再次统计对象数依然为 **61**（表明历史版本代码对新增表完全兼容，未删除、未修改新结构）。

### 1.3 `note_edit_proposals` 完整 DDL 与索引定义
```sql
CREATE TABLE IF NOT EXISTS note_edit_proposals (
  id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL,
  base_updated_at TEXT NOT NULL,
  proposal_type TEXT NOT NULL, -- 取值: 'revise' | 'supersede'
  proposed_title TEXT,
  proposed_content TEXT,
  proposed_metadata_json TEXT,
  rationale TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- 取值: 'pending' | 'accepted' | 'rejected' | 'stale'
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  reviewed_by TEXT,
  content_hash TEXT,
  FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_edit_proposals_note 
  ON note_edit_proposals(note_id, status);

CREATE INDEX IF NOT EXISTS idx_edit_proposals_status 
  ON note_edit_proposals(status, created_at DESC);
```

---

## 2. API 权限矩阵与安全防护体系

### 2.1 权责分离设计理念 (Separation of Concerns)
为防止任何具有常规写入权限的普通 Agent 或自动化调用直接篡改正式知识库生命周期状态，系统实施严格的**提议权与决断权分离**：
- **提出建议 (Propose)**：仅需 `write` scope（可创建编辑提案入审 `POST /api/notes/:id/proposals`）；
- **决断正式状态 (Decide)**：必须强制要求 `admin` scope（取代现有笔记、采纳提案合入、拒绝提案、以及触发 HTTP 批量 Markdown 投影）。

### 2.2 新增 API 权限矩阵
所有新增接口在 `server.js` 统一接入全局鉴权中间件以及 route-level 显式权限检查，**绝不允许匿名/未认证访问**：

| 接口路由 | HTTP 方法 | 所属模块 | 认证方式 | 最低 Token Scope | 未认证访问 (无 Token) | 无权限访问 (read/write 越权) | 审计动作 |
|---|---|---|---|---|---|---|---|
| `/api/export/markdown` | POST | P0 | `x-vault-token` / Bearer | `admin` (需开关) | `401 Unauthorized` | `403 Forbidden` | `forbidden_admin` / `forbidden_export_disabled` |
| `/api/notes/:id/supersede` | POST | P1 | `x-vault-token` / Bearer | `admin` | `401 Unauthorized` | `403 Forbidden: admin scope required` | `forbidden_admin` |
| `/api/notes/:id/version-chain` | GET | P1 | `x-vault-token` / Bearer | `read` | `401 Unauthorized` | 允许访问 (200 OK) | 无 (只读不刷屏) |
| `/api/notes/:id/proposals` | POST | P2 | `x-vault-token` / Bearer | `write` | `401 Unauthorized` | `403 Forbidden: write scope required` (read 被拒) | `proposal_create` |
| `/api/notes/:id/proposals` | GET | P2 | `x-vault-token` / Bearer | `read` | `401 Unauthorized` | 允许访问 (200 OK) | 无 |
| `/api/proposals/:id` | GET | P2 | `x-vault-token` / Bearer | `read` | `401 Unauthorized` | 允许访问 (200 OK) | 无 |
| `/api/proposals/:id/accept` | POST | P2 | `x-vault-token` / Bearer | `admin` | `401 Unauthorized` | `403 Forbidden: admin scope required` | `forbidden_admin` |
| `/api/proposals/:id/reject` | POST | P2 | `x-vault-token` / Bearer | `admin` | `401 Unauthorized` | `403 Forbidden: admin scope required` | `forbidden_admin` |

### 2.3 P0 HTTP 导出默认关闭与 Opt-In 开关规范
1. **显式开关**：引入系统环境变量 `AI_VAULT_ENABLE_MARKDOWN_EXPORT_API=true`。
2. **默认关闭策略**：未设置该环境变量或取值不等于字符串 `'true'` 时，`POST /api/export/markdown` 必须无条件返回 `403 Forbidden` 并写入安全审计，杜绝网络面被意外触发。
3. **Admin 权限约束**：即使开关设置为 `'true'`，调用该端点仍必须具备 `admin` scope，非 admin 用户调用一律返回 403。
4. **CLI 工具不受限**：运维和开发使用的本地脚本 `scripts/export-markdown.js` 不受该 HTTP 开关限制，仍可在服务器终端本地安全执行。
5. **第一批 VPS 部署约定**：在第一批上线部署时，VPS 的 `.env` 或 systemd 环境中**明确不配置** `AI_VAULT_ENABLE_MARKDOWN_EXPORT_API`，确保线上 HTTP 导出处于绝对关闭状态。

### 2.4 双层安全防线：后端强制 Route-Level 与 Scope 校验
- 前端按钮隐藏（如已取代笔记不显示取代按钮、stale 提案禁用采纳按钮）仅作为用户交互辅助（UX）；
- **服务端防越权双重防线**：
  1. 全局中间件先拦截非法匿名请求（401）以及非 write 角色对写方法的请求（403）；
  2. 路由处理器首行强制执行 route-level scope 校验：
     ```javascript
     if (authInfo?.scope !== 'admin') {
       store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'forbidden_admin', ip: req.socket.remoteAddress, detail: pathname });
       return sendJson(res, 403, { error: 'Forbidden: admin scope required' });
     }
     ```
  3. 安全审计保护：被拦截的越权请求仅记录调用路径 `pathname`、操作者 Token ID/名称与客户端 IP，**严禁在审计日志中记录任何请求体内容、Token 明文或私密数据**。

---

## 3. 分批上线与发布门禁方案 (Phased Release Gate)

为了将生产风险降至最低，本次升级强制实施**两批次渐进式上线**：

### 3.1 第一批上线 (Batch 1: 只读投影与版本治理)
- **包含提交栈**（由分支 `release/openknowledge-batch1` 承载）：
  1. `80ed6d4` (`feat(export): P0 - implement controlled one-way markdown projection with manifest and tests`)
  2. `8dc394d` (`feat(supersede): P1 - implement dedicated note supersede action, version chain API, and UI inspection`)
  3. `2b34081` (`fix(governance): require admin approval for supersede and export API, add Batch 1 release gate`)
  4. `8e75304` (`docs: add OpenKnowledge batch split verification and deployment roadmap`)
  5. `b044286` (`docs(release): harden Batch 1 SQLite backup and deterministic deployment gate`)
  6. 当前门禁修正提交（`docs(release): correct Batch 1 version and audit-write verification gates`）。
- **风险等级与影响范围评估**：
  **无新增 schema 迁移；P1 含受 admin 保护的知识取代写入能力。默认上线验收不对任何现有生产笔记执行取代、合并或导出，只验证健康、CLI dry-run、现有检索和版本链只读接口。**

#### 3.1.1 部署前备份铁律（严禁裸复制 cp）
- **WAL 模式数据安全红线**：AI Vault 生产库运行于 SQLite WAL 模式，活跃进程中未 checkpoint 的数据驻留于 `-wal`，锁状态由 `-shm` 管理。**绝对禁止直接使用 `cp vault.db vault.db.bak` 等裸文件复制命令作为部署前备份**（裸复制可能读取到未提交事务或半写页面导致备份损坏）；
- **执行规范备份脚本**：部署前必须在 VPS 手工运行已经严格验收的 `scripts/backup-vault.sh`；
- **四重完整性核验门禁**：仅当新生成的 `.db.gz` 备份文件通过以下四重检验后，才允许进入代码部署：
  1. `gzip -t /path/to/backup.db.gz` 完整性校验返回 0；
  2. `sha256sum -c /path/to/backup.db.gz.sha256` 校验通过；
  3. 备份文件大小处于合理区间（> 100MB 压缩体量）；
  4. 备份文件时间戳精确对应当前时间；
- **禁止保留未校验裸副本**：严禁在 VPS 数据盘额外保留任何未经验证的裸 `.db` 副本，防止磁盘膨胀与历史混淆。

#### 3.1.2 确定性 Git 部署流程（严禁裸 git pull）
禁止在 VPS 上执行无约束的 `git pull origin main`，必须实施全确定性哈希比对与分离头指针部署：
1. **本地环境确认**：本地确认 `release/openknowledge-batch1` 的预期 head 为 8e75304（或包含本门禁加固提交后的最终完整 SHA）；
2. **本地敏感泄露静态扫描**：对 `origin/main..release/openknowledge-batch1` 执行令牌、模型密钥、`vault_secrets.json`、`.vault-token`、`*.db`、`model2.key` 扫描；
3. **经用户批准后，推送**：
   ```bash
   git push origin release/openknowledge-batch1:main
   ```
4. **VPS 仅执行**：
   ```bash
   git fetch origin main
   git rev-parse origin/main
   # 必须确认输出精确等于 8e75304 的完整 SHA（或最新提交完整 SHA）
   git checkout --detach <Batch1完整SHA>
   git status --porcelain
   ```
5. **单次重启服务**：仅当工作树完全干净（`git status --porcelain` 输出为空）且 Commit 严格匹配时，执行一次服务重启：
   ```bash
   systemctl restart ai-vault
   ```
6. **VPS 严禁执行的操作**：严禁在 VPS 上执行 `npm install`、`npm rebuild`、`git pull`、`git merge`、`git reset --hard` 以及任何无关的磁盘清理或文件修改；
7. **确定性无损回滚流程**：
   若出现任何非预期异常，必须使用已记录的线上基准完整 SHA `81f60b50b63fa2655f44cf4d083dae0cd173b644`，采用同样的 fetch + 精确 checkout + 单次 restart 方式秒级回滚：
   ```bash
   git fetch origin main
   git checkout --detach 81f60b50b63fa2655f44cf4d083dae0cd173b644
   systemctl restart ai-vault
   ```

#### 3.1.3 Batch 1 上线后生产验收清单与审计写入边界
上线后严格执行纯只读与无副作用验收，**严禁对任何生产笔记执行创建、编辑、取代或合并**：

1. **版本双重核验口径**：
   - 在 VPS 上执行：
     ```bash
     git rev-parse HEAD
     ```
     输出必须精确等于 Batch 1 预期完整 SHA；
   - 访问 `/api/health`（`curl http://127.0.0.1:3000/api/health`），返回的 `version` 字段必须精确等于 Batch 1 短 SHA（7 位）；
   - **两项同时成立才算部署版本正确**。

2. **生产验收中的审计写入边界（严禁在生产发送故意越权请求）**：
   - **越权与熔断审计机制**：在当前安全架构设计中，若使用 `write` token 请求 `POST /api/notes/:id/supersede` 并被 403 拒绝时，按安全设计会主动追加 `forbidden_write` 或 `forbidden_admin` 审计；当 HTTP export 处于默认关闭时，即便以 `admin` token 访问被 403 拒绝，也会追加 `forbidden_export_disabled` 安全审计；
   - **非只读性质界定**：上述拦截均会导致数据库 `audit_log` 产生物理写入与行递增，**因此这些不是“只读验收”**；
   - **生产验收边界铁律**：第一批默认生产验收**不得发送故意越权请求，也不得调用 export API**。权限矩阵与分权边界**仅以本地隔离库回归测试 (`tests/regression/test-p0-p1-permission-matrix.js`) 作为唯一上线证据**，生产环境严禁通过故意触发写入失败审计来做验收。

3. **第一批生产验收唯一包含项（全只读与无副作用）**：
   - 手工备份脚本执行和 `gzip -t` / `sha256sum -c` 四重核验；
   - VPS 上执行 `git rev-parse HEAD` 输出精确完整 SHA；
   - `curl http://127.0.0.1:3000/api/health` 返回 `version` 精确短 SHA；
   - `curl http://127.0.0.1:3000/api/system/vector-health` 覆盖、维度（512）和 error 正常；
   - CLI 工具只读干跑验证：`node scripts/export-markdown.js --dry-run`；
   - 关键词、混合、向量检索各执行一次只读查询（只查现有笔记，不创建笔记、不执行 supersede）；
   - 部署后 5 分钟和 30 分钟记录 `/api/health` 内存、`memory.events`、journal 错误；
   - 次日 03:15 只读核验新备份产物与 `daily_maintenance_scan` 记录。

---

### 3.2 第二批上线 (Batch 2: 提案式编辑与 Diff 审查)
- **包含提交**：由分支 `release/openknowledge-batch2` 承载，在 Batch 1 顶端独立追加 P2 实现（`note_edit_proposals` 表与并排 Diff 审查流转）；
- **前置依赖条件**：
  - Batch 1 已在线上稳定运行 >= 24 小时；
  - 次日 03:15 自动备份门禁 100% 绿灯；
  - 经用户人工正式签署批准；
- **发布操作**：
  1. VPS 运行 `scripts/backup-vault.sh` 并完成四重校验；
  2. 经批准后推送 `git push origin release/openknowledge-batch2:main`；
  3. VPS 执行确定性 `git fetch origin main` 与 `git checkout --detach <Batch2完整SHA>`；
  4. 执行一次 `systemctl restart ai-vault`（`store.js` 启动时毫秒级自动完成纯增量幂等建表 `note_edit_proposals`）；
  5. Web 端验证新建编辑提案与并排 Diff 界面；
- **回滚预案**：
  - 若代码需要紧急回滚至 Batch 1，直接检出 Batch 1 完整 Commit SHA 并重启服务；
  - 历史版本兼容性测试已证实：旧版代码在包含 `note_edit_proposals` 表的数据库上完全正常读写，无需执行 `DROP TABLE`。

---

## 4. 真实库物理哈希持久化记录协议

根据法证可追溯规则，从本阶段起正式建立**磁盘持久化哈希归档标准**：
- **禁止仅依赖终端命令行临时输出作为唯一证据**；
- 每次任务操作前、操作后，必须由脚本生成包含文件绝对路径、字节大小、SHA256、修改时间戳的 JSON 文件，落盘持久化至：
  `artifacts/db-integrity-records/vault-db-integrity-<YYYYMMDD>.json`。
- 本轮发布门禁基线记录已固化落盘至：
  `artifacts/db-integrity-records/vault-db-integrity-20261014.json`。
