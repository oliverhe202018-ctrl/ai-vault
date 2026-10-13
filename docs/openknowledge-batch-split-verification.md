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
origin/main (81f60b5 基线)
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

- **总提交数**：3 个提交
- **对比 `origin/main` 差异**：12 个文件变更，+2944 行 / -8 行。

### 2.2 Batch 2 分支 (`release/openknowledge-batch2`)
基于 `release/openknowledge-batch1` 派生，独立封装 P2 提案式编辑与 Diff 审查：

| Commit SHA | 提交类型 | 提交信息 | 核心内容 |
|---|---|---|---|
| `(上游)` | (Batch 1 全部提交) | `80ed6d4`, `8dc394d`, `2b34081` | 继承 Batch 1 的完整 P0 与 P1 能力及门禁规范 |
| `1b49239` | feat(proposals) | `feat(proposals): P2 - implement note edit proposals, side-by-side diff review, and admin approval` | `note_edit_proposals` DDL 及 2 个索引、提案 API、Diff 审查 UI、Stale 竞态检测、决断 admin 校验、P2 回归测试 |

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
1. **GitHub 推送**：
   ```bash
   git push origin release/openknowledge-batch1:main
   ```
2. **VPS 部署**：
   - 制作当前 `vault.db` 备份快照：`cp vault.db vault.db.bak.$(date +%F)`；
   - 拉取代码：`git pull origin main`；
   - 检查 `.env`：**切勿配置** `AI_VAULT_ENABLE_MARKDOWN_EXPORT_API`（保持 HTTP 导出关闭）；
   - 重启服务：`systemctl restart ai-vault`；
   - 存活验证：`curl http://127.0.0.1:3000/api/health`；
   - CLI 导出手动验证：`node scripts/export-markdown.js --dry-run`。
3. **回滚预案（若有异常）**：
   ```bash
   git checkout 81f60b5 && systemctl restart ai-vault
   ```
4. **次日备份门禁观察点**：
   - 观察运行 24 小时；
   - 确认次日凌晨 `scripts/backup-vault.sh` 成功生成压缩备份；
   - 确认次日 `audit_log` 包含 `daily_maintenance_scan` 记录。

### 5.2 阶段二：Batch 2 上线流程（门禁通过后）
1. **GitHub 推送**：
   ```bash
   git push origin release/openknowledge-batch2:main
   ```
2. **VPS 部署**：
   - 制作当前 `vault.db` 备份快照；
   - 拉取代码：`git pull origin main`；
   - 重启服务：`systemctl restart ai-vault`（启动时自动幂等创建 `note_edit_proposals` 表及索引，耗时 < 5ms）；
   - Web 界面验证新建编辑提案与并排 Diff 审查。
3. **回滚预案**：
   - 若出现代码缺陷，可直接回滚至 Batch 1 最新提交，旧版代码完全兼容新表结构，无需手动 DROP TABLE。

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
