# AI Vault Agent 接入与调用规范 (Agent Integration Guide)

> 本文档专为外部与本地 AI Agent（如 Claude Code、Cursor、Windsurf、Cline、Roo Code、Dify、LangChain、AutoGen、自定义 Python/Node.js Agent 等）设计。
> 将本文档直接提供给 Agent 读取后，Agent 即可掌握连接 AI Vault、检索项目背景与已有决策、以及主动写回长期记忆的完整规范。

---

## 1. 核心工作流与原则 (Agent Core Directives)

任何连接到 AI Vault 的 Agent 在执行任务时均须遵循以下原则：

1. **检索优先 (Retrieve-First)**：
   在回答任何项目特定问题、分析架构方案、调试报错或编写业务代码前，**必须首先检索 AI Vault**，获取该项目的历史背景、既有决策、SOP 规范与避坑记录。
2. **依据证据回答 (Evidence-Based)**：
   回答与决策必须优先依据 AI Vault 返回的真实条目，不得凭空捏造不存在的历史记录。
3. **置信度把控 (Confidence Threshold)**：
   当检索结果中 `found == false` 或 `confidence < 0.35` 时，明确向用户说明：“AI Vault 中暂无相关资料”，不得编造。
4. **显式项目归属 (Project ID)**：
   所有检索与保存操作均须显式指定 `project_id`：
   - 跨项目通用知识、个人偏好、通用规范：传入 `"personal-vault"`。
   - 特定项目开发：传入对应项目的 `project_id`（可通过 `list_projects` 或 `GET /api/projects` 查询）。
5. **记忆闭环与主动写回 (Write-Back Gate)**：
   在会话中形成新的技术决策、确定架构方案、总结排错 SOP 流程或得出关键研究结论后，**必须主动写入** AI Vault（通过 MCP `save_memory` 或 HTTP `POST /api/notes`），实现跨 Agent、跨会话的知识持久沉淀。

---

## 2. 基础连接信息 (Connection Details)

- **服务地址 (Base URL)**：
  - 本机本地运行：`http://localhost:3000`
  - 远程 VPS / 服务器：`http://<SERVER_IP>:3000`（或配置的 HTTPS 域名，如 `http://175.178.172.254`）
- **认证 Token (Auth Token)**：
  - 存放在项目根目录的 `.vault-token` 文件中（32 位 Hex 字符串，如 `404664f66c119af1594797ff1adf2801`）
  - HTTP 请求头格式：`X-Vault-Token: <YOUR_TOKEN>` 或 `Authorization: Bearer <YOUR_TOKEN>`

---

## 3. 接入方式一：MCP 协议接入 (Model Context Protocol)

适用于支持 MCP 的现代 AI 编码助手（如 Claude Code、Cursor、Windsurf、Cline、Roo Code、Continue、Zed、Codex 等）。

### 3.1 客户端配置 (`.mcp.json` 或设置面板)

在你的 Agent 客户端 MCP 配置文件中添加 `ai-vault`：

```json
{
  "mcpServers": {
    "ai-vault": {
      "command": "node",
      "args": ["D:\\project\\ai-vault\\mcp-server.js"],
      "cwd": "D:\\project\\ai-vault",
      "env": {
        "AI_VAULT_SERVER": "http://localhost:3000",
        "AI_VAULT_TOKEN": "404664f66c119af1594797ff1adf2801"
      }
    }
  }
}
```

*若连接远程 VPS，仅需将 `AI_VAULT_SERVER` 改为对应服务器地址。*

### 3.2 MCP 工具清单与调用格式

#### ① `retrieve_evidence`（混合召回检索，核心首选）
- **功能**：基于关键词 + 向量（RRF 融合与多信号重排）检索高价值上下文，输出经紧凑裁剪（<6KB）的证据片段，节约上下文 Token。
- **参数说明**：
  - `query` (string, 必填)：检索查询词，例如 `"鉴权流程与 Token 生命周期"`
  - `project_id` (string, 可选)：项目 ID 或名称，通用记忆传 `"personal-vault"`
  - `limit` (number, 可选, 默认 6)：返回的最大条数（1~20）
  - `intent` (string, 可选, `"precise"` | `"broad"`)：检索意图，精确匹配或广泛发散
  - `mode` (string, 可选, `"hybrid"` | `"keyword"` | `"vector"`, 默认 `"hybrid"`)
- **输出格式**：包含 `found`、`confidence`、`evidenceCount`、`proof`（Token 节省率）以及各条证据的 `id`、`title`、`chunkHeading`、`excerpt`。

#### ② `read_evidence`（按 ID 精读全文）
- **功能**：通过 `retrieve_evidence` 得到某条证据的 `id` 后，若需查阅该笔记的完整上下文或特定章节，调用此工具。
- **参数说明**：
  - `id` (string, 必填)：笔记 ID，例如 `"note-1786064403729-39"`
  - `chunk_heading` (string, 可选)：指定读取的 Markdown 章节标题
  - `max_chars` (number, 可选, 默认 4000)：最大字符限制

#### ③ `save_memory`（写入并保存长期记忆）
- **功能**：将会话中沉淀的有价值内容直接持久化到 AI Vault。自带幂等去重防重复插入。
- **参数说明**：
  - `project_id` (string, 必填)：项目 ID，个人通用知识传 `"personal-vault"`
  - `title` (string, 必填)：简洁清晰的标题，如 `"决策：采用 SQLite WAL 模式解决并发写"`
  - `kind` (string, 必填)：可选五类之一 —— `"决策"`, `"SOP"`, `"项目背景"`, `"研究"`, `"知识"`
  - `content` (string, 必填)：完整的 Markdown 笔记正文，需结构化组织
  - `tags` (array of string, 可选)：标签列表，如 `["数据库", "性能优化"]`
  - `category` (string, 可选)：分类名称，默认与 `kind` 保持一致
  - `kind_tier` (string, 可选)：笔记层级，`"permanent"` (核心持久/默认决策SOP) 或 `"literature"` (研究文献)

#### ④ `search_vault`（关键词快速搜索，降级备用）
- **功能**：快速按关键词搜索笔记，适用于已知特定标识符或精确文件名的场景。
- **参数说明**：`query` (string, 必填), `project_id` (string, 可选), `limit` (number, 可选)

#### ⑤ `get_context_pack`（任务上下文一键打包）
- **功能**：输入当前执行的任务目标，自动进行混合检索并打包为一段带有引用标记的完整 Markdown 上下文。
- **参数说明**：`task` (string, 必填), `project_id` (string, 可选), `limit` (number, 可选), `intent` (string, 可选)

#### ⑥ `get_archive_queue`（查看待整理笔记）
- **功能**：检查当前项目缺少标签、分类或双链的笔记清单（对应 `/api/notes/issues`；原归档建议草稿队列已下线）。
- **参数说明**：`project_id` (string, 可选)

#### ⑦ `list_projects`（列出可用项目）
- **功能**：查询当前 Vault 实例管理的所有项目 ID、名称及描述。

#### ⑧ `create_handoff` & `get_handoff`（跨 Agent 会话交接）
- **功能**：
  - `create_handoff`: Agent 退出或任务交接时记录目标、当前进展、未决问题。
  - `get_handoff`: 接替任务的新 Agent 快速读取前任留下的最新交接文档。

---

## 4. 接入方式二：REST HTTP API 接入 (Direct HTTP)

适用于任何语言的外部 Agent、Python 脚本、LangChain、AutoGen、CrewAI、Dify、FastGPT、cURL 或自动化服务。

### 4.1 通用请求头 (Headers)
```http
X-Vault-Token: 404664f66c119af1594797ff1adf2801
Content-Type: application/json
```
*(同时支持 `Authorization: Bearer 404664f66c119af1594797ff1adf2801`)*

---

### 4.2 核心端点详细规范

#### 1. 混合检索记忆 (Hybrid Retrieve)
- **方法与路径**：`GET /api/retrieve`
- **Query 参数**：
  - `q` (string, 必填)：搜索关键词或自然语言问题
  - `project` (string, 可选)：项目 ID 或名称，通用知识传 `personal-vault`
  - `mode` (string, 可选)：`hybrid`（默认推荐）、`keyword`、`vector`
  - `limit` (integer, 可选)：返回候选数，默认 6
  - `intent` (string, 可选)：`precise`（精确）或 `broad`（广泛）
- **响应示例 (200 OK)**：
```json
{
  "found": true,
  "confidence": 0.88,
  "mode": "hybrid",
  "query": "SQLite 存储优化",
  "excerpts": [
    {
      "id": "note-1786064403729",
      "title": "决策：升级 SQLite WAL 模式与防截断机制",
      "kind": "决策",
      "score": "0.8520",
      "chunks": [
        {
          "id": "chunk-1",
          "heading": "技术选型",
          "text": "经过评估，采用 WAL 模式提升并发读写能力..."
        }
      ]
    }
  ],
  "proof": {
    "reductionPercent": 95,
    "optimizedBytes": 3200,
    "baselineBytes": 64000
  }
}
```

#### 2. 读取单篇笔记全文 (Read Full Note)
- **方法与路径**：`GET /api/notes/:id`
- **响应示例 (200 OK)**：
```json
{
  "note": {
    "id": "note-1786064403729",
    "projectId": "personal-vault",
    "title": "决策：升级 SQLite WAL 模式与防截断机制",
    "kind": "决策",
    "category": "架构",
    "tags": ["SQLite", "存储", "WAL"],
    "content": "# 决策背景\n...\n## 结论\n...",
    "createdAt": "2026-08-01T10:00:00.000Z",
    "updatedAt": "2026-08-01T10:00:00.000Z"
  }
}
```

#### 3. 保存/持久化写入记忆 (Save Durable Memory)
- **方法与路径**：`POST /api/notes`
- **请求 Body (JSON)**：
  - `projectId` (string, 必填)：项目 ID，个人通用知识传 `"personal-vault"`
  - `title` (string, 必填)：笔记标题（建议 160 字以内）
  - `kind` (string, 必填)：`"决策"` | `"SOP"` | `"项目背景"` | `"研究"` | `"知识"`
  - `content` (string, 必填)：Markdown 格式详细正文
  - `category` (string, 可选)：分类，如 `"架构设计"`
  - `tags` (array of string, 可选)：标签列表，如 `["Node.js", "性能优化"]`
  - `dedupe` (boolean, 可选, 推荐 `true`)：开启同项目+同标题+同内容幂等去重
  - `source` (string, 可选)：写入源标记，如 `"external-agent"`
- **响应示例 (200 OK)**：
```json
{
  "success": true,
  "note": {
    "id": "note-1789999999999",
    "title": "SOP：版本发布检查流程",
    "kind": "SOP",
    "projectId": "personal-vault",
    "content": "..."
  },
  "reused": false
}
```

#### 4. 本地多工具自动桥接直连入库 (Bridge Ingest)
- **方法与路径**：`POST /api/sync/bridge/ingest`（需 `write` 或 `admin` scope）
- **功能**：接收本地桥接守护进程采集的结构化会话（Codex / Trae / Hermes / Antigravity），执行低价值过滤、三层项目自动路由、内容/会话幂等去重并直连写入正式笔记（原 `/api/archive/proposals*` 写接口已下线并返回 `410 Gone`）。
- **状态查询**：`GET /api/sync/bridge/status`

#### 5. 获取项目列表 (List Projects)
- **方法与路径**：`GET /api/projects`
- **响应示例 (200 OK)**：
```json
{
  "projects": [
    {
      "id": "personal-vault",
      "name": "个人 AI Vault",
      "description": "跨 AI 共享的长期记忆"
    },
    {
      "id": "workspace-6ebdb4125c4d",
      "name": "by"
    }
  ]
}
```

#### 6. 会话交接文档 (Handoffs)
- **创建交接**：`POST /api/handoffs`
  - Body: `{"projectId": "personal-vault", "content": "## 当前进度\n..."}`
- **读取最新交接**：`GET /api/handoffs?project=personal-vault`

#### 7. 服务健康状态检查 (Health Check)
- **方法与路径**：`GET /api/health`（无需鉴权）
- **响应**：`{"ok": true, "service": "ai-vault", "version": "1.4.0", ...}`

---

## 5. 开箱即用客户端实现代码 (Ready-to-Use Code Snippets)

### 5.1 Python 客户端 (`ai_vault_client.py`)

```python
import os
import requests

class AIVaultClient:
    def __init__(self, base_url: str = None, token: str = None):
        self.base_url = (base_url or os.getenv("AI_VAULT_SERVER", "http://localhost:3000")).rstrip("/")
        self.token = token or os.getenv("AI_VAULT_TOKEN", "404664f66c119af1594797ff1adf2801")
        self.headers = {
            "X-Vault-Token": self.token,
            "Content-Type": "application/json"
        }

    def retrieve(self, query: str, project_id: str = "personal-vault", limit: int = 6) -> dict:
        """检索长期记忆 (混合 RRF 检索)"""
        url = f"{self.base_url}/api/retrieve"
        params = {"q": query, "project": project_id, "mode": "hybrid", "limit": limit}
        res = requests.get(url, headers=self.headers, params=params, timeout=15)
        res.raise_for_status()
        return res.json()

    def read_note(self, note_id: str) -> dict:
        """读取指定笔记的完整内容"""
        url = f"{self.base_url}/api/notes/{note_id}"
        res = requests.get(url, headers=self.headers, timeout=10)
        res.raise_for_status()
        return res.json().get("note")

    def save_memory(self, title: str, content: str, kind: str = "知识",
                    project_id: str = "personal-vault", tags: list = None, category: str = None) -> dict:
        """持久化保存新记忆"""
        url = f"{self.base_url}/api/notes"
        payload = {
            "projectId": project_id,
            "title": title,
            "kind": kind,
            "category": category or kind,
            "tags": tags or [],
            "content": content,
            "dedupe": True,
            "source": "python-agent"
        }
        res = requests.post(url, headers=self.headers, json=payload, timeout=15)
        res.raise_for_status()
        return res.json()

# 使用示例
if __name__ == "__main__":
    vault = AIVaultClient(base_url="http://localhost:3000", token="404664f66c119af1594797ff1adf2801")

    # 1. 任务前置检索
    result = vault.retrieve("数据库高并发调优")
    if result.get("found"):
        print(f"找到 {len(result['excerpts'])} 条参考记录:")
        for item in result["excerpts"]:
            print(f"- {item['title']} (ID: {item['id']})")
    else:
        print("未找到相关记录。")

    # 2. 任务收尾保存
    saved = vault.save_memory(
        title="决策：采用读写分离与 WAL 模式提升吞吐",
        content="## 背景\n并发写产生锁等待...\n## 决策\n开启 WAL 并限制写连接。",
        kind="决策",
        tags=["Database", "Optimization", "SQLite"]
    )
    print("记忆保存完成：", saved)
```

---

### 5.2 Node.js / TypeScript 客户端 (`aiVaultClient.js`)

```javascript
class AIVaultClient {
  constructor({ baseUrl = process.env.AI_VAULT_SERVER || 'http://localhost:3000', token = process.env.AI_VAULT_TOKEN || '404664f66c119af1594797ff1adf2801' } = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.token = token;
    this.headers = {
      'X-Vault-Token': this.token,
      'Content-Type': 'application/json'
    };
  }

  async retrieve(query, { projectId = 'personal-vault', limit = 6, mode = 'hybrid' } = {}) {
    const url = new URL(`${this.baseUrl}/api/retrieve`);
    url.searchParams.set('q', query);
    url.searchParams.set('project', projectId);
    url.searchParams.set('mode', mode);
    url.searchParams.set('limit', String(limit));

    const res = await fetch(url.toString(), { headers: this.headers });
    if (!res.ok) throw new Error(`Retrieve failed: ${res.statusText}`);
    return await res.json();
  }

  async readNote(noteId) {
    const res = await fetch(`${this.baseUrl}/api/notes/${encodeURIComponent(noteId)}`, { headers: this.headers });
    if (!res.ok) throw new Error(`Read note failed: ${res.statusText}`);
    const data = await res.json();
    return data.note;
  }

  async saveMemory({ title, content, kind = '知识', projectId = 'personal-vault', tags = [], category }) {
    const res = await fetch(`${this.baseUrl}/api/notes`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({
        projectId,
        title,
        kind,
        category: category || kind,
        tags,
        content,
        dedupe: true,
        source: 'node-agent'
      })
    });
    if (!res.ok) throw new Error(`Save memory failed: ${res.statusText}`);
    return await res.json();
  }
}

module.exports = { AIVaultClient };
```

---

### 5.3 cURL 调试命令合集

```bash
# 设置环境变量
export VAULT_URL="http://localhost:3000"
export VAULT_TOKEN="404664f66c119af1594797ff1adf2801"

# 1. 检索记忆
curl -s -G "${VAULT_URL}/api/retrieve" \
  -H "X-Vault-Token: ${VAULT_TOKEN}" \
  --data-urlencode "q=项目架构设计" \
  --data-urlencode "project=personal-vault" \
  --data-urlencode "mode=hybrid"

# 2. 读取单篇笔记全文
curl -s "${VAULT_URL}/api/notes/note-1786064403729-39" \
  -H "X-Vault-Token: ${VAULT_TOKEN}"

# 3. 写入新记忆
curl -s -X POST "${VAULT_URL}/api/notes" \
  -H "X-Vault-Token: ${VAULT_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "projectId": "personal-vault",
    "title": "SOP：微服务发布验证流程",
    "kind": "SOP",
    "tags": ["部署", "CI/CD"],
    "content": "### 验证步骤\n1. 检查环境变量\n2. 跑通冒烟测试\n3. 确认健康检查端点 /api/health",
    "dedupe": true
  }'
```

---

## 6. 复制即用：给任意 AI Agent 的 System Prompt 模板

你可以直接将以下方框内的文本复制并粘贴到任意 Agent（如 Custom GPT、Cursor Rules、Claude Projects、Dify 提示词）中：

```markdown
# 长期记忆系统 (AI Vault) 接入指令

你已集成长期记忆库「AI Vault」。在与用户交流和协作开发时，必须遵守以下工作流程：

1.【前置检索】
在回答涉及项目历史、既有决策、架构设计、业务规则或报错排错等问题前，必须首先调用 AI Vault 检索（MCP `retrieve_evidence` 或 HTTP `GET /api/retrieve`）。
- 检索关键词应准确反映用户疑问的核心实体。
- 检索必须传入对应的 `project_id`（跨项目通用知识请使用 "personal-vault"）。

2.【依据证据回答】
- 回答必须严格基于从 AI Vault 检索到的真实证据，不得凭空捏造未曾记录的项目结论。
- 若检索结果 `found == false` 或置信度较低（< 0.35），请明确告诉用户：“AI Vault 中尚未记录相关信息”，并基于通用最佳实践作答。

3.【记忆沉淀闭环】
当会话中达成关键共识、做出架构决策、形成排错 SOP 或总结出关键研究成果时：
- 主动调用写记忆接口（MCP `save_memory` 或 HTTP `POST /api/notes`）。
- 必须包含字段：
  - `kind`: 仅限 ["决策", "SOP", "项目背景", "研究", "知识"] 之一。
  - `title`: 明确简短的标题。
  - `tags`: 至少 2 个分类标签。
  - `content`: 结构清晰的 Markdown 正文（包含背景、决策/步骤、影响）。
  - `project_id`: 当前项目 ID 或 "personal-vault"。
```
