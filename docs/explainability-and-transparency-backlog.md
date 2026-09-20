# AI Vault 后续待办：可解释性文案友好化 + 全链路透明度延伸

> 状态跟踪：
> - 待办一（citationTrace 转译）与 待办二（检索决策过程透明化）：已于 2026-09-19 落地并合入主线（commit 924d212）。
> - 待办三（「万金油命中」量化监控与治理）：2026-09-19 新增纳入待办追踪。
> - 待办四（历史数据清理 [BACKLOG-CLEANUP(20260814)]）：2026-09-19 新增纳入待办追踪。
> - 待办五（ai-trader 代码类归档特征稀薄治理）：2026-09-19 新增纳入待办追踪。
> - 待办六（历史标注问题案例真实性分步坐实）：目前已严格通过只读原生脚本坐实 #3、#4、#5 以及 City-Lord 争议案例真实 #6、#8、#10 的 Mode 1/2/3 多阶段得分来源；其余 14 条历史标注问题案例正在按准确 ID 清单逐一补齐核验，在全量坐实前保持审慎跟踪，不提前草率定论。

---

## 已落地：待办一与待办二 (Commit: 924d212)

1. **待办一：citationTrace 可解释性文案的人类友好化转译**：已实现 `humanizeHitReason` 与优化版 `trustBadge`，并在前端提供折叠式底层技术细节。
2. **待办二：检索决策过程透明化**：已实现 `buildRetrievalDecision`，在响应体独立暴露 `retrievalDecision`（含 intent、chosenK、elbowAt、reason 及通俗化 summary/detail 说明），前端两段式面板完成统一展现。

---

## 待办三：「万金油命中」长篇杂合笔记的量化监控与治理机制

### 背景与现象

在真实端到端检索验证中观察到，某些未精细化分块的长篇会话日志（如 `session-1787013975965-7`）由于篇幅较长且涵盖多个主题（如既包含限流探讨又包含架构决策），在不同语义领域的查询中均因字词覆盖累积获得了过高的 BM25 分数，成为跨领域的“首条万金油命中”。

如果放任此类笔记频繁跨界霸榜，将冲淡真正垂直精准经验的召回率，这与此前「topK 固定 3 条不科学」属于同类问题在内容维度的延伸（内容本身的“泛化虚高命中”）。

### 量化触发标准（自动预警护栏）

不依赖人工主观巡检，建立明确量化触发规则：

- **量化触发条件**：
  在系统检索审计日志中，若某条笔记在连续的检索记录中**连续出现在 3 个语义主题明显不同的查询结果首位**（或在最近 20 次检索滚动窗口中，作为首位召回结果的查询所属分类/标签跨越 2 个以上完全不同的技术域），系统自动触发「万金油命中治理预警」。

### 治理闭环手段

一旦触发量化预警，系统通过归档队列或告警日志提供处置入口：
1. **自动提议拆分（Re-chunking）**：建议将该长篇笔记/会话记录拆分为独立主题的结构化段落或专题笔记，剥离无关混杂上下文。
2. **长篇广度惩罚（Length & Entropy Penalty）**：针对内容熵值过大、多主题杂合的长篇笔记，在未完成拆分前引入相关度平滑/长文本惩罚系数，避免词频简单累加压倒精准的短篇核心经验。
3. **局部段落匹配（Passage-level Scoring）**：召回打分依据由整篇文档转向最匹配的核心段落（Chunk）打分，消除跨段落杂散词汇的虚假相关度积累。

---

## 待办四：历史数据清理 [BACKLOG-CLEANUP-20260814]（2026-08-14 批次 City-Lord 笔记误入 ai-trader 逐条复核与修正）

- **涉及范围**: `notes` 表中 ID 在 `note-1786707640864` 至 `note-1786707766745` 范围内的 11 篇笔记（对应草稿 `prop-1785948786265-b1fa00` 等）。
- **根因确认**: 2026-08-04 的 commit `8aa461b` 引入自动归档时，`maybeTriggerArchiveProposal` 存在 `const projectId = lastRetrieve.projectId || 'personal-vault';`。在系统于 `ai-trader` 活跃测试期间，闲置自动生成的 City-Lord 运维草稿被默认打上了 `project_id: project-1785849495736`。在 2026-08-14 11:42:06~11:42:46（40秒内），前端批量确认时未经多项目隔离校验，直接被固化入库。
- **治理方案**: 后续在全库扫描与数据清理专项任务中，通过人工复核确认列表后执行受控更新，将这批历史笔记的项目归属修正为 `workspace-3a79b2006565`（city-lord），并记录审计日志留痕。

---

## 待办五：ai-trader 纯代码/配置文件归档特征稀薄治理

- **背景与现象**: 在 120 条历史归档分层评测中，`ai-trader` 分组的高置信度命中率（25%）明显低于其他业务项目（city-lord 85%、wwtp 90% 等）。核心原因在于多篇单纯的代码/配置文件（如 pytest 缓存说明、数据契约定义等）缺乏项目显式品牌词与业务标签，导致得分无法跨过高置信度门槛。
- **积极作用**: 门禁规则生效，将无把握的草稿拦截在 Low/Medium 档，未发生高置信度误判（0 误选）。
- **后续优化**: 可针对 `contracts/`、`split_replay/` 等交易特有路径增加局部特征提取，或者补全 `ai-trader` 的业务词库，提升自动化预选比例。

---

## 待办六：#3 提案标注历史“65/10”笔误溯源更正说明

- **背景**: 在此前关于 `#3`（`prop-1785870001205-b30e22`）的文字汇报中，曾出现将其初始打分误记为 `Sanya-project (High/65/10)` 的记录。
- **真实代码溯源结论**: 经可复现独立验证脚本 `scripts/verify-exact-scores.js` 严格对照，`#3` 在旧版 Bug 代码直读 SQLite 原始行（未解析 suggested_tags_json）时的真实分数为 **Sanya-project 60 分 vs ai-trader 52 分（Margin: 8）**。
- **“65分”的真实来源**: 真实分数为 65 分的是 `#5`（`prop-1785948786265-b1fa00`）在解析标签后的打分（`city-lord` 65 分 vs `ai-trader` 65 分，Margin: 0）。此前汇总文档在整理表格时将 `#5` 的 65 分误贴到了 `#3` 的位置，现已全面完成原生脚本输出比对与更正。


---

## 待办七：全库正式笔记（4,161 条）项目归属重推断建议清单审计 [BACKLOG-NOTES-SCAN-20260919]

- **扫描执行时间戳**：`2026-09-19T09:35:00+08:00`
- **执行方法**：严格采用留一法（Leave-One-Out, LOO）画像隔离技术，基于排除笔记自身后的全库样本动态维护各项目技术标签集与关键词空间，直接调用 `project-resolver.js` 官方原生打分引擎（严格锁定 `highThreshold=20, highMargin=8, medThreshold=14, medMargin=4`，绝不事后调参）。
- **数据库无害性自证**：
  - 扫描前 SHA256：`04DD12163CA6456C74BEEF776778AE4349C77AAF250008D74C504DB8D084F04B`
  - 扫描后 SHA256：`04DD12163CA6456C74BEEF776778AE4349C77AAF250008D74C504DB8D084F04B`
  - 校验结果：字节级完全一致（只读扫描，未发生任何 `UPDATE` / `INSERT`）。
- **全库统计分布**：
  - 扫描笔记总数：**4,161 条**
  - 当前归属与算法推断一致：**4,128 条 (99.21%)**
  - 不一致总数：**33 条 (0.79%)**
    - **High 置信度不一致**：**28 条**（全部为历史 Trae 会话记忆或早期架构决策，因多项目隔离建立前默认兜底被写入 `personal-vault`，包括 15 条 `personal-vault -> city-lord` 与 13 条 `personal-vault -> ai-trader`）
    - **Medium 置信度不一致**：**4 条**（仅作弱提示，不建议自动采纳）
    - **Low/None 置信度不一致**：**1 条**（证据不足，建议维持原状）
- **交付产物文件**（位于工作区根目录）：
  - `notes_full_scan.json` (2.66 MB, 4161 条全量结果)
  - `mismatch_high_confidence.json` (19.3 KB, 28 条高置信度待审清单)
  - `mismatch_medium_confidence.json` (3.0 KB, 4 条中置信度参考清单)
  - `mismatch_low_or_none.json` (556 B, 1 条低置信度清单)
  - `sample_high_confidence_mismatches.json` (6.9 KB, 随机抽样自证 10 条，种子 20260919)
  - `scripts/scan-notes-project-mismatches.js` (5.5 KB, 完整扫描脚本源码)
- **状态声明**：**待人工逐条审核确认后再执行修正，当前仅为建议清单，数据库未发生任何变更**。


### 批次修正执行状态记录（2026-09-19）
- **批次 1 (15 条 -> city-lord)**：已按批准执行完毕。
  - 备份文件：backups/vault_pre_mismatch_fix_20260919.db (SHA256: 04DD12163CA6456C74BEEF776778AE4349C77AAF250008D74C504DB8D084F04B)
  - 影响行数：notes 表 15 行，chunks 表 150 行
  - 审计留痕：audit_log id 1183 (manual_project_fix_batch1)
  - city-lord 笔记总数：48 -> 63
  - 执行后哈希：3A3855FA4F1CBDAD8B9C846D93A5AB6D80A378A735E20E068F5EC4D8CFE83C5F
- **批次 2 (13 条 -> ai-trader)**：已按批准执行完毕。
  - 备份文件：backups/vault_pre_mismatch_fix_batch2_20260919.db (SHA256: 3A3855FA4F1CBDAD8B9C846D93A5AB6D80A378A735E20E068F5EC4D8CFE83C5F)
  - 影响行数：notes 表 13 行，chunks 表 200 行
  - 审计留痕：audit_log id 1184 (manual_project_fix_batch2)
  - ai-trader 笔记总数：107 -> 120
  - 执行后哈希：DFEDC61B715D1C199102B66EB03C5DB783619E6011EA9D1285201D6CF30DEAEE
- **回滚保障**：统一回滚脚本 scripts/rollback-batch-fix.sql 已支持对 Batch 1 和 Batch 2 分别或联合回滚。
- **关联数据支持**：已输出 chunks_verification_detail.json，提供 28 条笔记各自分块分布的原生统计。

## 待办八：VPS 502 故障复盘、磁盘水位应急清理与第二阶段根治（备份轮转与查询优化） [INCIDENT-502-DISK-FULL-20260920]

- **故障发生时间戳**：`2026-09-20T05:37:14+08:00`
- **故障现象**：VPS (175.178.172.254) 外部访问 `https://avv.6543666.xyz` 持续返回 HTTP 502 Bad Gateway，MCP 客户端所有检索与归档调用断开。
- **排查与根因定性**：
  1. **现象真实边界**：VPS 本机 `curl 127.0.0.1:3000/api/health` 直接 `Connection refused`，证实故障位于 Node 服务本身而非外部反向代理；Cloudflare Tunnel 因无法连接本机 3000 端口向外网返回 502。
  2. **崩溃原因分析**：systemd journal 记录 Node 进程以退出码 1 陷入无限重启死循环（累计重启 660+ 次）。`ai-vault-error.log` 显示启动阶段崩溃根因为 `SqliteError: database or disk is full` (`SQLITE_FULL`)。
  3. **容量耗尽来源**：`df -h` 证实根分区 `/dev/vda2` 已用 38GB，可用仅剩 70MB（使用率 100%）。主因系历史遗留 967MB 未压缩数据库副本 `vault.db.bak-20260830023408`、旧版备份脚本通配符缺陷（仅匹配 `vault_*.db.gz`）导致 3.26GB 历史迁移非标命名备份（`vault-pre-*`、`vault.db.pre*` 等）永久无法被自动清理，叠加每日凌晨 03:00 生成的 577MB 全量备份，最终在 05:37 耗尽磁盘并使 SQLite 临时文件排序写入失败。
  4. **内存/OOM 排除**：系统物理内存空闲 3.0GB，内核 dmesg 无任何 OOM Killer 记录，systemd cgroup 无内存截断，彻底排除内存致死假说。

- **第一阶段应急恢复实施（2026-09-20）**：
  - 完整性校验：`gzip -t /opt/ai-vault/backups/vault.db.bak-20260830023423.gz` 退出码 0，校验通过。
  - 空间释放：安全删除 967MB 未压缩原件及 7 个超期历史备份文件（合计释放约 4.75GB）。
  - 水位恢复：磁盘可用空间从 70MB 恢复至 4.8GB（使用率降至 88%）。
  - 服务恢复：`systemctl restart ai-vault` 重启成功，本机与外网健康检查接口均恢复 200 OK，`db.ok: true`。

- **第二阶段根治实施（2026-09-21）**：
  - **P0 备份脚本重构 (`backup-vault.sh`)**：
    - 清理逻辑重构为基于文件修改时间（`mtime`）跨命名格式扫描所有 `.gz` 归档，彻底消除命名盲区。
    - 落实差异化保留策略：日常定时备份保留 7 天（`RETENTION_DAYS=7`），发布前快照保留 30 天（`PRE_UPDATE_RETENTION_DAYS=30`）。
    - 增加安全前置门禁：磁盘可用低于 10% 或低于 2048MB 时自动触发告警并阻断备份生成，防止挤爆系统盘。
    - 增加 `--dry-run` 预检模式并在生产环境隔离测试通过；手动触发生产真实备份验证耗时 40.8 秒，生成 `vault_20260921_011852.db.gz` (577MB)，命名与轮转完全一致。
  - **P1 SQLite 启动加载查询索引优化 (`store.js`)**：
    - 问题定位：`store.js:516` 原有查询 `ORDER BY datetime(updated_at) DESC` 因函数包装无法命中索引，执行计划显示 `SCAN notes` + `USE TEMP B-TREE FOR ORDER BY`，在全表构建磁盘临时排序文件。
    - 优化实施：确认 `updated_at` 为规范 ISO8601 字符串，改写为直接按字段排序 `ORDER BY updated_at DESC`。
    - 查询计划验证：`EXPLAIN QUERY PLAN` 证实优化后直接变为 `SCAN notes USING INDEX idx_notes_updated`，彻底消除临时 B-TREE 文件排序。
    - 索引溯源与冗余清理：经历史排查，`idx_notes_updated ON notes(updated_at DESC)` 早在 Phase 3 初始建表（commit `9db1f8a` / `store.js:186`）时即已定义，本次性能与消除全表临时排序的核心收益完全来自去除 `datetime()` 包装直接命中该原生索引；此前依指令创建的重复索引 `idx_notes_updated_at` 已执行 `DROP INDEX` 彻底清理，避免冗余维护开销。
    - 压测实效：
      - 单查询压测（5 次平均）：从 799.41 ms 降至 702.35 ms，查询提速 12.1%。
      - 服务热重启到健康就绪耗时（3 次平均）：从 7002 ms 缩短至 6477 ms，启动提速 7.5%。
      - 进程常驻内存（`rssMb`）：启动期从基准 631 MB 下降至 606 MB。
  - **容量预警与扩容决策**：
    - 拆解识别出 `/home/hermes/trading-desk` 占用 14GB 磁盘空间，AI Vault 备份稳态上限约 5.2GB~5.8GB。
    - 明确预警 10% 门禁为权宜之计，推演未来 1~3 个月内可用空间将再次逼近门禁线，建议用户在控制台对 VPS 系统盘实施扩容（40GB -> 80GB/100GB）或加挂专属数据盘。
