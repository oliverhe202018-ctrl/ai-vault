# 向量副本验证：2026-10-07

所有数据来自临时数据库副本。真实 vault.db 不接收写入。数据库、数据目录、模型缓存、实例 ID 均通过环境变量隔离。

## 原始证据

- 单元边界：`artifacts/2026-10-07/task2-verify/unit.stdout.txt`，固定向量仅用于单元断言。
- 真实写入/生产 chunkNote 分块/真实嵌入/KNN：`artifacts/2026-10-07/task2-verify/real-e2e.stdout.txt`。
- 副本干跑、真实分批回填、前后基准：`artifacts/2026-10-07/task2-verify/baseline-repair.stdout.txt`。
- 全部待回填 ID 与原文标题：`artifacts/2026-10-07/task2-verify/dry-run-missing.json`。
- 回填结构化结果：`artifacts/2026-10-07/task2-verify/repair-result.json`。

## 副本回填结果

| 原始字段 | before | after |
|---|---:|---:|
| coverage.expected | 36900 | 36900 |
| coverage.actual | 35767 | 36900 |
| coverage.missing | 1133 | 0 |
| coverage.reusable | 0 | 0 |
| coverage.needsEmbedding | 1133 | 0 |
| tables.chunks | 140424 | 140424 |
| tables.chunk_embeddings_rowids | 135733 | 136866 |
| tables.chunk_embeddings_chunks | 139 | 140 |
| tables.chunk_embeddings_vector_chunks00 | 139 | 140 |
| tables.chunk_embeddings_info | 4 | 4 |

processed=1133, generated=1133, reused=0, interrupted=false

先完成干跑和实际 SQLite backup，再执行 batchSize=32 修复。备份实际路径见 repair-result.json 的 backupPath。中断续跑、已有 BLOB 复用、失效笔记不回填、失败写 vector_sync_failures、不删除 notes、空 ID 校验及 audit_log 只追加在单元边界验证。有效覆盖 expected/actual 是非空 ID 且有效笔记的已有 chunks；全表行数包括失效和孤立向量，不应与有效覆盖混为一谈。

orphanVectors before=10748, after=10748。本次不清理孤立向量。

## 检索基准：原字段自动提取

在修复前从真实 missing 查询结果按 c.id 选前 3 条；查询文本是原始 heading + 换行 + text，生成真实模型向量，并于修复前后重复相同存储库查询。这是缺失分块的自匹配基准，不是全项目相关性评价，也不是 HTTP 自适应 cutoff 指标。

| stage | expectedTitle | expectedChunkId | hits[0].chunkId | hits[0].distance | durationMs |
|---|---|---|---|---:|---:|
| before | WWTP系统核心模块设计决策与部署方案 | note-1786710165215:0 | note-1786708835273:0 | 0.37553900480270386 | 4980.4575 |
| before | 归档队列管理系统设计与操作规范 | note-1786710217608-4551867a:0 | note-1786710105221:0 | 0.47445034980773926 | 2471.2165999999997 |
| before | WWTP 系统部署与数据架构技术方案 | note-1786710224312-60c0b374:0 | note-1786710121539:0 | 0.26290079951286316 | 2516.230599999999 |
| after | WWTP系统核心模块设计决策与部署方案 | note-1786710165215:0 | note-1786710165215:0 | 0 | 2381.8004 |
| after | 归档队列管理系统设计与操作规范 | note-1786710217608-4551867a:0 | note-1786710217608-4551867a:0 | 0 | 2354.700499999999 |
| after | WWTP 系统部署与数据架构技术方案 | note-1786710224312-60c0b374:0 | note-1786710224312-60c0b374:0 | 0 | 2337.9694000000018 |

## 现有回归

`adaptive-isolated.stdout.txt` 与 `evox-isolated.stdout.txt` 通过。测试自己的 AI_VAULT_DB 为 tests/regression 下的临时文件，DATA_DIR/cache/instance ID/PORT 另外隔离。预加载器仅屏蔽测试可选的 925192192 字节历史备份来源，保留测试种子及断言；首次按原脚本加载大备份在初始化阶段迟迟无输出，停止后改为空临时库重跑。这些回归的 mock 数据不是本节真实检索基准。

这两项不是完整历史备份上的数据检索回归。完整真实数据副本只执行了本报告所列的健康清单、1133 条缺失向量回填与 3 条选定分块的前后 KNN 查询，不能由这些结果推出其余查询均无回归。

`unit-latest.stdout.txt` 是最后实现上的固定向量边界回归，新增覆盖：同一 chunk ID 编辑使旧向量失效并重嵌入；旧笔记快照不会覆盖当前笔记或当前分块；整个分块与修复任务锁拒绝并发写入；推理期间过期的笔记不会写入向量；完成后 running=false。`index-status-latest.stdout.txt` 是最后实现上的隔离 HTTP 回归。较早的 `stale-vector-review.stdout.txt` 保留修复前固定向量缺陷复现，不能作为真实嵌入指标。

## 运行命令

```powershell
node tests/regression/vector-repair-e2e.js unit
$env:AI_VAULT_CACHE_DIR='C:\Users\a2515\AppData\Local\Temp\ai-vault-20261007\verification\cache'
node tests/regression/vector-repair-e2e.js real
$env:AI_VAULT_DB='C:\Users\a2515\AppData\Local\Temp\ai-vault-20261007\verification\baseline-repair.db'
$env:VECTOR_VERIFY_OUTPUT='D:\project\ai-vault\artifacts\2026-10-07\task2-verify'
node tests/regression/vector-repair-e2e.js baseline
```

本报告为任务二验证子报告。根因逐提交取证、真实库前后 SHA256、只读 VPS 状态、GitHub/VPS/双端文档同步状态由主诊断报告统一关联；没有推送，没有 VPS 写入或部署。

额外重跑旧 `test-retrieval-validity-filter.js`：空临时库在固定历史 `1892` 条断言处失败（原始 `validity-regression-output.txt`），没有改断言、构造 1892 条数据或放宽过滤。另复制该脚本对应历史库到 D 盘后，初始化长时间无 stdout，停止了该隔离进程（`validity-historical-regression-output.txt`）。这一额外旧历史数据用例尚未验收；新回归已覆盖默认过滤、失效数据不回填和推理中途失效不写向量。
