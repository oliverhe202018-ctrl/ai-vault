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

主要差距（含逐行审查发现）：

- 🔴 CORS `*` + 零认证：任意网页可 fetch `http://localhost:3000/api/export` 拖走整个 Vault
- 🔴 `saveData` 非原子写入：写入中途崩溃可截断损毁 vault_data.json
- 🟠 中文分词失效：CJK 2–12 字连续串整词索引，查询词与原文不一致时零命中
- 🟠 倒排索引无 tf/df/文档长度，BM25 Reranking 无落地基础
- 🟠 substring 伪命中架空幻觉兜底；无匹配时仍返回首段落注入无关上下文
- 🟡 无语义向量搜索；自动连线仅限同项目关键词重叠；归档提醒依赖 Agent 自觉
- 🟡 无远程访问、跨设备同步与外部连接器能力

## Phase 1 — 短期见效（1–2 周，零新依赖）

### P0 安全与可靠性插单（逐行审查发现，最高优先级）

- [ ] 修复 API 安全：移除 CORS 通配、校验 Origin/Host，或启动时生成随机 token 并校验 `x-vault-token` 请求头
- [ ] 原子写入：saveData 改为写临时文件 + rename；/api/import 覆写前自动备份 vault_data.json.bak 并补 schema 校验
- [ ] CJK bigram 分词：tokenize() 对中文连续段改用二字滑窗，修复中文查询零命中
- [ ] 索引格式升级：inverted 改为 `token → [{docId, tf, chunkIds}]`，记录 avgDocLen，为 BM25 打底

### 原 Phase 1 任务

- [ ] 多信号 Reranking：基于升级后索引实现 BM25 + 时间衰减 + 图中心度（linkCount）+ 类型加权，输出归一化分项分数
- [ ] 置信度兜底：`/api/retrieve` 与 MCP retrieve_evidence 增加 0–1 confidence 字段，低于阈值返回 found:false；同时消除 substring 伪命中、无匹配时不再返回首段落
- [ ] 归档 Prompt 协议：向各 MCP 客户端注入主动询问归档的系统提示（决策 / SOP / 研究结论触发，用户确认后才调 save_memory）
- [ ] 检索路径统一：/api/memory、getMemoryContext、/api/ask 全部改走 retrieveIndexedEvidence，删除 retrieveEvidence 死代码；/api/ask 接入 callConfiguredModel 实现证据约束式回答
- 交付：A/B 页展示重排前后对比；归档提示当天上线

## Phase 2 — 中期核心补全（3–6 周）

- [ ] Embedding 基础设施：Transformers.js + bge-small-zh（或 all-MiniLM-L6-v2），chunk 级向量随 saveData 增量更新（hnswlib-node 或 sqlite-vec）
- [ ] 混合检索：倒排召回 + 向量召回，RRF（Reciprocal Rank Fusion）融合；/api/benchmark 支持关键字 / 语义 / 混合三路评测
- [ ] 语义自动连线：save_memory 与 /api/notes POST 触发近邻搜索（similarity > 0.72），生成 type:'semantic' 虚线边，并在归档确认 UI 展示建议链接供人工否决
- [ ] 图谱性能与开放性：buildGraph 预计算 noteKeywords 缓存消除 O(N²) 重复正则；放开跨项目 suggested 连线（同项目 ×1.5 优先）
- [ ] Hook 式归档触发：MCP 会话事件缓冲，检测任务结束信号后主动推送归档建议
- 交付：语义检索量化收益报告；Live Map 语义边；机制 4 / 5 系统级落地

## Phase 3 — 长期终极形态（2–3 个月）

- [ ] 存储层迁移 SQLite（+ sqlite-vec），支撑并发与远程访问
- [ ] HTTPS + Token 认证远程 API + 审计日志
- [ ] Discord Bot 远端查询 / 归档
- [ ] Git-based 跨设备同步（vault 即仓库，冲突人工合并）
- [ ] 外部 Agent 桥接层（Open WebUI Function / Hermes Skill）

## 审查问题 → 任务映射

| 严重度 | 问题 | 对应任务 |
|--------|------|---------|
| 🔴 | CORS `*` 零认证 | Phase 1 P0 API 安全 |
| 🔴 | 非原子写入 | Phase 1 P0 原子写入 |
| 🟠 | CJK 分词失效 | Phase 1 P0 bigram 分词 |
| 🟠 | 索引缺 tf/df | Phase 1 P0 索引格式升级 |
| 🟠 | substring 伪命中 / 首段落注入 | Phase 1 置信度兜底 |
| 🟡 | 图谱 O(N²) / 跨项目隔离 | Phase 2 图谱性能与开放性 |
| 🟡 | /api/ask 未接模型 / 检索路径分裂 | Phase 1 检索路径统一 |

## 安全约束（维持不变）

远程能力上线前必须具备认证、授权与审计；vault_secrets.json、vault_data.json、session-inbox/ 永不提交到仓库。
