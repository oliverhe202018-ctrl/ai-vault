// [P3-T1] mcp-server.js — MCP 桥（HTTP API 客户端版）
// 改走 HTTP API 后，不再直接读写 vault_data.json / vault_index.json / vault_vectors.*
// 等本地文件，消除与 server.js 的双进程并发写问题。
// 数据/检索/向量全部委托 server.js（已 SQLite 化），本进程仅做协议转换。
//
// 环境变量：
//   AI_VAULT_SERVER  — server.js 的基地址（默认 http://localhost:3000）
//   AI_VAULT_TOKEN   — write/admin scope token（用于写操作；读操作只需 read scope）
//
// 工具接口：search_vault / retrieve_evidence / read_evidence / get_context_pack / list_projects / get_archive_queue / save_memory / record_feedback / create_handoff / get_handoff。

const readline = require('readline');

const SERVER_BASE = (process.env.AI_VAULT_SERVER || 'http://localhost:3000').replace(/\/$/, '');
const VAULT_TOKEN = process.env.AI_VAULT_TOKEN || '';
const MCP_READONLY = process.env.AI_VAULT_MCP_READONLY === '1' || process.env.AI_VAULT_MCP_READONLY === 'true';
const REQUEST_TIMEOUT_MS = Math.max(Number(process.env.AI_VAULT_REQUEST_TIMEOUT_MS) || 30000, 100);
const HEALTHCHECK_IDLE_MS = Math.max(Number(process.env.AI_VAULT_HEALTHCHECK_IDLE_MS) || 300000, 0);
let lastBackendSuccessAt = 0;

if (!VAULT_TOKEN) {
  console.error('[AI Vault MCP] 警告：AI_VAULT_TOKEN 未设置，所有 API 调用将返回 401。请使用 write/admin scope token。');
}

class McpBridgeError extends Error {
  constructor(message, { code = -32001, status, cause } = {}) {
    super(message, { cause });
    this.name = 'McpBridgeError';
    this.code = code;
    this.status = status;
  }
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
    const headers = {
      'X-Vault-Token': token || VAULT_TOKEN,
      'X-Vault-Source': 'ai-vault-mcp/1.4.0'
    };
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
      const reason = (payload && payload.error) || response.statusText || 'request failed';
      throw new McpBridgeError(`AI Vault backend returned HTTP ${response.status}: ${reason}`, {
        code: -32003,
        status: response.status
      });
    }
    lastBackendSuccessAt = Date.now();
    return payload;
  } catch (error) {
    if (error instanceof McpBridgeError) throw error;
    if (error && error.name === 'AbortError') {
      throw new McpBridgeError(`AI Vault backend request timed out after ${REQUEST_TIMEOUT_MS}ms`, {
        code: -32002,
        cause: error
      });
    }
    throw new McpBridgeError(`AI Vault backend unreachable: ${error && error.message ? error.message : String(error)}`, {
      code: -32001,
      cause: error
    });
  } finally {
    clearTimeout(timer);
  }
}

async function ensureBackendConnected() {
  if (lastBackendSuccessAt && Date.now() - lastBackendSuccessAt < HEALTHCHECK_IDLE_MS) return;
  try {
    await apiRequest('GET', '/api/health');
  } catch (error) {
    if (error instanceof McpBridgeError && error.status) throw error;
    throw new McpBridgeError(`MCP bridge disconnected from backend: ${error.message}`, {
      code: error.code || -32001,
      status: error.status,
      cause: error
    });
  }
}

function requirePayloadObject(payload, operation) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new McpBridgeError(`AI Vault backend returned an invalid empty response for ${operation}`, {
      code: -32004
    });
  }
  return payload;
}

function tags(value) {
  return (Array.isArray(value) ? value : String(value || '').split(',')).map(item => String(item).trim()).filter(Boolean);
}

// [P3-T1] search_vault：调用 /api/notes?search= 关键词过滤
// [C2] 启用 graph=0&limit=12：工具只取前 12 条且不使用 graph，服务端截断避免全量传输
async function searchNotes(query, projectId, limit) {
  const payload = requirePayloadObject(await apiRequest('GET', '/api/notes', {
    query: { search: query, project: projectId, graph: '0', limit: '12' }
  }), 'search_vault');
  const notes = (payload && Array.isArray(payload.notes)) ? payload.notes : [];
  const trimmed = notes.slice(0, Math.min(Math.max(Number(limit) || 6, 1), 12));
  return { found: trimmed.length > 0, projectId: payload && payload.projectId, notes: trimmed.map(note => ({
    id: note.id, title: note.title, kind: note.kind || '知识', category: note.category,
    tags: tags(note.tags), score: 1, content: note.content
  })) };
}

// [P3-T1] retrieve_evidence / get_context_pack：调用 /api/retrieve?mode=hybrid
async function retrieveEvidence(query, projectId, limit, mode, options = {}) {
  const queryParams = { q: query, project: projectId, mode: mode || 'hybrid' };
  if (limit !== undefined) queryParams.limit = limit;
  if (options && options.intent) queryParams.intent = options.intent;
  const payload = requirePayloadObject(await apiRequest('GET', '/api/retrieve', {
    query: queryParams
  }), 'retrieve_evidence');
  // server.js /api/retrieve 已返回 found/confidence/candidates/excerpts/proof/trace 等字段
  return payload;
}

// [P3-compact] 命中窗口截取：以命中词为中心截取，而非硬截断开头
function clipAroundMatch(text, queryTerms, maxChars = 450) {
  const source = String(text || '').replace(/\s+/g, ' ').trim();
  if (source.length <= maxChars) return source;
  const lower = source.toLowerCase();
  const hit = (queryTerms || []).map(t => lower.indexOf(String(t).toLowerCase())).find(i => i >= 0);
  if (hit === undefined) return `${source.slice(0, maxChars - 1)}…`;
  const start = Math.max(0, hit - Math.floor(maxChars * 0.35));
  const end = Math.min(source.length, start + maxChars);
  return `${start > 0 ? '…' : ''}${source.slice(start, end)}${end < source.length ? '…' : ''}`;
}

// [P3-compact] 精简检索结果：控制 MCP 文本响应在 6KB 以下
function compactEvidencePayload(result, options = {}) {
  const maxChars = Math.min(Number(options.maxChars) || 6000, 8000);
  const excerptChars = Math.min(Number(options.excerptChars) || 450, 700);
  const limit = options.limit !== undefined ? Math.min(Math.max(Number(options.limit) || 1, 1), 20) : Math.min((result.excerpts || []).length, 20);
  const queryTerms = tokenizeQuery(result.query);
  const excerpts = (result.excerpts || []).slice(0, limit);
  let used = 0;
  const items = [];
  for (const excerpt of excerpts) {
    if (used >= maxChars && items.length > 0) break;
    const chunk = excerpt.chunks && excerpt.chunks[0];
    if (!chunk) continue;
    const text = clipAroundMatch(chunk.text, queryTerms, excerptChars);
    const compact = {
      id: excerpt.id,
      title: excerpt.title,
      kind: excerpt.kind,
      score: Number(excerpt.score).toFixed(4),
      chunkHeading: chunk.heading,
      excerpt: text
    };
    const itemChars = JSON.stringify(compact).length;
    if (used + itemChars > maxChars && items.length > 0) {
      items[items.length - 1].truncated = true;
      break;
    }
    items.push(compact);
    used += itemChars;
  }
  return {
    found: result.found,
    confidence: result.confidence,
    mode: result.mode,
    query: result.query,
    truncated: items.length < (result.excerpts || []).length,
    evidenceCount: items.length,
    ...(result.adaptive ? { adaptive: result.adaptive } : {}),
    ...(result.retrievalDecision ? { retrievalDecision: result.retrievalDecision } : {}),
    proof: result.proof ? {
      reductionPercent: result.proof.reductionPercent,
      optimizedBytes: result.proof.optimizedBytes,
      baselineBytes: result.proof.baselineBytes
    } : null,
    instruction: '如需某条证据的完整内容，请使用 read_evidence 工具并传入 id 参数。',
    items
  };
}

function tokenizeQuery(query) {
  const text = String(query || '').toLowerCase();
  const latin = text.match(/[a-z0-9][a-z0-9_-]{1,}/g) || [];
  const cjkRuns = text.match(/[\u4e00-\u9fff]+/g) || [];
  const bigrams = cjkRuns.flatMap(run =>
    run.length === 1 ? [run] : Array.from({ length: run.length - 1 }, (_, i) => run.slice(i, i + 2)));
  return [...new Set([...latin, ...bigrams])];
}

// [P3-compact] read_evidence：按 ID 精读单条证据的完整内容
async function readEvidence(id, chunkHeading, maxChars) {
  const payload = await apiRequest('GET', `/api/notes/${encodeURIComponent(id)}`);
  const note = payload && payload.note;
  if (!note) return { found: false, message: `未找到 ID 为 "${id}" 的笔记` };
  const limit = Math.min(Number(maxChars) || 4000, 6000);
  const content = String(note.content || '');
  const chunks = String(note.content || '').split(/\n\s*\n/).map(b => b.trim()).filter(Boolean);
  let selectedChunk = null;
  if (chunkHeading) {
    selectedChunk = chunks.find(block => {
      const title = block.match(/^#{1,4}\s+(.+)$/m)?.[1];
      return title && title.trim() === chunkHeading;
    });
  }
  const text = selectedChunk || content;
  const clipped = text.length > limit ? `${text.slice(0, limit)}…` : text;
  return {
    found: true,
    id: note.id,
    projectId: note.projectId,
    title: note.title,
    kind: note.kind || '知识',
    category: note.category,
    tags: tags(note.tags),
    chunkHeading: chunkHeading || null,
    content: clipped,
    truncated: text.length > limit
  };
}

// [P3-T1] contextPack：基于 /api/retrieve 组装 markdown（与原 mcp-server 结构兼容）
async function contextPack(task, projectId, limit, intent) {
  const retrieval = await retrieveEvidence(task, projectId, limit, 'hybrid', { intent: intent || 'broad' });
  const effectiveProjectId = retrieval.projectId || projectId;
  const project = requirePayloadObject(await apiRequest('GET', '/api/projects'), 'get_context_pack');
  const projectObj = (project && Array.isArray(project.projects))
    ? project.projects.find(p => p.id === effectiveProjectId) || null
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
    mode: retrieval.mode,
    adaptive: retrieval.adaptive || null,
    retrievalDecision: retrieval.retrievalDecision || null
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
  // [C3] 改走 SQL 侧轻量端点 /api/notes/issues，不再拉取全量 notes（旧路径 46MB 级）
  const payload = await apiRequest('GET', '/api/notes/issues', { query: projectId ? { project: projectId } : {} });
  return (payload && Array.isArray(payload.notes)) ? payload.notes : [];
}

// [P3-T1] save_memory：POST /api/notes（写操作需要 write/admin scope token）
async function saveMemory(args) {
  const payload = await apiRequest('POST', '/api/notes', {
    body: {
      projectId: args.project_id,
      title: String(args.title || '未命名笔记').slice(0, 160),
      kind: ['决策', 'SOP', '项目背景', '研究', '知识'].includes(args.kind) ? args.kind : '知识',
      category: String(args.category || args.kind || '未分类'),
      tags: tags(args.tags).slice(0, 12),
      content: String(args.content || '').slice(0, 120000),
      source: args.source || 'save-memory-manual',
      kind_tier: args.kind_tier || (['决策', 'SOP', '项目背景'].includes(args.kind) ? 'permanent' : 'literature'),
      // [任务A] 幂等去重：同 project+title+content 已存在时服务端复用既有笔记，防止重试/重复收尾产生重复簇
      dedupe: true
    }
  });
  const note = (payload && payload.note) || null;
  if (note && payload && payload.reused) note.reused = true;
  return note;
}

function tool(name, description, inputSchema) {
  return { name, description, inputSchema };
}

const tools = [
  tool('search_vault', 'Search AI Vault for evidence before answering a project question. Returns ranked notes and citations.', { type: 'object', properties: { query: { type: 'string' }, project_id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 12 } }, required: ['query'] }),
  tool('retrieve_evidence', 'Run hybrid retrieval (keyword + vector via RRF) with multi-signal reranking. Returns confidence and refuses to fabricate when confidence < 0.35. Supports keyword, vector, or hybrid modes. Returns compact evidence list (id, title, score, excerpt) under 6KB.', { type: 'object', properties: { query: { type: 'string' }, project_id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 20 }, intent: { type: 'string', enum: ['precise', 'broad'] }, mode: { type: 'string', enum: ['keyword', 'vector', 'hybrid'] }, excerpt_chars: { type: 'number', minimum: 100, maximum: 700 }, max_chars: { type: 'number', minimum: 1000, maximum: 8000 } }, required: ['query'] }),
  tool('read_evidence', 'Read the full content of a specific evidence by note ID. Use this after retrieve_evidence to get complete text of the most relevant result. Optional chunkHeading to read a specific section.', { type: 'object', properties: { id: { type: 'string' }, chunk_heading: { type: 'string' }, max_chars: { type: 'number', minimum: 500, maximum: 6000 } }, required: ['id'] }),
  tool('get_context_pack', 'Build a concise, evidence-only context pack for the current task (uses hybrid retrieval).', { type: 'object', properties: { task: { type: 'string' }, project_id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 20 }, intent: { type: 'string', enum: ['precise', 'broad'] } } }),
  tool('list_projects', 'List the available AI Vault projects.', { type: 'object', properties: {} }),
  tool('get_archive_queue', 'List notes that need structured metadata, tags, or explicit links. Use this proactively before ending meaningful work.', { type: 'object', properties: { project_id: { type: 'string' } } }),
  tool('save_memory', 'Save a durable note after user confirmation. project_id is required: pass an exact project ID or a project name (case-insensitive). Call list_projects first when unsure. To save to the personal Vault, explicitly pass "personal-vault"; omission is rejected.', { type: 'object', properties: { project_id: { type: 'string', description: 'Required. Exact project ID or project name. Use "personal-vault" only when intentionally saving to the personal Vault.' }, title: { type: 'string' }, kind: { type: 'string', enum: ['决策', 'SOP', '项目背景', '研究', '知识'] }, kind_tier: { type: 'string', enum: ['fleeting', 'literature', 'permanent'], description: '笔记层级。默认：决策/SOP/项目背景→permanent，研究/知识→literature' }, category: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, content: { type: 'string' } }, required: ['project_id', 'title', 'kind', 'content'] }),
  // [P3-T1-fix] handoff 工具：会话交接文档的创建与读取（走 server.js HTTP API）
  tool('create_handoff', 'Create a session handoff document for a project so another agent/session can resume work. Content should summarize goal, current state, key decisions, and next steps.', { type: 'object', properties: { project_id: { type: 'string' }, content: { type: 'string' } }, required: ['content'] }),
  tool('get_handoff', 'Get the latest session handoff document for a project, with recent history.', { type: 'object', properties: { project_id: { type: 'string' } } }),
  // [Progress Map] 只读聚合与写入边界：read tools 可在只读 token 下运行；write tools 需要 write/admin。
  tool('get_progress_map', 'Read the global project progress map (daily summaries + plan items) as one document. Read-only.', {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      days: { type: 'number', minimum: 1, maximum: 365 },
      include_markdown: { type: 'boolean' }
    }
  }),
  tool('list_plan_items', 'List plan items for a project, including status, progress note and remaining gaps. Read-only.', {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      status: { type: 'string', enum: ['planned', 'in_progress', 'partial', 'blocked', 'done'] }
    },
    required: ['project_id']
  }),
  tool('upsert_plan_item', 'Create or update a plan item. Requires write scope. Status is always explicit and is never changed automatically.', {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      id: { type: 'string' },
      title: { type: 'string' },
      status: { type: 'string', enum: ['planned', 'in_progress', 'partial', 'blocked', 'done'] },
      progress_note: { type: 'string' },
      remaining_gaps: { type: 'string' },
      priority: { type: 'number', minimum: 1, maximum: 5 },
      sort_order: { type: 'number' },
      target_date: { type: 'string' }
    },
    required: ['project_id']
  }),
  tool('update_daily_progress', 'Edit a daily progress summary and lock it against automatic overwrite. Requires write scope.', {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      date: { type: 'string', description: 'YYYY-MM-DD' },
      edited_summary: { type: 'string' },
      is_locked: { type: 'boolean' }
    },
    required: ['project_id', 'date', 'edited_summary']
  })
];

const PROGRESS_WRITE_TOOLS = new Set(['upsert_plan_item', 'update_daily_progress']);
const WRITE_TOOLS = new Set(['save_memory', 'create_handoff', 'record_feedback', 'upsert_plan_item', 'update_daily_progress']);

function visibleTools() {
  return MCP_READONLY ? tools.filter(item => !WRITE_TOOLS.has(item.name)) : tools;
}

function toolResult(text, structuredContent) {
  return { content: [{ type: 'text', text }], structuredContent };
}

function toolError(message) {
  return { content: [{ type: 'text', text: `AI Vault MCP error: ${message}` }], isError: true };
}

// [P3-T1] callTool：所有工具改为 async，通过 HTTP API 完成
async function callTool(name, args) {
  try {
    if (MCP_READONLY && WRITE_TOOLS.has(name)) {
      return toolError(`AI_VAULT_MCP_READONLY=1: write tool "${name}" is disabled in this MCP process`);
    }
    if (name === 'search_vault') {
      const payload = await searchNotes(args.query, args.project_id, args.limit);
      return toolResult(payload.found ? JSON.stringify(payload, null, 2) : 'No matching Vault evidence was found. State that the Vault does not contain this information.', payload);
    }
    if (name === 'retrieve_evidence') {
      const payload = await retrieveEvidence(args.query, args.project_id, args.limit, args.mode || 'hybrid', { intent: args.intent });
      const compact = compactEvidencePayload(payload, { maxChars: args.max_chars, excerptChars: args.excerpt_chars, limit: args.limit });
      const markdown = compact.found
        ? [
            `找到 ${compact.evidenceCount} 条证据（confidence: ${compact.confidence}, mode: ${compact.mode}）。`,
            `Token 节省：${compact.proof ? compact.proof.reductionPercent + '%' : 'N/A'}（${compact.proof ? compact.proof.optimizedBytes : 0} / ${compact.proof ? compact.proof.baselineBytes : 0} bytes）。`,
            ...compact.items.map((item, index) =>
              `\n${index + 1}. **${item.title}** (id: ${item.id}, score: ${item.score})\n   [${item.chunkHeading}]\n   ${item.excerpt}`
            ),
            compact.truncated ? '\n结果已按 MCP 响应预算截断；需要全文请用 read_evidence 按 id 读取。' : '',
            '\n如需某条证据的完整内容，请使用 read_evidence 工具并传入 id 参数。'
          ].join('\n')
        : `未找到足够可靠的 Vault 记录（confidence: ${compact.confidence}）。请补充笔记或更换查询词。`;
      return toolResult(markdown, compact);
    }
    if (name === 'read_evidence') {
      const payload = await readEvidence(args.id, args.chunk_heading, args.max_chars);
      const markdown = payload.found
        ? `# ${payload.title}\n\n- ID: ${payload.id}\n- 类型: ${payload.kind}\n- 分类: ${payload.category}\n- 标签: ${(payload.tags || []).join(', ') || '无'}\n- 段落: ${payload.chunkHeading || '全文'}\n- 截断: ${payload.truncated ? '是' : '否'}\n\n---\n\n${payload.content}`
        : payload.message || '未找到指定证据';
      return toolResult(payload.found ? markdown.replace(`- ID: ${payload.id}`, `- ID: ${payload.id}\n- project_id: ${payload.projectId}`) : markdown, payload);
    }
    if (name === 'get_context_pack') {
      const payload = await contextPack(args.task, args.project_id, args.limit, args.intent);
      return toolResult(payload.markdown, payload);
    }
    if (name === 'list_projects') {
      const payload = await apiRequest('GET', '/api/projects');
      return toolResult(JSON.stringify(payload, null, 2), payload);
    }
    if (name === 'get_archive_queue') {
      const suggestions = await archiveQueue(args.project_id);
      const payload = { suggestions };
      return toolResult(JSON.stringify(payload, null, 2), payload);
    }
    if (name === 'save_memory') {
      const note = await saveMemory(args);
      const text = note ? (note.reused ? `Reused existing '${note.title}' in AI Vault (dedupe hit).` : `Saved '${note.title}' to AI Vault.`) : 'Failed to save memory.';
      return toolResult(text, { success: Boolean(note), reused: Boolean(note && note.reused), note });
    }
    // [P3-T1-fix] handoff 创建/读取
    if (name === 'record_feedback') {
      const payload = await apiRequest('POST', `/api/notes/${encodeURIComponent(args.note_id)}/feedback`, {
        body: {
          feedback: args.feedback,
          reason: args.reason || null
        }
      });
      const stats = payload.stats || {};
      const rateStr = stats.approvalRate !== null ? `${stats.approvalRate}%` : '首次评价';
      const markdown = `已记录笔记 [${args.note_id}] 的反馈：${args.feedback === 'helpful' ? '👍 有效' : '👎 无效'}。\n当前效果追踪：${rateStr} 好评 (👍 ${stats.helpfulCount} / 👎 ${stats.unhelpfulCount})，累计复用 ${stats.hitCount} 次。`;
      return toolResult(markdown, payload);
    }
    if (name === 'create_handoff') {
      const payload = await apiRequest('POST', '/api/handoffs', { body: { projectId: args.project_id, content: args.content } });
      return toolResult(payload.success ? `Handoff created: ${payload.handoff.id} (project: ${payload.handoff.projectId})` : 'Failed to create handoff.', payload);
    }
    if (name === 'get_handoff') {
      const payload = await apiRequest('GET', '/api/handoffs', { query: args.project_id ? { project: args.project_id } : {} });
      const h = payload.latest;
      return toolResult(h ? `# Latest Handoff\n- ID: ${h.id}\n- 项目: ${h.projectId}\n- 创建时间: ${h.createdAt}\n- supersedes: ${h.supersedesId || '无'}\n\n${h.content}` : '该项目暂无 handoff。', payload);
    }
    if (name === 'get_progress_map') {
      const payload = await apiRequest('GET', '/api/progress-map', {
        query: {
          project: args.project_id,
          from: args.from,
          to: args.to,
          days: args.days,
          includeMarkdown: args.include_markdown === false ? '0' : '1'
        }
      });
      return toolResult(payload.markdown || JSON.stringify(payload, null, 2), payload);
    }
    if (name === 'list_plan_items') {
      const payload = await apiRequest('GET', '/api/progress-map/plans', {
        query: { project: args.project_id, status: args.status }
      });
      return toolResult(JSON.stringify(payload, null, 2), payload);
    }
    if (name === 'upsert_plan_item') {
      if (!args.id && !String(args.title || '').trim()) return toolError('title is required when creating a plan item');
      const path = args.id
        ? `/api/progress-map/plans/${encodeURIComponent(args.id)}`
        : '/api/progress-map/plans';
      const payload = await apiRequest(args.id ? 'PUT' : 'POST', path, {
        body: {
          projectId: args.project_id,
          title: args.title,
          status: args.status,
          progressNote: args.progress_note,
          remainingGaps: args.remaining_gaps,
          priority: args.priority,
          sortOrder: args.sort_order,
          targetDate: args.target_date
        }
      });
      return toolResult(payload.item ? `Plan item ${payload.item.id} saved.` : 'Plan item saved.', payload);
    }
    if (name === 'update_daily_progress') {
      const payload = await apiRequest('PUT', `/api/progress-map/daily/${encodeURIComponent(args.project_id)}/${encodeURIComponent(args.date)}`, {
        body: {
          editedSummary: args.edited_summary,
          isLocked: args.is_locked !== false
        }
      });
      return toolResult(`Daily progress ${args.date} updated${args.is_locked === false ? '' : ' and locked'}.`, payload);
    }
    return toolError(`Unknown tool: ${name}`);
  } catch (error) {
    throw error instanceof McpBridgeError
      ? error
      : new McpBridgeError(`AI Vault MCP tool failed: ${error.message}`, { code: -32000, cause: error });
  }
}

function reply(id, result, error) {
  if (id === undefined) return;
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) })}\n`);
}

if (require.main === module) {
  readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
    try {
      const request = JSON.parse(line);
      if (request.method === 'initialize') return reply(request.id, { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ai-vault', version: '1.4.0' }, instructions: 'Before answering a project-specific question, call retrieve_evidence (mode defaults to hybrid: keyword+vector via RRF). It returns compact evidence list (id, title, score, excerpt) under 6KB. If a result is relevant, call read_evidence with the id to get full content. Cite only retrieved evidence, and report proof metrics. When found=false or confidence < 0.35, state explicitly that the Vault lacks sufficient evidence instead of fabricating. At session wrap-up (durable decision/SOP/finding emerged but unsaved), call save_memory directly with the project_id. WRAP-UP GATE: before ending any substantial work, check get_archive_queue for notes missing metadata/links, and call save_memory directly for any unsaved durable decision, SOP, or finding.' });
      if (request.method === 'tools/list') return reply(request.id, { tools: visibleTools() });
      if (request.method === 'tools/call') {
        if (MCP_READONLY && WRITE_TOOLS.has(request.params?.name)) {
          return reply(request.id, toolError(`AI_VAULT_MCP_READONLY=1: write tool "${request.params?.name}" is disabled in this MCP process`));
        }
        const promise = ensureBackendConnected()
          .then(() => callTool(request.params?.name, request.params?.arguments || {}));
        promise.then(
          result => reply(request.id, result),
          error => reply(request.id, null, {
            code: Number.isInteger(error.code) ? error.code : -32000,
            message: error.message || 'AI Vault MCP request failed',
            data: {
              status: error.status || null,
              backend: SERVER_BASE
            }
          })
        );
        return;
      }
      if (request.id !== undefined) return reply(request.id, null, { code: -32601, message: `Method not found: ${request.method}` });
    } catch (error) {
      reply(undefined, null, { code: -32700, message: error.message });
    }
  });
}

module.exports = {
  tools,
  visibleTools,
  callTool,
  isReadonly: () => MCP_READONLY,
  PROGRESS_WRITE_TOOLS,
  WRITE_TOOLS
};

// [P3-T1] 不再加载 embedder/vector-store：所有检索与向量操作走 server.js
