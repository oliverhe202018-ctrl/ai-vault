# AI Vault 开发蓝图（ROADMAP）

对标「理想 AI Vault」7 大核心机制的三阶段实施计划。v2 版并入 server.js 逐行代码审查发现的安全与检索前置任务。

## 现状速览

已实现：

- 三阶段索引检索骨架（倒排索引 → 候选 → 段落萃取）+ A/B 节省证明
- `/api/ask` 的空结果兜底话术（拒绝幻觉的雏形）
- `[[双向链接]]` + suggested 图谱（relatedScore ≥ 4 的同项目关键词重叠）
- 会话同步（session-inbox 去重导入 + AI 提炼）
- MCP 六工具桥接（search_vault / retrieve_evidence / get_context_pack / list_projects / get_archive_queue / save_memory）
- 密钥本地隔离，数据文件均被 .gitignore 排除
- Phase 1：API token 认证、原子写入、CJK bigram 分词、索引 v2、置信度兜底、检索路径统一
- Phase 2：离线 embedding（bge-small-zh）+ 混合检索（RRF）+ 语义自动连线 + Hook 归档
- Phase 3：SQLite 存储、HTTPS + 多 token + 审计 + 限流、Discord Bot、Git 同步、外部 Agent 桥接

主要差距（未来工作）：

- 移动端友好界面（PWA / 响应式优化）
- 加密备份（vault.db + secrets 一键加密导出 / 异地恢复）
- 平台原生集成（Codex / Cursor / Windsurf / Gemini CLI）
- 多用户协作（同 Vault 多账号 + 项目级 ACL）
- 向量检索升级 sqlite-vec vec0 虚拟表
- Webhook / Event Stream 实时推送

## Phase 1 — 短期见效（✅ 已完成）

### P0 安全与可靠性插单（逐行审查发现，最高优先级）

- [x] 修复 API 安全：移除 CORS 通配、校验 Origin/Host，启动时生成随机 token 并校验 `x-vault-token` 请求头
- [x] 原子写入：saveData 改为写临时文件 + rename；/api/import 覆写前自动备份 vault_data.json.bak 并补 schema 校验
- [x] CJK bigram 分词：tokenize() 对中文连续段改用二字滑窗，修复中文查询零命中
- [x] 索引格式升级：inverted 改为 `token → [{docId, tf, chunkIds}]`，记录 avgDocLen，为 BM25 打底

### 原 Phase 1 任务

- [x] 多信号 Reranking：基于升级后索引实现 BM25 + 时间衰减 + 图中心度（linkCount）+ 类型加权，输出归一化分项分数
- [x] 置信度兜底：`/api/retrieve` 与 MCP retrieve_evidence 增加 0–1 confidence 字段，低于阈值返回 found:false；同时消除 substring 伪命中、无匹配时不再返回首段落
- [x] 归档 Prompt 协议：向各 MCP 客户端注入主动询问归档的系统提示（决策 / SOP / 研究结论触发，用户确认后才调 save_memory）
- [x] 检索路径统一：/api/memory、getMemoryContext、/api/ask 全部改走 retrieveIndexedEvidence，删除 retrieveEvidence 死代码；/api/ask 接入 callConfiguredModel 实现证据约束式回答
- 交付：A/B 页展示重排前后对比；归档提示当天上线

## Phase 2 — 中期核心补全（✅ 已完成）

- [x] Embedding 基础设施：Transformers.js + bge-small-zh，chunk 级向量随 saveData 增量更新（hnswlib-node 优先 / 内存线性降级）
- [x] 混合检索：倒排召回 + 向量召回，RRF（Reciprocal Rank Fusion）融合；/api/retrieve 支持 keyword / vector / hybrid 三路
- [x] 语义自动连线：save_memory 与 /api/notes POST 触发近邻搜索（similarity > 0.72），生成 type:'semantic' 虚线边，并在归档确认 UI 展示建议链接供人工否决
- [x] 图谱性能与开放性：buildGraph 预计算 noteKeywords 缓存消除 O(N²) 重复正则；放开跨项目 suggested 连线（同项目 ×1.5 优先）
- [x] Hook 式归档触发：MCP 会话事件缓冲，检测任务结束信号后主动推送归档建议
- 交付：语义检索量化收益报告；Live Map 语义边；机制 4 / 5 系统级落地

## Phase 3 — 长期终极形态（✅ 已完成）

- [x] 存储层迁移 SQLite（`store.js` + `migrate_to_sqlite.js`，better-sqlite3 + WAL，统一管理 projects/notes/chunks/links/audit_log/tokens）
- [x] HTTPS + 多 token 认证（read/write/admin scope）+ 审计日志（`audit_log` 表）+ 滑动窗口限流（60 req/min）
- [x] Discord Bot 远端查询/归档（`discord-bot.js`，slash 命令 `/vault-search`、`/vault-save`、`/vault-queue`，guild 白名单，调用入审计）
- [x] Git-based 跨设备同步（`scripts/vault-sync.js`，导出 Markdown 文件树 → 私有仓库 → 冲突改 `.conflict.md` → 双向同步）
- [x] 外部 Agent 桥接（Open WebUI Function / Hermes Skill / 通用 REST 文档，`integrations/`）
- [x] 前端设置页展示绑定地址、TLS 状态、token 列表（admin）、审计日志入口
- [x] 部署手册 `DEPLOY.md` + `docker-compose.yml` + `.gitignore` 覆盖 vault.db / secrets / inbox / vault-export / certs

## 审查问题 → 任务映射

| 严重度 | 问题 | 对应任务 | 状态 |
|--------|------|---------|------|
| 🔴 | CORS `*` 零认证 | Phase 1 P0 API 安全 | ✅ |
| 🔴 | 非原子写入 | Phase 1 P0 原子写入 | ✅ |
| 🟠 | CJK 分词失效 | Phase 1 P0 bigram 分词 | ✅ |
| 🟠 | 索引缺 tf/df | Phase 1 P0 索引格式升级 | ✅ |
| 🟠 | substring 伪命中 / 首段落注入 | Phase 1 置信度兜底 | ✅ |
| 🟡 | 图谱 O(N²) / 跨项目隔离 | Phase 2 图谱性能与开放性 | ✅ |
| 🟡 | /api/ask 未接模型 / 检索路径分裂 | Phase 1 检索路径统一 | ✅ |

## 安全约束（维持不变）

远程能力上线前必须具备认证、授权与审计；vault_secrets.json、vault_data.json、session-inbox/、vault.db 永不提交到仓库。

## Future: 持续演进

- [ ] 移动端友好界面（PWA / 响应式优化）。
- [ ] 加密备份（vault.db + secrets 一键加密导出 / 异地恢复）。
- [ ] 平台原生集成：Codex、Cursor、Windsurf、Gemini CLI 各自的官方扩展协议。
- [ ] 多用户协作（同一 Vault 多账号 + 项目级 ACL）。
- [ ] 向量检索升级 sqlite-vec vec0 虚拟表（当前为 SQLite BLOB + 内存 hnswlib 混合方案）。
- [ ] Webhook / Event Stream：笔记变化实时推送订阅方。
