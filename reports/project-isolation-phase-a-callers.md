# AI Vault project_id 阶段 A：已知调用方改造清单

## 已改造并显式传参

| 调用方 | 状态 | project_id 来源 |
|---|---|---|
| MCP `search_vault` / `retrieve_evidence` / `get_context_pack` | 已改造 | Agent 按 `AGENTS.md` 显式传入 `project_id`；Phase A schema 暂不设 required |
| MCP `save_memory` / `propose_archive` | 已改造 | Agent 显式传入 `project_id`；`propose_archive` snake_case 映射已修复 |
| MCP `get_archive_queue` | 已改造 | `project_id` 转为 `/api/archive/proposals?project=...` |
| Web UI / Live Map | 已改造 | 先读取 `/api/projects`，再用当前项目请求 notes、graph、inbox、archive queue |
| Hermes bridge | 已改造 | Hermes 工具调用参数 `project_id`；不硬编码默认项目，缺失时在调用方明确报错 |
| OpenWebUI bridge | 已改造 | 工具参数 `project_id` 或显式配置的 `VAULT_PROJECT`；不再内置 personal-vault 默认值 |
| Discord bot | 已改造 | search/save/queue slash command 的必填 `project` 参数 |
| 回归测试 | 已改造 | 所有已知 GET `/api/notes` 测试请求显式带 `project` |
| Agent/REST/Hermes 文档 | 已改造 | 统一记录 snake_case `project_id` 和 Phase A 兼容期语义 |

## Phase A 兼容行为

核心 HTTP 路径在 project_id 缺失或无效时暂不拒绝，而是记录：

```text
[COMPAT-WARNING] project_id missing/invalid, endpoint=<path>, caller_hint=<source>, defaulted_to=personal-vault, timestamp=<ISO-8601>
```

随后兼容回退到 `personal-vault`。阶段 B 才会把该行为收紧为明确错误。

## 辅助读取端点审计

| 端点 | 当前决定 |
|---|---|
| `GET /api/notes` | 已按 project 过滤；缺失/无效触发兼容警告并回退 |
| `GET /api/retrieve` | 已按 project 检索；缺失/无效触发兼容警告并回退 |
| `GET /api/archive/proposals` | 已按 project 过滤；MCP/UI 均显式传参 |
| `GET /api/notes/:id` | 保留按 ID 读取；响应及 `read_evidence` 文本明确显示所属 project_id |
| `GET /api/graph` | UI 已显式传 project；缺失时仍支持旧的全库图，阶段 A 不收紧 |
| `GET /api/ask` / `/api/memory` | UI 已显式传 project；非核心 MCP 路径，阶段 A 不收紧 |
| `GET /api/inbox` / `/api/entities` / `/api/sources` | 已知 UI 调用均显式传 project；阶段 A 不改变旧兼容语义 |
| `GET /api/handoffs` | 不在本轮五个核心工具范围；保留旧兼容语义，列入阶段 B 复核 |

## 尚未发现

仓库内未发现其他会调用五个核心 MCP/HTTP 路径、且仍依赖省略 project_id 的正式调用方。
