# AI Vault

本地优先的 AI 长期记忆层：将多个项目的关键背景、决策、SOP、研究结论和会话归档为可检索、可关联的知识库，让 Agent 在执行任务前只读取最相关的证据，而不是重读整个项目。

## 核心能力

- **项目归档**：扫描工作区中的项目目录，只读取可读的文本与代码文件；自动跳过 `node_modules`、构建产物、密钥文件和二进制文件。
- **结构化记忆**：将项目背景、决策、SOP、研究和知识笔记放入独立项目，并通过标签与 `[[双向链接]]` 建立关系。
- **三阶段索引检索**：先查本地索引，再锁定少量候选，最后只返回相关段落，提供已避免读取字节数的 A/B 证明。
- **Live Map**：以中心 Vault、彩色分类节点、按类型/环形/放射/力导向布局展示知识网络；悬停节点时展示相关连线。
- **模型接口**：兼容 OpenAI Chat Completions 风格的上游或反向代理，可拉取 `/models`、选择模型、测试连接，并将 API Key 仅保存在本机。
- **会话同步**：从本地 `session-inbox/` 导入允许的 AI 会话导出文本，按来源和日期去重，生成待审核的记忆建议。远程/跨设备同步保留在路线图中。
- **MCP 工具**：提供检索、上下文包、项目列表、归档队列与保存记忆工具，供支持 MCP 的 Agent 在任务前调用。

## 架构

```text
浏览器 UI (public/index.html)
        │ HTTP API
        ▼
Node.js 服务 (server.js)
 ├─ Vault 数据：vault_data.json              # 本机，不提交
 ├─ 倒排索引：vault_index.json               # 自动生成，不提交
 ├─ 模型密钥：vault_secrets.json             # 本机，不提交
 ├─ 会话收件箱：session-inbox/               # 本机，不提交
 ├─ 项目扫描 / 归档 / 关联图 / A/B 证明
 └─ OpenAI 兼容上游模型接口

MCP Server (mcp-server.js)
 └─ search_vault / retrieve_evidence / get_context_pack /
    list_projects / get_archive_queue / save_memory
```

## 快速开始

### 1. 启动

要求：Node.js 18 或更高版本。

```powershell
cd D:\project\ai-vault
npm install
npm start
```

打开 `http://localhost:3000`。Windows 也可以直接运行 `start.bat`。

### 2. 建立项目知识库

1. 在页面中点击 **扫描项目库**，选择要归档的项目。
2. 确认扫描结果后点击归档；系统按项目文件夹建立项目，并只提取白名单中的文本/代码内容。
3. 在 **索引** 页重建索引；在 **证据 A/B** 或“查询 Vault”中验证只读取候选段落的节省量。
4. 在 **Brain · Live Map** 中按 `Rings`、`Force`、`Radial` 或 `By kind` 浏览关联关系。

### 3. 配置模型（可选）

在 **设置 → 大模型接口** 中添加一个 OpenAI 兼容连接：

- Base URL：例如 `http://127.0.0.1:8045/v1`；系统会补全 `/chat/completions`。
- API Key：只写入本机 `vault_secrets.json`，页面与导出均不会返回明文。
- 点击“从上游获取模型”，选择模型后保存并测试连接。

### 4. 接入 Agent（MCP）

将项目中的 `.mcp.json` 配置导入支持 MCP 的客户端，或手动以 `node D:\project\ai-vault\mcp-server.js` 启动。建议的 Agent 流程：

1. 先调用 `retrieve_evidence`，检查索引并取得最相关的段落与节省量。
2. 仅依据返回证据完成任务；资料不足时明确说明 Vault 没有该信息。
3. 用户确认新的决策、SOP、背景或研究结论有长期价值后，调用 `save_memory`。
4. 在重要任务结束前调用 `get_archive_queue`，补齐缺失的类型、标签和链接。

## 数据与安全

运行数据、索引、会话导入和 API 密钥均为本机文件，已被 `.gitignore` 排除。请不要将 `vault_secrets.json`、`vault_data.json` 或 `session-inbox/` 上传到公共仓库。

## 未来工作

远程访问、跨设备同步、Discord 等连接器需要认证、授权与审计，因此暂列于 [ROADMAP.md](ROADMAP.md)。
