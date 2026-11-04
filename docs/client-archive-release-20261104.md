# 浏览器本地文件夹归档：发布准备与验收

Vault 已检索并核对既有 hook2 证据 `note-1793241233546`（其中生产025a8e7是旧快照，已以本次真实health/Git核对更新）；此前功能记录为 `note-1793772632010`。

日期：2026-11-04。标签：`["HTTP524", "发布准备", "隔离回归", "数据库迁移"]`。

本次不部署、不推送、不连接 175、不读取服务器令牌文件。只读访问 119 用于核对生产 Git/监听信息、备份目录及下载已有备份，没有运行远端隔离实例或重启生产服务。完整发布预案见 [部署与回滚预案](client-archive-deployment-preflight.md)。

## 1. 分支基线与提交隔离

开发分支 `codex/fix-client-archive-jobs` 起点是 `6df0e414e5c0e9ba52f5ededb98d8f5277297202`，继承了其他开发工作，不能整分支直接发布。与当前生产的 merge-base 是 `025a8e798e3905527e262bd73c9f1b15bec9f1bf`。

本次从真实域名 health 核对运行 version=09ffd66，再以 avault 身份只读核对生产 `/opt/ai-vault/app` 的 HEAD=`09ffd6632656e0228919ca5711023b7e8938e179`、工作区干净；该 PID 3318247 实际监听127.0.0.1:3001。生产没有指向当前 HEAD 的本地可见部署标签，所以新建**仅本地观察标签** `production-observed-20261104-09ffd66`，不把观察日期冒充部署日期。

发布分支 `codex/release-client-archive-jobs` 从这个标签开始，只 cherry-pick 本功能的逻辑提交，不带开发分支继承的 AGENTS/CLI/其他修复。提交分为：任务模块、server+store、上传器+页面+过滤、测试、文档。测试提交中特别排除了工作区此前已有的 location-fs-api 临时目录调整；它仍留在开发工作区，不进入本功能提交。其他既有修改、未跟踪文件均未提交或清理。

功能前三个提交的原始 git range-diff 已核对完全等价：

```text
1:  6ca804d = 1:  fab70ba feat(archive): persist serial client import jobs with idempotency and retention
2:  cdc3203 = 2:  aa74f52 feat(server): expose bounded client job APIs with token ownership
3:  88992e3 = 3:  cdcb891 feat(web): preselect source files and resume adaptive batch uploads
```

测试对应开发 `67720cc`、发布 `1b02d79`。最终含文档的完整 SHA、五个提交的 git log、补丁等价检查和干净发布工作区状态在本地 `artifacts/client-archive-release/release-manifest.json` 及 `git-log.txt` 冻结；该 manifest 是部署审批对象，不使用会移动的分支名替代完整 SHA。

## 2. 设计问题的明确答案

| 问题 | 当前实现 |
| --- | --- |
| 每批文件/字节上限 | 最多20文件；浏览器目标 JSON ≤1 MiB，单个合法文件可独立一批（JSON绝不超过7 MiB）；服务端限制解码后 JSON ≤8 MiB、正文合计≤4 MiB。单文件原正文≤180000字节，实际20文件自然上限更低 |
| 25秒超时如何重试 | 请求期限25秒；超时/524/断线先GET任务状态。已收不重传；仅把确认未收文件放回队列，文件数和字节预算减半（20→10→5→2→1，字节最低128 KiB），递增退避，最多4次降批；单文件仍失败或状态查不清则停止并保留任务供手工重试。不会重发已确认提交的整批 |
| 正文暂存位置 | `client_archive_files.text` 存储摘录正文：沿用原有去NUL、最多30000字符规范，不是无限保存原文件；SQLite没有新增正文加密层 |
| 处理完如何清理 | 每个成功文件在笔记/内容映射/完成标记同一事务内置text=NULL；未选入文件规划后清空。失败文件保留正文供续传。完成的知识笔记按原知识库生命周期保留，不随任务清理 |
| 保留期 | 上传中/失败/中断任务闲置7天后过期并清正文；完成/过期后元数据保留30天。每小时按任务ID最多处理20个过期和20个保留期删除，启动也执行一次，积压可能延后清理。client_archive_sources是笔记去重索引，随知识保留，不随任务TTL删除；浏览器既有归档历史和任务ID映射仍随localStorage保留，不存正文，任务过期重试时清理对应ID映射 |
| 清理是否缩库/安全擦除 | 清理是精确UPDATE和显式deleteExpiredJob带审计，不是物理擦除；SQLite空闲页/WAL和既有备份可保留旧字节，不自动VACUUM，不承诺数据库文件立即缩小 |
| 令牌权限/归属 | 全部新任务接口需write/admin；沿用60请求/分钟限流；任务只能由创建令牌读取/操作，其他令牌即使猜到ID也返回404，read令牌403。不能把project_id或该机制描述为企业多用户ACL |
| 编号是否不可猜 | 浏览器使用crypto.getRandomValues生成256位随机ID，在发送创建请求前持久化到localStorage；清单摘要仅用作本地查找键，不再直接充当可推算的任务ID。HTTP身份校验与任务归属仍是授权边界 |
| 单任务上限 | API最多1200个安全文本文件，原正文合计≤24 MiB；普通页面预筛选后最多36个正文上传。清单请求≤512 KiB |
| 每令牌并发 | 最多2个未完成任务（uploading/queued/running/failed/interrupted计入）；其他令牌独立计数。服务端单进程消费器全局逐任务串行；不支持多进程抢占租约。失败任务需续传完成或等待闲置过期以释放配额 |

### 为什么可以在客户端预选

原有排序规则只依赖相对路径（README、依赖清单、docs/architecture/design等、入口文件、其余），按路径排序打破同优先级；大小用于安全准入，不参与语义评估。空白正文仍会在最终生成来源笔记时排除。因此已把原服务端路径优先级移至共享 `public/archive-filter.js::filePriority/selectArchiveFiles`，服务端和浏览器调用同一实现。

页面先按目录勾选、归档历史和安全规则过滤，再选择最多36个文件；显示**“将归档 N 篇来源笔记，并更新 1 篇项目档案”**，并说明去重/不可读/空白可能使实际新增数更少。上传器仅读取并上传选定文件，未选中的正文不再发给服务器。包描述等项目档案信息仅从实际上传文件中提取，不额外偷偷上传未选中的package文件。没有引入LLM筛选。

1000文件测试分两类，不能混称：默认优化场景输入1000候选、只上传36；显式压力配置把客户端maxNotes提高到1000，仅用于隔离验证完整的1000文件分批传输，服务端仍按全局36规则写来源笔记。生产金丝雀保持默认规则。

## 3. Linux 可用性与备选方案

本机WSL只注册docker-desktop；运行时报告磁盘只读回退、没有node，只有docker客户端。Docker Linux engine的命名管道不存在。因此没有Linux HTTP/1000文件执行结果，也不冒充Linux通过。可用性原始输出见 `artifacts/client-archive-release/platform-availability.txt`；没有安装环境、修复磁盘或启动远端实例。

按要求只起草119隔离验证方案：/var/tmp唯一目录，独立回环端口（示例43127，fixture端口0独立分配），独立临时数据库/随机测试环境token；由avault在独立transient systemd单元运行，nice15、CPUQuota50%、MemoryHigh1536M、MemoryMax2G、TasksMax96、IOWeight10、900秒运行上限。执行相同回归和真实100秒代理，保存RSS/CPU/原始stdout。详细步骤及安全边界见预案第10节；它是部署前待完成门禁，尚未执行。

## 4. 最新生产备份副本迁移与回滚A

只读核实当时最新备份为 `/opt/ai-vault/backups/vault_20261104_030001.db.gz`，739548321字节，SSH端sha256与本地下载一致：`bfeec3ec8cebf0f40f04b3f297ce557f8a0fa6b5b205d589de61f33502e1aa53`。下载已有备份，没有在生产上创建备份或打开生产令牌文件。

`scripts/verify-client-archive-migration.js` 流式解压为pristine副本，再复制到单独migration.db；原压缩文件前后SHA一致。实际执行新模块DDL、检查原有计数和完整性，再启动候选服务并通过真实任务API创建已完成哨兵；随后旧生产09ffd66启动同一副本，比较四张新表的结构与全部行SHA-256摘要，确认旧代码没有改写新表。新、旧服务都只监听临时端口，使用新生成测试token和独立DATA_DIR。

所有耗时、库体积与健康信息均由真实路径自动提取；原始输出见 `artifacts/client-archive-release/migration-stdout.txt` 和 `migration-result.json`。启动时间定义为fork至health HTTP200，**不包含整个向量预热完成**；这是Windows副本演练，不能代替Linux验证。建表体积变化在启动哨兵任务前测量，不混入后续测试笔记/令牌写入。

## 5. 完整回归对比口径

以当前生产标签下全部109个已跟踪测试入口（tests根及tests/regression中的.js）为基准，各自使用生产树/发布树的测试版本运行。每个测试独立DB、DATA_DIR、随机测试token和临时目录；每个进程120秒截止，退出码非0与超时严格区分，不因提前打印PASS就把挂起判为通过。为遵守不碰生产/令牌的约束，两端使用同一预加载守卫：禁止真实远程进程和非回环HTTP，禁止沙箱外DB写入和外部.vault-token读取。受这些限制的既有失败保留为基线，不改测试伪造通过。

按要求只报告新增FAIL（生产PASS→候选FAIL）与PASS→TIMEOUT，不展开相同的既有失败/超时；完整逐项原始日志及退出状态仅作可追溯证据保存在 `artifacts/client-archive-release/comparison/`。新增功能测试（auth HTTP、policy、默认预选及1000压力场景）另行执行，不能与生产不存在的测试做虚假的“回归改善”比较。

## 6. CodeGraph 与变更范围

本轮先sync，再explore uploadClientLocal、createClientArchiveJobs和workspaceFilePriority，结合代码核对。涉及：client-archive-jobs.js；server.js路由、扫描优先级与后台回调；store.js轻量项目读取；public/client-local-upload.js、public/index.html、public/archive-filter.js；关联前端/HTTP/目录扫描/归档历史回归。public/client-directory-scan.js和public/client-archive-history.js只核对，没有改动；通用词引出的discord-bot等不纳入。

新增验证工具 scripts/compare-client-archive-release.js、scripts/verify-client-archive-migration.js 和隔离fixture/守卫；测试按逻辑独立提交。README.md、DEPLOY-VPS.md及两份当前说明/预案同步维护。无新增依赖、环境变量或启动参数；Windows start.bat/setup-autostart/watchdog、Linux systemd/Docker/health-check/backup现有脚本不需改动。Linux行为尚未实机验证，不声称两端均已实测。

## 7. 同步状态与停止点

GitHub：所有功能提交及发布cherry-pick仅本地，未推送。生产：未部署，未执行远端隔离方案；Linux门禁待后续授权。双端文档：已同步说明schema、前端、保留期、令牌限制及恢复行为。发布预案沿用hook2顺序，包含两个独立备份目录、重启前再备份、python3完整性检查、真实域名20→200→约700目录金丝雀及故意断线恢复。交付后停止，等待明确批准，不自动制作/传输部署bundle或更新生产。

main自身与origin/main之间原有待推送清单（本功能不在main）：

```text
d68b664 test(cli): add regression test for CLI hardening v2 (health/vectors deprecation and fast-fail)
e565f15 docs(agents): clarify production VPS host 119 vs legacy 175
```

## 真实执行原始 stdout

### 发布分支 HTTP / 1000 文件验收

```text
[ISOLATION] C:\Users\a2515\AppData\Local\Temp\vault-client-jobs-6OFrlQ
[FAULT_INJECTION] severing connection AFTER real batch commit; client must GET status
[REAL_ALGO_CALL] {"scenario":"1000_files_100s_proxy_response_loss_repeat","jobId":"client-0abc6f43947ceef95e312b48ad6e9e7305c16a22885481576627a6455297a359","state":"completed","total":1000,"processed":1000,"imported":37,"archivedFiles":36,"storedNotes":37,"totalMs":108794.3373,"failures":[]}
[REAL_ALGO_CALL] {"scenario":"default_client_preselection_and_body_cleanup","localCandidates":1000,"uploaded":36,"archived":36,"stagedBytes":null}
[REAL_ALGO_CALL] {"scenario":"resume_partial_body_duplicate_batch","state":"completed","total":2,"processed":2,"imported":3,"failures":[]}
[REAL_ALGO_CALL] {"scenario":"new_job_same_content_hash_dedupe","state":"completed","imported":0,"duplicate":true,"archivedFiles":[{"relativePath":"docs/a.md","hash":"04e87a6e37afaa224bb33ae91c51e2b1e923f66c3d5d27715e6da2ee10636364","noteId":"client-source-2835824ab73a502499aca711fbbea773e12b95e63221526df6a0f9d60996c7b4","archivedAt":"2026-11-04T07:55:02.644Z"},{"relativePath":"docs/b.md","hash":"4edff6a8fe7845cf999006f925091c47e40890706ddc2e04c4f182ab4af3d912","noteId":"client-source-4a7015178af9f1977786c91ac886c7a16343cb7d7ba95b4f48d3a32f0fdf3553","archivedAt":"2026-11-04T07:55:02.644Z"}]}
[REAL_ALGO_CALL] {"scenario":"failed_file_retry","before":{"state":"failed","failures":[{"relativePath":"docs/fault.md","error":"isolated injected storage failure"}]},"after":{"state":"completed","processed":2,"failures":[],"imported":3}}
[REAL_ALGO_CALL] {"scenario":"two_concurrent_jobs_serial_worker","jobs":[{"id":"test-83e930d293f6071ac9305328c977e4e6","state":"completed","processed":2},{"id":"test-5a0fd91ffe591bdd2efb4e0c8187ce4b","state":"completed","processed":2}],"events":[{"action":"client_archive_started","resource_id":"test-83e930d293f6071ac9305328c977e4e6"},{"action":"client_archive_finished","resource_id":"test-83e930d293f6071ac9305328c977e4e6"},{"action":"client_archive_started","resource_id":"test-5a0fd91ffe591bdd2efb4e0c8187ce4b"},{"action":"client_archive_finished","resource_id":"test-5a0fd91ffe591bdd2efb4e0c8187ce4b"}]}
[REAL_ALGO_CALL] {"scenario":"restart_resume","beforeRestart":"running","afterRestart":"interrupted","finalState":"completed","processed":36,"total":36,"storedNotes":37,"distinctHashes":37}
[REAL_HTTP_RESULT] {"requests":107,"maxRequestMs":2204.9638000000014,"acceptedBatchRequests":60,"proxyCutoffMs":100000,"control524":1,"workload524":0}
[TRACE_FILE] C:\Users\a2515\AppData\Local\Temp\vault-client-jobs-6OFrlQ\http-trace.json
PASS isolated client archive jobs HTTP regression
```

### 最新备份副本迁移 / 回滚 A

```text
[REAL_MIGRATION] {"ms":97.04329999999999,"bytes":1251901440}
[REAL_PRODUCTION_COPY_REHEARSAL] {"backup":"D:\\Temp\\ai-vault-prod-backup-vaK3tA\\vault_20261104_030001.db.gz","backupSha256":"bfeec3ec8cebf0f40f04b3f297ce557f8a0fa6b5b205d589de61f33502e1aa53","beforeBytes":1251856384,"afterMigrationBytes":1251901440,"byteDelta":45056,"addedTables":["client_archive_batches","client_archive_files","client_archive_jobs","client_archive_sources"],"notesBefore":4642,"notesAfterMigration":4642,"chunksBefore":177764,"chunksAfterMigration":177764,"startups":[{"label":"candidate","startupMs":2356.31170000002,"health":{"ok":true,"service":"ai-vault","version":"1b02d79","pid":50028,"startedAt":"2026-11-04T07:58:18.169Z","apiContractVersion":1,"memory":{"heapUsedMb":355,"heapTotalMb":451,"rssMb":534},"db":{"ok":true},"pendingActiveMissingChunks":0}},{"label":"rollback-A","startupMs":2506.460999999952,"health":{"ok":true,"service":"ai-vault","version":"09ffd66","pid":48104,"startedAt":"2026-11-04T07:58:22.944Z","apiContractVersion":1,"memory":{"heapUsedMb":364,"heapTotalMb":450,"rssMb":533},"db":{"ok":true},"pendingActiveMissingChunks":0}}],"rollbackANewTablesUnchanged":true,"sentinelDigest":"3ef89af1b658cd8e0c6b470a4453a5da5007f36f60308d0916233ceb24bcff57","integrity":[{"integrity_check":"ok"}]}
PASS latest production backup migration and rollback A
```

### 完整回归差异原始 stdout

```text
[REAL_REGRESSION_DELTA] {"tests":109,"newFailures":[],"passToTimeout":[]}
```

只报告差异：无新增失败，无PASS变超时。并不表示全部既有测试通过；两端同样受隔离守卫、环境及现有后台句柄影响的失败/超时均未隐藏或改判。
