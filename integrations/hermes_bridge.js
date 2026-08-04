// [P3-T5] hermes_bridge.js — Hermes Skill 协议封装（Node.js）
// 按 Hermes 的 skill 协议暴露 vault 工具调用，通过远程 REST API 通信。
// 与 mcp-server.js 不同：本文件面向跨机/多 Agent 场景，全部走 HTTP。
//
// 用法（在 Hermes 入口处注册）：
//   const vaultSkill = require('./integrations/hermes_bridge.js');
//   hermes.registerSkill(vaultSkill, {
//     server: process.env.AI_VAULT_SERVER,
//     token: process.env.AI_VAULT_TOKEN,
//     timeoutMs: 15000
//   });
//
// 适配器风格：模块导出一个对象，含 name/version/tools/invoke，
// 兼容大多数 Hermes / 自定义 Agent 框架的 skill 协议。

const SERVER_DEFAULT = 'http://localhost:3000';
const TIMEOUT_MS = 15000;

function makeHttpClient({ server, token, timeoutMs }) {
  const base = (server || SERVER_DEFAULT).replace(/\/$/, '');
  const tk = token || '';
  const timeout = timeoutMs || TIMEOUT_MS;

  async function request(method, path, { query, body } = {}) {
    const url = new URL(base + path);
    if (query) {
      Object.entries(query).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const headers = {
        'X-Vault-Token': tk,
        'X-Vault-Source': 'hermes-bridge/1.3.0'
      };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const response = await fetch(url.toString(), {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await response.text();
      let payload = null;
      if (text) { try { payload = JSON.parse(text); } catch { payload = { raw: text }; } }
      if (!response.ok) {
        const err = new Error((payload && payload.error) || `HTTP ${response.status}`);
        err.status = response.status;
        err.payload = payload;
        throw err;
      }
      return payload;
    } finally {
      clearTimeout(timer);
    }
  }

  return { request, base };
}

// [P3-T5] 工具定义（与 mcp-server.js / Discord bot 接口一致）
function buildTools(client) {
  function requireProjectId(projectId, toolName) {
    const value = String(projectId || '').trim();
    if (!value) throw new Error(`${toolName} requires an explicit project_id`);
    return value;
  }
  return {
    // vault_search: 混合检索 Top-K + 段落摘要 + confidence
    vault_search: async ({ query, project_id, limit, mode }) => {
      const projectId = requireProjectId(project_id, 'vault_search');
      const result = await client.request('GET', '/api/retrieve', {
        query: { q: query, project: projectId, limit: limit || 3, mode: mode || 'hybrid' }
      });
      return {
        found: Boolean(result && result.found),
        confidence: result ? result.confidence : 0,
        candidates: (result && result.candidates) || [],
        excerpts: (result && result.excerpts) || [],
        proof: result && result.proof,
        message: result && result.message
      };
    },

    // vault_save: 写入笔记（写操作需要 write/admin scope token）
    vault_save: async ({ title, kind, content, category, tags, project_id }) => {
      const projectId = requireProjectId(project_id, 'vault_save');
      const result = await client.request('POST', '/api/notes', {
        body: {
          projectId,
          title: String(title || '未命名').slice(0, 160),
          kind: ['决策', 'SOP', '项目背景', '研究', '知识'].includes(kind) ? kind : '知识',
          category: category || kind || '未分类',
          tags: Array.isArray(tags) ? tags.slice(0, 12) : [],
          content: String(content || '').slice(0, 120000)
        }
      });
      return { success: Boolean(result && result.note), note: result && result.note };
    },

    // vault_queue: 列出归档建议队列
    vault_queue: async ({ project_id }) => {
      const projectId = requireProjectId(project_id, 'vault_queue');
      const result = await client.request('GET', '/api/archive/proposals', {
        query: { project: projectId }
      }).catch(() => ({ proposals: [] }));
      return { proposals: (result && result.proposals) || [] };
    },

    // vault_context: 组装上下文包（基于 retrieve 结果生成 markdown）
    vault_context: async ({ task, project_id, limit }) => {
      const projectId = requireProjectId(project_id, 'vault_context');
      const retrieval = await client.request('GET', '/api/retrieve', {
        query: { q: task, project: projectId, limit: limit || 3, mode: 'hybrid' }
      });
      const header = `# AI Vault Context\n任务：${task || '未指定'}\n\n规则：仅依据以下记录回答；资料不足时明确说明不知道。`;
      const body = ((retrieval && retrieval.excerpts) || []).map((e, i) => {
        const chunks = (e.chunks || []).map(c => c.text).join('\n\n');
        return `## [${i + 1}] ${e.title}\n类型：${e.kind || '知识'} | 相关度：${e.score} | 置信度：${retrieval.confidence}\n${chunks}`;
      }).join('\n\n');
      return {
        markdown: `${header}\n\n${body || '（没有匹配资料）'}`,
        confidence: retrieval ? retrieval.confidence : 0,
        found: Boolean(retrieval && retrieval.found)
      };
    }
  };
}

// [P3-T5] Skill 元数据（与 hermes_skill.md 一致）
const skillMeta = {
  name: 'ai-vault',
  version: '1.3.0',
  description: '检索个人 AI 长期记忆并写回新结论（远程 REST API）',
  tools: [
    {
      name: 'vault_search',
      description: '混合检索（关键词 + 向量 RRF）Top-K 候选 + 段落摘要 + confidence',
      inputs: {
        query: { type: 'string', required: true },
        project_id: { type: 'string', required: true },
        limit: { type: 'number', default: 3, min: 1, max: 6 },
        mode: { type: 'string', enum: ['keyword', 'vector', 'hybrid'], default: 'hybrid' }
      }
    },
    {
      name: 'vault_save',
      description: '写入笔记并触发语义自动连线（需 write/admin scope token）',
      inputs: {
        title: { type: 'string', required: true },
        kind: { type: 'string', enum: ['决策', 'SOP', '项目背景', '研究', '知识'], required: true },
        content: { type: 'string', required: true },
        tags: { type: 'array', items: { type: 'string' } },
        category: { type: 'string' },
        project_id: { type: 'string', required: true }
      }
    },
    {
      name: 'vault_queue',
      description: '列出归档建议队列（pending 草稿）',
      inputs: {
        project_id: { type: 'string', required: true }
      }
    },
    {
      name: 'vault_context',
      description: '组装上下文包（基于 hybrid retrieve 的 markdown）',
      inputs: {
        task: { type: 'string', required: true },
        project_id: { type: 'string', required: true },
        limit: { type: 'number', default: 3, min: 1, max: 12 }
      }
    }
  ]
};

// [P3-T5] 通用调用入口：兼容多种 Agent 框架的 skill 协议
const skill = {
  ...skillMeta,

  // 框架 A：传入 config 返回工具集（函数式注册）
  create(config) {
    const client = makeHttpClient(config || {});
    return buildTools(client);
  },

  // 框架 B：直接 invoke（命令式）
  async invoke(toolName, args, config) {
    const client = makeHttpClient(config || {});
    const tools = buildTools(client);
    const fn = tools[toolName];
    if (!fn) throw new Error(`Unknown vault tool: ${toolName}`);
    return fn(args || {});
  },

  // 框架 C：MCP-style handle（与 mcp-server.js 兼容的请求/响应）
  async handle({ name, arguments: args }, config) {
    return { content: [{ type: 'text', text: JSON.stringify(await this.invoke(name, args, config), null, 2) }] };
  }
};

module.exports = skill;
module.exports.default = skill;
module.exports.skillMeta = skillMeta;
module.exports.makeHttpClient = makeHttpClient;
module.exports.buildTools = buildTools;
