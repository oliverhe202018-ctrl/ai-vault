# AI Vault VPS 部署经验记录

记录部署过程中的关键决策、遇到的问题、解决方案和经验教训。

---

## 部署概述

**部署日期**：2026-08-15  
**VPS 配置**：
- 操作系统：Ubuntu 24.04.4 LTS
- CPU：2 核
- 内存：3.6 GB
- 磁盘：40 GB（使用 45%）
- 部署方式：systemd 裸机部署
- 反向代理：Caddy v2.11.4

**部署结果**：
- 数据库：709 MB，2548 条笔记，9 个项目
- 服务状态：active (running)
- 健康检查：通过
- 向量检索：正常工作（confidence=0.84）

---

## 关键决策

### 决策 1：选择 systemd 裸机部署而非 Docker

**原因**：
1. 单实例部署，无需容器隔离
2. 原生性能，无容器开销
3. 直接访问文件系统，备份和调试更方便
4. 与本地 Windows 看门狗逻辑一致，便于维护

**权衡**：
- 优点：性能好、调试方便、更新简单
- 缺点：环境依赖多、隔离性低

### 决策 2：使用 Caddy 而非 Nginx

**原因**：
1. 配置简单，单文件 Caddyfile
2. 自动 HTTPS（有域名时）
3. 内置安全头支持
4. 内存占用低（~50MB）

**权衡**：
- 优点：配置简单、自动 HTTPS、性能好
- 缺点：生态不如 Nginx、高级功能较少

### 决策 3：数据目录与代码目录分离

**配置**：
- 代码：`/opt/ai-vault/app`
- 数据：`/opt/ai-vault/data`
- 日志：`/opt/ai-vault/logs`
- 备份：`/opt/ai-vault/backups`

**原因**：
1. 代码更新不影响数据
2. 备份只需备份数据目录
3. 权限管理更清晰
4. 便于迁移和恢复

---

## 遇到的问题与解决方案

### 问题 1：npm ci 在 Linux 上失败

**错误信息**：
```
npm error code EUSAGE
npm error Missing: sqlite-vec-linux-x64@0.1.6
```

**根因**：
Windows 生成的 `package-lock.json` 缺少 Linux 平台的 `sqlite-vec` 二进制包，`npm ci` 严格按 lockfile 安装导致失败。

**解决方案**：
```bash
# 跳过原生编译脚本
npm install --ignore-scripts

# 手动编译 better-sqlite3
npm rebuild better-sqlite3
```

**经验教训**：
- 跨平台部署时，`npm ci` 可能不兼容，改用 `npm install --ignore-scripts`
- 原生模块需要手动 rebuild

---

### 问题 2：sharp 原生模块编译失败

**错误信息**：
```
npm error gyp ERR! build error
npm error gyp ERR! stack Error: `make` failed with exit code: 2
npm error gyp ERR! cwd /opt/ai-vault/app/node_modules/@xenova/transformers/node_modules/sharp
```

**根因**：
VPS 缺少 `libvips` 系统依赖，sharp 图像库无法编译。

**解决方案**：
```bash
# 安装系统依赖
sudo apt install -y libvips-dev

# 编译顶层 sharp
npm rebuild sharp

# 编译嵌套 sharp（@xenova/transformers 内部）
cd node_modules/@xenova/transformers/node_modules/sharp
npm install
```

**经验教训**：
- sharp 依赖 libvips，需要在 VPS 上安装
- 嵌套依赖（如 @xenova/transformers 内的 sharp）也需要单独编译
- 如果不需要图像嵌入功能，可以跳过 sharp 编译

---

### 问题 3：Embedder 显示 unavailable

**错误信息**：
```
embedder status: unavailable
模型加载失败：fetch failed
```

**根因**：
VPS 无法访问 HuggingFace（网络限制），模型缓存未迁移到 VPS。

**解决方案**：
```bash
# 本地打包模型缓存
tar -czf transformers-cache.tar.gz .cache/transformers

# 上传到 VPS
scp transformers-cache.tar.gz ubuntu@vps:/tmp/

# VPS 上解压
sudo mkdir -p /opt/ai-vault/app/.cache
sudo tar -xzf /tmp/transformers-cache.tar.gz -C /opt/ai-vault/app/.cache
sudo chown -R avault:avault /opt/ai-vault/app/.cache

# 重启服务
sudo systemctl restart ai-vault
```

**经验教训**：
- 离线/内网环境需要手动迁移模型缓存
- 模型缓存约 24MB，上传很快
- 可以通过设置 `AI_VAULT_EMBED_REMOTE=false` 强制使用缓存

---

### 问题 4：Token 认证失败（401 Unauthorized）

**错误信息**：
```
curl: (6) Could not resolve host: 404664f6...
```

**根因**：
PowerShell → SSH → bash 命令传递链中引号被破坏，导致 curl 将 token 值误解析为主机名。

**解决方案**：
使用脚本文件方式绕过引号问题：
```bash
# 创建脚本文件
cat > /tmp/test.sh << 'EOF'
#!/bin/bash
TOKEN=$(sudo cat /opt/ai-vault/data/.vault-token | tr -d "\n\r ")
curl -s -H "x-vault-token: ${TOKEN}" http://localhost:3000/api/health
EOF

# 上传并执行
scp /tmp/test.sh ubuntu@vps:/tmp/
ssh ubuntu@vps "sudo bash /tmp/test.sh"
```

**经验教训**：
- PowerShell 的引号处理与 bash 不同，复杂命令容易出错
- 使用脚本文件方式更可靠
- Token 读取时需要去除换行符

---

### 问题 5：Caddy 配置语法错误

**错误信息**：
```
Error: adapting config using caddyfile: /etc/caddy/Caddyfile:3 - Error during parsing: directive 'header_up' is not a valid option
```

**根因**：
`header_up` 必须在 `reverse_proxy` 块内，不能直接放在站点块中。

**错误配置**：
```caddyfile
:80 {
    reverse_proxy 127.0.0.1:3000
    header_up X-Real-IP {remote_host}  # 错误位置
}
```

**正确配置**：
```caddyfile
:80 {
    reverse_proxy 127.0.0.1:3000 {
        header_up X-Real-IP {remote_host}  # 正确位置
    }
}
```

**经验教训**：
- Caddy 指令有严格的作用域限制
- `header_up` 只能在 `reverse_proxy` 块内使用
- 配置前参考官方文档或示例

---

### 问题 6：80 端口无法访问

**错误信息**：
```
ERR_CONNECTION_TIMED_OUT
```

**根因**：
云服务商（腾讯云）安全组未开放 80 端口。UFW 已开放，但云安全组在更外层。

**解决方案**：
在腾讯云控制台操作：
1. 进入云服务器 → 找到实例
2. 点击"安全组"标签页
3. 添加入站规则：
   - 协议：TCP
   - 端口：80
   - 来源：0.0.0.0/0
   - 策略：允许

**经验教训**：
- 云服务商有双层防火墙：UFW + 云安全组
- UFW 配置正确不代表公网可访问
- 需要在云控制台单独配置安全组

---

### 问题 7：SSH 连接被拒绝

**错误信息**：
```
kex_exchange_identification: Connection closed by remote host
```

**根因**：
并发 SSH 连接过多，触发了 sshd 的 MaxStartups 限制，或者 sshd 服务卡住。

**解决方案**：
```bash
# VPS 上执行（通过 VNC 控制台）
sudo systemctl restart sshd

# 检查连接限制
sudo cat /etc/ssh/sshd_config | grep -i maxstartups

# 调整限制（如需要）
sudo nano /etc/ssh/sshd_config
# 添加：MaxStartups 10:30:60
sudo systemctl restart sshd
```

**经验教训**：
- 避免同时发起过多 SSH 连接
- 使用脚本批量执行命令，减少连接次数
- 如果 SSH 不可用，可通过 VNC 控制台排查

---

### 问题 8：全新数据目录冷启动后所有 API 永久 401（引导 token 死锁）

**发现方式**：
2026-08-15 GitHub 导入功能冒烟测试（tests/regression/github-workspace-smoke.js）在隔离的全新数据目录上首次运行时暴露——此前所有开发/测试都跑在迁移来的老库上，问题被掩盖。

**错误信息**：
所有 `/api/*` 请求返回 `401 Unauthorized: missing or invalid token`，但服务启动日志正常（还打印了 token），无任何崩溃迹象。

**根因链**：
1. `initTokens()` 首次启动生成随机 token，只写入 `.vault-token` 文件并打印日志
2. 该 token 从未 INSERT 进 SQLite tokens 表（唯一入库路径是 createToken API）
3. `findTokenByValue()` 只查 tokens 表
4. → 服务看似启动成功，实则无任何有效凭据；且无凭据无法调 createToken 自救，形成死锁

现有 VPS 幸存仅因 vault.db 自 Windows 迁移、tokens 表已有历史数据——典型"迁移数据掩盖新客户真实体验"。

**解决方案**（提交 bdc7a45）：
`store.ensureBootstrapAdminToken()` 启动时幂等落库，三态分支：
- hash 已在表且未吊销 → 跳过（正常重启零开销）
- `tok-bootstrap-admin` 行存在 → 同步为新 hash 并解除 revoked（支持 token 文件轮换）
- 否则 → 插入 admin 行（全新库首启）

**防复发**：
- `tests/regression/cold-start-bootstrap.js`：9 项冷启动回归（空目录 → 鉴权 200 → admin scope → 杀进程重启后 token 仍有效 → SQLite 直查 bootstrap 行无重复累积）
- 冒烟测试删除 `store.createToken` 预置，改走真实引导链路（20/20 仍过，等于生产路径二次验证）
- DEPLOY-VPS.md 4.1 增加「全新部署首次启动验证」标准验收步骤，失败判据明确（401 即旧版缺陷）
- health-check.sh 巡检加入引导 token 鉴权检查

**经验教训**：
- "服务启动成功" ≠ "服务可用"；鉴权类功能必须用全新数据目录做冷启动验证
- 迁移来的测试环境会系统性掩盖首次安装问题，关键路径回归必须覆盖 from-scratch 场景

---

### 问题 9：文档引导配置了无效环境变量 AI_VAULT_PORT

**现象**：
`.env.example` 与部署文档均引导用户配置 `AI_VAULT_PORT`，但全代码库只读 `process.env.PORT`（server.js:20）——用户按文档改端口不生效，且无任何报错提示。

**根因**：
写配置模板时按 `AI_VAULT_*` 命名惯例臆造变量名，未与代码实际读取项核对。

**解决方案**：
模板与文档统一改为 `PORT`（systemd 的 EnvironmentFile 直接注入进程环境，变量名必须与代码一致）。

**经验教训**：
- 配置模板中的每个变量都必须与代码实际读取项逐一核对，不能凭命名惯例推断
- 与问题 8 同类：文档"看起来对"和"实际有效"之间隔着一次真实冷启动验证

---

### 问题 10：用错误 ABI 的 node 跑回归测试产生"假回归"（parity 假失败）

**现象**：
系统 node v24.15.0 运行 `tests/regression/watchdog-parity.js` 失败：`once/healthy: current != legacy`，current 报 `missing CONTRACT_ONCE`，legacy 却返回 ready——表象极像 server 启动链路改动（bdc7a45）引入的真实契约回归。

**定性过程**：
改用与 better-sqlite3 编译目标匹配的 node v22.14.0 复跑：parity 13/13、cold-start-bootstrap 9/9 全过 → **环境问题，非代码回归**。

**根因**：
- current 分支的 `watchdog-core.js` 依赖 better-sqlite3（原生模块），v24 下 ABI 不匹配、加载即崩 → verify 整体失败，报契约缺失
- legacy 是纯 PowerShell 实现、不加载原生模块，因此"通过"——不对称性制造了"只有新版坏了"的假象
- 本机默认 node 与项目编译目标不一致，历史上已多次造成类似假象（MCP bridge 失败、探针假阳性）

**解决方案**：
三个拉起真实 server 的回归测试（watchdog-parity / cold-start-bootstrap / github-workspace-smoke）头部增加 ABI 前置守卫：实例化 `better-sqlite3(':memory:')` 失败即 `exit(2)` 并提示改用 v22.x——把"误导性失败"变成"明确的版本拒绝"。

**经验教训**：
- 验证"是否真回归"必须用与原生模块编译目标一致的运行时复跑，否则结论无效
- 测试脚本本身是防线：对强环境依赖的测试加前置自检，优于依赖人记住用对 node

---

## 性能优化

### 优化 1：SQLite WAL 模式

**措施**：
代码中已自动启用 WAL 模式，无需手动配置。

**效果**：
- 并发读写性能提升
- 写入不会阻塞读取

### 优化 2：日志轮转

**措施**：
配置 logrotate，每天轮转一次，保留 7 天。

**效果**：
- 避免日志文件过大
- 自动压缩旧日志，节省磁盘空间

### 优化 3：自动备份

**措施**：
每天凌晨 3 点自动备份，保留 7 天。

**效果**：
- 数据安全有保障
- 备份文件自动清理，不会占满磁盘

---

## 安全加固

### 加固 1：低权限用户

**措施**：
创建专用用户 `avault`，无登录权限，仅用于运行服务。

**效果**：
- 即使服务被攻破，攻击者也无法获得 root 权限
- 文件权限隔离，其他用户无法访问数据

### 加固 2：systemd 安全指令

**措施**：
在 service 文件中添加安全指令：
```ini
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/ai-vault/data /opt/ai-vault/logs
```

**效果**：
- 禁止提权
- 隔离临时目录
- 限制文件系统访问
- 仅允许写入必要目录

### 加固 3：防火墙

**措施**：
- UFW 仅开放 22/80/443 端口
- AI Vault 绑定 127.0.0.1，仅本机可访问
- 通过 Caddy 反向代理对外提供服务

**效果**：
- 减少攻击面
- 应用不直接暴露到公网

### 加固 4：安全响应头

**措施**：
Caddy 配置中添加安全头：
```caddyfile
header {
    X-Content-Type-Options nosniff
    X-Frame-Options DENY
    Referrer-Policy strict-origin-when-cross-origin
}
```

**效果**：
- 防止 MIME 类型嗅探
- 防止点击劫持
- 限制 Referrer 信息泄露

---

## 经验教训总结

### 1. 跨平台部署的坑

- `npm ci` 在跨平台时可能失败，改用 `npm install --ignore-scripts`
- 原生模块需要手动 rebuild
- 嵌套依赖也需要单独处理

### 2. 网络配置的坑

- 云服务商有双层防火墙（UFW + 安全组）
- 应用绑定 127.0.0.1 时，必须通过反向代理对外
- Caddy 配置有严格的作用域限制

### 3. 模型缓存的坑

- 离线环境需要手动迁移模型缓存
- 模型缓存约 24MB，不大但必须迁移
- 可以通过环境变量控制是否访问网络

### 4. SSH 连接的坑

- 避免并发 SSH 连接
- 使用脚本批量执行命令
- SSH 不可用时可通过 VNC 控制台排查

### 5. 文档的重要性

- 部署过程必须详细记录
- 遇到的问题和解决方案要归档
- 模板化配置文件，便于复现

---

## 后续改进建议

### 改进 1：自动化部署脚本

**现状**：
部署步骤多，手动执行容易遗漏。

**建议**：
创建 `scripts/deploy-vps.sh`，一键完成：
- 系统准备
- 代码部署
- 配置生成
- 服务启动
- 健康检查

### 改进 2：监控告警

**现状**：
服务宕机需要手动发现。

**建议**：
- 集成 Prometheus + Grafana 监控
- 配置告警（邮件/钉钉/微信）
- 定期健康检查

### 改进 3：自动更新

**现状**：
更新需要手动操作。

**建议**：
- 创建 `scripts/update-vps.sh`
- 自动拉取代码、更新依赖、重启服务
- 支持回滚

### 改进 4：备份验证

**现状**：
备份文件未验证可恢复性。

**建议**：
- 定期在测试环境恢复备份
- 验证备份完整性
- 记录恢复时间（RTO）

---

## 参考资料

- [DEPLOY-VPS.md](../DEPLOY-VPS.md) - VPS 部署指南
- [DEPLOY-CHECKLIST.md](../DEPLOY-CHECKLIST.md) - 部署检查清单
- [DEPLOY.md](../DEPLOY.md) - 通用部署手册
- [Caddy 文档](https://caddyserver.com/docs/)
- [systemd 文档](https://www.freedesktop.org/software/systemd/man/)

---

**最后更新**：2026-08-15  
**维护者**：AI Vault Team
