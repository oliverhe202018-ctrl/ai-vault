# 向量诊断：2026-10-07

## 证据与边界

本报告只描述原始输出中可复核的结果。用户未提供实际按钮操作的 HTTP 响应或堆栈，因此没有把故障注入复现等同于用户现场故障。真实生产库只读；历史应用导出到 Windows 临时目录，`AI_VAULT_DB`、缓存、实例标识及数据目录全部指向临时目录。历史依赖统一复用当前 `node_modules`，这验证应用逻辑差分，不验证历史安装出的二进制 ABI。历史启动输出的 token 行在产生时被过滤，未写入交付文件。

Vault 返回《AI Vault 网页稳定性、开机守护与向量索引修复总览》（note-1786274161866，正文 project_id: personal-vault），仅作历史参考；没有以上四个候选提交导致当前错误的明确证据。现场状态以本次原始输出为准。

## 入口与精确复现

界面重建操作对应 `POST /api/index/rebuild-vectors`。历史接口先 `buildIncremental`，再 `rebuildVectorsAndAutoLinks`，后者再次 `buildIncremental`。启动后台初始化也会调用后者。该路径不调用 `saveData`；空 ID 笔记是否致错不能仅由全库中有空 ID 推断。

`node scripts/vector-version-probe.js` 是缓存缺失、网络故障边界注入复现。其输出明确标记 `HISTORICAL_PATH_NETWORK_FAULT_INJECTION` 和 `HISTORICAL_HTTP_NETWORK_FAULT_INJECTION`。它调用实际 store、embedder、vector-store 及 HTTP 路由；注入点是 `global.fetch` 拒绝，错误逐字为 `PROBE_INJECTED_NETWORK_UNAVAILABLE`。这不是一次真实网络故障或真实嵌入验证。

原始文件：

- `artifacts/2026-10-07/vector-version-probe.txt`：四个候选与各自父提交，共八次，全部 `status:200`、`success:true`、`total:0`、`reason:"embedder unavailable"`。
- `artifacts/2026-10-07/vector-version-real-probe.txt`：同八次使用复制到临时目录的真实缓存，`REAL_HISTORICAL_EMBED_CALL` 与 `REAL_HISTORICAL_HTTP_CALL`，真实嵌入 `dimension:512`，HTTP 200，`vectorRowsAfter.count:1`。此小样本不证明生产全库没有其他缺向量问题。
- `artifacts/2026-10-07/vector-earliest-and-fixed-probe-final.txt`：首次引入提交及修复中工作区的同一故障复现。
- `artifacts/2026-10-07/vector-existing-hash-missing-real.txt`：真实嵌入后，在隔离库精确移除该向量及 chunk 的 embedding BLOB，保留笔记、chunk、内容哈希；旧代码再次 HTTP 200、`changed:false`、`total:1`，实际 `vectorRowsAfter.count:0`。修复中工作区同输入得到 `expected:1,actual:1,missing:0`、`vectorRowsAfter.count:1`。这是实际 HTTP + 实际嵌入链路的差分，缺向量状态由隔离数据库主动构造，不是用户生产状态的完整重放。

执行后清理脚本生成的两个临时导出组中的十个 ONNX 模型副本，避免测试占满系统盘；隔离数据库及原始 stdout 保留。清理使用上述执行结果里已知的两个绝对目录和固定模型文件名，不做递归目录删除。可重跑脚本再次生成同场景。

## 提交归因

`git log --format='%H %s' -S 'embedder unavailable' -- vector-store.js` 的原始结果见 `artifacts/2026-10-07/vector-failure-origin.txt`：

```text
9db1f8a6f308c23c01bf8fae4333572a1a8db662 Phase 3: SQLite 迁移 + 远程访问 + 跨设备同步 + 外部桥接
```

父提交 `69c611da0a09ac555e0d1be064be4c65b26ae1a3` 的实测输出为 `vectorStore:false,store:false,routePresent:false`；`9db1f8a` 的真实 HTTP 路由在故障注入下返回 200 成功但没有创建向量。故静默假成功在索引功能首次出现时已存在，不能归因于 `64a0012`、`511b07e`、`f0d753f` 或 `3f01de9`。这是已确认代码缺陷的首次提交，不代表已完整对应用户现场未提供的具体错误。

同一缓存空、网络边界失败输入，在修复中工作区的 `POST` 空 JSON `{}` 返回 500。响应错误逐字为 `Embedding unavailable or invalid: 模型加载失败：PROBE_INJECTED_NETWORK_UNAVAILABLE; expected 512, received 0`；`vector_sync_failures` 中实读 `operation:"api_repair"`。此验证没有通过 force 拒绝路径误当成功修复。

## 本地健康与差距

原始文件 `artifacts/2026-10-07/vector-local-readonly.txt`：Node `v24.15.0`，ABI `137`，better-sqlite3 `11.10.0`，`vec_version()` 为 `v0.1.9`，虚拟表 `embedding FLOAT[512]`。四张影子表原始行数在该文件，`chunk_embeddings_rowids` 是向量行数，其他影子表是内部块及元数据，不能当成四份独立向量数。

`chunks:140424`；`chunk_embeddings_rowids:135733` 的净差 4691 不等于待补数。关联后的 `vectors:124985`、`missing:15439`、`missing_expired:14306`、`missing_active:1133`、`missing_empty_id:0`、`missing_orphan:0`。影子表中有 10748 条不属于当前 chunks 的向量行（135733 − 124985），因此净差为 15439 − 10748。已失效笔记继续遵守有效期规则；待补范围应由有效笔记对应的缺向量 chunk 直接查询确定，禁止用净差反推。

空 ID 笔记原始计数为 2048，但本次缺向量 chunk 的 `missing_empty_id:0`，不能把缺口解释为这些空 ID 笔记。`vector_sync_failures:0` 不能证明没有发生模型加载失败，因为旧路径没有为模型不可用记录失败。

`artifacts/2026-10-07/native-lock-diff.txt` 为 `3f01de9^..3f01de9` 的原始 lock diff，新增 codegraph 及六个平台可选包；better-sqlite3/sqlite-vec 的条目没有在该提交 diff 中变化。依赖新增本身不能证明 sqlite 原生 ABI 受损。

## VPS 只读现场

命令脚本 `scripts/diagnose-vector-vps-readonly.ps1`，原始输出 `artifacts/2026-10-07/vector-vps-readonly.txt`。先复核 `/opt/ai-vault/data.pending_delete_after_24h/vault-remote-hosts.json`，SSH 目标和允许根目录与当前本地权威配置一致。

`ActiveState=inactive`、`SubState=dead`、`ExecMainStatus=0`；ExecStart 仍为 `/opt/ai-vault/app/server.js`，实际代码目录位于 `app.pending_delete_after_24h`。`curl` 到本机 3000 端口连接失败，无法获得索引接口 HTTP 错误或当前服务堆栈；这是服务不可达，不能描述为索引接口静默失败。没有执行重启、迁移或回填。

Python 用 `mode=ro&immutable=1` 打开数据库，并从现有 sqlite-vec `.so` 加载扩展。原始 `vec_version` 输出为 `v0.1.9`；`notes:4247`、`chunks:174598`、`chunk_embeddings_rowids:141571`、`empty_note_ids:0`、`vector_sync_failures:0`，向量维度仍为 512。VPS 数据状态已不同于 9 月 29 日线索。

缓存目录仍存在，含 config、tokenizer_config、tokenizer 和 `model_quantized.onnx`（24010842 bytes）；没有证据显示模型缓存已被清理。对 Hugging Face 的本次只读 HEAD 连接失败（原始 curl 输出在文件），这可能阻塞缓存缺失时的下载；未在 VPS 运行推理，因此不宣称四个文件已通过完整模型加载验证。

`df` 显示 2.9G 可用，`free` 的原始值见文件，heap 配置 `--max-old-space-size=2560`。当前没有 `SQLITE_FULL` 的现场证据。嵌入内部批次 8、旧向量增量批次 32，旧代码没有模型下载/推理的明确超时控制。

VPS 检查前后主数据库 SHA256 都为 `6519f8a86054e06f9830428cfafb9a254681604e60f42e3ef41789e74408de1f`；WAL 前后都为 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`。本地真实库前后哈希由任务主报告统一给出。

## 尚未完成的独立验收

真实生产库/VPS 都没有回填。修复后副本回填、检索基准、健康接口与界面回归由任务二主报告列出。VPS 恢复服务需要单独批准，因为涉及写操作和服务重启。本次不推送、不部署。

## 本地启动日志、哈希与交付状态

现存原始启动错误保存于 `artifacts/2026-10-07/local-startup-native-error.txt`：`ERR_DLOPEN_FAILED`，模块为 ABI 137，日志中的 Node v22.23.2 需要 ABI 127。本次只读加载使用 Node v24.15.0 / ABI 137 并成功加载 better-sqlite3 与 sqlite-vec。没有修改 watchdog、重装本机原生依赖或重启真实服务，因此现存错误日志不等同于本次命令行环境的加载失败。

真实库测试前与任务二验证后文件见 `db-hashes-before.json`、`db-hashes-after-vector.json`（同目录）。DB、WAL、SHM 三个文件逐一 SHA256 相等；主库值逐字为 `4AD203E1F4469D3B39B5D6D047001E504C85F3D037B2CE812F4291782F48D2B3`。任务一也独立记录原库测试前后哈希，最终统一哈希再检查见 `db-hashes-final.json`。

修复追加 `vector-health.js`；HTTP 健康接口、干跑、备份后分批修复、错误 500 与 vector_sync_failures 记录；UI 持续显示错误、进度与中断按钮。启动不装载全量向量，不自动回填；查询按需加载嵌入模型。后台新建/编辑先备份，事务中复核笔记内容哈希、项目与有效期，再显式失效该笔记旧向量并分块；所有状态更新均精确，不回写 notes 快照。并发任务互斥；推理后在写事务内再次复核 hash 和有效期。无分块笔记另外在干跑 chunkPlan / plannedNewChunks 列出，不能用 coverage.missing 当全部预计分块数。

回填及验收见 `docs/vector-verification-2026-10-07.md`，最新 unit / HTTP 输出见 `task2-verify/unit-latest.stdout.txt`、`task2-verify/index-status-latest.stdout.txt`。原有空 ID / audit 触发器、vec0 原子覆盖和空增量播种保护回归输出分别为 `null-id-regression-output.txt`、`vec-overwrite-regression-output.txt`、`vec-seed-regression-output.txt`。所有向量指标只来自标记真实路径的原始输出，固定向量仅作单元边界。

归档队列已调用 get_archive_queue 只读检查，原样待确认 proposal 保存于 `archive-queue-check.json`。本次禁止写真实库，因此结论作为已提交文档和本地归档草稿保留，没有向生产调用 save_memory / propose_archive。

【同步状态】
GitHub：本次功能独立本地提交，待批准；完整待推送清单见 `artifacts/2026-10-07/pending-commits.txt`。未推送。
VPS：需要代码同步、服务路径核对、备份及重启；未执行，用户要求任何写入/重启/重建单独批准。没有恢复已改名的目录或写远端 DB。
双端文档：README.md / DEPLOY-VPS.md 同步补充向量启动、诊断、干跑、备份、资源和 Node ABI 验证行为；既有 Windows/Linux 启动参数及 .env.example 无需改动。接口行为已在隔离 HTTP 测试验证，未作 VPS 重启验收。
