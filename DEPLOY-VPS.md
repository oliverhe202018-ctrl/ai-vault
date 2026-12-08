# AI Vault VPS 部署指南

本指南覆盖在 Linux VPS 上部署 AI Vault 的完整流程，包括 systemd 裸机部署和 Docker 部署两种方式。

**待批准功能：浏览器本地文件夹后台归档。** 新代码启动时会幂等新增 `client_archive_jobs`、`client_archive_files`、`client_archive_batches`、`client_archive_sources` 四张 SQLite 表；已有实例升级前必须备份，数据库目录需可写。无新增依赖、环境变量或 systemd / Docker 参数，Windows 的 `start.bat` 和 watchdog 也不需变更。任务仅由当前服务进程串行消费；重启会标记未完成执行任务为中断，浏览器重试可续传。前端和服务端接口需配套，旧同步入口返回 410，需刷新旧页面。详见 [设计与本地验收](docs/client-archive-release-20261104.md)。本次未部署，[发布预案草案](docs/client-archive-deployment-preflight.md)已准备，执行仍待明确批准。

**Stage 3 升级说明（多工具直连同步与草稿下线）**：
- 新增 `POST /api/sync/bridge/ingest`（需 `write`/`admin` scope）与 `GET /api/sync/bridge/status`，接入 `routing-engine.js` 三层路由引擎与 `config/project-aliases.json` 别名表；
- 归档建议草稿写接口（`/api/archive/proposals*` POST/PUT/PATCH/DELETE 及 `/api/onboarding/proposals/confirm`）返回 `410 Gone`，自动触发与巡检不再写入 `archive_queue`，**保留 `archive_queue` 表结构不 `DROP TABLE`**；
- 本地端使用 `bin/ai-vault-bridge.js --daemon`（Windows 可运行 `scripts/setup-bridge-autostart.ps1` 注册 `AI Vault Bridge Daemon`；Linux 可用 systemd/cron）。无新增 npm 依赖或必填环境变量。

---

## 0. 前置要求

### 硬件要求

| 配置 | 最低要求 | 推荐配置 |
|------|---------|---------|
| CPU | 1 核 | 2 核+ |
| 内存 | 2 GB | 4 GB+ |
| 磁盘 | 20 GB | 40 GB+ |
| 网络 | 1 Mbps | 5 Mbps+ |

### 软件要求

- **操作系统**：Ubuntu 22.04/24.04 LTS（推荐）或 Debian 11/12
- **Node.js**：≥ 18（推荐 22 LTS）
- **Git**：任意版本
- **SQLite**：3.35+（系统自带）

### 网络要求

- 公网 IP 地址或 Cloudflare Tunnel 的出站网络能力
- SSH 管理端口：22；若使用传统 Caddy 公网反代，还需 80/443
- 域名（可选；使用 Cloudflare Tunnel 时必须由 Cloudflare 托管 DNS）

---

## 1. 部署方式选择

### 方式对比

| 特性 | systemd 裸机部署 | Docker 部署 |
|------|-----------------|-------------|
| **复杂度** | 中等 | 低 |
| **性能** | 原生性能 | 略有开销（<5%） |
| **隔离性** | 低（共享系统） | 高（容器隔离） |
| **更新方式** | git pull + restart | docker pull + restart |
| **备份方式** | 直接复制文件 | docker exec 或挂载卷 |
| **适用场景** | 单实例、性能优先 | 多实例、快速部署 |

**推荐**：
- 单实例生产环境 → **systemd 裸机部署**
- 快速测试/多环境 → **Docker 部署**

---

## 2. systemd 裸机部署（推荐）

### 2.1 系统准备

```bash
# 1. 更新系统
sudo apt update && sudo apt upgrade -y

# 2. 安装必要依赖
sudo apt install -y curl git build-essential sqlite3 util-linux

# 3. 安装 Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# 4. 验证安装
node --version  # 应显示 v22.x.x
npm --version   # 应显示 10.x.x
```

### 2.2 创建专用用户和目录

```bash
# 创建低权限用户（无登录权限）
sudo adduser --system --group --no-create-home avault

# 创建目录结构
sudo mkdir -p /opt/ai-vault/{app,data,logs,backups,scripts}

# 设置权限
sudo chown -R avault:avault /opt/ai-vault
sudo chmod 755 /opt/ai-vault
```

### 2.3 部署代码

```bash
# 克隆代码
cd /opt/ai-vault/app
sudo -u avault git clone https://github.com/your-repo/ai-vault.git .

# 安装依赖（跳过原生编译脚本）
sudo -u avault npm install --ignore-scripts

# 编译原生模块（better-sqlite3）
sudo -u avault npm rebuild better-sqlite3

# 验证 better-sqlite3
sudo -u avault node -e 'const M=require("better-sqlite3");const db=new M(":memory:");db.close();console.log("better-sqlite3: OK")'

# （可选）编译 sharp（如果需要图像嵌入）
sudo apt install -y libvips-dev
sudo -u avault npm rebuild sharp
sudo -u avault npm rebuild sharp --prefix node_modules/@xenova/transformers
```

### 2.4 配置环境变量

```bash
# 复制模板
sudo -u avault cp .env.example .env

# 编辑配置
sudo -u avault nano .env
```

**.env 内容**：
```bash
AI_VAULT_DATA_DIR=/opt/ai-vault/data
AI_VAULT_HOST=127.0.0.1
PORT=3000
NODE_ENV=production
# 项目库扫描根目录（“扫描项目库”按钮扫描该目录下的子文件夹）；不设置时默认为代码目录的父目录
AI_VAULT_PROJECTS_ROOT=/opt/ai-vault-projects
# 可选：项目位置显示为此部署名称；不设置则使用机器 hostname
AI_VAULT_HOST_LABEL=VPS-01
```

**Progress Map（全局项目进程地图）可选配置**：

```bash
# 默认开启；设为 false 时停止每日 04:30 调度（读取/编辑接口仍可用）
AI_VAULT_PROGRESS_ENABLED=true
# 业务时区：默认 Asia/Shanghai，可改为 America/Chicago 等 IANA 时区
AI_VAULT_TIMEZONE=Asia/Shanghai
# 每日自动提炼时间，默认 04:30（错开 04:00 维护扫描）
AI_VAULT_PROGRESS_HOUR=4
AI_VAULT_PROGRESS_MINUTE=30
# 配额：全局 100/日；定时单项目 1/日；手动刷新单项目 3/日
AI_VAULT_PROGRESS_DAILY_LLM_CAP=100
AI_VAULT_PROGRESS_PROJECT_DAILY_CAP=1
AI_VAULT_PROGRESS_MANUAL_PROJECT_DAILY_CAP=3
```

这些变量只影响 Progress Map 的调度与模型调用配额，不改变现有笔记/项目表结构；服务启动时 `migrateSchema()` 会自动幂等创建三张新表。

**AI_VAULT_PROJECTS_ROOT（项目库扫描）说明**：

- 推荐路径：`/opt/ai-vault-projects` 或 `~/projects`；目录需存在且 avault 用户可读：`sudo mkdir -p /opt/ai-vault-projects && sudo chown avault:avault /opt/ai-vault-projects`
- systemd 部署时需在 unit 中通过 `EnvironmentFile=` 或 `Environment=` 显式传入 `AI_VAULT_PROJECTS_ROOT`（Node 不会自动读取 `.env`）
- 目录不存在或不可读时，`GET /api/workspace-projects` 会返回明确的错误提示（含路径与修复建议），不会静默失败
- 符号链接：扫描会跳过 symlink（避免循环引用），这是预期行为
- 路径边界：只能扫描 `AI_VAULT_PROJECTS_ROOT` 下的直接子目录，任何越界路径（`../`、绝对路径）都会被拒绝

**本地/远程位置标识与远程扫描**：首次启动会生成 `.ai-vault-instance-id`，它必须保留在该机器本地、不得随代码复制或提交；项目身份由该实例 ID 与根路径共同决定。普通启动默认保存在应用仓库根；systemd 严格文件系统保护下，安装器会将它和 `vault-remote-hosts.json` 保存到 `AI_VAULT_DATA_DIR`，避免写入只读应用目录。`vault-remote-hosts.json` 是本实例 VPS SSH 目标、显示名称与白名单根目录的唯一真实来源：所有新会话和运维操作必须先读取它，不得猜测地址或依赖对话记录。若需要从此 VPS 浏览另一台受管主机，在 Web 设置页添加远程主机及白名单根目录。目标需允许 `ssh <target> sudo bash -s` 无交互执行并提供 `node`，且只能浏览已配置根目录。

### 独立数据盘部署（Linux，可选）

系统盘空间不足时，仅增加数据盘不会自动释放根分区。可以将整个 `/opt/ai-vault` 迁移到独立数据盘，保持应用、数据、日志及备份的绝对路径不变。

1. 用 `lsblk -f`、`findmnt` 核对设备 UUID、现有文件系统及盘内数据；已初始化的盘不要重新格式化。
2. 停止 `ai-vault` 及其他写入该目录的任务，在新盘保留完整回滚备份（含隐藏文件、权限、数据库及 WAL/SHM）。使用 `rsync -aHAX --numeric-ids` 复制，再用 `rsync -aHAXnc` 校验；服务恢复前完成校验。
3. 将新盘按 UUID 挂载到 `/opt/ai-vault`；`/etc/fstab` 必须使用绝对挂载路径，移除同一 UUID 的旧挂载项。切勿直接挂到尚未复制的目录上而误以为数据已迁移。
4. 在 `/etc/systemd/system/ai-vault.service.d/20-data-mount.conf` 配置：

   ```ini
   [Unit]
   RequiresMountsFor=/opt/ai-vault
   ConditionPathIsMountPoint=/opt/ai-vault
   ```

5. 执行 `findmnt --verify`、`systemctl daemon-reload`，确认挂载设备正确、数据库 `PRAGMA quick_check` 返回 `ok`，再启动服务。验证本机与公网 `/api/health`，并检查服务日志。
6. 完整备份及复制校验通过后，才可显式移除系统盘上的旧副本以释放空间。新盘上的回滚副本不替代异机备份；验证阶段不必立即重启整个 VPS。

此选项仅影响 Linux 挂载和 systemd 启动依赖；Windows 启动脚本及环境变量无需调整。Windows 迁移也需先停止写入、备份并校验，并同步核对实际数据路径和启动任务。

### 2.5 配置 systemd 服务

```bash
# 使用安装器（推荐）
sudo bash scripts/install-systemd.sh --port 3000 --data-dir /opt/ai-vault/data

# 启用并启动服务
sudo systemctl enable --now ai-vault

# 检查状态
sudo systemctl status ai-vault
```

**大库冷启动超时与就绪探测 Drop-in 配置（推荐）**：
当 SQLite 生产数据库体积较大（>1GB）时，系统底层启动加载与 WAL 页面初始化需要额外的 I/O 准备时间。建议添加 Drop-in 覆盖配置，将启动超时放宽至 180s 并在探测前留出 30s 平滑缓冲：

```bash
sudo mkdir -p /etc/systemd/system/ai-vault.service.d
cat << 'EOF' | sudo tee /etc/systemd/system/ai-vault.service.d/30-startup-timeout.conf
[Service]
TimeoutStartSec=180s
ExecStartPost=
ExecStartPost=/usr/bin/sleep 30
ExecStartPost=/usr/bin/node /opt/ai-vault/app/scripts/watchdog-core.js verify --port 3000 --vault-root /opt/ai-vault/app --expected-version git --expected-contract 1 --token-file /opt/ai-vault/data/.vault-token --server-path /opt/ai-vault/app/server.js
EOF

# 热重载生效（无需重启服务）
sudo systemd-analyze verify /etc/systemd/system/ai-vault.service
sudo systemctl daemon-reload
```

*回滚方法*：执行 `sudo rm -f /etc/systemd/system/ai-vault.service.d/30-startup-timeout.conf && sudo systemctl daemon-reload`。

**日志敏感信息脱敏 Drop-in 配置（systemd 253+）**：
为防止应用在启动或调试时将明文令牌输出到 journald，配置正则过滤丟弃敏感行：

```bash
cat << 'EOF' | sudo tee /etc/systemd/system/ai-vault.service.d/35-log-filter.conf
[Service]
# 脱敏启动日志中的明文 token 输出（~ 表示丢弃匹配行）
LogFilterPatterns=~\[AI Vault\] token:
EOF

# 热重载配置（下次服务重启时生效）
sudo systemctl daemon-reload
```

**内存防耗尽与 cgroup 资源边界 Drop-in 配置**：
生产服务器应配置软硬内存边界，防止单应用内存泄漏拖垮宿主机全局进程：

```bash
cat << 'EOF' | sudo tee /etc/systemd/system/ai-vault.service.d/40-memory-limit.conf
[Service]
# 内存软上限（限流与回收）：超过 2700M 时内核对内存申请线程施加背压并激进回收页缓存，不触发 OOM 杀进程
MemoryHigh=2700M
# 内存硬上限（物理隔离保护）：达到 3000M 时由 cgroup 触发局部 OOM Killer，隔离保护整机 SSH 与其他关键业务
MemoryMax=3000M
EOF

# 热重载配置（即刻生效，无需重启服务）
sudo systemctl daemon-reload
```

**首次启动后**，admin token 会生成在 `/opt/ai-vault/data/.vault-token`：
```bash
sudo cat /opt/ai-vault/data/.vault-token
```

### 2.6 配置 Caddy 反向代理

> 这是传统的直接公网暴露方式。若使用下节的 Cloudflare Tunnel，请不要同时让 Caddy
> 监听公网 80/443；Tunnel 已直接回源到 `127.0.0.1:3000`。

```bash
# 安装 Caddy
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install -y caddy

# 配置 Caddy
sudo cp deploy/caddy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy

# 验证
curl http://localhost:80/api/health
```

### 2.6.1 Cloudflare Tunnel（推荐用于仅出站公开 HTTPS）

此方案将浏览器的 HTTPS 请求交给 Cloudflare，再由 VPS 上的 `cloudflared` 通过**出站**
连接回源到 `127.0.0.1:3000`。AI Vault 不暴露 80/443 入站端口，浏览器可获得安全上下文，
从而使用 `showDirectoryPicker()`。

前置条件：域名已添加到 Cloudflare 并使用 Cloudflare Nameserver；VPS 能出站连接
Cloudflare（通常为 TCP/UDP 7844）。公开 DNS 记录必须保持 Cloudflare 代理状态（橙色云朵）。
不要保留指向 VPS IP 的同名 A/AAAA 记录，也不要将 Tunnel CNAME 改为灰云。

```bash
# 安装 cloudflared（Ubuntu/Debian）
sudo install -d -m 0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg \
  | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' \
  | sudo tee /etc/apt/sources.list.d/cloudflared.list >/dev/null
sudo apt-get update && sudo apt-get install -y cloudflared

# 该命令会给出一次性浏览器授权链接；用域名所在的 Cloudflare 账户完成授权
sudo cloudflared tunnel login

# 创建后记录输出的 UUID；凭证文件必须保密且不可提交到 Git
sudo cloudflared tunnel create ai-vault
```

创建 `/etc/cloudflared/config.yml`（替换 `<tunnel-id>`；实际凭证默认位于
`/root/.cloudflared/<tunnel-id>.json`）：

```yaml
tunnel: <tunnel-id>
credentials-file: /root/.cloudflared/<tunnel-id>.json

ingress:
  - hostname: avv.6543666.xyz
    service: http://127.0.0.1:3000
  - service: http_status:404
```

```bash
sudo chmod 600 /etc/cloudflared/config.yml
sudo cloudflared --config /etc/cloudflared/config.yml tunnel ingress validate

# 第一次创建记录；若迁移同名 A/AAAA 记录，先确认名称无误后加 --overwrite-dns
sudo cloudflared tunnel route dns ai-vault avv.6543666.xyz
# sudo cloudflared tunnel route dns --overwrite-dns ai-vault avv.6543666.xyz

# 安装并启动常驻服务（显式传 config，避免 sudo 使用错误的 HOME）
sudo cloudflared --config /etc/cloudflared/config.yml service install
sudo systemctl enable --now cloudflared
sudo systemctl status cloudflared
sudo cloudflared tunnel info ai-vault
```

在 Cloudflare 控制台中，将 SSL/TLS 加密模式设为 **Full**（不要使用 Flexible），并启用
**Always Use HTTPS**。先用 `curl https://avv.6543666.xyz/api/health` 验证成功，才执行下面的
切换；`GET /api/health` 预期返回 JSON，`HEAD` 可能因应用认证策略返回 401。

切换后，所有 MCP 客户端的 `AI_VAULT_SERVER` 也必须由旧的 `http://<vps-ip>` 更新为
`https://avv.6543666.xyz` 并重启客户端/插件；否则它们会继续请求已关闭的公网 80 端口。

前端关键脚本采用文件内容 SHA-256 版本 URL（`?v=<hash>`）：HTML 保持 `no-store`，而带正确
版本的脚本可长期缓存。每次脚本内容变化都会生成新的 URL，因此正常部署不需要手动清理
Cloudflare 缓存；若页面仍异常，先确认访问到的新 `index.html` 与应用 `/api/health` 版本。

```bash
# Tunnel 验证成功后，停用传统反代并关闭公网 Web 入站端口；保留 Caddy 配置作为回滚材料
sudo systemctl disable --now caddy
sudo ufw delete allow 80/tcp
sudo ufw delete allow 443/tcp
sudo ufw status numbered
```

回滚：重新放行 80/443 并 `sudo systemctl enable --now caddy`，然后在 Cloudflare DNS 中恢复
原记录。不要删除 `/root/.cloudflared/<tunnel-id>.json` 或 Tunnel，除非明确要吊销该连接。

排查命令：`sudo systemctl status cloudflared`、`sudo journalctl -u cloudflared -n 100 --no-pager`、
`sudo cloudflared tunnel info ai-vault`。常见原因是凭证文件权限错误、`config.yml` 缩进或
hostname 不匹配、Tunnel DNS 记录被改回 A 记录/灰云、或 VPS 无法出站到 Cloudflare。

### 2.7 配置防火墙

```bash
# 启用 UFW
sudo ufw enable

# Cloudflare Tunnel：仅开放 SSH；cloudflared 使用出站连接
sudo ufw allow 22/tcp

# 只有传统 Caddy 公网反代才需要：
# sudo ufw allow 80/tcp
# sudo ufw allow 443/tcp

# 查看状态
sudo ufw status
```

**注意**：传统 Caddy 模式还需在云服务商安全组开放 80/443。Cloudflare Tunnel 模式不需要
这些入站规则，但必须允许 VPS 的出站连接。

### 2.8 配置日志轮转

```bash
# 复制配置
sudo cp deploy/logrotate/ai-vault /etc/logrotate.d/ai-vault
sudo chmod 644 /etc/logrotate.d/ai-vault

# 测试
sudo logrotate -d /etc/logrotate.d/ai-vault
```

### 2.9 配置自动备份

脚本采用根盘暂存 + 跨盘原子传输 + `.partial` 防损坏设计：
1. **分盘空间门禁评估**：
   - 根盘门禁（`/var/tmp`）：`数据库实际体积 + 500MB 安全缓冲`
   - 数据盘门禁（`/opt/ai-vault/backups`）：`预估压缩体积(60%) + 500MB 安全缓冲`
2. **持锁安全与陈旧清理**：脚本获取 `flock` 文件锁后，自动扫描并清理历史上因断电或异常崩溃遗留的 `.*.partial*` 临时文件，避免长期累积占用磁盘。
3. **.partial 写入与原子更名**：
   - 未压缩 SQLite 快照写入根盘 `/var/tmp/.vault_${TS}.XXXXXX.partial`；
   - gzip 压缩并通过本地完整性校验后，跨盘移动为目标目录下的 `.vault_${TS}.db.gz.partial`；
   - 在数据盘执行目的地完整性校验（`gzip -t`）完全通过后，原子 `mv` 为正式归档 `vault_${TS}.db.gz` 并计算 SHA256；
   - 全链路信号清理：`trap 'rm -f -- "$BF" "$BF.gz" "$PARTIAL_DEST"' EXIT INT TERM` 确保任何阶段异常中断时残缺文件均被 100% 物理清理。
4. **保留策略与白名单**：
   - 只有在本次备份完整成功并校验后，才执行过期轮转清理；
   - 日常备份滚动保留最新 **2 份**（`MIN_BACKUPS=2`）；
   - 白名单永久保护历史基线（如 `20260924` 及 `.tar` 归档），严禁任何脚本轮转删除。
5. **干跑预览**：支持 `--dry-run` 参数，仅打印磁盘门禁评估与清理候选，不创建文件、不写日志、不淘汰任何归档。

```bash
# 复制备份脚本
sudo cp scripts/backup-vault.sh /opt/ai-vault/scripts/
sudo chmod 755 /opt/ai-vault/scripts/backup-vault.sh
sudo chown avault:avault /opt/ai-vault/scripts/backup-vault.sh

# 测试干跑预览
sudo -u avault /opt/ai-vault/scripts/backup-vault.sh --dry-run

# 添加 cron 任务（每天凌晨 3 点）
(sudo crontab -u avault -l 2>/dev/null; echo "0 3 * * * /opt/ai-vault/scripts/backup-vault.sh") | sudo crontab -u avault -

# 手动触发全量备份测试
sudo -u avault /opt/ai-vault/scripts/backup-vault.sh
ls -lh /opt/ai-vault/backups/
```

### 2.10 迁移模型缓存（可选但推荐）

如果 VPS 无法访问 HuggingFace（网络限制），需要手动上传模型缓存：

```bash
# 本地打包
cd /path/to/ai-vault
tar -czf transformers-cache.tar.gz .cache/transformers

# 上传到 VPS
scp transformers-cache.tar.gz ubuntu@your-vps-ip:/tmp/

# VPS 上解压
ssh ubuntu@your-vps-ip
sudo mkdir -p /opt/ai-vault/app/.cache
sudo tar -xzf /tmp/transformers-cache.tar.gz -C /opt/ai-vault/app/.cache
sudo chown -R avault:avault /opt/ai-vault/app/.cache
rm /tmp/transformers-cache.tar.gz

# 重启服务
sudo systemctl restart ai-vault
```

---

## 3. Docker 部署

### 3.1 安装 Docker

```bash
# 安装 Docker
curl -fsSL https://get.docker.com | sudo sh

# 将当前用户加入 docker 组（免 sudo）
sudo usermod -aG docker $USER
newgrp docker

# 验证
docker --version
docker compose version
```

### 3.2 部署

```bash
# 克隆代码
git clone https://github.com/your-repo/ai-vault.git
cd ai-vault

# 创建数据目录
mkdir -p data

# 构建并启动
docker compose up -d --build

# 查看日志
docker compose logs -f

# 获取 admin token
cat data/.vault-token
```

**挂载项目库目录（使用“扫描项目库”功能时必需）**：

在 `docker-compose.yml` 的服务下添加卷挂载与环境变量，把宿主机项目目录映射进容器：

```yaml
services:
  ai-vault:
    volumes:
      - ./data:/app/data
      - /host/path/to/projects:/projects:ro   # 建议只读挂载
    environment:
      AI_VAULT_PROJECTS_ROOT: /projects
```

容器内路径与宿主机路径无关，`AI_VAULT_PROJECTS_ROOT` 必须指向**容器内**的挂载点（如 `/projects`）。只读挂载（`:ro`）即可满足扫描需求；GitHub 导入的临时克隆目录在 `AI_VAULT_DATA_DIR/temp/` 下，不受影响。

### 3.3 配置反向代理

传统公网反代参考 [2.6 配置 Caddy 反向代理](#26-配置-caddy-反向代理)；仅出站 HTTPS
公开参考 [2.6.1 Cloudflare Tunnel](#261-cloudflare-tunnel推荐用于仅出站公开-https)。

---

## 4. 验证部署

### 4.1 健康检查

```bash
# Cloudflare Tunnel（生产 HTTPS）
curl https://avv.6543666.xyz/api/health

# 传统 Caddy 公网反代（端口 80）
# curl http://your-vps-ip/api/health

# 直接访问（端口 3000，仅本机）
curl http://127.0.0.1:3000/api/health

# 应返回：
# {"ok":true,"version":"<commit-hash>","db":{"ok":true}}
```

#### 当前生产拓扑与更新脚本验收

当前生产环境使用 Cloudflare Tunnel，而不是 Caddy 前置反代：

```text
客户端 -- HTTPS --> Cloudflare 边缘 -- Tunnel（出站）--> cloudflared
  --> http://127.0.0.1:3000 --> AI Vault Node 应用
```

因此 Caddy 保持 `inactive` 是预期状态；不要因为未监听 80 端口而启动它。`scripts/update-vps.sh`
和 `scripts/health-check.sh` 会分别检查本机 `127.0.0.1:3000/api/health` 与公网
`https://avv.6543666.xyz/api/health`：前者确认 Node 应用，后者确认 Tunnel 与 Cloudflare
链路。两者任一不是 HTTP 200 都会失败；公网失败时会额外报告 `cloudflared` 状态并提示检查
Tunnel/DNS 橙云配置。需要使用其他域名时，在运行脚本前设置
`AI_VAULT_PUBLIC_HEALTH_URL=https://<your-domain>/api/health`。

若未来切回 Caddy 前置反代，必须同步更新上述两个脚本、本文档及对应的健康检查 URL，不能仅
启用 Caddy 后保留 Tunnel 断言。

**全新部署首次启动验证（标准验收步骤，必做）**：

```bash
TOKEN=$(sudo cat /opt/ai-vault/data/.vault-token)
curl -H "x-vault-token: $TOKEN" http://127.0.0.1:3000/api/projects
# 应返回 200 与项目列表：说明引导 token 已随启动幂等写入 tokens 表（admin scope）。
# 若返回 401：引导 token 未入库（本修复之前的旧版本缺陷），拉取最新代码重启即可。
```

### 4.2 查看日志

```bash
# systemd 日志
sudo journalctl -u ai-vault -f

# 应用日志
sudo tail -f /opt/ai-vault/logs/ai-vault.log
sudo tail -f /opt/ai-vault/logs/ai-vault-error.log
```

### 4.3 测试 API

```bash
# 获取 token
TOKEN=$(sudo cat /opt/ai-vault/data/.vault-token)

# 列出项目（Tunnel 模式使用 HTTPS 域名）
curl -H "x-vault-token: $TOKEN" https://avv.6543666.xyz/api/projects

# 搜索笔记
curl -H "x-vault-token: $TOKEN" "https://avv.6543666.xyz/api/retrieve?q=test&project_id=personal-vault"

# 检查桥接直连状态与已下线草稿接口
curl -H "x-vault-token: $TOKEN" https://avv.6543666.xyz/api/sync/bridge/status
curl -s -o /dev/null -w "%{http_code}\n" -X POST -H "x-vault-token: $TOKEN" https://avv.6543666.xyz/api/archive/proposals  # 预期 410
```

---

## 5. 常见问题 FAQ

### Q1: npm install 失败，报 sharp 编译错误

**原因**：缺少 libvips 系统依赖。

**解决**：
```bash
sudo apt install -y libvips-dev
npm rebuild sharp
npm rebuild sharp --prefix node_modules/@xenova/transformers
```

### Q2: embedder 显示 unavailable

**原因**：模型缓存未迁移或 VPS 无法访问 HuggingFace。

**解决**：参考 [2.10 迁移模型缓存](#210-迁移模型缓存可选但推荐)。

### Q3: 80 端口无法访问

**传统 Caddy 模式原因**：云服务商安全组未开放端口。

**解决**：在云控制台的安全组中添加入站规则：
- 协议：TCP
- 端口：80
- 来源：0.0.0.0/0

**Cloudflare Tunnel 模式**：80/443 本来就不应开放。检查 `cloudflared` 是否 active、域名记录是否
仍为橙云的 Tunnel CNAME，以及 VPS 是否可出站访问 Cloudflare；详见
[2.6.1 Cloudflare Tunnel](#261-cloudflare-tunnel推荐用于仅出站公开-https)。

### Q4: Token 认证失败（401）

**原因**：Token 格式错误或已吊销。

**解决**：
```bash
# 检查 token 是否存在
sudo cat /opt/ai-vault/data/.vault-token

# 检查数据库中 token 状态
sqlite3 /opt/ai-vault/data/vault.db "SELECT id, name, scope, revoked FROM tokens"
```

### Q5: 服务启动失败，报端口占用

**原因**：端口 3000 被其他进程占用。

**解决**：
```bash
# 查看占用进程
sudo ss -tlnp | grep :3000

# 杀死进程或修改 .env 中的 PORT
```

---

## 6. 性能调优

### 6.1 SQLite 优化

```bash
# 启用 WAL 模式（已在代码中自动启用）
sqlite3 /opt/ai-vault/data/vault.db "PRAGMA journal_mode=WAL"

# 调整缓存大小（默认 2000 页）
sqlite3 /opt/ai-vault/data/vault.db "PRAGMA cache_size=10000"
```

### 6.2 Node.js 优化

在 `.env` 中添加：
```bash
NODE_OPTIONS="--max-old-space-size=2560"
```

### 6.3 系统优化

```bash
# 增加文件描述符限制
echo "* soft nofile 65536" | sudo tee -a /etc/security/limits.conf
echo "* hard nofile 65536" | sudo tee -a /etc/security/limits.conf

# 重新登录生效
```

---

## 7. 备份与恢复

### 7.1 手动备份

```bash
# 在线备份（推荐）
sqlite3 /opt/ai-vault/data/vault.db ".backup '/opt/ai-vault/backups/vault_backup.db'"

# 压缩
gzip /opt/ai-vault/backups/vault_backup.db
```

### 7.2 恢复

```bash
# 停止服务
sudo systemctl stop ai-vault

# 解压备份
gunzip /opt/ai-vault/backups/vault_20260815_191433.db.gz

# 替换数据库
sudo cp /opt/ai-vault/backups/vault_20260815_191433.db /opt/ai-vault/data/vault.db
sudo chown avault:avault /opt/ai-vault/data/vault.db

# 启动服务
sudo systemctl start ai-vault
```

---

## 8. 更新部署

### 8.0 配置 GitHub Deploy Key（更新链路前置，一次性）

私有仓库部署后 `git pull` 无法匿名拉取，且 `scripts/update-vps.sh` 的自动更新依赖 VPS 具备只读拉取能力。用只读 deploy key（单仓库、无过期轮换、泄漏影响面最小）：

```bash
# 1. VPS 上生成专用密钥（avault 是无 home 的系统用户，密钥放数据目录旁）
sudo mkdir -p /opt/ai-vault/.ssh
sudo ssh-keygen -t ed25519 -f /opt/ai-vault/.ssh/deploy_key -N '' -C 'ai-vault-vps-deploy-readonly'
sudo chown -R avault:avault /opt/ai-vault/.ssh
sudo chmod 700 /opt/ai-vault/.ssh && sudo chmod 600 /opt/ai-vault/.ssh/deploy_key
sudo cat /opt/ai-vault/.ssh/deploy_key.pub   # 复制公钥

# 2. GitHub 仓库 → Settings → Deploy keys → Add deploy key：粘贴公钥，不勾选 write access（只读）

# 3. VPS 上配置 git 走该密钥并指回 GitHub
sudo -u avault git -C /opt/ai-vault/app config core.sshCommand \
  "ssh -i /opt/ai-vault/.ssh/deploy_key -o UserKnownHostsFile=/opt/ai-vault/.ssh/known_hosts -o StrictHostKeyChecking=accept-new"
sudo -u avault git -C /opt/ai-vault/app remote set-url origin git@github.com:<user>/ai-vault.git

# 4. 验证（应返回 main 的 commit hash，不提示认证失败）
sudo -u avault git -C /opt/ai-vault/app ls-remote origin main
```

### 8.1 systemd 部署

```bash
# 备份当前版本
cd /opt/ai-vault/app
sudo -u avault git log --oneline -1 > /tmp/current_version.txt

# 拉取最新代码
sudo -u avault git pull

# 更新依赖（如有）
sudo -u avault npm install --ignore-scripts
sudo -u avault npm rebuild better-sqlite3

# 重启服务
sudo systemctl restart ai-vault

# 验证
sudo systemctl status ai-vault
curl http://localhost:80/api/health
```

### 8.2 Docker 部署

```bash
# 拉取最新镜像
docker compose pull

# 重启服务
docker compose up -d

# 清理旧镜像
docker image prune -f
```

---

## 9. 监控与告警

### 每日维护调度与自检（P0 治理）

- 服务自带每日维护定时器（默认本地时间 04:00 起，当天只跑一次，重启补跑）：低价值扫描、新鲜度扫描、三项自检告警（笔记增速 / 同名簇占比 / pending 积压），结果写 `audit_log`（action=`daily_maintenance_scan`）。
- 手动自检：`curl -H "x-vault-token: <admin-token>" http://127.0.0.1:3000/api/maintenance/self-check`
- 标题簇折叠（先 dry-run 确认再执行；仅"会话 · "高置信簇自动折叠，可回滚）：

  ```bash
  curl -X POST -H "x-vault-token: <admin-token>" -H "Content-Type: application/json" \
    -d '{"dryRun":true}' http://127.0.0.1:3000/api/maintenance/title-cluster-collapse
  ```

- 阈值环境变量：`AI_VAULT_DAILY_SCAN_HOUR`（默认 4）、`AI_VAULT_ALERT_MAX_DAILY_NOTES`（默认 300）、`AI_VAULT_ALERT_DUP_TITLE_RATIO`（默认 0.6）、`AI_VAULT_ALERT_PENDING_BACKLOG`（默认 150）。
- 自适应检索参数（初始校准值，支持随业务反馈微调）：`AI_VAULT_RETENTION_RATIO`（默认 0.90）、`AI_VAULT_ELBOW_THRESHOLD`（默认 0.020）。

### 存量 hash 回填（升级到含 P0-2 的版本后执行一次）

```bash
# 必须先重启服务到新代码，再回填；否则旧进程回写会把 hash 冲回空
# 数据目录与代码目录分离的部署（本文档默认 /opt/ai-vault/data）必须带 AI_VAULT_DATA_DIR 前缀，
# 否则脚本会误写代码目录下的默认库（--dry-run 显示 0 条是典型误判信号）
AI_VAULT_DATA_DIR=/opt/ai-vault/data node scripts/backfill-content-hash.js --dry-run
AI_VAULT_DATA_DIR=/opt/ai-vault/data node scripts/backfill-content-hash.js
```

### 9.1 健康检查脚本

参考 `scripts/health-check.sh`。

### 9.2 日志监控

```bash
# 实时查看错误日志
sudo tail -f /opt/ai-vault/logs/ai-vault-error.log

# 搜索错误
sudo grep -i "error\|fail" /opt/ai-vault/logs/ai-vault-error.log
```

### 9.3 资源监控

```bash
# 查看内存使用
free -h

# 查看磁盘使用
df -h /opt/ai-vault

# 查看进程状态
ps aux | grep ai-vault
```

---

## 10. 安全加固

### 10.1 防火墙

- Cloudflare Tunnel 模式仅开放 SSH（22）；不开放 80/443 入站
- 传统 Caddy 公网反代才开放 80/443
- 使用 UFW 或 iptables 限制来源 IP

### 10.2 SSH

- 禁用密码登录，仅使用密钥
- 修改默认端口（可选）
- 使用 fail2ban 防止暴力破解

### 10.3 应用

- 定期更新 Token
- 限制 API 访问频率
- 对外访问必须使用 HTTPS：可由 Caddy 管理证书，或由 Cloudflare Tunnel 提供边缘 HTTPS
- Cloudflare Tunnel 模式在控制台启用 Always Use HTTPS，保证浏览器目录选择 API 的安全上下文

---

## 附录

### A. 目录结构

```
/opt/ai-vault/
├── app/              # 代码和 node_modules
├── data/             # 数据库和配置
│   ├── vault.db      # SQLite 数据库
│   ├── vault.db-wal  # WAL 日志
│   ├── vault.db-shm  # 共享内存
│   ├── .vault-token  # Admin Token
│   └── vault_secrets.json
├── logs/             # 应用日志
├── backups/          # 自动备份
└── scripts/          # 运维脚本
```

### B. 端口说明

| 端口 | 服务 | 说明 |
|------|------|------|
| 22 | SSH | 远程管理 |
| 80 | Caddy（传统模式） | Cloudflare Tunnel 模式不监听、不放行 |
| 443 | Caddy（传统模式） | Cloudflare Tunnel 模式不监听、不放行 |
| 3000 | AI Vault | 应用服务（仅本机访问） |
| 7844（出站） | cloudflared | 到 Cloudflare 边缘的 Tunnel 连接；非入站端口 |

### C. 用户说明

| 用户 | 用途 |
|------|------|
| root | 系统管理 |
| ubuntu | 登录用户（sudo 权限） |
| avault | AI Vault 服务用户（低权限） |

---

## 11. 生产环境收尾发布、Drop-in 运维与令牌轮换 SOP (2026-10-08)

### 11.1 服务 Drop-in 完整清单与用途

生产实例配置了 5 项独立的 systemd Drop-in 配置（位于 `/etc/systemd/system/ai-vault.service.d/`）：

1. **`10-location.conf`**：数据存储路径挂载配置（`AI_VAULT_DATA_DIR=/opt/ai-vault/data`）。
2. **`20-data-mount.conf`**：数据盘挂载依赖声明（确保数据盘挂载完成后再拉起服务）。
3. **`30-startup-timeout.conf`**：放宽冷启动超时至 180s，并在拉起后留出 30s 缓冲后执行 `watchdog-core verify` 进行精准契约验证与版本钉核验。
4. **`35-log-filter.conf`**：利用 systemd 253+ 正则过滤器（`LogFilterPatterns=~\[AI Vault\] token:`），拦截丢弃任何意外输出到 journal 的明文令牌日志。
5. **`40-memory-limit.conf`**：配置 cgroup v2 资源边界：
   - `MemoryHigh=2700M`：软上限（限流与回收），超限时由内核激进回收文件页缓存并施加纳秒级申请延迟，**不杀死进程**；
   - `MemoryMax=3000M`：硬上限（物理隔离保护），物理防击穿整机关键 SSH 与交易进程。

### 11.2 新版发布与不可变部署步骤

为避免停机时间过长与磁盘空间膨胀，采用本地快照硬链接部署：

```bash
# 1. 停机维护前检查空间与进程快照
df -h /opt/ai-vault/backups /opt/ai-vault/data /var/tmp
systemctl list-units --type=service --state=running > /tmp/services-before.txt
ps -eo pid,lstart,user,cmd > /tmp/ps-before.txt

# 2. 停止服务并执行全量备份
sudo systemctl stop ai-vault
sudo -u avault /opt/ai-vault/scripts/backup-vault.sh

# 3. 部署新版并硬链接复用 node_modules
sudo -u avault mv /opt/ai-vault/app /opt/ai-vault/app.rollback-10bfeb8
sudo -u avault git clone /opt/ai-vault/app.rollback-10bfeb8 /opt/ai-vault/app
sudo -u avault git -C /opt/ai-vault/app checkout -B main <NEW_COMMIT_HASH>
sudo -u avault cp -al /opt/ai-vault/app.rollback-10bfeb8/node_modules /opt/ai-vault/app/node_modules
sudo -u avault cp -p /opt/ai-vault/app.rollback-10bfeb8/.env /opt/ai-vault/app/.env
sudo -u avault cp -al /opt/ai-vault/app.rollback-10bfeb8/.cache /opt/ai-vault/app/.cache

# 4. 启动新版并验证探活与脱敏
sudo systemctl start ai-vault
curl -s http://127.0.0.1:3000/api/health
```

### 11.3 紧急回滚 SOP

若新版本无法通过健康检查或数据校验异常，执行单步回滚：

```bash
# 停止故障服务
sudo systemctl stop ai-vault

# 恢复回滚目录
sudo rm -rf /opt/ai-vault/app
sudo -u avault mv /opt/ai-vault/app.rollback-10bfeb8 /opt/ai-vault/app

# 移除审计日志防篡改触发器（确保旧版及历史运维脚本兼容性）
sudo -u avault sqlite3 /opt/ai-vault/data/vault.db "DROP TRIGGER IF EXISTS trg_prevent_audit_log_delete; DROP TRIGGER IF EXISTS trg_prevent_audit_log_update;"

# 重启旧版并验证
sudo systemctl start ai-vault
curl -s http://127.0.0.1:3000/api/health
```

### 11.4 令牌安全轮换与旧令牌吊销 SOP

```bash
# 1. 在生产环境通过应用数据层创建新令牌并写审计
sudo -u avault node -e "
  const store = require('/opt/ai-vault/app/store');
  const created = store.createToken('primary-admin-rotated', 'admin');
  store.writeAudit({ action: 'token_rotate', resourceId: created.id, detail: 'Manual rotation' });
  require('fs').writeFileSync('/opt/ai-vault/data/.vault-token', created.plaintext.trim(), { mode: 0o600 });
"

# 2. 验证看门狗与契约探活
sudo -u avault node /opt/ai-vault/app/scripts/watchdog-core.js verify --port 3000 --vault-root /opt/ai-vault/app --token-file /opt/ai-vault/data/.vault-token

# 3. 同步本地开发环境 .vault-token 后，通过 API 吊销旧令牌
curl -s -X DELETE -H "Authorization: Bearer <NEW_TOKEN>" http://127.0.0.1:3000/api/tokens/<OLD_TOKEN_ID>
```

### 11.5 2026-10-08 空间释放、向量回填回滚命令与 03:10 备份核验

#### 1. 空间释放记录
- **已删除文件**：`/opt/ai-vault/.migration-20260925.pending_delete_after_24h/ai-vault-before.tar`
- **文件校验**：大小 `2,288,373,760` 字节，SHA256 为 `96D685883B57AF85D17627366C5469E8F2A293B147E8B5FCA42860172F3CCE27`，本地 G 盘已留存完全一致副本。
- **释放效果**：数据盘可用空间由 524MB 恢复至 2.7GB（占用率由 95% 降至 72%）。

#### 2. 向量回填行级回滚命令（保留 tracking 机制）
若需撤销本次补齐的 29,567 条分块向量，执行行级无损回滚：
```bash
sudo -u avault node /opt/ai-vault/app/scripts/standalone-vector-backfill.js --rollback
```

#### 3. 每日 03:10 备份只读核验命令
```bash
# 1. 检查最新生成的归档文件
sudo -u avault bash -c 'ls -lh /opt/ai-vault/backups/vault_$(date +%Y%m%d)_0300*.db.gz'

# 2. 校验 gzip 完整性与 exit code
sudo -u avault bash -c 'gzip -t /opt/ai-vault/backups/vault_$(date +%Y%m%d)_0300*.db.gz && echo "GZIP_OK"'

# 3. 确认无遗留 .partial 临时文件
sudo -u avault bash -c 'shopt -s nullglob; files=(/opt/ai-vault/backups/*.partial); if ((${#files[@]})); then ls -l -- "${files[@]}"; else echo "NO_STALE_PARTIAL"; fi'
```

### 11.6 2026-10-09 会话降权 0.85 与多模型池配置及回滚说明

#### 1. 会话类分块降权 0.85 部署与回滚
- **实现口径**：在 `multiSignalRerank` 中，对 ID 以 `session-` 开头或标题以 `会话 · ` 开头的分块得分乘 `0.85`；支持环境变量 `AI_VAULT_SESSION_RERANK_WEIGHT` 覆盖。
- **可解释性溯源**：`citationTrace` 与 `humanHitReason` 明确标注 `会话类降权 ×0.85`。
- **回滚方案 A（环境变量即时覆盖）**：
  在 systemd drop-in 中配置恢复系数 1.05 或 1.0：
  ```bash
  sudo systemctl edit ai-vault
  # 写入：
  # [Service]
  # Environment="AI_VAULT_SESSION_RERANK_WEIGHT=1.05"
  sudo systemctl restart ai-vault
  ```
- **回滚方案 B（Git 代码回滚）**：
  ```bash
  sudo -u avault git -C /opt/ai-vault/app checkout 9e75abeb2b3ab8b183c97fa679ee4bceb4608430
  sudo systemctl restart ai-vault
  ```

#### 2. 第二个模型接入、多模型池配置与自动切换机制
- **模型拓扑**：
  - 主用模型：`agnes`（priority: 0, active）
  - 备用模型：`Gemini 3.8 Flash (AGM)`（priority: 1, enabled: true）
  - 停用模型：`1`（127.0.0.1:8045, priority: 2, enabled: false）
- **路由控制参数**：`autoSwitch: true`, `cooldownSeconds: 60`, `softThreshold: 0.9`。
- **自动切换实际行为语义**：
  - 当主用模型遇到 401/403/429/5xx、超时或网络中断等故障时，自动触发重试并切换至备用模型，记录切换审计日志，主模型进入 60 秒冷却期；
  - 冷却期内的新请求直接由备用模型承接，不再重复尝试故障的主用模型；
  - 冷却期届满后，主用模型恢复为 `available` 状态，并在后续请求中作为单次探活请求（probe）置于候选队列首位。若探活成功则直接使用并清除故障标记；若探活失败则重新进入冷却，当前活动模型保持备用模型不变；
  - 每日用量达 `softThreshold`（90%）即标记为 `exhausted`，平滑转移流量。
- **生产配置回滚方式**：
  若需彻底恢复至变更前基准状态，可参考本地归档的原始配置快照 `D:\project\ai-vault\artifacts\vps_evidence\chat_model_snapshot_pre_step4.json`，通过应用管理接口（`POST /api/model-config`）恢复旧配置：将 `autoSwitch` 设置为 `false`，将备用模型设为 `enabled: false`，并将 `activeConnectionId` 锁定为 `model-1785522827550`（agnes）。

> **运维安全警示（运行时属性与 systemctl revert 禁令）**：
> 撤销或修改 systemd 运行时属性（通过 `--runtime` 注入的参数）时，**绝对禁止使用 `systemctl revert`**！
> `systemctl revert` 会连带清空 `/etc/systemd/system/ai-vault.service.d/` 目录下的全部持久化加固 drop-in 配置（包括 10-location.conf、20-data-mount.conf、30-startup-timeout.conf、35-log-filter.conf、40-memory-limit.conf 等核心文件）。
> 所有 `--runtime` 设置的内存限制等属性在系统重启后会自动失效；若需即时恢复，必须使用显式命令（如 `sudo systemctl set-property --runtime ai-vault MemoryHigh=2700M && sudo systemctl daemon-reload`），切勿使用 revert。

#### 3. 部署后“一周观察期”只读运维巡检命令清单
生产上线后的一周观察期内，所有巡检严格执行只读命令，禁止任何破坏性写入：

```bash
# 1. 基础健康检查与 Node 内存（重点观察 version、pid、heapUsedMb、rssMb）
curl -s http://127.0.0.1:3000/api/health | jq .

# 2. 内核 cgroup 内存使用与 memory.events（重点关注 high 计数与 oom 是否为 0）
systemctl show ai-vault --property=MemoryCurrent,MemoryPeak,MemoryHigh,MemoryMax
cat /sys/fs/cgroup/system.slice/ai-vault.service/memory.events

# 3. 查看自部署以来的系统错误日志（正常应无任何报错 entries）
journalctl -u ai-vault -p err..emerg --since "2026-10-09 03:16:00" --no-pager

# 4. 查看模型路由状态、最近切换记录（lastSwitch）与今日各模型调用量（需带 Write 令牌）
sudo -u avault bash -c 'printf "Authorization: Bearer %s\n" "$(cat /opt/ai-vault/data/.vault-token)" | curl --fail --silent --show-error --header @- http://127.0.0.1:3000/api/model-config' | jq '{
  activeConnectionId: .activeConnectionId,
  autoSwitch: .autoSwitch,
  lastSwitch: .lastSwitch,
  connections: [.connections[] | {id: .id, name: .name, priority: .priority, status: .status, todayUsage: .todayUsage}]
}'

# 5. 只读检查数据库中最近 20 次模型调用事件（查看是否有连续 failover 或异常耗时）
sudo -u avault sqlite3 -readonly /opt/ai-vault/data/vault.db \
  "SELECT id, event_type, connection_id, model, success, duration_ms, error_code, created_at FROM usage_events ORDER BY id DESC LIMIT 20;"

# 6. 先核对库内实际动作名，再检查代码定义的 model_pool_switch
sudo -u avault sqlite3 -readonly /opt/ai-vault/data/vault.db \
  "SELECT action, COUNT(*) FROM audit_log GROUP BY action;"
sudo -u avault grep -n "audit('model_pool_switch'" /opt/ai-vault/app/model-pool.js
# 当前没有该动作行只说明未见持久化审计；同时核对命令 4 的 lastSwitch。
sudo -u avault sqlite3 -readonly /opt/ai-vault/data/vault.db \
  "SELECT id, action, resource_id, detail, timestamp FROM audit_log WHERE action='model_pool_switch' ORDER BY id DESC LIMIT 10;"

# 7. 每日定时冷备归档状态与磁盘余量（需 avault 权限访问 backups 目录；确保保留 2 份归档且可用空间 >= 2GB）
sudo -u avault bash -c 'ls -lha /opt/ai-vault/backups/vault_*.db.gz*'
df -BM /opt/ai-vault
```

---

2026-10-09 13:29:48 的运行时保护由 ai-trader 半日任务的人类授权执行：
`systemctl set-property --runtime ai-vault.service MemoryHigh=1536M`。
它通过 `/run/systemd/system.control/ai-vault.service.d/50-MemoryHigh.conf` 覆盖
持久化的 `2700M`，持久化文件 SHA256 未改变，`MemoryMax=3000M` 未改变。
“生产冻结”须披露此跨任务例外。撤销必须取得明确授权后只删除该运行时
MemoryHigh drop-in 并 `daemon-reload`，不使用会撤销其他配置的 `systemctl revert`。
此次核查已找到授权，故保留覆盖。详见 [核查报告](docs/reasoning-memory-20261009.md)。

**最后更新**：2026-10-09
**维护者**：AI Vault Team

## 向量持久化健康与增量回填（2026-10-07）

Windows 与 Linux 使用相同的 SQLite 向量流程。服务启动仅报告持久化健康并延迟加载嵌入模型，`deferred` 是正常状态；不自动全量装载/重嵌入。已认证的 `GET /api/system/vector-health` 返回 sqlite-vec 版本、维度、四张影子表行数、有效覆盖、孤立向量、未分块笔记、资源及最近失败。

先以 `POST /api/index/rebuild-vectors` 请求 `{"dryRun":true}`；核对 `coverage.missing`（已有有效分块）与 `chunkPlan` / `plannedNewChunks`（尚未分块笔记）。批准执行后请求 `{}`，服务在首次分块/向量写入之前用 SQLite backup 保留包含 WAL 的快照，按 `batchSize` 1–64 分批处理。可通过 UI 中断，或限制 `maxBatches` 后再次执行续跑；已写向量不会重复生成。失败 HTTP 500 并记录 vector_sync_failures，前端持续显示原因。有效期过滤和空 ID 校验不放宽，notes 不删除，孤立/失效向量保留并单独统计；`force` 全量重嵌入被拒绝。

备份在 `AI_VAULT_DATA_DIR` 下产生，必须预留至少一个数据库快照的额外空间。遗留向量文件也遵循该数据目录，模型缓存仍由 `AI_VAULT_CACHE_DIR` 决定。Linux Node 原生模块须用 ExecStart 实际解释器验证；Windows 可用已有 `AI_VAULT_NODE` 明确解释器。开发验收的 DB/DATA_DIR/CACHE_DIR/INSTANCE_ID_FILE 均需隔离到临时目录。没有新增启动环境变量或 systemd / Docker / Windows 启动脚本参数。

2026-10-07 实例只读证据表明 ai-vault inactive，配置仍指向已不存在的 app 目录。目录恢复、环境路径核对、备份、拉代码、迁移和重启都尚未执行，须另行批准，不能将 GitHub 推送等同于服务生效。详细证据见 [诊断报告](docs/vector-diagnosis-2026-10-07.md)、[副本验证报告](docs/vector-verification-2026-10-07.md)。
# 多模型池升级说明

首次访问模型配置接口前，确认 `AI_VAULT_DB` 所在目录可写且至少有一份数据库的剩余空间。模块使用 SQLite backup（包含 WAL）生成 `.backup-model-pool-<timestamp>` 后才幂等迁移旧配置；备份失败中止并返回错误。密钥沿用 `AI_VAULT_DATA_DIR/vault_secrets.json`，不进入数据库、日志、页面或导出。

Linux/VPS 与 Windows 共用相同迁移和配置逻辑，自动切换默认关闭；在“设置 → 大模型连接”确认当前模型、优先级、每日软上限和冷却期。嵌入模型与 Chat 模型路由独立，升级不会切换嵌入模型。无新增依赖、环境变量或 systemd/Windows 启动脚本要求。经批准发布时需要拉取代码并重启服务；本次未执行 VPS 写入或重启。详见 [多模型池说明](docs/model-pool-20261007.md)。
