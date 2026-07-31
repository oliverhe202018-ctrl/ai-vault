// [P3-T1] mcp-server.js — MCP 桥（HTTP API 客户端版）
// 改走 HTTP API 后，不再直接读写 vault_data.json / vault_index.json / vault_vectors.*
// 等本地文件，消除与 server.js 的双进程并发写问题。
// 数据/检索/向量全部委托 server.js（已 SQLite 化），本进程仅做协议转换。
//
// 环境变量：
//   AI_VAULT_SERVER  — server.js 的基地址（默认 http://localhost:3000）
//   AI_VAULT_TOKEN   — write/admin scope token（用于写操作；读操作只需 read scope）
//
// 6 工具接口与返回结构与 Phase 1/2 保持一致，避免上游 Agent 调用回归。

const readline = require('readline');

const SERVER_BASE = (process.env.AI_VAULT_SERVER || 'http://localhost:3000').replace(/\/$/, '');
const VAULT_TOKEN = process.env.AI_VAULT_TOKEN || '';
const REQUEST_TIMEOUT_MS = 30000;

if (!VAULT_TOKEN) {
  console.error('[AI Vault MCP] 警告：AI_VAULT_TOKEN 未设置，所有 API 调用将返回 401。请使用 write/admin scope token。');
}

// [P3-T1] 通用 HTTP 请求封装：自动注入 X-Vault-Token 头、超时控制、错误归一化
async function apiRequest(method, path, { query, body, token } = {}) {
  const url = new URL(SERVER_BASE + path);
  if (query && typeof query === 'object') {
    Object.entries(query).forEach(([k, v]) => {
      if (v === undefined || v === null || v === '') return;
      url.searchParams.set(k, String(v));
    });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const headers = { 'X-Vault-Token': token || VAULT_TOKEN };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(url.toString(), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const text = await response.text();
    let payload = null;
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
    }
    if (!response.ok) {
      const msg = (payload && payload.error) || `HTTP ${response.status}`;
      const err = new Error(msg);
      err.status = response.status;
      err.payload = payload;
      throw err;
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

function tags(value) {
  return (Array.isArray(value) ? value : String(value || '').split(',')).map(item => String(item).trim()).filter(Boolean);
}

// [P3-T1] search_vault：调用 /api/notes?search= 关键词过滤
async function searchNotes(query, projectId, limit) {
  const payload = await apiRequest('GET', '/api/notes', {
    query: { search: query, project: projectId }
  });
  const notes = (payload && Array.isArray(payload.notes)) ? payload.notes : [];
  const trimmed = notes.slice(0, Math.min(Math.max(Number(limit) || 6, 1), 12));
  return { found: trimmed.length > 0, notes: trimmed.map(note => ({
    id: note.id, title: note.title, kind: note.kind || '知识', category: note.category,
    tags: tags(note.tags), score: 1, content: note.content
  })) };
}

// [P3-T1] retrieve_evidence / get_context_pack：调用 /api/retrieve?mode=hybrid
async function retrieveEvidence(query, projectId, limit, mode) {
  const payload = await apiRequest('GET', '/api/retrieve', {
    query: { q: query, project: projectId, limit, mode: mode || 'hybrid' }
  });
  // server.js /api/retrieve 已返回 found/confidence/candidates/excerpts/proof/trace 等字段
  return payload || {
    query, candidates: [], excerpts: [], proof: { mode }, confidence: 0, found: false,
    mode: mode || 'hybrid', message: 'Vault 中没有足够相关的记录，请补充笔记或更换查询词'
  };
}

// [P3-T1] contextPack：基于 /api/retrieve 组装 markdown（与原 mcp-server 结构兼容）
async function contextPack(task, projectId, limit) {
  const retrieval = await retrieveEvidence(task, projectId, limit, 'hybrid');
  const project = await apiRequest('GET', '/api/projects').catch(() => null);
  const projectObj = (project && Array.isArray(project.projects))
    ? project.projects.find(p => p.id === projectId) || null
    : null;
  const header = `# AI Vault Context\n项目：${projectObj ? projectObj.name : '全部项目'}\n任务：${task || '未指定'}\n\n规则：仅依据以下记录回答；资料不足时明确说明不知道。做出新的决定、SOP 或项目结论后，调用 save_memory 归档。`;
  const body = (retrieval.excerpts || []).map((excerpt, i) => {
    const tagsText = tags(excerpt.tags || (excerpt.chunks && excerpt.chunks[0] && excerpt.chunks[0].tags)).join(', ') || '无';
    return `## [${i + 1}] ${excerpt.title}\n类型：${excerpt.kind || '知识'} | 标签：${tagsText} | 相关度：${excerpt.score} | 置信度：${retrieval.confidence}\n${(excerpt.chunks || []).map(c => c.text).join('\n\n')}`;
  }).join('\n\n');
  return {
    project: projectObj,
    notes: retrieval.excerpts || [],
    markdown: `${header}\n\n${body || '（没有匹配资料）'}`,
    confidence: retrieval.confidence,
    found: retrieval.found,
    mode: retrieval.mode
  };
}

function archiveQueueNoteIssues(note) {
  const issues = [];
  if (!note.kind) issues.push('未指定知识类型');
  if (!tags(note.tags).length) issues.push('缺少标签');
  if (!note.category || note.category === '未分类') issues.push('未分类');
  if (!String(note.content || '').includes('[[')) issues.push('未建立显式双链');
  return issues;
}

async function archiveQueue(projectId) {
  const payload = await apiRequest('GET', '/api/notes', { query: projectId ? { project: projectId } : {} });
  const notes = (payload && Array.isArray(payload.notes)) ? payload.notes : [];
  return notes
    .filter(note => !projectId || (note.projectId || 'personal-vault') === projectId)
    .map(note => {
      const issues = archiveQueueNoteIssues(note);
      return issues.length ? { id: note.id, title: note.title, kind: note.kind || '知识', issues } : null;
    })
    .filter(Boolean);
}

// [P3-T1] propose_archive：POST /api/archive/proposals（写操作需要 write/admin scope token）
async function proposeArchive(args) {
  const payload = await apiRequest('POST', '/api/archive/proposals', {
    body: {
      title: String(args.title || '会话归档草稿').slice(0, 160),
      kind: ['决策', 'SOP', '项目背景', '研究', '知识'].includes(args.kind) ? args.kind : '知识',
      category: String(args.category || '会话归档'),
      summary: String(args.summary || args.content || '').slice(0, 8000),
      suggestedTags: Array.isArray(args.suggestedTags) ? args.suggestedTags.slice(0, 12) : ['自动归档'],
      projectId: args.projectId || 'personal-vault',
      source: 'agent-propose'
    }
  });
  return (payload && payload.proposal) || null;
}

// [P3-T1] save_memory：POST /api/notes（写操作需要 write/admin scope token）
async function saveMemory(args) {
  const projectsPayload = await apiRequest('GET', '/api/projects').catch(() => ({ projects: [] }));
  const projects = (projectsPayload && projectsPayload.projects) || [];
  const projectId = projects.some(p => p.id === args.project_id) ? args.project_id : (projects[0] && projects[0].id) || 'personal-vault';
  const payload = await apiRequest('POST', '/api/notes', {
    body: {
      projectId,
      title: String(args.title || '未命名笔记').slice(0, 160),
      kind: args.kind || '知识',
      category: String(args.category || args.kind || '未分类'),
      tags: tags(args.tags).slice(0, 12),
      content: String(args.content || '').slice(0, 120000)
    }
  });
  return (payload && payload.note) || null;
}

function tool(name, description, inputSchema) {
  return { name, description, inputSchema };
}

const tools = [
  tool('search_vault', 'Search AI Vault for evidence before answering a project question. Returns ranked notes and citations.', { type: 'object', properties: { query: { type: 'string' }, project_id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 12 } }, required: ['query'] }),
  tool('retrieve_evidence', 'Run hybrid retrieval (keyword + vector via RRF) with multi-signal reranking. Returns confidence and refuses to fabricate when confidence < 0.35. Supports mode: keyword|vector|hybrid.', { type: 'object', properties: { query: { type: 'string' }, project_id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 6 }, mode: { type: 'string', enum: ['keyword', 'vector', 'hybrid'] } }, required: ['query'] }),
  tool('get_context_pack', 'Build a concise, evidence-only context pack for the current task (uses hybrid retrieval).', { type: 'object', properties: { task: { type: 'string' }, project_id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 12 } } }),
  tool('list_projects', 'List the available AI Vault projects.', { type: 'object', properties: {} }),
  tool('get_archive_queue', 'List notes that need structured metadata, tags, or explicit links. Use this proactively before ending meaningful work.', { type: 'object', properties: { project_id: { type: 'string' } } }),
  // [P2-T5] Hook 式归档触发：Agent 在任务收尾时主动调用，归档草稿进入收件箱待用户确认
  tool('propose_archive', 'Propose a draft archive note at session wrap-up. The draft enters the archive queue for user confirmation. Call this when a durable decision/SOP/finding emerged but is not yet saved.', { type: 'object', properties: { title: { type: 'string' }, kind: { type: 'string', enum: ['决策', 'SOP', '项目背景', '研究', '知识'] }, category: { type: 'string' }, summary: { type: 'string' }, suggestedTags: { type: 'array', items: { type: 'string' } }, project_id: { type: 'string' } }, required: ['title', 'summary'] }),
  tool('save_memory', 'Save a durable decision, SOP, project context, research finding, or knowledge note to AI Vault after the user confirms it is worth retaining.', { type: 'object', properties: { project_id: { type: 'string' }, title: { type: 'string' }, kind: { type: 'string', enum: ['决策', 'SOP', '项目背景', '研究', '知识'] }, category: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, content: { type: 'string' } }, required: ['title', 'kind', 'content'] })
];

function toolResult(text, structuredContent) {
  return { content: [{ type: 'text', text }], structuredContent };
}

function toolError(message) {
  return { content: [{ type: 'text', text: `AI Vault MCP error: ${message}` }], isError: true };
}

// [P3-T1] callTool：所有工具改为 async，通过 HTTP API 完成
async function callTool(name, args) {
  try {
    if (name === 'search_vault') {
      const payload = await searchNotes(args.query, args.project_id, args.limit);
      return toolResult(payload.found ? JSON.stringify(payload, null, 2) : 'No matching Vault evidence was found. State that the Vault does not contain this information.', payload);
    }
    if (name === 'retrieve_evidence') {
      const payload = await retrieveEvidence(args.query, args.project_id, args.limit, args.mode || 'hybrid');
      return toolResult(JSON.stringify(payload, null, 2), payload);
    }
    if (name === 'get_context_pack') {
      const payload = await contextPack(args.task, args.project_id, args.limit);
      return toolResult(payload.markdown, payload);
    }
    if (name === 'list_projects') {
      const payload = await apiRequest('GET', '/api/projects');
      return toolResult(JSON.stringify(payload, null, 2), payload);
    }
    if (name === 'get_archive_queue') {
      const [suggestions, proposalsPayload] = await Promise.all([
        archiveQueue(args.project_id),
        apiRequest('GET', '/api/archive/proposals').catch(() => ({ proposals: [] }))
      ]);
      const payload = { suggestions, proposals: (proposalsPayload && proposalsPayload.proposals) || [] };
      return toolResult(JSON.stringify(payload, null, 2), payload);
    }
    if (name === 'propose_archive') {
      const proposal = await proposeArchive(args);
      return toolResult(`Archive proposal created: ${proposal ? proposal.title : '(no title)'}`, { success: Boolean(proposal), proposal });
    }
    if (name === 'save_memory') {
      const note = await saveMemory(args);
      return toolResult(note ? `Saved '${note.title}' to AI Vault.` : 'Failed to save memory.', { success: Boolean(note), note });
    }
    return toolError(`Unknown tool: ${name}`);
  } catch (error) {
    const status = error.status ? ` (HTTP ${error.status})` : '';
    return toolError(`${error.message}${status}`);
  }
}

function reply(id, result, error) {
  if (id === undefined) return;
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) })}\n`);
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  try {
    const request = JSON.parse(line);
    if (request.method === 'initialize') return reply(request.id, { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ai-vault', version: '1.3.0' }, instructions: 'Before answering a project-specific question, call retrieve_evidence (mode defaults to hybrid: keyword+vector via RRF). Cite only candidate excerpts, and report proof metrics. When found=false or confidence < 0.35, state explicitly that the Vault lacks sufficient evidence instead of fabricating. At session wrap-up (durable decision/SOP/finding emerged but unsaved), call propose_archive; user confirmation happens in the AI Vault UI. After confirmed save, call save_memory. Check get_archive_queue before ending substantial work.' });
    if (request.method === 'tools/list') return reply(request.id, { tools });
    if (request.method === 'tools/call') {
      const promise = callTool(request.params?.name, request.params?.arguments || {});
      promise.then(result => reply(request.id, result));
      return;
    }
    if (request.id !== undefined) return reply(request.id, null, { code: -32601, message: `Method not found: ${request.method}` });
  } catch (error) {
    reply(undefined, null, { code: -32700, message: error.message });
  }
});

// [P3-T1] 不再加载 embedder/vector-store：所有检索与向量操作走 server.js
