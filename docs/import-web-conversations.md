# 网页 AI 对话批量导入（方案 B）

该工具不自动登录或抓取网页。用户先在 Perplexity、ChatGPT 等已登录页面手动复制对话内容，保存为本地 Markdown，再由脚本生成预览，填写 `project_id` 后才执行写入。

## 准备 Markdown

每条记录使用固定分隔符；记录第一行是标题，第二行可选为来源 URL，剩余内容是正文：

```markdown
---CONVERSATION---
第一个对话标题
https://www.perplexity.ai/search/example

这里是复制的对话正文。

---CONVERSATION---
第二个对话标题

这里是另一条正文。
```

## 生成预览

```powershell
node scripts/import-web-conversations.js preview .\conversations.md .\conversations.preview.json
```

预览文件包含序号、标题、来源 URL、字符数、正文和空白的 `project_id`。这一步只读取本地文件，不调用 AI Vault，也不会写入数据库。

## 填写项目并导入

在 `conversations.preview.json` 中为每条记录填写已注册项目的真实 `project_id`，例如：

```json
{
  "index": 1,
  "title": "第一个对话标题",
  "project_id": "workspace-xxxxxxxxxxxx",
  "content": "..."
}
```

服务运行后，在当前 PowerShell 会话设置 Token（不要把 Token 写入 Markdown 或提交到 Git）：

```powershell
$env:AI_VAULT_TOKEN = '<YOUR_WRITE_OR_ADMIN_TOKEN>'
node scripts/import-web-conversations.js import .\conversations.preview.json --server http://127.0.0.1:3000
```

脚本逐条调用 `POST /api/notes/import`，只导入填写了 `project_id` 的记录，并汇报成功/失败数量。缺少 `project_id` 的记录会被跳过，不会默认写入其他项目。

## 登录态与安全边界

方案 B 不读取浏览器 Cookie，也不尝试绕过登录。网页内容必须由用户在已登录页面手动复制。来源 URL 仅作为笔记标签保留；导入前应检查预览中的标题、正文和目标项目是否正确。
