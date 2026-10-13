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
- **包含提交**：
  - `eaed91a` (P0: 受控单向 Markdown 投影 CLI)
  - `d17fa39` (P1: 专用取代动作与版本链追溯)
  - `c01d346` (Docs: 设计规范指南)
- **风险等级**：**极低 (Low Risk)**
  - **无任何数据库 Schema 变更**（`supersedes_id` 字段自系统初始化即存在）；
  - 核心业务为只读算法与对已有字段的赋值操作。
- **验证步骤**：
  1. VPS 备份当前 `vault.db`；
  2. 部署 Batch 1 代码并重启服务；
  3. 执行 `curl http://127.0.0.1:3000/api/health` 确认服务存活；
  4. 运行本地 CLI 导出验证受控投影：`node scripts/export-markdown.js --dry-run`；
  5. 在 Web 界面验证现有笔记可正常查看与检索。
- **回滚命令**：
  若出现非预期异常，可秒级无损回滚：
  ```bash
  git checkout 81f60b5  # 或 git reset --hard HEAD~3
  systemctl restart ai-vault
  ```
- **次日备份门禁 (Next-Day Backup Gate)**：
  - 观察 24 小时；
  - 检查次日凌晨自动化备份任务 `scripts/backup-vault.sh` 是否正常生成 `.db.gz` 且退出码为 0；
  - 检查次日早晨自检审计日志 `daily_maintenance_scan` 是否正常；
  - 确认全量备份通过后，方可签署批准部署第二批次。

---

### 3.2 第二批上线 (Batch 2: 提案式编辑与 Diff 审查)
- **包含提交**：
  - `ce04f66` (P2: `note_edit_proposals` 表与并排 Diff 审查流转)
- **前置依赖条件**：
  - Batch 1 已稳定运行 >= 24 小时；
  - 次日自动备份门禁 100% 绿灯；
  - 人工正式批准。
- **发布操作**：
  1. VPS 再次制作数据库快照；
  2. 拉取 `ce04f66` 提交；
  3. 重启服务（`store.js` 在服务就绪前毫秒级自动创建 `note_edit_proposals` 表及索引）；
  4. Web 端验证新建编辑提案与并排 Diff 界面。
- **回滚预案**：
  - 若代码需要紧急回滚至 Batch 1 或历史版本，直接检出旧版本代码并重启；
  - 前序测试已证实：历史代码可在包含 `note_edit_proposals` 表的数据库上正常读写并自动忽略该表，无需执行 DROP TABLE。

---

## 4. 真实库物理哈希持久化记录协议

根据法证可追溯规则，从本阶段起正式建立**磁盘持久化哈希归档标准**：
- **禁止仅依赖终端命令行临时输出作为唯一证据**；
- 每次任务操作前、操作后，必须由脚本生成包含文件绝对路径、字节大小、SHA256、修改时间戳的 JSON 文件，落盘持久化至：
  `artifacts/db-integrity-records/vault-db-integrity-<YYYYMMDD>.json`。
- 本轮发布门禁基线记录已固化落盘至：
  `artifacts/db-integrity-records/vault-db-integrity-20261014.json`。
