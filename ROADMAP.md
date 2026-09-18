# AI Vault 开发蓝图（ROADMAP）

对标「理想 AI Vault」7 大核心机制的三阶段实施计划。**v3 版：三个阶段已全部交付（commit 85b21b0），剩余工作为部署联调与改进项。**

## 后续待办：经验复用可解释性友好化与全链路检索透明度

- **背景与来源**：EvoX 经验复用可解释性能力落地（commit `5666538` / `e922857`）收尾确认的两项跟进事项，留待下一次前端展示迭代窗口处理。
- **待办项**：
  1. `citationTrace` 可解释性文案的人类友好化转译（将技术性 `hitReason` 转为自然语言说明）。
  2. 检索全链路决策过程透明度延伸（结合自适应截断 `chosenK`/`elbowAt`/模式分流，展示 AI 决策与检索停止依据）。
- **详细设计文档**：见 `docs/explainability-and-transparency-backlog.md`。

## 后续可选任务：容器型项目 onboarding 豁免

- 评估结论：personal-vault 是 AI Vault 的全局通用知识容器，不应纳入常规项目 onboarding 两件套。
- 可选实现方案：在 onboarding 检测中增加 `ONBOARDING_EXEMPT_PROJECTS = new Set(["personal-vault"])`，或为项目增加 `projectType: "container"` / `onboardingExempt: true` 标记。
- 豁免项目应返回 `skipped=true` / `reason="container-project-exempt"`，不生成规则文件缺失或核心背景缺失 proposal，避免待复核列表噪音。
- 本轮仅记录评估，不实现代码。

## Vault Curation Standard（入库标准与归档方法论）

参考 Mem0 蒸馏优先、Zep 历史优先+时间图谱、Zettelkasten 三层笔记分类、RAG chunking 内容类型分层策略，为 AI Vault 设计并落地的笔记入库与归档体系。完整设计文档见 `docs/vault-curation-standard.md`。

### 实施进度（2026-08-06）

| 阶段 | 内容 | Commit | 状态 |
|------|------|--------|------|
| P0 | kind_tier 三层分类迁移（fleeting/literature/permanent）+ kind 枚举校验 + pin 权限收窄 + merged_to 字段 + city-lord 重复笔记处理 | `f53c684` | ✅ 已完成 |
| P1 | 归并动作（mergeNote 函数 + /api/notes/merge 端点）+ 新鲜度扫描（freshness-scan.js + /api/maintenance/freshness-scan 端点） | `fa586d0` | ✅ 已完成 |
| P2 | permanent 笔记入库前置校验：向量相似度检索（findSimilarPermanent, cosine ≥ 0.85）+ warning 字段 + existing_note_id | `ec7d1f8` | ✅ 已完成 |
| P3-lite | chunk overlap 增量改进：15% 重叠（cap 200 字符）+ 首块 hash 跳过逻辑（存量笔记 embedding 保留，新笔记自然应用新规则） | `da23c59` | ✅ 已完成 |
| P3-full | 完整 chunking 重构：内容类型分层切分 + 全量 re-embed | — | ⏸ 待评估 |

### P3-full 前置条件与时机建议

- **P3-lite 已完成**：采用增量式 overlap 改进（15% 重叠、不改变 chunk 大小、旧笔记 embedding 保留、新笔记自然应用新规则），避免了全量 re-embed 的高成本操作。
- **P3-full 改造成本**：若未来需要更彻底的 chunking 重构（按内容类型分层切分等），需全量 re-embed 所有 notes，耗时取决于 embedder 模型加载状态和批量处理能力，预计需要专门维护窗口。
- **建议时机**：如果笔记规模显著增长或检索质量出现明显下降，可再评估是否需要启动 P3-full；当前 P3-lite 的 overlap 改进已覆盖主要的检索连续性问题。
- **风险**：re-embed 期间向量索引需要重建，需确保 `vector_sync_failures` 表覆盖失败重试；建议在低峰时段执行并提前备份 vault.db。

## 2026-08-04 — 集成收口：任务闭环、Live Map 折叠与数据完整性

### Added

- Jobs 队列、handoff MCP 工具、archive 自动触发闭环打通（fingerprint 去重、jobs enqueue/claim/complete/fail/recover 全流程）
- Live Map 折叠架构：默认仅渲染 note.kind 聚合节点（约 4–5 个），单篇笔记按需展开，中性组间聚合边（线宽 = 1 + log2(跨组边数)）
- 向量存储读写一致性常驻健康检查：`GET /api/health/vectors`（admin-only），支持全量、按 note、按 chunk 校验
- 结构化向量初始化状态机（`not_started → seeding → rebuilding → ready/failed`），暴露于健康检查接口，替代固定 sleep 等待

### Changed

- Live Map 默认视图 SVG 文字元素数从约 219 降至 6，DOM 元素总数在折叠视图下减少约 98.6%，重建耗时减少约 91.6%
- `/api/notes` 冷启动响应时间优化，正式进程内存占用从约 2.1–2.5 GB 降至约 367–606 MB
- `archive_queue` 全部运行时写操作（create/accept/delete/auto-trigger）改为精确 SQL（单条 INSERT、`UPDATE ... WHERE id`、`DELETE ... WHERE id`），移除“读取 LIMIT 子集后整表覆写”模式
- 迁移脚本与维护路径清理：`url.parse` 迁移至 `new URL()`、audit total 计数修复、废弃迁移脚本移除

### Fixed

- 修复 SQLite BLOB 向量解码 bug：Buffer 被误按字节数组转换为 2048 维，实际应为 512 维，导致历史 semantic 边相似度计算污染（已确认当前正式数据 598 notes / 2,319 semantic edges 基准干净，无需重算）
- 修复 `chunk_embeddings`（vec0 虚拟表）不支持标准 UPSERT/REPLACE 语法导致的静默覆盖失败，改为事务化 DELETE + INSERT，新增 `vector_sync_failures` 失败追踪表
- 修复 `archive_queue` 潜在整表数据丢失风险（超过 50 条 pending 或存在 non-pending 记录时可能被截断）

### Notes

- 历史 semantic 边数量（721/1643/1863/2030）已确认不可信，不应作为未来对比基准；当前基准为 598 notes 快照下 2,319 条 undirected semantic edges
- `AGENTS.md` 新增数据库完整性规则：禁止运行时子集整表回写；完整快照/环形窗口例外（`/api/import`、categories、rejected_links 等）需显式声明
- `/api/import` 当前无显式 replace 确认、dry-run 或 admin-only 限制，属于已知强化项，待后续单独处理

## 7 大机制达成状态

| # | 机制 | 状态 | 说明 |
|---|------|------|------|
| 1 | 单一共享大脑 | ✅ | SQLite 存储 + 远程 API + Git 同步脚本就绪，跨设备联调待做 |
| 2 | 三步高效检索 | ✅ | 关键词+向量双路召回、RRF 融合、多信号重排、A/B 三路 Benchmark |
| 3 | 拒绝幻觉 | ✅ | confidence 阈值机制化，低于 0.35 返回 found:false |
| 4 | 自动化知识连线 | ✅ | semantic autoLinks（sim>0.72）+ 三类边图谱 + 人工否决机制 |
| 5 | 主动提醒归档 | ✅ | Hook 双触发（10min 空闲 / 有 retrieve 无 save）+ propose_archive 工具 |
| 6 | 跨平台与外部桥接 | ✅ | Discord Bot / Open WebUI Function / Hermes Skill 代码就绪，凭据联调待做 |
| 7 | 语义搜索 | ✅ | bge-small-zh 本地离线 embedding，3865 chunks，linear 降级可用 |

## 现状速览

已实现：

- 三阶段索引检索骨架（倒排索引 → 候选 → 段落萃取）+ A/B 节省证明
- `/api/ask` 证据约束式回答（接入 callConfiguredModel）与 confidence 兜底
- `[[双向链接]]` + semantic autoLinks + suggested 三类边图谱
- 会话同步（session-inbox 去重导入 + AI 提炼）+ Hook 式主动归档触发
- MCP 七工具桥接（新增 propose_archive）
- SQLite 存储层、多 token scope 认证、审计日志、限流
- 密钥本地隔离，17 项敏感文件均被 .gitignore 排除

## Phase 1 — 短期见效 ✅（已完成）

### P0 安全与可靠性插单

- [x] 修复 API 安全：启动生成 API_TOKEN 写入 .vault-token，`x-vault-token` 头校验，CORS 收紧本地 Origin
- [x] 原子写入：writeAtomic() 临时文件 + rename；/api/import 备份 .bak + schema 校验（150 条上限）
- [x] CJK bigram 分词：tokenize() 二字滑窗，noteKeywords() 复用同函数
- [x] 索引格式升级 v2：inverted 含 tf/chunkIds，顶层 docCount/avgDocLen，v1 自动重建

### 原 Phase 1 任务

- [x] 多信号 Reranking：BM25 基础 + 时间衰减 + 图中心度 + 类型加权，归一化分项分数
- [x] 置信度兜底：/api/retrieve 与 MCP retrieve_evidence 返回 0–1 confidence，< 0.35 返回 found:false；substring 伪命中已消除，无匹配不再返回首段落
- [x] 归档 Prompt 协议已部署
- [x] 检索路径统一：/api/memory 与 getMemoryContext 走统一检索，死代码已删；/api/ask 接入 callConfiguredModel

## Phase 2 — 中期核心补全 ✅（已完成）

- [x] Embedding 基础设施：@xenova/transformers + bge-small-zh-v1.5（512 维），本地离线，hnswlib 缺失时 linear 降级；3865 chunks 从 SQLite BLOB 自动播种
- [x] 混合检索：双路召回 + RRF（k=60）融合；/api/benchmark 三模式 + /api/benchmark/suite 评测集（eval-queries.json 8 条）
- [x] 语义自动连线：autoLinks（sim>0.72，排除已否决对）；三类边图谱 explicit=183 / semantic=721 / suggested=17931；/api/autolinks/accept 与 reject
- [x] 图谱性能：noteKeywords 缓存消除 O(N²) 重复正则；跨项目连线已开放（同项目 ×1.5 优先）
- [x] Hook 式归档触发：30s 轮询双条件触发 + MCP propose_archive 工具 + 前端归档建议收件箱

## Phase 3 — 长期终极形态 ✅（已完成，联调待做）

- [x] 存储层迁移 SQLite：JSON 214 notes → DB 214 校验一致，原文件重命名 .migrated 备份
- [x] HTTPS + 多 token scope（admin/write/read）+ 审计日志 + 限流；401/403 拦截验证通过
- [x] Discord Bot：discord-bot.js slash 命令 + guild 白名单 + 审计集成（语法校验通过，待 BOT_TOKEN 实测）
- [x] Git-based 跨设备同步：scripts/vault-sync.js Markdown 导出 + .conflict.md 冲突处理（待双端实测）
- [x] 外部 Agent 桥接：integrations/openwebui_ai_vault.py / hermes_bridge.js / hermes_skill.md / REST_API.md
- [x] Onboarding 自动化检测（手动触发版）：检查项目规则块与 pin 核心背景，缺失时生成待确认 proposal；未来可接入 Windows 任务计划程序或 AI Vault 后台调度实现周期性扫描，当前仍需用户或 Agent 主动触发。

## 遗留事项

### 待联调（需外部凭据）

- [ ] TLS 证书配置与 HTTPS 实测（scripts/gen-cert.ps1 已备）
- [ ] Discord BOT_TOKEN 创建应用并实测 slash 命令
- [ ] Git 私有远端仓库双端同步实测
- [ ] Open WebUI 导入 Function 实测


## 遗留事项

### 待联调（需外部凭据）

- [ ] TLS 证书配置与 HTTPS 实测（scripts/gen-cert.ps1 已备）
- [ ] Discord BOT_TOKEN 创建应用并实测 slash 命令
- [ ] Git 私有远端仓库双端同步实测
- [ ] Open WebUI 导入 Function 实测

### 改进与修复

- [x] 🔧 suggested 边过多（17,931 条）：已实施每节点 Top-5 并集截断，fixture 测试 72 条（降幅 99.6%），explicit/semantic 不受影响（2026-08-03）
- [x] 🐛 /api/audit 响应的 total 字段为空：store.js 新增 countAudit()，server.js 响应加 total 字段（2026-08-03）
- [x] 🧹 url.parse() DEP0169 警告：server.js 改用 new URL(req.url, 'http://localhost')（2026-08-03）
- [x] 🧹 删除遗留的一次性脚本 migrate_to_d_project.bat；migrate_to_sqlite.js 保留但从 package.json scripts 移除快捷命令（2026-08-03）
- [ ] 🧪 test-kind-tier-migration.js 对活库笔记总数（1086/1020/17）做硬编码断言，数据变动后漂移误报"回归失败"；应改为相对关系断言（三个分层数量之和=总数、permanent 数量在合理区间等）（2026-08-06 记录）
- [ ] ⚡ 向量检索首次请求冷启动热身耗时（约 17 秒）：向量索引首次载入内存为一次性成本，若服务频繁重启会被用户感知；后续可考虑在服务启动时后台异步预热向量索引（`vectorStore.seed` / `embedder.embed`），避免阻塞用户首条检索请求。（2026-08-08 记录）

### 维护与评估（2026-08-03）

| 任务 | 状态 | 说明 |
|------|------|------|
| suggested 边 Top-5 并集截断 | ✅ | server.js buildGraph，每节点双向 Top-5 并集保留 |
| /api/audit total 字段 | ✅ | store.js countAudit() + server.js 响应字段 |
| DEP0169 警告消除 | ✅ | server.js url.parse → new URL |
| 遗留脚本清理 | ✅ | migrate_to_d_project.bat 删除，migrate_to_sqlite.js 保留+scripts 清理 |
| vault-sync union-merge 评估 | 📋 | 评估完成：推荐应用层合并方案（~120 行），待确认后实施 |
| suggested 边社区检测评估 | 📋 | 评估完成：Louvain 方案中期推荐，500+ 笔记再引入 |

### 已知限制与监控项

| 事项 | 状态 | 说明 |
|------|------|------|
| package-lock.json 异常变更 | ⚠️ 已恢复 | 触发源未知，与本轮任务无关，已通过 `git checkout` 恢复干净；npm ls 校验通过 |
| 🔴 | 非原子写入 | ✅ Phase 1 P0 |
| 🟠 | CJK 分词失效 | ✅ Phase 1 P0 |
| 🟠 | 索引缺 tf/df | ✅ Phase 1 P0 |
| 🟠 | substring 伪命中 / 首段落注入 | ✅ Phase 1 |
| 🟡 | 图谱 O(N²) / 跨项目隔离 | ✅ Phase 2 |
| 🟡 | /api/ask 未接模型 / 检索路径分裂 | ✅ Phase 1 |

## 安全约束（维持不变）

远程能力上线前必须具备认证、授权与审计；vault_secrets.json、vault.db、session-inbox/、.vault-token 等 17 项敏感文件永不提交到仓库。
