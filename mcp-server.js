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
  const limit = Math.min(Number(options.limit) || 3, 5);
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
  const payload = await apiRequest('GET', '/api/notes', { query: {} });
  const notes = (payload && Array.isArray(payload.notes)) ? payload.notes : [];
  const note = notes.find(n => n.id === id);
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
  tool('retrieve_evidence', 'Run hybrid retrieval (keyword + vector via RRF) with multi-signal reranking. Returns confidence and refuses to fabricate when confidence < 0.35. Supports keyword, vector, or hybrid modes. Returns compact evidence list (id, title, score, excerpt) under 6KB.', { type: 'object', properties: { query: { type: 'string' }, project_id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 5 }, mode: { type: 'string', enum: ['keyword', 'vector', 'hybrid'] }, excerpt_chars: { type: 'number', minimum: 100, maximum: 700 }, max_chars: { type: 'number', minimum: 1000, maximum: 8000 } }, required: ['query'] }),
  tool('read_evidence', 'Read the full content of a specific evidence by note ID. Use this after retrieve_evidence to get complete text of the most relevant result. Optional chunkHeading to read a specific section.', { type: 'object', properties: { id: { type: 'string' }, chunk_heading: { type: 'string' }, max_chars: { type: 'number', minimum: 500, maximum: 6000 } }, required: ['id'] }),
  tool('get_context_pack', 'Build a concise, evidence-only context pack for the current task (uses hybrid retrieval).', { type: 'object', properties: { task: { type: 'string' }, project_id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 12 } } }),
  tool('list_projects', 'List the available AI Vault projects.', { type: 'object', properties: {} }),
  tool('get_archive_queue', 'List notes that need structured metadata, tags, or explicit links. Use this proactively before ending meaningful work.', { type: 'object', properties: { project_id: { type: 'string' } } }),
  // [P2-T5] Hook 式归档触发：Agent 在任务收尾时主动调用，归档草稿进入收件箱待用户确认
  tool('propose_archive', 'Propose a draft archive note at session wrap-up. The draft enters the archive queue for user confirmation. Call this when a durable decision/SOP/finding emerged but is not yet saved.', { type: 'object', properties: { title: { type: 'string' }, kind: { type: 'string', enum: ['决策', 'SOP', '项目背景', '研究', '知识'] }, category: { type: 'string' }, summary: { type: 'string' }, suggestedTags: { type: 'array', items: { type: 'string' } }, project_id: { type: 'string' } }, required: ['title', 'summary'] }),
  tool('save_memory', 'Save a durable decision, SOP, project context, research finding, or knowledge note to AI Vault after the user confirms it is worth retaining.', { type: 'object', properties: { project_id: { type: 'string' }, title: { type: 'string' }, kind: { type: 'string', enum: ['决策', 'SOP', '项目背景', '研究', '知识'] }, category: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, content: { type: 'string' } }, required: ['title', 'kind', 'content'] }),
  // [P3-T1-fix] handoff 工具：会话交接文档的创建与读取（走 server.js HTTP API）
  tool('create_handoff', 'Create a session handoff document for a project so another agent/session can resume work. Content should summarize goal, current state, key decisions, and next steps.', { type: 'object', properties: { project_id: { type: 'string' }, content: { type: 'string' } }, required: ['content'] }),
  tool('get_handoff', 'Get the latest session handoff document for a project, with recent history.', { type: 'object', properties: { project_id: { type: 'string' } } })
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
      return toolResult(markdown, payload);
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
    // [P3-T1-fix] handoff 创建/读取
    if (name === 'create_handoff') {
      const payload = await apiRequest('POST', '/api/handoffs', { body: { projectId: args.project_id, content: args.content } });
      return toolResult(payload.success ? `Handoff created: ${payload.handoff.id} (project: ${payload.handoff.projectId})` : 'Failed to create handoff.', payload);
    }
    if (name === 'get_handoff') {
      const payload = await apiRequest('GET', '/api/handoffs', { query: args.project_id ? { project: args.project_id } : {} });
      const h = payload.latest;
      return toolResult(h ? `# Latest Handoff\n- ID: ${h.id}\n- 项目: ${h.projectId}\n- 创建时间: ${h.createdAt}\n- supersedes: ${h.supersedesId || '无'}\n\n${h.content}` : '该项目暂无 handoff。', payload);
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
    if (request.method === 'initialize') return reply(request.id, { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ai-vault', version: '1.4.0' }, instructions: 'Before answering a project-specific question, call retrieve_evidence (mode defaults to hybrid: keyword+vector via RRF). It returns compact evidence list (id, title, score, excerpt) under 6KB. If a result is relevant, call read_evidence with the id to get full content. Cite only retrieved evidence, and report proof metrics. When found=false or confidence < 0.35, state explicitly that the Vault lacks sufficient evidence instead of fabricating. At session wrap-up (durable decision/SOP/finding emerged but unsaved), call propose_archive; user confirmation happens in the AI Vault UI. After confirmed save, call save_memory. WRAP-UP GATE: before ending any substantial work, you MUST run this checkpoint — check get_archive_queue, and if a durable decision/SOP/finding emerged but is unsaved, call propose_archive (user confirms in the AI Vault UI); never skip this gate.' });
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
