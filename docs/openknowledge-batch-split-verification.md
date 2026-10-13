# OpenKnowledge 升级：发布提交拆分与分批发布候选核验报告

> **核验与隔离原则声明**：
> 本轮操作完成本地发布候选分支拆分与独立回归核验。
> - **未向 GitHub 推送任何分支**（保持仅本地存在）；
> - **未访问或修改 VPS**；
> - **未部署线上环境**；
> - **未调用 `save_memory` / `propose_archive`**；
> - **真实本地 `vault.db`/WAL/SHM 零写入**（SHA256 前后 100% 保持一致）。

---

## 一、 分支架构与设计定位

为了彻底隔离生产风险，将此前混入 `main` 的 P2 代码从第一批上线中安全剥离，本地重组为两个完全独立且严密堆叠的发布候选分支：

```text
origin/main (81f60b5 线上生产基线)
  │
  └── release/openknowledge-batch1 (第一批发布候选: P0 + P1 + 权限收口 + 发布门禁)
        │
        └── release/openknowledge-batch2 (第二批发布候选: P2 提案流转 + 审查 UI + DDL 迁移)
```

---

## 二、 分支提交清单 (Commit Log)

### 2.1 Batch 1 分支 (`release/openknowledge-batch1`)
基于 `origin/main` (81f60b5)，仅包含 P0、P1 及对应的权限与门禁，**绝对不含任何 P2 相关的表、接口、UI、测试或迁移**：

| Commit SHA | 提交类型 | 提交信息 | 核心内容 |
|---|---|---|---|
| `80ed6d4` | feat(export) | `feat(export): P0 - implement controlled one-way markdown projection with manifest and tests` | 单向 Markdown 投影 CLI、Manifest、安全 Slug、白名单过滤 |
| `8dc394d` | feat(supersede) | `feat(supersede): P1 - implement dedicated note supersede action, version chain API, and UI inspection` | 取代动作 `supersedeNote`、DAG 拓扑版本链、活跃检索排除、P1 UI |
| `2b34081` | fix(governance)| `fix(governance): require admin approval for supersede and export API, add Batch 1 release gate` | export API 默认 403 熔断与 opt-in 开关、supersede admin 鉴权、P0/P1 权限测试、门禁文档 |
| `8e75304` | docs | `docs: add OpenKnowledge batch split verification and deployment roadmap` | 初始双分支拆分核验报告与发布路径规范 |
| `b044286` | docs(release)| `docs(release): harden Batch 1 SQLite backup and deterministic deployment gate` | 部署前备份强制脚本四重核验、确定性 Git 部署流程 |
| `(本轮)` | docs(release)| `docs(release): correct Batch 1 version and audit-write verification gates` | 版本双重核验口径、生产验收审计写入边界界定与纯只读验收范围 |

- **总提交数**：6 个提交
- **风险等级与影响范围评估**：
  **无新增 schema 迁移；P1 含受 admin 保护的知识取代写入能力。默认上线验收不对任何现有生产笔记执行取代、合并或导出，只验证健康、CLI dry-run、现有检索和版本链只读接口。**

### 2.2 Batch 2 分支 (`release/openknowledge-batch2`)
基于 `release/openknowledge-batch1` 派生，独立封装 P2 提案式编辑与 Diff 审查：

| Commit SHA | 提交类型 | 提交信息 | 核心内容 |
|---|---|---|---|
| `(上游)` | (Batch 1 全部提交) | Batch 1 的完整提交栈 | 继承 Batch 1 的完整 P0 与 P1 能力及加固门禁规范 |
| `fda4f14` | feat(proposals) | `feat(proposals): P2 - implement note edit proposals, side-by-side diff review, and admin approval` | `note_edit_proposals` DDL 及 2 个索引、提案 API、Diff 审查 UI、Stale 竞态检测、决断 admin 校验、P2 回归测试 |

- **对比 `release/openknowledge-batch1` 差异**：7 个文件变更，+1816 行 / -0 行（纯增量）。
- **对比 `origin/main` 差异**：16 个文件变更，+4760 行 / -8 行。

---

## 三、 Batch 1 纯洁性与功能独立核验

在 `release/openknowledge-batch1` 分支上执行全量审查与测试：

### 3.1 P2 标识生产代码 0 命中检查
- `git grep "note_edit_proposals" -- server.js store.js public/`：**0 命中 (exit code 1)**；
- `git grep "proposals-ui" -- server.js store.js public/`：**0 命中 (exit code 1)**；
- `git grep "/api/proposals" -- server.js`：**0 命中 (exit code 1)**；
- `public/index.html` 脚本引用检查：仅保留 `<script src="/supersede-ui.js"></script>`，无 proposals-ui 标签。

### 3.2 权限收口与 Opt-In 熔断检查
- 未配置 `AI_VAULT_ENABLE_MARKDOWN_EXPORT_API` 时：`POST /api/export/markdown` 严格返回 **403 Forbidden**；
- 环境变量为 `false` 时：`POST /api/export/markdown` 严格返回 **403 Forbidden**；
- `read` / `write` token 尝试调用 `POST /api/notes/:id/supersede`：严格返回 **403 Forbidden**；
- `admin` token 调用 `POST /api/notes/:id/supersede`：正常执行并记录操作员安全审计；
- `GET /api/notes/:id/version-chain`：允许 `read` 访问，返回 200。

### 3.3 回归测试套件运行结果
- `test-p0-markdown-export.js`：**PASS (Exit code: 0)**
- `test-p1-supersede-and-version-chain.js`：**PASS (Exit code: 0)**
- `test-p0-p1-permission-matrix.js`：**PASS (Exit code: 0)**
- `test-evox-feedback-explainability.js`：**PASS (Exit code: 0)**
- `adaptive-retrieval.js`：**PASS (Exit code: 0)**

---

## 四、 Batch 2 提案流转与向后兼容核验

在 `release/openknowledge-batch2` 分支上执行全量审查与测试：

### 4.1 Schema DDL 与索引存在性
- `store.js` 包含 `CREATE TABLE IF NOT EXISTS note_edit_proposals`；
- `store.js` 包含 `CREATE INDEX IF NOT EXISTS idx_edit_proposals_note`；
- `store.js` 包含 `CREATE INDEX IF NOT EXISTS idx_edit_proposals_status`。

### 4.2 提案流转、Stale 竞态与权限测试
- `node tests/regression/test-p2-edit-proposals.js`：**PASS (Exit code: 0)**
  - 提案创建与 Markdown LCS 逐行 Diff 稳定校验通过；
  - 并发基于旧版本的提案被置为 `stale`，采纳按钮自动禁用；
  - 采纳与拒绝提案流转正常，级联取代建立版本链正常。
- `node tests/regression/test-governance-permission-matrix.js`：**PASS (Exit code: 0)**
  - `write` token 可创建提案，但不可采纳/拒绝（403）；
  - `admin` token 拥有唯一采纳/拒绝决断权。

### 4.3 历史版本 10bfeb8 向后兼容性测试
- 测试脚本：`artifacts/openknowledge-integration/verification-p2/test-version-compat.js`；
- 在已执行 P2 迁移的数据库副本上，以 `10bfeb8` 历史代码冷启动：
  - 启动耗时：`196 ms`；
  - 健康检查：`200 OK`；
  - 笔记检索：`200 OK` (6 篇笔记)；
  - 笔记创建：`201 Created`；
  - 审计写入与不可变触发器拦截：100% 正常；
  - 数据库 Schema 对象数：前 61 -> 后 61（零漂移、零报错）。

---

## 五、 未来上线推送与 VPS 部署顺序指南

上线过程强制遵循分批次发布门禁规范：

```text
阶段一：推送与部署 Batch 1 (P0 + P1)
   ↓
观察 24 小时 + 次日凌晨全量备份门禁验证
   ↓ (门禁通过后人工批准)
阶段二：推送与部署 Batch 2 (P2)
```

### 5.1 阶段一：Batch 1 上线流程

#### 5.1.1 部署前备份铁律（严禁裸复制 cp）
- **WAL 模式数据安全红线**：AI Vault 生产库处于 SQLite WAL 模式，活跃进程中未 checkpoint 的事务驻留于 `-wal`，锁状态由 `-shm` 管理。**绝对禁止直接使用 `cp vault.db vault.db.bak` 等裸文件复制命令作为部署前备份**（裸复制可能读取到未提交事务或半写页面导致备份损坏）；
- **执行规范备份脚本**：部署前必须在 VPS 手工运行已经严格验收的 `scripts/backup-vault.sh`；
- **四重完整性核验门禁**：仅当新生成的 `.db.gz` 备份文件通过以下四重检验后，才允许进入代码部署：
  1. `gzip -t /path/to/backup.db.gz` 完整性校验返回 0；
  2. `sha256sum -c /path/to/backup.db.gz.sha256` 校验通过；
  3. 备份文件大小处于合理区间（> 100MB 压缩体量）；
  4. 备份文件时间戳精确对应当前时间；
- **禁止保留未校验裸副本**：严禁在 VPS 数据盘额外保留任何未经验证的裸 `.db` 副本，防止磁盘膨胀与历史混淆。

#### 5.1.2 确定性 Git 部署流程（严禁裸 git pull）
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

#### 5.1.3 Batch 1 上线后生产验收清单与审计写入边界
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

### 5.2 阶段二：Batch 2 上线流程（门禁通过后）
1. **前置条件确认**：
   - Batch 1 已在线上稳定运行 >= 24 小时；
   - 次日 03:15 自动备份门禁 100% 绿灯（四重校验通过）；
   - 经用户人工正式签署批准。
2. **VPS 部署前备份**：
   手工执行 `scripts/backup-vault.sh` 并完成四重校验；
3. **推送与确定性拉取**：
   - 本地经批准后推送：`git push origin release/openknowledge-batch2:main`；
   - VPS 执行：
     ```bash
     git fetch origin main
     git checkout --detach <Batch2完整SHA>
     git status --porcelain
     ```
4. **单次重启服务**：
   执行一次 `systemctl restart ai-vault`（启动时毫秒级自动完成纯增量幂等建表 `note_edit_proposals`）；
5. **Web 端验证**：
   在 Web 界面验证新建编辑提案与并排 Diff 审查功能；
6. **回滚预案**：
   若代码存在异常，直接检出 Batch 1 完整 Commit SHA 并重启服务，旧代码可在已建表数据库上安全运行，无需手动执行 `DROP TABLE`。

---

## 六、 真实生产数据库物理哈希对账记录

严格依照法证防篡改规范，全流程前后的真实物理文件信息已固化至 artifacts 文件：

- **分拆前记录**：`artifacts/db-integrity-records/vault-db-integrity-pre-batch-split.json`
- **分拆后记录**：`artifacts/db-integrity-records/vault-db-integrity-post-batch-split.json`

| 物理文件 | 分拆前 SHA256 | 分拆后 SHA256 | 状态一致性 |
|---|---|---|---|
| `vault.db` (925,192,192 字节) | `B0AF7E3BFF80BEFFC79B523B2D5E1C5004FA9E0ED59D26550F5E5BA0C9A1A724` | `B0AF7E3BFF80BEFFC79B523B2D5E1C5004FA9E0ED59D26550F5E5BA0C9A1A724` | **100% 保持一致** |
| `vault.db-wal` | `absent` | `absent` | **保持 absent** |
| `vault.db-shm` | `absent` | `absent` | **保持 absent** |

---

```text
【同步状态】
GitHub：本轮仅在本地完成 release/openknowledge-batch1 与 release/openknowledge-batch2 两个发布候选分支的构建与核验，未推送任何远程分支。
VPS：零访问，未连接或修改任何远程主机。
生产库：零写入（vault.db 哈希严格保持 B0AF7E3BFF80BEFFC79B523B2D5E1C5004FA9E0ED59D26550F5E5BA0C9A1A724，WAL/SHM 保持 absent）。
```
