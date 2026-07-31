# AI Vault 会话同步

将可导出的会话文件放入 `session-inbox`：

```text
session-inbox/
  hermes/<项目名>/session.jsonl
  antigravity/<项目名>/transcript.jsonl
  trae/<项目名>/conversation.md
  perplexity/<项目名>/research.md
```

- 支持 `.jsonl`、`.json`、`.md`、`.txt`，单文件最大 500KB。
- `项目名` 与 AI Vault 项目名称、项目 ID 或本地项目文件夹同名时，会自动归入该项目；否则进入“个人 AI Vault”。
- 同一文件只有内容变化才会再次同步；状态保存在 `sync_state.json`。
- 启用“使用默认模型提炼会话”时，仅新增/变更文件会发送至默认模型；模型不可用时仍保存原始会话。
- Hermes 可使用 `hermes sessions export ... --redact` 导出 JSONL；Antigravity 使用 Hook 提供的 `transcriptPath` 复制或链接至此目录；Trae 与 Perplexity 使用其导出 Markdown/JSON 文件。
