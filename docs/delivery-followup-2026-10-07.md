# 2026-10-07 交付核验补充

## 权限与取证范围

VPS 仅执行目录枚举、stat、sha256sum、读取脚本/cron/systemd/journal、findmnt 与 gzip -t。SSH 目标和扫描根来自本机及远程 vault-remote-hosts.json：vps-main，允许 /opt/ai-vault。没有复制、改名、重启、迁移、重建依赖或索引。异盘复制还需单独批准目标路径并加入权威配置。没有推送。

Vault 检索 query="2026-10-07 向量诊断 Node ABI 启动耗时 VPS 备份 pending_delete" 返回无关项目会话；Vault 中没有相关资料，不能把该返回用作本报告事实依据。以下结论来自原始执行。

## VPS 数据库及备份

原始文件：artifacts/2026-10-07/followup/vps-backups-readonly.txt、vps-backup-history.txt、vps-archive-integrity.txt。

- /opt/ai-vault/data.pending_delete_after_24h 仍在。vault.db 大小 1048199168，mtime 2026-09-29 14:10:09.864180840 +0800；SHA256 6519f8a86054e06f9830428cfafb9a254681604e60f42e3ef41789e74408de1f；开始/结束一致。WAL 为 0 字节，SHA256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855。
- /opt/ai-vault/backups 为空。backups.pending_delete_after_24h 中尚有 vault_20260924_030001.db.gz，605791254 字节，gzip_test_exit=0，SHA256 629468536dabcca524ec5d23d159c4c85defed5ab906695dcefc6b7f000aafae。压缩完整性成功不等于已做恢复/SQLite完整性验收。
- 在 /opt/ai-vault 递归枚举（跳过 node_modules）未找到 9 月 19 日发布前数据库快照；只有若干 8 月版本说明及 .migration-20260925.pending_delete_after_24h/ai-vault-before.tar（2288373760 字节）。未解包/验证该 tar 内容，不承诺它可恢复。
- avault crontab 为 `0 3 * * * /opt/ai-vault/scripts/backup-vault.sh`。list-timers 无 AI Vault 备份 timer，ai-vault-backup.service/timer 不存在；该任务由 cron 执行。实际 cron 脚本和改名 app 内脚本 SHA256 相同：f5d5c7a305e6dd0b3bb027afa585f9f04ca9db2697a658d25cf57adc4eb10818。
- backup.log 最后成功是 9 月 24 日；9 月 30 日至 10 月 7 日每天均先扫描清理，然后 `[ERROR] Database source file not found: /opt/ai-vault/data/vault.db`。日志没有证明“今天删除了9月29日最后一份备份”；当前扫描目标早已为空，而9月24日归档留在改名目录，未被当前轮转扫描。
- 服务 inactive/dead，WorkingDirectory/ExecStart 指向已不存在的 app。/opt/ai-vault 是 /dev/vdb；/data 是 /dev/vdc，但 /data 不在当前允许根内。本次没有将数据库复制过去。

## Node 与原生模块

原始文件：node-native-runtime.txt、native-dependency-loads.txt、上次 local-startup-native-error.txt。

| 环境 | 可执行文件 | node | modules ABI | better-sqlite3 实际加载 |
|---|---|---|---|---|
| 本次及上次隔离测试 | C:\Program Files\nodejs\node.exe | v24.15.0 | 137 | 成功；sqlite-vec v0.1.9 |
| Windows watchdog 默认首选 | C:\Users\a2515\AppData\Local\hermes\node\node.exe | v22.23.2 | 127 | ERR_DLOPEN_FAILED，现有二进制编译为137 |
| VPS 服务 ExecStart（当前未运行） | /usr/bin/node | v22.23.1 | 127 | 本次未启动服务或导入应用进行验证 |

现场无 server.js 进程，不能把某个配置的 Node 描述为正在运行的应用。现有错误日志确实来自 Node v22.23.2；watchdog 首选 Hermes，再考虑 Program Files/PATH，而 start.bat 优先 AI_VAULT_NODE、否则 PATH。因此使用 Node24 的通过结果仅证明 Node24 环境，不能证明默认 Node22 launcher 可用。ABI 错误发生在 getDb/ensureBootstrapAdminToken，早于索引流程，可造成整应用无法启动；不能据此证明用户未定位的索引按钮故障只有此原因。

若继续用 Hermes Node22，better-sqlite3 必须在该运行时重建或重新安装；这会写 node_modules，需要单独批准。本次未执行。若选择已有 Node24，应显式确认启动配置并在该启动方式验收；本次也未改 launcher。hnswlib-node 两个运行时均找不到 addon，属于可选后备缺失，SQLite vec 实测不依赖它。onnxruntime-node 两者能加载。native-dependency-loads 中 Node24 codegraph 导入未在有界 child 运行内产生结果，不把它描述为通过。

## 同一完整副本的启动对比

运行 `node scripts/diagnose-startup-copy.js`（SQL计时），再运行 `STARTUP_TRACE_SQL=0 node scripts/diagnose-startup-copy.js`（不包裹SQLite方法）。每次从同一 baseline-preserved.db 复制到独立目录，sourceHash 均 de745b57001a40ecabb37470a6bde7d6abac3f7e92a3a0fa9c9aeb09a879a2cc，925192192 字节，5185 notes/140424 chunks。两个代码版本共用当前 node_modules 和 Node24/ABI137；不代表历史依赖或 VPS Node22 的测量。

| 代码 | 带 SQL 计时首次 health 200 / ms | 未包裹 SQL 首次 health 200 / ms |
|---|---:|---:|
| 64a0012 | 11252.495300000002 | 12288.410999999998 |
| 当前3584a7e | 10054.250199999995 | 11205.803 |

原始文件 startup-comparison.txt、startup-comparison-untraced.txt、startup-*.stdout.txt、startup-costs.txt。两轮都是每版本一次，不据此声称性能提升或排除偶发超时。旧代码 git archive 放在本项目子目录，health.version 向上读取 Git 仍显示3584a7e；不能拿该字段证明源码版本。未包裹结果的 sourceCodeHash 分别 c6272be158596f2f568aa464bdb30b4ac7bbaf290e838788b22bf74c1c6cfdb1 与 8b1ea8f2769733e5ebf5e8cb6b85a92f2099973fc042ebafbb625c59883826dc，脚本明确用 git archive 64a0012 的 server.js。

两者均在监听前做已有 store schema 检查、chunks 项目归属修正、bootstrap token、stale jobs 回收以及过了04:00后的启动补跑低价值/新鲜度扫描。计时捕获 chunks UPDATE 575.049/536.8516ms、归属计数605.3202999999994/576.0993000000003ms、低价值查询444.91110000000026/440.97879999999986ms；其余时间包含模块加载、JS扫描和数据转换，未逐个归因。当前新增模型池模块导入，但备份/模型池表迁移在首次模型配置访问才执行，不在 health 前；新增向量健康模块及监听后的持久化健康检查，替换旧全向量载入/构建，模型按需加载。store 的新增测试保护和审计触发器不删除原校验。VPS watchdog verify 默认8次，退避1/2/4/8/15/15/15秒（另有每次探测耗时）；不能把旧按钮测试10秒等待当成systemd的完整等待窗口。VPS实际 readiness 尚未验收。

## 有效分块逐项对账

原始文件 coverage-reconciliation.stdout.txt 与 coverage-reconciliation.json；SQL从只读完整基线直接提取。有效定义：chunks关联notes、notes.id非空、valid_until为NULL或大于当前ISO时间；未另加valid_from/merged过滤。

| 分类 | chunks | 关联已有向量 | 缺失向量 |
|---|---:|---:|---:|
| active_nonempty_note | 36900 | 35767 | 1133 |
| expired_note | 103524 | 89218 | 14306 |
| 总计 | 140424 | 124985 | 15439 |

空ID或孤立笔记对应分块为0；空ID笔记本身仍有2048条，未删除。向量行135733=124985个可关联向量+10748个孤立向量。因此140424-135733=4691=15439-10748，不能当作需回填数。副本补1133后，有效36900/36900，全向量136866，已失效/孤立向量均保留；未声称14万分块全覆盖，生产库未回填。

## 旧有效期用例与附件

此前空库跑 tests/regression/test-retrieval-validity-filter.js，在硬编码历史1892条处失败0!==1892；随后完整历史副本没有跑完。这就是“未验收”，不是已通过。本次新的完整副本执行最终完成，原始 validity-complete.stdout.txt 提取：5185总笔记、1892已过期、3293过滤后、5185不过滤、下降1892，最终 ALL RETRIEVAL VALIDITY FILTER TESTS PASSED SUCCESSFULLY!。没有更改断言或造1892条数据。该新证据更新验收状态，不覆盖旧失败文件。

嵌入在 embedder.js 的固定模型路径，聊天的 modelPool.route 仅从 callConfiguredModel 调用，嵌入不参与故障转移。附件 requested-evidence zip 含用户指定8个原文件（日志、2哈希、干跑清单、原8提交清单、3截图），原样打包未改字段。attachment-secret-scan.txt 比较 vault_secrets.json 的2把完整已知密钥及URL/base64形式，所有 knownSecretMatches=0；PNG还逐张目视核查无可见密钥。字节扫描不是通用图片OCR证明，目视核查另行执行。没有把密钥文件/数据库/运行目录上传。

## 备份脚本本地改动与验收边界

scripts/backup-vault.sh：源库缺失前置告警；新SQLite backup及gzip -t成功后才轮转；MIN_BACKUPS>=3保护最新归档；磁盘不足/锁冲突/备份或压缩失败不轮转；临时文件成功后原子发布；flock串行化；dry-run无写入。DEPLOY-VPS.md安装清单增加util-linux并说明行为，README同步Linux备份说明；Windows launcher/配置未修改。

`node --test tests/regression/backup-retention.test.js` 七个隔离场景通过，原始 backup-regression.txt。Windows Git Bash没有sqlite3 CLI/flock：测试用真实 better-sqlite3 backup适配CLI，用mock锁边界；正常gzip实际执行，失败注入只在测试中。它证明轮转与失败安全控制，不证明Linux实际flock并发或原生sqlite3 CLI完整验收；VPS只读查明flock已存在。首次测试harness的gzip替身未生效而失败，保留backup-regression-harness-first-failure.txt，修正测试边界后重跑通过。未将mock输出充真实生产数据。

## 归档草稿与同步状态

SOP草稿：先确认源库与异盘目标权限，复制/哈希保全需单独批准；定时备份只有成功后轮转且最新三份永不因日期清空；以相同全量副本和明确Node ABI做启动对比，保留失败及后续验收原始输出。标签：备份、VPS、Node ABI、启动诊断。本次仍不写真实Vault，归档队列只读检查。

GitHub：新增独立本地备份安全修复提交，未推送；完整待批准清单为 followup/pending-commits-after-followup.txt，原附件8条清单保持原样。

VPS：需要另行批准异盘保全/路径恢复/依赖验证/备份脚本更新/重启后readiness；本次没有执行任何VPS写操作。

双端文档：README.md、DEPLOY-VPS.md已同步备份流程及依赖；受影响Linux，Windows启动未改变；Linux实际执行验收待批准后进行。真实本地库 DB/WAL/SHM 在 db-hash-comparison.txt 均 unchanged:true。
