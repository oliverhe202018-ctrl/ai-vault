# AI Vault 开发蓝图（ROADMAP）

对标「理想 AI Vault」7 大核心机制的三阶段实施计划，基于代码审查结论整理。

## 现状速览

已实现：

- 三阶段索引检索骨架（倒排索引 → 候选 → 段落萃取）+ A/B 节省证明
- `/api/ask` 的空结果兜底话术（拒绝幻觉的雏形）
- `[[双向链接]]` + suggested 图谱（relatedScore ≥ 4 的同项目关键词重叠）
- 会话同步（session-inbox 去重导入 + AI 提炼）
- MCP 六工具桥接（search_vault / retrieve_evidence / get_context_pack / list_projects / get_archive_queue / save_memory）
- 密钥本地隔离，数据文件均被 .gitignore 排除

主要差距：

- 检索为纯关键词命中计数，无 BM25 / Reranking 算法实质
- 无语义向量搜索（Vector Search）
- 自动连线仅限同项目关键词重叠，无跨项目语义连线
- 归档提醒依赖 Agent 自觉调用 get_archive_queue，无系统级主动触发
- 无远程访问、跨设备同步与外部连接器能力

## Phase 1 — 短期见效（1–2 周，零新依赖）

- [ ] 多信号 Reranking：升级 retrieveIndexedEvidence() 评分逻辑，引入 BM25 + 时间衰减 + 图中心度（linkCount）+ 类型加权，返回分项分数
- [ ] 置信度兜底：`/api/retrieve` 与 MCP retrieve_evidence 增加 confidence 字段，低于阈值时返回 found:false，将「拒绝幻觉」从话术升级为机制
- [ ] 归档 Prompt 协议：向各 MCP 客户端注入主动询问归档的系统提示（决策 / SOP / 研究结论触发，用户确认后才调 save_memory）
- [ ] 去重：合并 retrieveEvidence 与 retrieveIndexedEvidence 两套并行实现
- 交付：A/B 页展示重排前后对比；归档提示当天上线

## Phase 2 — 中期核心补全（3–6 周）

- [ ] Embedding 基础设施：Transformers.js + bge-small-zh（或 all-MiniLM-L6-v2），chunk 级向量随 saveData 增量更新（hnswlib-node 或 sqlite-vec）
- [ ] 混合检索：倒排召回 + 向量召回，RRF（Reciprocal Rank Fusion）融合；/api/benchmark 支持关键字 / 语义 / 混合三路评测
- [ ] 语义自动连线：save_memory 与 /api/notes POST 触发近邻搜索（similarity > 0.72），生成 type:'semantic' 虚线边，并在归档确认 UI 展示建议链接供人工否决
- [ ] Hook 式归档触发：MCP 会话事件缓冲，检测任务结束信号后主动推送归档建议
- 交付：语义检索量化收益报告；Live Map 语义边；机制 4 / 5 系统级落地

## Phase 3 — 长期终极形态（2–3 个月）

- [ ] 存储层迁移 SQLite（+ sqlite-vec），支撑并发与远程访问
- [ ] HTTPS + Token 认证远程 API + 审计日志
- [ ] Discord Bot 远端查询 / 归档
- [ ] Git-based 跨设备同步（vault 即仓库，冲突人工合并）
- [ ] 外部 Agent 桥接层（Open WebUI Function / Hermes Skill）

## 安全约束（维持不变）

远程能力上线前必须具备认证、授权与审计；vault_secrets.json、vault_data.json、session-inbox/ 永不提交到仓库。
