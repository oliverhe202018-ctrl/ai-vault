# AI Vault 部署检查清单

部署前后逐项检查，确保不遗漏关键步骤。

---

## 部署前检查

### 系统环境

- [ ] 操作系统：Ubuntu 22.04/24.04 LTS 或 Debian 11/12
- [ ] CPU：≥ 1 核
- [ ] 内存：≥ 2 GB（推荐 4 GB）
- [ ] 磁盘：≥ 20 GB（推荐 40 GB）
- [ ] 网络：公网 IP，带宽 ≥ 1 Mbps

### 软件依赖

- [ ] Node.js ≥ 18（推荐 22 LTS）：`node --version`
- [ ] npm ≥ 10：`npm --version`
- [ ] Git：`git --version`
- [ ] SQLite ≥ 3.35：`sqlite3 --version`
- [ ] build-essential（原生模块编译）：`gcc --version`

### 网络配置

- [ ] SSH 端口（22）可访问
- [ ] HTTP 端口（80）可访问
- [ ] HTTPS 端口（443）可访问（如需要）
- [ ] 云服务商安全组已开放 80/443 端口

### 用户和权限

- [ ] 创建专用用户：`sudo adduser --system --group --no-create-home avault`
- [ ] 创建目录结构：`/opt/ai-vault/{app,data,logs,backups,scripts}`
- [ ] 目录权限：`sudo chown -R avault:avault /opt/ai-vault`

---

## 部署中检查

### 代码部署

- [ ] 克隆代码到 `/opt/ai-vault/app`
- [ ] 安装依赖：`npm install --ignore-scripts`
- [ ] 编译 better-sqlite3：`npm rebuild better-sqlite3`
- [ ] 验证 better-sqlite3：`node -e 'require("better-sqlite3")'`
- [ ] （可选）编译 sharp：`npm rebuild sharp`

### 配置部署

- [ ] 创建 `.env` 文件（从 `.env.example` 复制）
- [ ] 设置 `AI_VAULT_DATA_DIR=/opt/ai-vault/data`
- [ ] 设置 `AI_VAULT_HOST=127.0.0.1`
- [ ] 设置 `PORT=3000`（注意：变量名是 PORT，无 AI_VAULT_PORT 变量）
- [ ] 设置 `NODE_ENV=production`
- [ ] （可选，启用项目库扫描）设置 `AI_VAULT_PROJECTS_ROOT=/opt/ai-vault-projects`，目录存在且 avault 可读

### systemd 服务

- [ ] 运行安装器：`sudo bash scripts/install-systemd.sh`
- [ ] 启用服务：`sudo systemctl enable ai-vault`
- [ ] 启动服务：`sudo systemctl start ai-vault`
- [ ] 检查状态：`sudo systemctl status ai-vault`（应为 active (running)）
- [ ] 获取 admin token：`sudo cat /opt/ai-vault/data/.vault-token`

### 反向代理

- [ ] 安装 Caddy：`sudo apt install caddy`
- [ ] 配置 Caddyfile：`sudo cp deploy/caddy/Caddyfile /etc/caddy/Caddyfile`
- [ ] 重载 Caddy：`sudo systemctl reload caddy`
- [ ] 验证代理：`curl http://localhost:80/api/health`

### 防火墙

- [ ] 启用 UFW：`sudo ufw enable`
- [ ] 开放 22 端口：`sudo ufw allow 22/tcp`
- [ ] 开放 80 端口：`sudo ufw allow 80/tcp`
- [ ] 开放 443 端口：`sudo ufw allow 443/tcp`
- [ ] 查看状态：`sudo ufw status`

### 日志轮转

- [ ] 复制配置：`sudo cp deploy/logrotate/ai-vault /etc/logrotate.d/`
- [ ] 设置权限：`sudo chmod 644 /etc/logrotate.d/ai-vault`
- [ ] 测试配置：`sudo logrotate -d /etc/logrotate.d/ai-vault`

### 自动备份

- [ ] 复制脚本：`sudo cp scripts/backup-vault.sh /opt/ai-vault/scripts/`
- [ ] 设置权限：`sudo chmod 755 /opt/ai-vault/scripts/backup-vault.sh`
- [ ] 添加 cron：`0 3 * * * /opt/ai-vault/scripts/backup-vault.sh`
- [ ] 手动测试：`sudo -u avault /opt/ai-vault/scripts/backup-vault.sh`
- [ ] 验证备份：`ls -lh /opt/ai-vault/backups/`

### 模型缓存（可选）

- [ ] 本地打包：`tar -czf transformers-cache.tar.gz .cache/transformers`
- [ ] 上传到 VPS：`scp transformers-cache.tar.gz ubuntu@vps:/tmp/`
- [ ] 解压到正确位置：`/opt/ai-vault/app/.cache/transformers`
- [ ] 设置权限：`sudo chown -R avault:avault /opt/ai-vault/app/.cache`
- [ ] 重启服务：`sudo systemctl restart ai-vault`

---

## 部署后检查

### 服务状态

- [ ] AI Vault 服务运行：`sudo systemctl status ai-vault`
- [ ] Caddy 服务运行：`sudo systemctl status caddy`
- [ ] 端口监听正常：`sudo ss -tlnp | grep -E ":80|:3000"`

### 功能验证

- [ ] 健康检查：`curl http://your-vps-ip/api/health`
- [ ] 返回 `{"ok":true,"version":"...","db":{"ok":true}}`
- [ ] **全新部署首次启动验证（必做）**：引导 token 鉴权通过——`curl -H "x-vault-token: $TOKEN" http://127.0.0.1:3000/api/projects` 返回 200；401 = 引导 token 未入库（旧版本缺陷），更新代码重启（详见 DEPLOY-VPS.md 4.1）
- [ ] 项目列表：`curl -H "x-vault-token: $TOKEN" http://your-vps-ip/api/projects`
- [ ] 笔记搜索：`curl -H "x-vault-token: $TOKEN" "http://your-vps-ip/api/retrieve?q=test"`

### 数据完整性

- [ ] 数据库文件存在：`ls -lh /opt/ai-vault/data/vault.db`
- [ ] 数据库完整性：`sqlite3 vault.db "PRAGMA integrity_check"`（应返回 ok）
- [ ] 笔记数量正确：`sqlite3 vault.db "SELECT COUNT(*) FROM notes"`

### 日志检查

- [ ] 无严重错误：`sudo tail -50 /opt/ai-vault/logs/ai-vault-error.log`
- [ ] embedder 就绪：`sudo grep "embedder ready" /opt/ai-vault/logs/ai-vault.log`
- [ ] 向量索引完成：`sudo grep "vector-seed" /opt/ai-vault/logs/ai-vault.log`

### 资源使用

- [ ] 内存使用正常：`free -h`（可用内存 > 500MB）
- [ ] 磁盘使用正常：`df -h /opt/ai-vault`（使用率 < 80%）
- [ ] 进程 CPU 正常：`top -p $(pgrep -d, -f "node.*server.js")`

### 安全检查

- [ ] Token 未泄露：检查日志中无 token 明文
- [ ] 防火墙生效：`sudo ufw status`（仅开放 22/80/443）
- [ ] 服务用户正确：`ps aux | grep ai-vault`（应为 avault 用户）
- [ ] 文件权限正确：`ls -la /opt/ai-vault/data/`（应为 avault:avault）

---

## 常见问题快速排查

### 服务无法启动

```bash
# 查看详细错误
sudo journalctl -u ai-vault -n 50 --no-pager

# 检查端口占用
sudo ss -tlnp | grep :3000

# 检查文件权限
ls -la /opt/ai-vault/data/
```

### 健康检查失败

```bash
# 检查服务状态
sudo systemctl status ai-vault

# 检查日志
sudo tail -20 /opt/ai-vault/logs/ai-vault-error.log

# 直接访问应用
curl http://127.0.0.1:3000/api/health
```

### 80 端口无法访问

```bash
# 检查 Caddy 状态
sudo systemctl status caddy

# 检查 UFW
sudo ufw status

# 检查云服务商安全组（需在控制台操作）
```

### Embedder 不可用

```bash
# 检查模型缓存
ls -la /opt/ai-vault/app/.cache/transformers/

# 检查错误日志
sudo grep -i "embedder\|model" /opt/ai-vault/logs/ai-vault-error.log

# 手动测试模型加载
sudo -u avault node -e 'require("/opt/ai-vault/app/node_modules/@xenova/transformers").pipeline("feature-extraction","Xenova/bge-small-zh-v1.5").then(()=>console.log("OK")).catch(e=>console.log("FAIL:",e.message))'
```

---

## 部署后维护

### 每日检查

- [ ] 服务运行正常
- [ ] 磁盘空间充足
- [ ] 备份成功执行

### 每周检查

- [ ] 日志轮转正常
- [ ] 备份文件完整
- [ ] 无异常错误日志

### 每月检查

- [ ] 更新系统包：`sudo apt update && sudo apt upgrade`
- [ ] 检查 AI Vault 更新：`cd /opt/ai-vault/app && git fetch`
- [ ] 审查安全日志
- [ ] 验证备份可恢复

---

## 紧急联系

- **服务宕机**：`sudo systemctl restart ai-vault`
- **磁盘满**：清理日志 `sudo truncate -s 0 /opt/ai-vault/logs/*.log`
- **数据库损坏**：从备份恢复（参考 DEPLOY-VPS.md 7.2）

---

**最后更新**：2026-08-15  
**维护者**：AI Vault Team
