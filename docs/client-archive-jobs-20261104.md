# 浏览器本地文件夹后台归档：第一阶段设计与本地验收

> 历史记录：本文件保留首次验收的真实输出。第二阶段已补充客户端预筛选、令牌归属/配额、超时降批和保留期；当前交付与发布门禁以 `client-archive-release-20261104.md` 和 `client-archive-deployment-preflight.md` 为准。

日期：2026-11-04。标签：`["浏览器归档", "HTTP524", "后台任务", "隔离回归"]`。

## 范围与证据

本地分支 `codex/fix-client-archive-jobs`，本次不部署、不推送、不连接远程主机、不读取服务器令牌文件。所有测试服务设置独立 `AI_VAULT_DB`、`AI_VAULT_DATA_DIR`、随机测试环境 token。

全局 CLI `context --project ai-vault` 返回 found=true、confidence=0.7640；核对到旧 client-local 通道、分阶段上传提示和归档历史指纹的既有决策。主要证据：`note-1787514436871-1e8386d9`、`note-1787514436817-638a8ec6`、`note-1787514436729-cd224740`。置信度只代表检索排名；本次改动依据同时经过源代码核对。

旧代码事实：`public/index.html` 调用 `public/client-local-upload.js::uploadClientLocal`，把全部文件一次提交到 `POST /api/fs/scan-client`。服务端同步调用 `normaliseClientLocalFiles` → `projectScanFromFiles` → `archiveScannedProject` → 全量 `saveData`，归档结束才返回。用户提供的 1,849 个扫描文件、708 个候选、37 篇耗时 115.5 秒是问题背景，本次未连接生产复测这些数字。最初隔离 HTTP 回归对新接口得到 404，是缺少异步接口的基线，不冒充生产 524 复现。

## 接口

所有接口沿用原有 token / write scope / 60 req/min 限流。

| 方法与路径 | 请求与行为 | 返回 |
| --- | --- | --- |
| POST `/api/fs/client-jobs` | `{id, folderName, client, manifest:[{relativePath, bytes, hash}]}`；校验安全路径、扩展名、大小和完整清单，最多 1200 个候选 / 24 MiB | 202，持久化任务状态；同 ID 同清单幂等，不同清单 409 |
| POST `/api/fs/client-jobs/:id/batches/:batchId` | `{files:[{relativePath,content,bytes,modifiedAt}]}`，每批最多 20 个文件；8 MiB 解码请求体上限；内容需匹配清单 | 202；批次摘要相同复用回执，不同内容 409 |
| POST `/api/fs/client-jobs/:id/seal` | 上传完整后封存；失败/中断时复用已收内容，仅重新处理失败文件 | 202，排队后立即返回 |
| GET `/api/fs/client-jobs/:id` | 查询接收和执行结果 | 200，含 `state,total,received,processed,failures,files,archivedFiles,imported,project,error` |
| POST `/api/fs/scan-client` | 退役的同步入口，防止旧缓存页面继续启动长请求 | 410，提示刷新 |

任务接口位于旧全量数据加载之前，HTTP 内只做校验、接收和状态操作。客户端和任务路由都设置 25 秒期限；慢速请求体会终止，避免把 60 秒作为正常等待时间。客户端按请求体大小和 20 文件上限拆批，遇限流按 Retry-After 等待；等待时间不持有 HTTP 连接。

任务 ID 由文件夹、设备信息和排序清单 SHA-256 确定；清单内容指纹沿用已有来源摘录规范（移除 NUL，最多 30000 字符），升级为完整 SHA-256。524、网络异常或超时后先 GET 状态，确认已收的文件不重传；查不清状态时停止发送并显示可重试信息。页面重载后重新选择相同清单可重建同一任务 ID，不依赖内存中的批次回执。

## 数据结构与迁移

需要数据库 schema 变更：由 `client-archive-jobs.js` 在服务启动时执行四张表的幂等、增量 CREATE TABLE / CREATE INDEX。不会改写现有 notes / projects 表，也没有整表替换或快照外删除。现有实例升级前需备份数据库；本次只在新建隔离数据库中执行。

| 表 | 主键与用途 |
| --- | --- |
| `client_archive_jobs` | `id`；清单摘要、目录/设备信息、任务状态、总数、筛选计划、创建/更新时间、错误和新增笔记计数 |
| `client_archive_files` | `(job_id,relative_path)`；内容 SHA-256、字节数、摘录文本、文件状态、失败原因及实际 note_id |
| `client_archive_batches` | `(job_id,batch_id)`；持久化批次内容摘要，解决提交成功但响应丢失 |
| `client_archive_sources` | `(project_id,hash)`；项目内内容去重到实际 note_id，跨任务重试也复用 |

任务状态：`uploading → queued → running → completed/failed`；服务启动把遗留 queued/running 标记 interrupted，同时把未完成文件标记 failed 并说明可续传。上传中的任务保留 missing/uploaded，重选清单后继续上传。单进程后台消费器按任务串行处理，单文件之间让出事件循环；两个任务可以同时接收，但不会同时执行归档写入。当前设计针对既有单服务进程，未实现多个进程抢占任务的租约协议。

先用完整清单执行原有全局优先级筛选，最多 36 篇来源笔记，另有一篇项目档案。未选中文件标记 skipped，计入 processed，但不会标为 archived；并非每批各挑 36 篇。项目档案使用稳定 ID 更新；来源笔记以项目及内容 SHA-256 形成稳定 ID，同时兼容复用旧同步导入的相同来源笔记。文件内容变化会保留既有记录并生成新内容记录，不做快照差集删除。

每个文件的笔记写入、内容映射、完成标记、计数和审计在同一个 SQLite 事务中提交。只使用精确 INSERT / UPSERT / 带任务及路径条件的 UPDATE。后台执行包围在现有 `trackSaveStart/trackSaveEnd` 中，保留扫描避让和写入后静默保护；索引/向量更新不放进 HTTP 请求内等待。

## 前端与筛选

默认排除原有依赖/构建目录，并增加 `lib/`（含嵌套第三方子模块）、`.github/`、`third_party/`、`third-party/`、`out/`；`vendor/` 本来已经排除。浏览器与服务端共用 `public/archive-filter.js`。预览按顶层目录显示安全候选数量，根目录文件单列；取消勾选直接改变上传清单。进度显示接收数、处理数和失败数量，失败结束后列出路径及原因并保留重试入口。

## CodeGraph 结构核查

先执行全局 CodeGraph `sync .`，成功同步 3 个变动文件，再 explore `archiveScannedProject`、`uploadClientLocal`、`saveData`、`normaliseClientLocalFiles`、`isIgnoredDirectory`。输出只是线索，已结合实际代码和 rg 核对。

确认关联文件与调用方：

- `server.js`：旧 scan-client 路由；扫描/归档函数；调用同一归档函数的 `archiveWorkspaceProject`、fs/archive、workspace-projects/archive 和 GitHub 导入。后几条入口未改变其同步协议。
- `store.js`：saveData 精确 UPSERT；新增 listProjects 避免任务规划加载全部笔记。
- `public/client-local-upload.js`、`public/index.html`：上传入口、按钮状态、进度及目录选择；HTML 调用方额外用 rg 确认。
- `public/archive-filter.js`、`public/client-directory-scan.js`、`public/client-archive-history.js`：共用过滤、浏览器目录遍历、已归档指纹；后两者只核对调用关系，没有修改。
- `tests/regression/client-local-upload.js`、`tests/regression/client-directory-scan.js`：图中关联的回归；另核对并更新 `client-upload-button-state.js`、`location-fs-api.js`。

CodeGraph 的通用词匹配还带出 discord-bot、model-pool、auto-bridge 和 heap-budget 等无关文件，经核对不属于本次改动。新增实现 `client-archive-jobs.js`、隔离 fixture `tests/fixtures/client-archive-server.js` 和 HTTP 回归 `tests/regression/client-archive-jobs.js`。改后 rg 确认旧 `clientLocalArchiveInFlight`、`archivedFilesFromExistingNotes` 无残留；旧 scan-client 仅保留 410 兼容入口和历史测量脚本。

## 验证与边界

验收命令：`node tests/regression/client-archive-jobs.js`。测试创建隔离目录的 1000 个真实文本文件，经实际前端上传器、HTTP 代理、实际服务路由和 SQLite 存储路径执行，未 mock 归档结果或检索算法。代理实际设定 100000ms 截止，另有对照请求确认它会返回 524；批请求各自延迟约 2.1 秒，使整个上传跨度超过 100 秒。这是可控传输故障实验，不代表生产性能基准，也没有调用生产服务。

覆盖：提交成功后丢响应、部分请求体断线、批次重复/冲突、跨新任务内容去重、非法路径/依赖目录拒绝、失败文件续传（隔离库触发器制造真实 SQLite 错误）、并发接收两个任务并以审计事件核对串行执行、执行中杀进程及重启续传。原始执行数据保存在 `artifacts/client-archive-jobs/stdout.txt`，逐请求完整耗时保存在同目录 `http-trace.json`；正式结果只引用该真实输出。

额外验证：上传器边界测试覆盖 524 的 HTML 错误响应与超时后先查状态（此处使用 mock，仅属边界断言，不用于真实验收指标）；目录预览通过 vm 执行生产 renderer，核对计数、取消勾选及全取消后的按钮禁用；扫描、历史、中文大小校验和 location/fs API 回归通过；全部内联脚本语法解析通过。location/fs fixture 使用隔离的 3800 篇既有笔记，验证本地/SSH mock 扫描身份和旧接口 410；没有实际 SSH 连接。

运行环境为 Windows，Linux 路径和共用启动代码已检查，尚未在 Linux 实机执行。本次未做浏览器手工交互验收；目录与进度 renderer 执行测试已覆盖相应 DOM 状态。任务暂存数据没有自动淘汰策略，会保留供续传使用。

## 同步状态

GitHub：只在本地分支修改，未提交、未推送。开始时已存在大量无关修改，全部保留。`origin/main..main` 原有待推送提交完整清单：

```text
d68b664 test(cli): add regression test for CLI hardening v2 (health/vectors deprecation and fast-fail)
e565f15 docs(agents): clarify production VPS host 119 vs legacy 175
```

VPS：本次功能将来需要同步，但按用户要求本次未执行。发布预案等待用户批准后另出。

双端文档：README.md 和 DEPLOY-VPS.md 已同步迁移说明；无新增依赖、环境变量、启动参数；Windows start.bat/setup-autostart/watchdog、Linux systemd/Docker/health-check/backup 脚本无需改动。本地已验证启动行为，未声称 Linux 实机验证。

## 最终端到端原始 stdout

以下内容由已完成执行的 stdout 文件原样提取。

```text
[ISOLATION] C:\Users\a2515\AppData\Local\Temp\vault-client-jobs-TwQbpg
[FAULT_INJECTION] severing connection AFTER real batch commit; client must GET status
[REAL_ALGO_CALL] {"scenario":"1000_files_100s_proxy_response_loss_repeat","jobId":"client-a1563022ed4cc5f5da18b9c85ee43c6530381f14fc8fb7fc3b2f9a6eee9f1329","state":"completed","total":1000,"processed":1000,"imported":37,"archivedFiles":36,"storedNotes":37,"totalMs":108190.64510000001,"failures":[]}
[REAL_ALGO_CALL] {"scenario":"resume_partial_body_duplicate_batch","state":"completed","total":2,"processed":2,"imported":3,"failures":[]}
[REAL_ALGO_CALL] {"scenario":"new_job_same_content_hash_dedupe","state":"completed","imported":0,"duplicate":true,"archivedFiles":[{"relativePath":"docs/a.md","hash":"04e87a6e37afaa224bb33ae91c51e2b1e923f66c3d5d27715e6da2ee10636364","noteId":"client-source-2835824ab73a502499aca711fbbea773e12b95e63221526df6a0f9d60996c7b4","archivedAt":"2026-11-04T06:06:56.405Z"},{"relativePath":"docs/b.md","hash":"4edff6a8fe7845cf999006f925091c47e40890706ddc2e04c4f182ab4af3d912","noteId":"client-source-4a7015178af9f1977786c91ac886c7a16343cb7d7ba95b4f48d3a32f0fdf3553","archivedAt":"2026-11-04T06:06:56.405Z"}]}
[REAL_ALGO_CALL] {"scenario":"failed_file_retry","before":{"state":"failed","failures":[{"relativePath":"docs/fault.md","error":"isolated injected storage failure"}]},"after":{"state":"completed","processed":2,"failures":[],"imported":3}}
[REAL_ALGO_CALL] {"scenario":"two_concurrent_jobs_serial_worker","jobs":[{"id":"test-f17f65b9ae4ea83dfae994fcaa9f9f71","state":"completed","processed":2},{"id":"test-3991acafd6d1402c6f4e2d72a963bad4","state":"completed","processed":2}],"events":[{"action":"client_archive_started","resource_id":"test-f17f65b9ae4ea83dfae994fcaa9f9f71"},{"action":"client_archive_finished","resource_id":"test-f17f65b9ae4ea83dfae994fcaa9f9f71"},{"action":"client_archive_started","resource_id":"test-3991acafd6d1402c6f4e2d72a963bad4"},{"action":"client_archive_finished","resource_id":"test-3991acafd6d1402c6f4e2d72a963bad4"}]}
[REAL_ALGO_CALL] {"scenario":"restart_resume","beforeRestart":"running","afterRestart":"interrupted","finalState":"completed","processed":36,"total":36,"storedNotes":37,"distinctHashes":37}
[REAL_HTTP_RESULT] {"requests":100,"maxRequestMs":2133.5941999999923,"acceptedBatchRequests":58,"proxyCutoffMs":100000,"control524":1,"workload524":0}
[TRACE_FILE] C:\Users\a2515\AppData\Local\Temp\vault-client-jobs-TwQbpg\http-trace.json
PASS isolated client archive jobs HTTP regression
```
