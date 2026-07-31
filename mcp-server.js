const readline = require('readline');
const fs = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, 'vault_data.json');

function defaultProjects() {
  return [{ id: 'personal-vault', name: '个人 AI Vault', description: '跨 AI 共享的长期记忆', color: '#55b8ff' }];
}

function loadData() {
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return { projects: Array.isArray(data.projects) && data.projects.length ? data.projects : defaultProjects(), notes: Array.isArray(data.notes) ? data.notes : [], categories: Array.isArray(data.categories) ? data.categories : [] };
  } catch {
    return { projects: defaultProjects(), notes: [], categories: [] };
  }
}

function saveData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function tags(value) {
  return (Array.isArray(value) ? value : String(value || '').split(',')).map(item => String(item).trim()).filter(Boolean);
}

function searchNotes(query, projectId, limit = 6) {
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  return loadData().notes.filter(note => !projectId || (note.projectId || 'personal-vault') === projectId).map(note => {
    const title = String(note.title || '').toLowerCase();
    const tagText = tags(note.tags).join(' ').toLowerCase();
    const body = [note.title, note.category, note.kind, tagText, note.content].join(' ').toLowerCase();
    const score = terms.length ? terms.reduce((total, term) => total + (title.includes(term) ? 5 : 0) + (tagText.includes(term) ? 3 : 0) + (body.includes(term) ? 1 : 0), 0) : 1;
    return { ...note, score };
  }).filter(note => note.score > 0).sort((a, b) => b.score - a.score || String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, Math.min(Math.max(Number(limit) || 6, 1), 12));
}

function retrieveEvidence(query, projectId, limit = 3) {
  const data = loadData();
  const scoped = data.notes.filter(note => !projectId || (note.projectId || 'personal-vault') === projectId);
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const candidates = searchNotes(query, projectId, limit);
  const excerpts = candidates.map(note => {
    const segments = String(note.content || '').split(/\n\s*\n/).map(value => value.trim()).filter(Boolean);
    const relevant = segments.filter(segment => terms.some(term => segment.toLowerCase().includes(term))).slice(0, 3);
    const selected = (relevant.length ? relevant : segments.slice(0, 1)).map(value => value.slice(0, 1800));
    return { id: note.id, title: note.title, kind: note.kind || '知识', score: note.score, segments: selected, bytesRead: Buffer.byteLength(selected.join('\n\n'), 'utf8') };
  });
  const totalBytes = scoped.reduce((sum, note) => sum + Buffer.byteLength(String(note.content || ''), 'utf8'), 0);
  const bytesRead = excerpts.reduce((sum, excerpt) => sum + excerpt.bytesRead, 0);
  return { query, index: scoped.map(note => ({ id: note.id, title: note.title, kind: note.kind || '知识', category: note.category, tags: tags(note.tags) })), candidates: candidates.map(note => ({ id: note.id, title: note.title, kind: note.kind || '知识', score: note.score })), excerpts, proof: { indexedFiles: scoped.length, candidateFiles: candidates.length, totalBytes, bytesRead, bytesAvoided: Math.max(totalBytes - bytesRead, 0), reductionPercent: totalBytes ? Math.round((1 - bytesRead / totalBytes) * 100) : 0 } };
}

function contextPack(task, projectId, limit) {
  const data = loadData();
  const project = data.projects.find(item => item.id === projectId);
  const notes = searchNotes(task, projectId, limit);
  const header = `# AI Vault Context\n项目：${project ? project.name : '全部项目'}\n任务：${task || '未指定'}\n\n规则：仅依据以下记录回答；资料不足时明确说明不知道。做出新的决定、SOP 或项目结论后，调用 save_memory 归档。`;
  return { project, notes, markdown: `${header}\n\n${notes.map((note, index) => `## [${index + 1}] ${note.title}\n类型：${note.kind || '知识'} | 分类：${note.category || '未分类'} | 标签：${tags(note.tags).join(', ') || '无'}\n${note.content}`).join('\n\n') || '（没有匹配资料）'}` };
}

function archiveQueue(projectId) {
  const data = loadData();
  return data.notes.filter(note => !projectId || (note.projectId || 'personal-vault') === projectId).flatMap(note => {
    const issues = [];
    if (!note.kind) issues.push('未指定知识类型');
    if (!tags(note.tags).length) issues.push('缺少标签');
    if (!note.category || note.category === '未分类') issues.push('未分类');
    if (!String(note.content || '').includes('[[')) issues.push('未建立显式双链');
    return issues.length ? [{ id: note.id, title: note.title, kind: note.kind || '知识', issues }] : [];
  });
}

function tool(name, description, inputSchema) {
  return { name, description, inputSchema };
}

const tools = [
  tool('search_vault', 'Search AI Vault for evidence before answering a project question. Returns ranked notes and citations.', { type: 'object', properties: { query: { type: 'string' }, project_id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 12 } }, required: ['query'] }),
  tool('retrieve_evidence', 'Run the efficient three-step retrieval flow: inspect index, lock candidates, then return only relevant excerpts plus byte/token-saving proof.', { type: 'object', properties: { query: { type: 'string' }, project_id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 6 } }, required: ['query'] }),
  tool('get_context_pack', 'Build a concise, evidence-only context pack for the current task.', { type: 'object', properties: { task: { type: 'string' }, project_id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 12 } } }),
  tool('list_projects', 'List the available AI Vault projects.', { type: 'object', properties: {} }),
  tool('get_archive_queue', 'List notes that need structured metadata, tags, or explicit links. Use this proactively before ending meaningful work.', { type: 'object', properties: { project_id: { type: 'string' } } }),
  tool('save_memory', 'Save a durable decision, SOP, project context, research finding, or knowledge note to AI Vault after the user confirms it is worth retaining.', { type: 'object', properties: { project_id: { type: 'string' }, title: { type: 'string' }, kind: { type: 'string', enum: ['决策', 'SOP', '项目背景', '研究', '知识'] }, category: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, content: { type: 'string' } }, required: ['title', 'kind', 'content'] })
];

function toolResult(text, structuredContent) {
  return { content: [{ type: 'text', text }], structuredContent };
}

function callTool(name, args) {
  if (name === 'search_vault') {
    const notes = searchNotes(args.query, args.project_id, args.limit);
    const payload = { found: notes.length > 0, notes: notes.map(note => ({ id: note.id, title: note.title, kind: note.kind || '知识', category: note.category, tags: tags(note.tags), score: note.score, content: note.content })) };
    return toolResult(notes.length ? JSON.stringify(payload, null, 2) : 'No matching Vault evidence was found. State that the Vault does not contain this information.', payload);
  }
  if (name === 'retrieve_evidence') {
    const payload = retrieveEvidence(args.query, args.project_id, args.limit);
    return toolResult(JSON.stringify(payload, null, 2), payload);
  }
  if (name === 'get_context_pack') {
    const payload = contextPack(args.task, args.project_id, args.limit);
    return toolResult(payload.markdown, payload);
  }
  if (name === 'list_projects') {
    const payload = { projects: loadData().projects };
    return toolResult(JSON.stringify(payload, null, 2), payload);
  }
  if (name === 'get_archive_queue') {
    const payload = { suggestions: archiveQueue(args.project_id) };
    return toolResult(JSON.stringify(payload, null, 2), payload);
  }
  if (name === 'save_memory') {
    const data = loadData();
    const projectId = data.projects.some(project => project.id === args.project_id) ? args.project_id : data.projects[0].id;
    const now = new Date().toISOString();
    const note = { id: `note-${Date.now()}`, projectId, title: String(args.title).slice(0, 160), kind: args.kind, category: String(args.category || args.kind), tags: tags(args.tags).slice(0, 12), content: String(args.content).slice(0, 120000), createdAt: now, updatedAt: now };
    data.notes.unshift(note);
    if (!data.categories.includes(note.category)) data.categories.push(note.category);
    saveData(data);
    return toolResult(`Saved '${note.title}' to AI Vault.`, { success: true, note });
  }
  throw new Error(`Unknown tool: ${name}`);
}

function reply(id, result, error) {
  if (id === undefined) return;
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) })}\n`);
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  try {
    const request = JSON.parse(line);
    if (request.method === 'initialize') return reply(request.id, { protocolVersion: request.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ai-vault', version: '1.1.0' }, instructions: 'Before answering a project-specific question, call retrieve_evidence: inspect its index, cite only its candidate excerpts, and report its proof metrics. State when the Vault lacks evidence. After a confirmed durable decision, SOP, project context, or research finding, call save_memory. Check get_archive_queue before ending substantial work.' });
    if (request.method === 'tools/list') return reply(request.id, { tools });
    if (request.method === 'tools/call') return reply(request.id, callTool(request.params?.name, request.params?.arguments || {}));
    if (request.id !== undefined) return reply(request.id, null, { code: -32601, message: `Method not found: ${request.method}` });
  } catch (error) {
    reply(undefined, null, { code: -32700, message: error.message });
  }
});
