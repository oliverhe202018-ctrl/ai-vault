# AI Vault 开发蓝图（ROADMAP）

对标「理想 AI Vault」7 大核心机制的三阶段实施计划。**v3 版：三个阶段已全部交付（commit 85b21b0），剩余工作为部署联调与改进项。**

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

## 遗留事项

### 待联调（需外部凭据）

- [ ] TLS 证书配置与 HTTPS 实测（scripts/gen-cert.ps1 已备）
- [ ] Discord BOT_TOKEN 创建应用并实测 slash 命令
- [ ] Git 私有远端仓库双端同步实测
- [ ] Open WebUI 导入 Function 实测

### 改进与修复

- [ ] 🔧 suggested 边过多（17,931 条）：bigram 分词后 relatedScore ≥ 4 命中过泛，建议阈值提至 ≥6 或每节点 Top-5 截断
- [ ] 🐛 /api/audit 响应的 total 字段为空（entries 正常）
- [ ] 🧹 url.parse() DEP0169 警告：改用 new URL()
- [ ] 🧹 删除遗留的一次性脚本 migrate_to_d_project.bat

## 审查问题 → 任务映射（全部解决）

| 严重度 | 问题 | 状态 |
|--------|------|------|
| 🔴 | CORS `*` 零认证 | ✅ Phase 1 P0 |
| 🔴 | 非原子写入 | ✅ Phase 1 P0 |
| 🟠 | CJK 分词失效 | ✅ Phase 1 P0 |
| 🟠 | 索引缺 tf/df | ✅ Phase 1 P0 |
| 🟠 | substring 伪命中 / 首段落注入 | ✅ Phase 1 |
| 🟡 | 图谱 O(N²) / 跨项目隔离 | ✅ Phase 2 |
| 🟡 | /api/ask 未接模型 / 检索路径分裂 | ✅ Phase 1 |

## 安全约束（维持不变）

远程能力上线前必须具备认证、授权与审计；vault_secrets.json、vault.db、session-inbox/、.vault-token 等 17 项敏感文件永不提交到仓库。
