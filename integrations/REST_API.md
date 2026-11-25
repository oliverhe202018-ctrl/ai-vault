# [P3-T5] AI Vault — 远程 REST API 文档

供任何 Agent 框架（LangChain / LlamaIndex / AutoGen / 自研 Agent）通过 HTTP 接入 AI Vault。

## 1. 基础配置

| 配置项 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| 服务地址 | `AI_VAULT_SERVER` 或 `PORT` | `http://127.0.0.1:3000` | 未配置 TLS 时绑定 127.0.0.1；配置后可绑 0.0.0.0 |
| TLS 证书 | `AI_VAULT_TLS_CERT` | （空） | 指向 .crt 文件；与 KEY 同时配置才启用 HTTPS |
| TLS 私钥 | `AI_VAULT_TLS_KEY` | （空） | 指向 .key 文件 |
| 绑定地址 | `AI_VAULT_HOST` | `127.0.0.1` / `0.0.0.0` | 启用 TLS 后默认 0.0.0.0 |

## 2. 认证

所有 `/api/*` 端点必须在请求头携带：

```
X-Vault-Token: <token>
```

### Token 与 Scope

| Scope | 权限 | 典型用途 |
|---|---|---|
| `read` | GET 类检索、列笔记、查看图 | 只读 Agent、Discord 检索 |
| `write` | read 全部 + POST/PUT 写操作 | 写记忆、多工具桥接直连入库 |
| `admin` | write 全部 + DELETE + token 管理 + 审计查询 | 运维、控制台 |

首次启动时控制台会打印一次性 admin token 明文（`[AI Vault] admin token: xxx`），
请立即保存。之后通过 `POST /api/tokens`（admin scope）创建更多 token。

## 3. 核心端点

> **project_id 隔离 Phase A（扩展期）**：所有项目相关调用方现在都应显式传入
> `project`（query）或 `projectId`（JSON body）。兼容期内缺失或无效值仍会回退到
> `personal-vault`，但服务端会记录 `[COMPAT-WARNING]`。Phase B 将在观察期结束后
> 把这类请求改为明确错误；新集成不得依赖兼容回退。

### 3.1 检索

#### `GET /api/retrieve`

混合检索（关键词 + 向量 RRF + 多信号重排）。

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `q` | string | （必填） | 查询词 |
| `project` | string | Phase A 兼容回退 | 项目 ID；新调用必须显式传入 |
| `limit` | int | 3 | 返回候选数（1-6） |
| `mode` | string | `hybrid` | `keyword` / `vector` / `hybrid` |

返回字段：`found` / `confidence` / `candidates` / `excerpts`（含 chunks）/ `proof` / `trace`。

#### `GET /api/ask`

检索 + 调用配置模型回答（需在 UI 中配置默认模型）。

| 参数 | 类型 | 说明 |
|---|---|---|
| `q` | string | 问题 |
| `project` | string | 项目 ID |
| `mode` | string | 检索模式 |

### 3.2 写入

#### `POST /api/notes`

写入新笔记（write/admin scope）。Body：

```json
{
  "projectId": "personal-vault",
  "title": "决策：升级 SQLite 存储",
  "kind": "决策",
  "category": "项目资料",
  "tags": ["数据库", "Phase3"],
  "content": "# 决策：...\n\n## 结论\n..."
}
```

返回 `{ success: true, note: { ... } }`。

#### `PUT /api/notes/:id`

更新已有笔记（write/admin scope）。Body 同上，省略的字段保留原值。

#### `DELETE /api/notes/:id`

删除笔记（admin scope）。

### 3.3 图与索引

#### `GET /api/graph`

返回知识图谱节点与边。可选 `?project=<id>`。

#### `GET /api/index`

返回索引状态、向量后端、embedding 模型等。

#### `POST /api/index/rebuild`

重建倒排索引（admin scope）。

#### `POST /api/index/rebuild-vectors`

重建向量索引（admin scope）。Body：`{ "force": true }` 强制重新 embed。

### 3.4 多工具直连同步与待整理清单

#### `POST /api/sync/bridge/ingest`

接收本地桥接代理推送的结构化会话（`write` / `admin` scope），经低价值过滤、三层项目自动路由与幂等去重后直接写入正式笔记。

#### `GET /api/sync/bridge/status`

查询各工具（Codex / Trae / Hermes / Antigravity）直连入库统计、模型门禁配额与最近同步批次。

#### `GET /api/notes/issues`

列出缺少标签、分类或双链的待整理笔记。（原 `/api/archive/proposals*` 写接口已下线并返回 `410 Gone`。）

### 3.5 Token 管理（admin scope）

| 方法 | 端点 | 说明 |
|---|---|---|
| GET | `/api/tokens` | 列出所有 token（不含明文） |
| POST | `/api/tokens` | 创建新 token，明文仅返回一次 |
| DELETE | `/api/tokens/:id` | 吊销 token |

### 3.6 审计日志（admin scope）

#### `GET /api/audit`

分页查询审计日志。

| 参数 | 默认 | 上限 |
|---|---|---|
| `limit` | 100 | 500 |
| `offset` | 0 | — |

返回 `{ entries: [...] }`，每条含 `timestamp / token_id / token_name / action / resource_id / ip / detail`。

### 3.7 同步与 TLS 状态

#### `GET /api/tls-status`

返回 `{ tls: bool, host, port, protocol }`。

#### `GET /api/sync/git/config` / `POST /api/sync/git/config`

查询/保存 Git 同步配置（admin scope）。

#### `POST /api/sync/git`

触发 Git 同步：导出 vault-export → commit → pull --rebase → 冲突改 `.conflict.md` → import → push（admin scope）。

## 4. curl 示例

### 4.1 检索

```bash
# 混合检索 Top-3
curl -G "https://vault.example.com/api/retrieve" \
  -H "X-Vault-Token: $VAULT_TOKEN" \
  --data-urlencode "q=Phase 3 SQLite 迁移方案" \
  --data-urlencode "mode=hybrid" \
  --data-urlencode "limit=3"
```

### 4.2 写入

```bash
curl -X POST "https://vault.example.com/api/notes" \
  -H "X-Vault-Token: $VAULT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "决策：启用 HTTPS 远程访问",
    "kind": "决策",
    "category": "安全",
    "tags": ["Phase3", "TLS"],
    "content": "# 决策\n\n## 结论\n启用 TLS + 多 token 管理"
  }'
```

### 4.3 查看图谱

```bash
curl "https://vault.example.com/api/graph?project=personal-vault" \
  -H "X-Vault-Token: $VAULT_TOKEN"
```

### 4.4 触发 Git 同步（admin）

```bash
curl -X POST "https://vault.example.com/api/sync/git" \
  -H "X-Vault-Token: $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

### 4.5 查询审计日志（admin）

```bash
curl "https://vault.example.com/api/audit?limit=50&offset=0" \
  -H "X-Vault-Token: $ADMIN_TOKEN"
```

## 5. 错误码

| HTTP | 含义 | 触发场景 |
|---|---|---|
| 401 | Unauthorized | 缺失或无效 token |
| 403 | Forbidden | scope 不足（如 read token 调用写接口） |
| 404 | Not Found | 笔记/项目不存在 |
| 429 | Too Many Requests | 超过每 token 每 IP 60 req/min |
| 500 | Internal Error | server.js 异常 |

所有错误返回 JSON：`{ "error": "<message>" }`。

## 6. 限流策略

- 每 token 每 IP 60 req/min 滑动窗口
- 超限返回 `429`，并写入审计日志（action: `rate_limited`）
- 不影响其他 token / IP 的正常请求

## 7. Agent 接入最小示例（Node.js）

```javascript
const BASE = process.env.AI_VAULT_SERVER;
const TOKEN = process.env.AI_VAULT_TOKEN;

async function vaultRetrieve(query, project, mode = 'hybrid') {
  const url = new URL(BASE + '/api/retrieve');
  url.searchParams.set('q', query);
  if (project) url.searchParams.set('project', project);
  url.searchParams.set('mode', mode);
  const r = await fetch(url, { headers: { 'X-Vault-Token': TOKEN } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function vaultSave(note) {
  const r = await fetch(BASE + '/api/notes', {
    method: 'POST',
    headers: { 'X-Vault-Token': TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(note)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// 用法
const result = await vaultRetrieve('Phase 3 同步方案');
if (result.found) {
  console.log('置信度', result.confidence, '候选', result.candidates.length);
} else {
  await vaultSave({ title: '新结论', kind: '决策', content: '...' });
}
```
