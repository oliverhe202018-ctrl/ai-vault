# [P3-T5] AI Vault — Hermes Skill

## 概述

让 [Hermes](https://github.com)（或任何兼容 Skill 协议的 AI Agent）通过远程 REST API
读写 AI Vault：检索证据、写入记忆、列出归档建议队列。所有调用经 X-Vault-Token 认证，
写操作入审计日志（action 标注 `hermes`）。

## Skill 元数据

```yaml
name: ai-vault
version: 1.3.0
description: 检索个人 AI 长期记忆并写回新结论
tools:
  - name: vault_search
    description: 混合检索（关键词 + 向量 RRF）Top-K 候选 + 段落摘要 + confidence
    inputs:
      query: { type: string, required: true }
      project_id: { type: string, required: true }
      limit: { type: number, default: 3, min: 1, max: 6 }
      mode: { type: string, enum: [keyword, vector, hybrid], default: hybrid }
  - name: vault_save
    description: 写入笔记并触发语义自动连线
    inputs:
      title: { type: string, required: true }
      kind: { type: string, enum: [决策, SOP, 项目背景, 研究, 知识], required: true }
      content: { type: string, required: true }
      project_id: { type: string, required: true }
      tags: { type: array, items: { type: string } }
      category: { type: string }
  - name: vault_queue
    description: 列出归档建议队列
    inputs:
      project_id: { type: string, required: true }
```

## 配置

环境变量（Hermes 启动时注入）：

| 变量 | 示例 | 说明 |
|---|---|---|
| `AI_VAULT_SERVER` | `https://vault.example.com` | Vault 服务地址 |
| `AI_VAULT_TOKEN` | `tok-xxxx` | write/admin scope token |

## 调用流程

1. **任务开始**：Hermes 在回答用户问题前，先调用 `vault_search` 取证据，并显式传入当前 `project_id`
2. **置信度判断**：
   - `confidence >= 0.35` 且 `found=true` → 优先引用 Vault 证据
   - `found=false` → 明确说明「Vault 中无相关记录」，不编造
3. **任务收尾**：若有持久结论/SOP/决策，调用 `vault_save` 并显式传入同一个 `project_id`；写操作入审计

## 接入示例

```yaml
# hermes.config.yaml
skills:
  - name: ai-vault
    module: ./integrations/hermes_bridge.js
    config:
      server: ${AI_VAULT_SERVER}
      token: ${AI_VAULT_TOKEN}
      timeout_ms: 15000
```

## 与本机 MCP 的差异

- **MCP**（`mcp-server.js`）：stdio 协议，与 server.js 同机运行，零延迟
- **Hermes Skill**（本文件 + `hermes_bridge.js`）：HTTP 协议，可跨机部署，支持多 Agent 共享

二者底层都调用同一套 REST API，行为一致；审计日志会标注来源。
