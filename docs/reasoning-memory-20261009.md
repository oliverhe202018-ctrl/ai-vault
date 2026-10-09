# MemoryHigh 来源与模型空回复修复（2026-10-09）

## 结论与授权

Vault 精确检索 `MemoryHigh` 返回 found=false、confidence=0.07585818002124355：Vault 中没有相关资料。结论来自现场文件、日志、生产源码及其他聊天中的直接人类授权，不以无关检索命中充当依据。

归档时发现 `ai-vault` 不是有效 Vault 项目（save_memory 返回 HTTP 400）；项目列表与既有 SOP `note-1791487432810` 确认 AI Vault 自身笔记实际归于 `personal-vault`。已用此真实 ID 重新检索，MemoryHigh 仍无资料；新决策保存为 `note-1791529275327`，并关联既有 SOP。未来跟进的检索/归档参数也已纠正。get_archive_queue 已检查，未批量修改其他待整理笔记。

持久化 `/etc/systemd/system/ai-vault.service.d/40-memory-limit.conf` 未改变：
SHA256 `92ae30c831e244e9fe97d2f8ec3da52e48618ca6d56c530c562d7fa42373a715`，内容为 `MemoryHigh=2700M`、`MemoryMax=3000M`。
覆盖来自 `/run/systemd/system.control/ai-vault.service.d/50-MemoryHigh.conf`，创建/修改时间为 2026-10-09 13:29:48.042089139 +0800，内容 `MemoryHigh=1610612736`。`/etc/systemd/system.control` 下未找到对应覆盖。

操作者可追溯到 SSH 用户 ubuntu（119.44.45.204，公钥指纹 `SHA256:VUbHiwSXaMJNj2dmF2BSs6YdZYGIzx3Fl2NhXZIG9pQ`），13:29:47.940081 sudo 执行 `/usr/bin/python3.12 -B -I -S -`。sudo 记录不包含 Python stdin；调用语义由对应任务的原始回执和脚本确认。

直接授权位于 Codex 聊天“补跑17:27浸泡只读核验”（`01a11636-3af3-7e20-8a93-f3d0d7e898f0`），用户消息 `01a11f18-ed9b-7cb1-8ba7-17582be44786`：

> 运行时保护（不重启服务、不改持久 unit，记录前后值并给出撤销命令）：V1/V2 的 oom_score_adj 调到 0，ai-vault 调高到 500，ai-vault 的 MemoryHigh 降到约 1.5GiB；不设 MemoryMax。

执行脚本为 `C:/Users/a2515/.codex/worktrees/568b/ai-trader/docs/local_review/20261009-halfday/runtime-protection.stdin.py`：
`systemctl set-property --runtime ai-vault.service MemoryHigh=1536M`。
同目录 `execution/runtime-protection.raw.txt` 的原始 receipt 和最终事件确认 13:29:48 已生效，PID/Invocation/NRestarts 不变、MemoryMax 未改变。

因此不是未知工具擅改，也不是持久化文件漂移，而是另一个项目任务批准的运行时保护。此次“找不到授权才恢复”的条件不成立，保留覆盖。生产冻结的表述必须披露这项跨任务例外。high 是累计事件计数，99 次说明曾触发软限制，不能仅据此量化当前业务延迟。

## 生产回复读取核对

生产 `server.js` 与本地基线一致；完整 JS 搜索仅发现一个 Chat Completions 回复读取入口 `callSingleConfiguredModel`。所有以下业务都经 `callConfiguredModel → modelPool.route → callSingleConfiguredModel`，旧实现共同使用 `content ?? reasoning_content`，且空字符串在 reasoning_content 非空时可能绕过空回复校验。

| 场景 | max_tokens | 旧回退 | 修复后 |
| --- | ---: | --- | --- |
| 会话提炼 session_sync_refine | 700 | 共用入口有 | 只读取 content |
| 连接测试（两个 test API） | 48 | 共用入口有 | 空回复报错，单模型不切换 |
| 导入摘要 analyze-import | 1800 | 共用入口有 | 空回复交路由 |
| 标签建议 suggest-tags | 300 | 共用入口有 | 空回复交路由 |
| 问答 ask | 800 | 共用入口有 | 空回复交路由 |
| 项目速览 project-digest | 1800 | 共用入口有 | 空回复交路由 |
| MOC | 1600 | 共用入口有 | 空回复交路由 |
| 自动归档评估 archive_trigger_check | 600 | 共用入口有 | 空回复交路由 |
| 入口默认值 | 800 | 同上 | 同上 |

max_tokens 保持现值；此修复防止推理泄露与空成功，不保证预算不足的推理模型在同一个连接上重试能完成输出。路由只依既有 autoSwitch/候选/冷却规则有界切换。

`MODEL_EMPTY_CONTENT` 被归类为 `empty_content` 可重试错误。不把 reasoning_content 附到错误或接口输出。先提取 provider usage，再验证 content；错误携带 usage，路由记录失败尝试的 token。reasoning_tokens 是 completion_tokens 的明细，不再加到 total 中，避免双计。

## 审计与运维命令

生产 `model-pool.js` 确实写入 `audit('model_pool_switch', c.id, change)`。只读 `SELECT action, COUNT(*) FROM audit_log GROUP BY action` 当前没有该动作行，路由 API 为 `autoSwitch:true,lastSwitch:null`。空 SQL 结果只能说明未见该审计记录，不能独立证明从未切换。

DEPLOY-VPS.md 已加入实际动作分组及代码动作名查询。curl 通过 `--header @-` 从 stdin 获取头部，令牌不作为 curl 参数；ls/gzip 通配符在 avault 的 bash 内展开。partial 检查使用 nullglob 并显式区分无匹配，避免把权限失败伪装成无残留。

## 验证与证据边界

原始输出保存在 `D:/project/ai-vault/artifacts/2026-10-09/reasoning-memory/`（不提交运行证据及生产源码副本）：

- `config-baseline.txt`：完整 systemctl cat/show、SHA256、memory.events、审计分组、API lastSwitch。
- `production-investigation.txt`、`narrow-attribution.txt`：auth/journal 现场原始输出；其中包含其他任务日志，报告只使用上述相关记录。
- `server.production-before.js`、`model-pool.production-before.js`：部署前生产原文。
- `regression-red.txt`：实际标签 HTTP 入口在旧代码上失败，推理文本落入 JSON 解析而未路由。
- `regression-green.txt`：隔离 HTTP fixtures 覆盖 content 缺失/null/空串/空白、正常内容、自动切换关闭、单模型测试、失败 token 统计及推理不泄露。
- `model-pool-tests.txt`：既有路由测试通过；`project-digest-test.txt`：项目速览通过。
- `suggest-tags-test.txt`：标签回归通过。旧测试初始化模型池后只写 legacy model_settings，且前一异常留下冷却，已改用权威 pool.save 与隔离 fixture 状态；补充优雅关闭以修复 Windows Node 退出崩溃。

以上测试使用人工 HTTP fixtures，仅是隔离回归，绝不作为真实 agnes/Gemini 用量、回复或延迟数据。

## 部署、回滚与未来核验

代码提交 `4831c28bdd270b88700a7fcc6d7bb07ca911ab50` 经本地 Git bundle 传输，不推送 GitHub；远端以既有 b194429 基线 fast-forward，仅含代码与测试改动。首次 fetch 误用 main（bundle 实际导出 HEAD）失败，尚未重启；改为 HEAD 后继续，未扩大改动范围。

生产旧代码另外保存在 `/opt/ai-vault/backups/reasoning-fix-20261009/`，部署前生产源码副本也保存在本地证据目录。回滚需另行授权：回到 b194429 基线并重启；不会恢复数据库或改变模型配置。

`deployment-success.txt` 的原始现场输出确认仅执行一次重启，2026-10-09 14:58:13 核验：
`/api/health` 为 `ok:true,version:4831c28,pid:2798459,db.ok:true`；服务 active/running、NRestarts=0。
MemoryHigh 前后均 `1610612736`、MemoryMax 前后均 `3145728000`；新 PID 的 oom_score_adj 恢复到此前人类批准的 500（进程重建会丢失旧 PID 的运行时属性）。
memory.events 前 `high=99,max=0,oom=0,oom_kill=0`，后 `high=543,max=0,oom=0,oom_kill=0`。
限制仍然生效，启动期回收计数增加，不能把健康检查通过表述成“没有内存背压”。
`linux-verification.txt` 确认 Linux 上隔离 HTTP 回归与路由测试通过，最终 PID/启动时间未再变化，部署以来 journal err..emerg 无 entries；模型路由仍 autoSwitch=true、lastSwitch=null。
未额外调用真实上游模型；真实业务回复质量不以 mock 结果冒充。

后续文档提交仅留本地，不再次部署或重启。代码与测试已同步 VPS，当前可审阅文档在本地仓库；此文档改动不影响生产运行，无需额外重启。依用户要求全部提交不推送。

已安排本聊天自动化 `10-10-03-15-ai-vault`，北京时间 2026-10-10 03:15 进行只读备份核验。未来结果尚未产生，不能宣称已完成。除本次获批单次部署外生产保持冻结。

Windows/Linux 模型处理行为一致，无依赖、schema、环境变量、启动脚本或持久化 unit 变更；README.md 与 DEPLOY-VPS.md 同步说明。Linux 巡检权限命令改正不改变部署/启动流程。
