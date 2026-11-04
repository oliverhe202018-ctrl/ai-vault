# 浏览器本地文件夹后台归档：部署与回滚预案

状态：草案，未获部署授权，所有部署、传输、远端隔离测试命令均未执行。本次不推送、不部署、不连接 175、不读取服务器令牌文件。沿用 hook2 手册的暂停、双备份、bundle、观察及 A/B 回滚顺序；修正处均纳入下列步骤，不复制旧手册中重复删除临时文件的命令。

## 1. 通知和暂停

由负责人通知写入会话、自动化及操作人员暂停写入、归档、同步和维护，确认进行中的任务已完成。记录确认人、暂停时间及范围。所有写入方确认前不执行部署；金丝雀是观察期唯一获准写入。恢复写入须 +30 分钟验收通过并经负责人明确通知。任何人未确认、任务无法停止或维护窗口不足即停止。

## 2. 部署前门禁与基线

当前已只读核实：119 的 Git HEAD 和真实域名 health 均为 `09ffd6632656e0228919ca5711023b7e8938e179`；本地观察标签 `production-observed-20261104-09ffd66` 指向该 SHA。它是当前运行基线，不再沿用旧 `025a8e7`。候选为本地 `codex/release-client-archive-jobs`，只从该标签 cherry-pick 本功能；完整 SHA 和提交清单以随交付冻结的 `release-manifest.json` 为准，部署授权必须针对该 SHA，分支移动后旧授权失效。

执行前重验生产 Git HEAD、工作区（含未跟踪文件）、服务 active/running、运行 health version、`pendingActiveMissingChunks=0`。仓库根固定为 `/opt/ai-vault/app`；服务、数据和备份分别为 `ai-vault`、`/opt/ai-vault/data/vault.db`、`/opt/ai-vault/backups`。已只读核实当前 Node PID 3318247 监听 127.0.0.1:3001；部署执行前端口须再用非秘密进程监听信息确认，不读取 `.env` 或令牌文件。真实域名为 `https://avv.6543666.xyz`。记录 PID、RSS、CPU、health、日志游标和模型调用基线。任一不符即停。

生产 Git 操作统一使用 `sudo -u avault git -C /opt/ai-vault/app ...`，避免 ubuntu 直接进入受限目录；本地 Git 命令不需要 sudo。

```sh
sudo -u avault git -C /opt/ai-vault/app status --short
sudo -u avault git -C /opt/ai-vault/app rev-parse HEAD
systemctl is-active ai-vault
systemctl show ai-vault -p MainPID -p ActiveState -p SubState
# PORT 先由监听信息核实；不猜测、不输出进程环境
curl -fsS http://127.0.0.1:PORT/api/health
curl -fsS https://avv.6543666.xyz/api/health
df -h /var/tmp /opt/ai-vault/data /opt/ai-vault/backups
```

需要 schema 增量建表及一个索引；已有草案表时还会幂等补 owner_token_id。没有 notes/projects/chunks schema 破坏性变更。发布门禁须包含最新生产备份副本迁移和回滚 A 验证，以及 Linux 真实回归。当前 WSL 无 Node、Docker daemon 不可用，Linux 验证尚未完成；第 10 节只是待授权方案，不能当作已通过。03:15 自动备份及 08:15 每日扫描门禁仍须按当天实际日志验证，不能以手工补跑冒充定时任务。

## 3. 部署前备份（第一个唯一目录）

复用现有 `/opt/ai-vault/scripts/backup-vault.sh`，先 dry-run，再执行。`BACKUP_DIR` 必须是用 mktemp 新建的唯一子目录，不复用日常轮转目录，不使用旧 CURRENT_DEPLOY_BACKUP 记录。预算以当天实测未压缩库、压缩备份和至少 500 MiB 余量计算；同盘须合并计算，同时预留回滚副本、WAL/SHM 和事故保全空间。2026-11-04 已核实的备份压缩体积仅作参考，不作为固定放行值。

```sh
BD=$(sudo -u avault mktemp -d /opt/ai-vault/backups/deploy-client-archive-pre-XXXXXXXX)
sudo -u avault env BACKUP_DIR="$BD" DATA_FILE=/opt/ai-vault/data/vault.db /opt/ai-vault/scripts/backup-vault.sh --dry-run
sudo -u avault env BACKUP_DIR="$BD" DATA_FILE=/opt/ai-vault/data/vault.db /opt/ai-vault/scripts/backup-vault.sh
```

每条命令单独核验退出码，任一步失败即停。目录须恰有一个本次 vault_*.db.gz；从脚本输出确定 BACKUP 的绝对路径，核对其确实位于刚创建的 BD。依次 `stat`、`gzip -t`、`sha256sum -c "$BACKUP.sha256"`。使用 data 同盘上不存在的唯一临时文件解压，不覆盖文件。生产完整性检查固定使用 python3，不依赖 sqlite3 CLI：

```sh
# BACKUP 和 TEMP 由本次唯一目录/文件确定，不能复制示例旧时间戳
sudo -u avault python3 - "$BACKUP" /opt/ai-vault/data <<'PY'
import gzip, os, sqlite3, sys, tempfile
backup, data_dir = sys.argv[1:]
fd, name = tempfile.mkstemp(prefix='vault.client-verify-', dir=data_dir)
try:
    with os.fdopen(fd, 'wb') as out, gzip.open(backup, 'rb') as src:
        import shutil
        shutil.copyfileobj(src, out)
    with sqlite3.connect('file:' + name + '?mode=ro', uri=True) as db:
        result = list(db.execute('PRAGMA integrity_check'))
        assert result == [('ok',)], result
    print('INTEGRITY=ok')
finally:
    os.unlink(name)  # 仅删除本次 mkstemp 创建的文件，且只删除一次
PY
```

记录本次路径、大小、SHA、时间和全部校验结果；失败时保留原备份与日志，不进入下一步。第一份记录仅为初始恢复点，第 5 节还须再备份。

## 4. bundle 制作、传输和核验

本次尚不制作/传输部署 bundle。获批准后在本地干净发布 worktree 核对冻结 SHA、祖先关系和完整提交清单，以 `production-observed-20261104-09ffd66..codex/release-client-archive-jobs` 制作新文件路径的增量 bundle，verify、list-heads 和 SHA256 全部通过后才传输。不得打包开发分支所有历史；不得包含 `6df0e41` 基线上的其他项目变更。

生产仅在 `/opt/ai-vault/app` 内 verify/list-heads，比较传输前后 SHA256，然后 fetch 到独立 refs/remotes/bundle/client-archive。核对获取的完整 SHA 与授权 manifest 完全一致、当前 HEAD 仍为旧 SHA、工作区仍干净，任一不符停止。禁止自动清理生产未跟踪文件。

## 5. 检出、重启前再次备份、启动

确认暂停仍有效后，生产仓库 `/opt/ai-vault/app` 检出授权的完整候选 SHA，核对 HEAD 与工作区。此时旧进程仍在运行，不能把 Git HEAD 当作已生效版本。

**重启前再次备份**：按第 3 节完整流程另建 `deploy-client-archive-pre-restart-XXXXXXXX` 唯一目录，再 dry-run、备份、gzip、SHA256 和 python3 integrity 全检。两份备份均保留。最后一份全检通过后，以临时文件+原子 rename 更新 `/opt/ai-vault/backups/CURRENT_DEPLOY_BACKUP.txt`，回读必须等于第二份 BACKUP 的绝对路径；文件写入失败或内容不符即停。该文件不能在检查前更新，不能复用旧部署记录。

然后才执行 `sudo systemctl restart ai-vault`。记录 T0、PID、日志游标；核对 active/running、本机及真实域名 `/api/health` 的运行 version 对应授权 SHA、缺块为 0。数据库目录需可写；启动时新增 client_archive_* 表。无新增依赖、环境变量或 Windows/Linux 启动参数。启动失败、OOM、版本不符、缺块异常立即停止，按第 7 节评估回滚 A。

## 6. 金丝雀与 +5/+30 分钟观察

使用操作人员已持有的 write/admin 凭据或浏览器已有授权，不读取服务器令牌文件，不在 HAR、截图、日志或报告中保存 Authorization/x-vault-token。**必须经真实域名及 Cloudflare 路径**，不用回环 URL 替代金丝雀。记录 CF-Ray（若提供）、URL 主机、候选文件数、页面“将归档 N 篇”、实际上传清单及任务 ID。

顺序执行，每一级全部通过后再进入下一级：

1. 20 个安全文本文件的独立 canary 项目：检查预览 N、批次 ≤20、任务进度、最终结果与去重。
2. 200 个安全文本候选的独立 canary 项目：默认只上传按共用规则选定的最多 36 个文件；确认没上传剩余正文，最终来源数与实际写入回执相符。
3. 经用户批准的约 700 文件目录：先检查排除目录与敏感文件、候选数、取消目录勾选和 N。仍保留 36 篇来源+1 篇档案规则，不能声称“上传/新增了 700 篇”。在一个批次接收可能完成时故意断网一次，再恢复；Network 顺序必须先 GET 状态，再只发送确认未收到的文件。可再点重试，确认 noteId/内容哈希不重复。

20/200/约700 指输入目录规模，实际上传量以预筛选 N 和请求体为准；若还要验收 700 个正文的纯传输压力，应在隔离实例使用显式压力配置，不能改生产默认 maxNotes。每阶段保留脱敏原始 stdout / Network 数据和服务端状态输出，不手填请求耗时、内存、CPU或算法字段。

验收项：所有任务请求含完整响应体耗时 <30 秒，不能出现 524 或超过 60 秒的请求；每批最多20、JSON ≤8 MiB且正文合计≤4 MiB；进度终态完成或明确失败原因；已处理正文暂存清零；重复提交无重复笔记；断网后成功续传；队列串行；无意外重启/OOM、数据库错误或缺块增长。若出现任何 524、超时、重复数据、状态不可恢复或未知新增错误即停止后续金丝雀。

观察期间持续采样生产 PID 的 RSS 与 CPU（有 pidstat 用 pidstat；否则用 /proc/PID/stat 的 utime/stime 间隔差计算，不能把 ps 累计 CPU 当瞬时 CPU）。保留 cgroup 内存上限、OOM 事件、CPU配额和 T0 基线。建议停止线：达到内存上限80%、OOM、任务结束5分钟后RSS仍比T0高512MiB且持续增长，或CPU持续5分钟占可用配额80%以上；这些阈值须在部署授权时冻结，若现有基线已超过阈值先调查而不是修改阈值掩盖异常。

T0+5、T0+30 各记录实际时间、active/running/PID、两条 health、缺块、RSS/CPU曲线、journalctl 增量和数据库错误。沿用 hook2 的 UTC 时间参数查询 usage_events 中模型调用，按 source/success 分组，单独核对 archive_trigger_check；默认关闭时该来源预期为0。缺失 token 元数据不能当作零消耗；有其他合法业务调用须解释。观察通过后才由负责人恢复写入。

## 7. 回滚 A：仅回退代码

本功能是增量建表，旧代码不会消费 client_archive_*；必须以本地最新备份副本的实际旧代码启动及表内容摘要不变测试为依据。适用于库完整、没有不可解释的数据异常，且负责人接受旧页面恢复同步上传行为（大目录入口应暂停使用）的情况。

保持暂停，记录现场和候选运行版本。进入 `/opt/ai-vault/app`，确认工作区无意外变更，检出部署前完整 SHA `09ffd6632656e0228919ca5711023b7e8938e179`，核对后重启 ai-vault。核对旧运行 health version、服务状态、缺块和日志；保留新表和数据，不执行 DROP 或全表删除。旧代码不处理新任务，已上传但未完成任务暂不可推进，再次升级后会被标记中断并允许续传。失败时不反复重启，保留现场并评估 B。

## 8. 回滚 B：代码与重启前数据库恢复点

仅在负责人明确接受恢复点之后所有写入将丢失时执行。保持写入暂停，核对 CURRENT_DEPLOY_BACKUP 属于**本次第二份备份**，路径、时间和SHA全部一致；再验 gzip 和 SHA256，检查 data 同盘空间能同时保留原库/WAL/SHM及恢复副本。

停止 ai-vault 并确认没有数据库写入者。创建唯一事故保全目录；原库及 WAL/SHM 均保留，不删除。备份解压至 data 同盘唯一新文件，**先用 python3 integrity_check 验证严格 ok，再移动生产库和恢复文件**。每次移动都核对绝对路径、属主、权限和退出状态，不覆盖已有文件；任一步失败保持服务停止并人工处理。代码回退到记录的旧完整 SHA 后启动，核对 health/日志/缺块并继续观察。记录丢失时间范围和保全目录，负责人确认后才能恢复写入。

## 9. GitHub 后续同步（仅方案）

本次不推送。部署成功后仍须单独授权 GitHub 同步；生产发布分支不直接合入 main，开发功能提交按既有流程评审。对比功能提交变更集和 release cherry-pick 变更集，解释 .codegraph 等基线差异，不比较整棵树冒充功能差异相等。推送前检查 git status --short，不得混入工作区既有测试路径调整。生产状态、GitHub状态、双端文档状态独立报告。

## 10. Linux 隔离验证备选方案（未执行）

本机 WSL/docker-desktop 的回退只读挂载内没有 Node，Docker Linux engine 管道不存在。不得据 uname 输出声称 Linux 回归通过。本方案须另行获准执行，仅在 119 建隔离实例，不操作生产服务/数据/令牌。

- 从已批准 bundle 在 `/var/tmp/ai-vault-client-archive-<mktemp唯一后缀>/app` 准备独立代码、Linux 原生依赖；不得把 Windows node_modules 带上去。所有数据、日志、HOME/缓存写入均指向同一临时根，禁止写入 `/opt/ai-vault/data`。依赖预先准备后离线测试，避免实时下载占满带宽。
- 整套回归放入独立 transient systemd 单元：`User=avault`；`Nice=15`、`CPUQuota=50%`（半个核）、`MemoryHigh=1536M`、`MemoryMax=2G`、`TasksMax=96`、`IOWeight=10`、`RuntimeMaxSec=900`、`NoNewPrivileges=yes`，如命中资源上限应记录失败，不能绕过限制重跑冒充通过。单位名带唯一后缀，不 restart/stop 生产 ai-vault。
- `AI_VAULT_DATA_DIR=<临时根>/data`、`AI_VAULT_DB=<临时根>/data/test.db`，新生成一次性随机测试 token 仅经环境注入、不打印，不读取生产令牌文件。绑定127.0.0.1；预留独立端口43127（执行前确认空闲），测试 fixture 自行申请的端口0由系统分配，与生产端口分离；代理亦使用独立回环端口。记录实际监听 PID/端口归属。
- 运行相同 `node tests/regression/client-archive-jobs.js`（含1000文件显式压力配置与默认仅36上传）、auth HTTP、policy、前端边界测试。代理保留真实100000ms截止和对照请求；输出保留原始 stdout、逐请求耗时、`/usr/bin/time -v` 最大RSS以及 cgroup memory.events、CPU采样，不改测试结果或手填数字。
- 只读检查生产 health/PID 无变化，归档全部日志与测试结果。结束时仅停止该隔离单元；临时目录先保留供审阅，获清理授权后验证绝对路径确实位于对应 /var/tmp 唯一根内再清理。若需要重复运行，另建新目录和新单元，不覆盖前次证据。

执行形式示例仅用于评审：`systemd-run --unit=<unique-unit> --uid=avault --property=Nice=15 --property=CPUQuota=50% --property=MemoryHigh=1536M --property=MemoryMax=2G --property=TasksMax=96 --property=IOWeight=10 --property=RuntimeMaxSec=900 --property=NoNewPrivileges=yes ... /usr/bin/time -v node tests/regression/client-archive-jobs.js`。全部隔离环境参数、WorkingDirectory 和路径需逐项核对后才能执行，不是可直接粘贴的部署命令。
