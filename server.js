const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = path.join(__dirname, 'vault_data.json');
const INDEX_FILE = path.join(__dirname, 'vault_index.json');
const SECRETS_FILE = path.join(__dirname, 'vault_secrets.json');
const SESSION_INBOX_DIR = path.join(__dirname, 'session-inbox');
const SYNC_STATE_FILE = path.join(__dirname, 'sync_state.json');
const SYNC_SOURCES = new Set(['hermes', 'antigravity', 'trae', 'perplexity']);
const PROJECTS_ROOT = path.resolve(process.env.AI_VAULT_PROJECTS_ROOT || path.dirname(__dirname));
const ARCHIVE_ALLOWED_EXTENSIONS = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.js', '.jsx', '.ts', '.tsx', '.py', '.html', '.css', '.sql', '.java', '.go', '.rs', '.php', '.vue', '.svelte', '.sh', '.bat']);
const ARCHIVE_IGNORED_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', 'vendor', 'target', '.venv', 'venv', '__pycache__']);
const ARCHIVE_MAX_FILE_BYTES = 180000;
const ARCHIVE_MAX_SCANNED_FILES = 1200;
const ARCHIVE_MAX_NOTES = 36;
const KNOWLEDGE_TEMPLATES = {
  '决策': '# 决策：\n\n## 结论\n\n## 背景与问题\n\n## 备选方案\n\n## 选择原因\n\n## 风险与复盘时间\n\n## 关联\n',
  'SOP': '# SOP：\n\n## 适用场景\n\n## 前置条件\n\n## 执行步骤\n1. \n\n## 验收标准\n\n## 异常处理\n\n## 关联\n',
  '项目背景': '# 项目背景：\n\n## 目标\n\n## 范围\n\n## 约束\n\n## 当前状态\n\n## 关键链接\n',
  '研究': '# 研究发现：\n\n## 问题\n\n## 证据与来源\n\n## 结论\n\n## 待验证项\n\n## 关联\n',
  '知识': '# 知识：\n\n## 核心结论\n\n## 适用条件\n\n## 示例\n\n## 关联\n'
};

function defaultData() {
  return {
    projects: [{ id: 'personal-vault', name: '个人 AI Vault', description: '跨 AI 共享的长期记忆', color: '#55b8ff', createdAt: new Date().toISOString() }],
    notes: [
      {
        id: 'welcome',
        title: '欢迎来到 AI Vault',
        category: '指南',
        tags: ['入门', 'AI Vault'],
        content: '# 欢迎来到 AI Vault\n\n这是你的本地 AI 记忆层。使用 `[[笔记标题]]` 建立笔记关系，AI 工具可通过 Memory API 读取相关上下文。\n\n## 下一步\n- 建立一个 [[项目总览]]\n- 用标签标记可复用的知识\n- 将重要结论写成原子笔记',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      {
        id: 'projects',
        title: '项目总览',
        category: '项目',
        tags: ['项目'],
        content: '# 项目总览\n\n把项目目标、决策和执行记录链接到这里。\n\n关联：[[欢迎来到 AI Vault]]',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }
    ],
    categories: ['指南', '项目', '决策', '研究']
  };
}

function loadData() {
  if (!fs.existsSync(DATA_FILE)) return defaultData();
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return {
      projects: Array.isArray(data.projects) && data.projects.length ? data.projects : defaultData().projects,
      notes: Array.isArray(data.notes) ? data.notes : [],
      categories: Array.isArray(data.categories) ? data.categories : [],
      proofRuns: Array.isArray(data.proofRuns) ? data.proofRuns : [],
      modelSettings: data.modelSettings && Array.isArray(data.modelSettings.connections) ? data.modelSettings : { activeConnectionId: '', connections: [] },
      syncSettings: data.syncSettings && typeof data.syncSettings === 'object' ? data.syncSettings : { enabled: false, aiRefinement: true }
    };
  } catch {
    return defaultData();
  }
}

function saveData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
  fs.writeFileSync(INDEX_FILE, JSON.stringify(buildVaultIndex(data), null, 2), 'utf8');
}

function loadSecrets() {
  try { return JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8')); } catch { return { apiKeys: {} }; }
}

function saveSecrets(secrets) {
  fs.writeFileSync(SECRETS_FILE, JSON.stringify(secrets, null, 2), 'utf8');
}

function normalizeModelBaseUrl(value) {
  const endpoint = new URL(String(value || '').trim());
  if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('模型地址必须是 http 或 https URL');
  return endpoint.toString().replace(/\/$/, '');
}

function publicModelConnection(connection, secrets) {
  return { id: connection.id, name: connection.name, baseUrl: connection.baseUrl, model: connection.model, enabled: connection.enabled !== false, hasApiKey: Boolean(secrets.apiKeys?.[connection.id]), updatedAt: connection.updatedAt };
}

function modelSettings(data) {
  if (!data.modelSettings || !Array.isArray(data.modelSettings.connections)) return { activeConnectionId: '', connections: [] };
  const activeConnectionId = data.modelSettings.activeConnectionId || '';
  return { ...data.modelSettings, activeConnectionId, connections: data.modelSettings.connections.map(connection => connection.id === activeConnectionId ? { ...connection, enabled: true } : connection) };
}

function modelEndpoint(baseUrl) {
  const normalized = normalizeModelBaseUrl(baseUrl);
  return /\/chat\/completions$/i.test(normalized) ? normalized : `${normalized}/chat/completions`;
}

async function callConfiguredModel(data, connectionId, messages, options = {}) {
  const settings = modelSettings(data);
  const id = connectionId || settings.activeConnectionId;
  const connection = settings.connections.find(item => item.id === id && item.enabled !== false);
  if (!connection) throw new Error('未配置启用中的大模型连接');
  if (!connection.model) throw new Error('请先从上游选择或手动填写模型名称');
  const secrets = loadSecrets();
  const apiKey = secrets.apiKeys?.[connection.id];
  if (!apiKey) throw new Error('该模型连接尚未保存 API Key');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch(modelEndpoint(connection.baseUrl), { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ model: connection.model, messages, temperature: options.temperature ?? 0.2, max_tokens: options.maxTokens ?? 800, response_format: options.json ? { type: 'json_object' } : undefined }) });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error?.message || `模型请求失败（${response.status}）`);
    const content = payload.choices?.[0]?.message?.content;
    if (!content) throw new Error('模型没有返回可用内容');
    return { connection: publicModelConnection(connection, secrets), content: typeof content === 'string' ? content : JSON.stringify(content) };
  } finally { clearTimeout(timer); }
}

async function fetchConfiguredModelList(data, connectionId) {
  const settings = modelSettings(data);
  const id = connectionId || settings.activeConnectionId;
  const connection = settings.connections.find(item => item.id === id && item.enabled !== false);
  if (!connection) throw new Error('未配置启用中的大模型连接');
  const secrets = loadSecrets();
  const apiKey = secrets.apiKeys?.[connection.id];
  if (!apiKey) throw new Error('该模型连接尚未保存 API Key');
  const endpoint = modelEndpoint(connection.baseUrl).replace(/\/chat\/completions$/i, '/models');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(endpoint, { headers: { Authorization: `Bearer ${apiKey}` }, signal: controller.signal });
    const raw = await response.text();
    let payload = {};
    try { payload = JSON.parse(raw); } catch {}
    if (!response.ok) throw new Error(payload.error?.message || raw.slice(0, 300) || `上游模型列表请求失败（${response.status}）`);
    const models = (Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : []).map(item => typeof item === 'string' ? item : item.id || item.name).filter(Boolean).map(String).slice(0, 500);
    if (!models.length) throw new Error('上游未返回模型列表；可直接手动填写模型名称');
    return { connection: publicModelConnection(connection, secrets), models: [...new Set(models)].sort((left, right) => left.localeCompare(right)) };
  } finally { clearTimeout(timer); }
}

function normalizeTags(tags) {
  if (Array.isArray(tags)) return tags.map(String).map(tag => tag.trim()).filter(Boolean);
  return String(tags || '').split(',').map(tag => tag.trim()).filter(Boolean);
}

function projectSettings(project) {
  return {
    brainEnabled: project.brainEnabled !== false,
    continuousArchive: Boolean(project.continuousArchive),
    modelPreference: project.modelPreference || '默认',
    ...(project.settings || {})
  };
}

function tokenize(value) {
  return [...new Set((String(value || '').toLowerCase().match(/[a-z0-9][a-z0-9_-]{1,}|[\u4e00-\u9fff]{2,12}/g) || []).filter(token => token.length > 1))];
}

function contentHash(value) {
  return crypto.createHash('sha1').update(String(value || ''), 'utf8').digest('hex').slice(0, 12);
}

function chunkNote(note) {
  let heading = '正文';
  const chunks = [];
  String(note.content || '').split(/\n\s*\n/).map(block => block.trim()).filter(Boolean).forEach((block, index) => {
    const title = block.match(/^#{1,4}\s+(.+)$/m)?.[1];
    if (title) heading = title.trim();
    const text = block.slice(0, 1800);
    chunks.push({ id: `${note.id}:${index}`, heading, text, bytes: byteSize(text), tokens: tokenize(`${heading} ${text}`) });
  });
  return chunks;
}

function buildVaultIndex(data) {
  const documents = data.notes.map(note => {
    const chunks = chunkNote(note);
    return { id: note.id, projectId: note.projectId || 'personal-vault', title: note.title || '无标题', kind: note.kind || '知识', category: note.category || '未分类', tags: normalizeTags(note.tags), source: sourcePath(note), bytes: byteSize(note.content), hash: contentHash(note.content), updatedAt: note.updatedAt, tokens: tokenize([note.title, note.kind, note.category, ...normalizeTags(note.tags), sourcePath(note)].join(' ')), chunks };
  });
  const inverted = Object.create(null);
  documents.forEach(document => [...new Set([...document.tokens, ...document.chunks.flatMap(chunk => chunk.tokens)])].forEach(token => {
    if (!Array.isArray(inverted[token])) inverted[token] = [];
    inverted[token].push(document.id);
  }));
  return { version: 1, generatedAt: new Date().toISOString(), fingerprint: documents.map(document => `${document.id}:${document.updatedAt}:${document.hash}`).join('|'), documents, inverted };
}

function ensureVaultIndex(data) {
  const fingerprint = data.notes.map(note => `${note.id}:${note.updatedAt}:${contentHash(note.content)}`).join('|');
  try {
    const index = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
    if (index.fingerprint === fingerprint) return index;
  } catch {}
  const index = buildVaultIndex(data);
  fs.writeFileSync(INDEX_FILE, JSON.stringify(index, null, 2), 'utf8');
  return index;
}

function buildSources(notes, projectId) {
  const sources = new Map();
  notes.filter(note => !projectId || (note.projectId || 'personal-vault') === projectId).forEach(note => {
    const match = String(note.content || '').match(/^> 来源：(.+)$/m);
    if (!match) return;
    const sourcePath = match[1].trim();
    const extension = path.extname(sourcePath).slice(1).toLowerCase() || 'text';
    const existing = sources.get(sourcePath) || { path: sourcePath, extension, noteIds: [], latestImport: note.updatedAt };
    existing.noteIds.push(note.id);
    if (String(note.updatedAt) > String(existing.latestImport)) existing.latestImport = note.updatedAt;
    sources.set(sourcePath, existing);
  });
  return [...sources.values()].map(source => ({ ...source, noteCount: source.noteIds.length }));
}

function sourcePath(note) {
  return String(note.content || '').match(/^> 来源：(.+)$/m)?.[1]?.trim() || '';
}

function byteSize(value) {
  return Buffer.byteLength(String(value || ''), 'utf8');
}

function buildIndex(notes) {
  return notes.map(note => ({
    id: note.id,
    title: note.title || '无标题',
    kind: note.kind || '知识',
    category: note.category || '未分类',
    tags: normalizeTags(note.tags),
    source: sourcePath(note),
    bytes: byteSize(note.content),
    updatedAt: note.updatedAt
  }));
}

function scoreIndexEntry(entry, terms) {
  const title = entry.title.toLowerCase();
  const tags = entry.tags.join(' ').toLowerCase();
  const metadata = [entry.kind, entry.category, entry.source].join(' ').toLowerCase();
  return terms.reduce((score, term) => score + (title.includes(term) ? 6 : 0) + (tags.includes(term) ? 4 : 0) + (metadata.includes(term) ? 2 : 0), 0);
}

function extractRelevantSegments(content, terms) {
  const segments = String(content || '').split(/\n\s*\n/).map(segment => segment.trim()).filter(Boolean);
  const matched = segments.filter(segment => terms.some(term => segment.toLowerCase().includes(term)));
  return (matched.length ? matched : segments.slice(0, 1)).slice(0, 3).map(segment => segment.slice(0, 1800));
}

function retrieveEvidence(notes, query, projectId, limit = 3) {
  const scoped = projectId ? notes.filter(note => (note.projectId || 'personal-vault') === projectId) : notes;
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const index = buildIndex(scoped);
  const ranked = index.map(entry => ({ ...entry, score: scoreIndexEntry(entry, terms) })).filter(entry => entry.score > 0)
    .sort((left, right) => right.score - left.score || String(right.updatedAt).localeCompare(String(left.updatedAt)))
    .slice(0, Math.min(Math.max(Number(limit) || 3, 1), 6));
  const byId = new Map(scoped.map(note => [note.id, note]));
  const excerpts = ranked.map(entry => {
    const segments = extractRelevantSegments(byId.get(entry.id)?.content, terms);
    return { id: entry.id, title: entry.title, kind: entry.kind, score: entry.score, segments, bytesRead: byteSize(segments.join('\n\n')) };
  });
  const totalBytes = scoped.reduce((sum, note) => sum + byteSize(note.content), 0);
  const bytesRead = excerpts.reduce((sum, excerpt) => sum + excerpt.bytesRead, 0);
  return {
    query: query || '', index,
    candidates: ranked.map(({ id, title, kind, category, tags, source, bytes, score }) => ({ id, title, kind, category, tags, source, bytes, score })),
    excerpts,
    proof: { indexedFiles: index.length, candidateFiles: ranked.length, totalBytes, bytesRead, bytesAvoided: Math.max(totalBytes - bytesRead, 0), reductionPercent: totalBytes ? Math.round((1 - bytesRead / totalBytes) * 100) : 0 }
  };
}

function retrieveIndexedEvidence(data, query, projectId, limit = 3) {
  const index = ensureVaultIndex(data);
  const terms = tokenize(query);
  const documents = index.documents.filter(document => !projectId || document.projectId === projectId);
  const allowed = new Set(documents.map(document => document.id));
  const scores = new Map();
  terms.forEach(term => (index.inverted[term] || []).forEach(id => {
    if (allowed.has(id)) scores.set(id, (scores.get(id) || 0) + 1);
  }));
  documents.forEach(document => {
    const metadata = [document.title, document.kind, document.category, document.source, ...document.tags].join(' ').toLowerCase();
    const score = terms.reduce((sum, term) => sum + (document.title.toLowerCase().includes(term) ? 5 : 0) + (metadata.includes(term) ? 2 : 0), 0);
    if (score) scores.set(document.id, (scores.get(document.id) || 0) + score);
  });
  const candidateDocuments = documents.filter(document => scores.has(document.id)).map(document => ({ ...document, score: scores.get(document.id) }))
    .sort((left, right) => right.score - left.score || String(right.updatedAt).localeCompare(String(left.updatedAt)))
    .slice(0, Math.min(Math.max(Number(limit) || 3, 1), 6));
  const excerpts = candidateDocuments.map(document => {
    const matched = document.chunks.filter(chunk => terms.some(term => chunk.tokens.includes(term) || chunk.text.toLowerCase().includes(term)));
    const chunks = (matched.length ? matched : document.chunks.slice(0, 1)).slice(0, 3);
    return { id: document.id, title: document.title, kind: document.kind, source: document.source, score: document.score, chunks: chunks.map(chunk => ({ heading: chunk.heading, text: chunk.text, bytes: chunk.bytes })), bytesRead: chunks.reduce((sum, chunk) => sum + chunk.bytes, 0) };
  });
  const totalBytes = documents.reduce((sum, document) => sum + document.bytes, 0);
  const bytesRead = excerpts.reduce((sum, excerpt) => sum + excerpt.bytesRead, 0);
  const proof = { indexedFiles: documents.length, candidateFiles: candidateDocuments.length, extractedChunks: excerpts.reduce((sum, excerpt) => sum + excerpt.chunks.length, 0), baselineBytes: totalBytes, optimizedBytes: bytesRead, bytesAvoided: Math.max(totalBytes - bytesRead, 0), reductionPercent: totalBytes ? Math.round((1 - bytesRead / totalBytes) * 100) : 0 };
  return { query: query || '', index: { generatedAt: index.generatedAt, documents: documents.map(({ id, title, kind, category, tags, source, bytes, hash }) => ({ id, title, kind, category, tags, source, bytes, hash })) }, candidates: candidateDocuments.map(({ id, title, kind, category, tags, source, bytes, score }) => ({ id, title, kind, category, tags, source, bytes, score })), excerpts, proof, trace: ['索引', '候选', '段落萃取'] };
}

function workspaceProjectPath(folderName) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,100}$/.test(String(folderName || ''))) return null;
  const candidate = path.resolve(PROJECTS_ROOT, folderName);
  if (path.dirname(candidate) !== PROJECTS_ROOT || candidate === path.resolve(__dirname)) return null;
  return candidate;
}

function ensureSessionInbox() {
  SYNC_SOURCES.forEach(source => fs.mkdirSync(path.join(SESSION_INBOX_DIR, source), { recursive: true }));
}

function loadSyncState() {
  try { return JSON.parse(fs.readFileSync(SYNC_STATE_FILE, 'utf8')); } catch { return { files: {}, lastRunAt: '', lastResult: null }; }
}

function saveSyncState(state) {
  fs.writeFileSync(SYNC_STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

function listSessionFiles(directory = SESSION_INBOX_DIR, output = []) {
  if (output.length >= 500) return output;
  let entries = [];
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return output; }
  entries.forEach(entry => {
    if (output.length >= 500 || entry.isSymbolicLink() || entry.name.startsWith('.')) return;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return listSessionFiles(fullPath, output);
    if (!entry.isFile() || !['.jsonl', '.json', '.md', '.txt'].includes(path.extname(entry.name).toLowerCase())) return;
    try { if (fs.statSync(fullPath).size <= 500000) output.push(fullPath); } catch {}
  });
  return output;
}

function sessionSourceAndProject(relativePath) {
  const parts = relativePath.replace(/\\/g, '/').split('/');
  const source = SYNC_SOURCES.has(parts[0]) ? parts[0] : 'manual';
  return { source, projectHint: parts.length > 2 ? parts[1] : '' };
}

function matchingProjectId(data, projectHint) {
  const normalized = String(projectHint || '').toLowerCase();
  if (!normalized) return 'personal-vault';
  return data.projects.find(project => [project.id, project.name, path.basename(project.sourceRoot || '')].some(value => String(value || '').toLowerCase() === normalized))?.id || 'personal-vault';
}

function sessionTitle(relativePath, content) {
  const base = path.basename(relativePath, path.extname(relativePath));
  if (path.extname(relativePath).toLowerCase() === '.jsonl') {
    try {
      const first = JSON.parse(String(content).split(/\r?\n/).find(Boolean) || '{}');
      return String(first.title || first.session_title || first.sessionId || first.session_id || base).slice(0, 160);
    } catch {}
  }
  return base.slice(0, 160);
}

async function refineSessionSummary(data, source, title, content) {
  const settings = modelSettings(data);
  if (!data.syncSettings?.aiRefinement || !settings.activeConnectionId) return '';
  try {
    const result = await callConfiguredModel(data, settings.activeConnectionId, [
      { role: 'system', content: '你是谨慎的长期记忆归档助手。只根据提供的会话内容提炼项目背景、已确认决策、可复用 SOP、待办和未解决问题；不要编造。使用简短 Markdown。' },
      { role: 'user', content: `来源：${source}\n标题：${title}\n\n会话内容：\n${content.slice(0, 18000)}` }
    ], { maxTokens: 700, temperature: 0.1 });
    return result.content.slice(0, 9000);
  } catch { return ''; }
}

async function runSessionSync(data, options = {}) {
  ensureSessionInbox();
  const state = loadSyncState();
  const files = listSessionFiles();
  const created = [];
  const skipped = [];
  for (const filePath of files) {
    const relativePath = path.relative(SESSION_INBOX_DIR, filePath).replace(/\\/g, '/');
    let content = '';
    try { content = fs.readFileSync(filePath, 'utf8').replace(/\0/g, '').slice(0, 120000); } catch { continue; }
    const hash = contentHash(content);
    if (!options.force && state.files[relativePath]?.hash === hash) { skipped.push(relativePath); continue; }
    const { source, projectHint } = sessionSourceAndProject(relativePath);
    const projectId = matchingProjectId(data, projectHint);
    const title = sessionTitle(relativePath, content);
    const summary = await refineSessionSummary(data, source, title, content);
    const now = new Date().toISOString();
    const note = { id: `session-${Date.now()}-${created.length}`, title: `会话 · ${source} · ${title}`, kind: '研究', category: '会话归档', projectId, tags: ['会话同步', '自动归档', `来源:${source}`], content: `# 会话：${title}\n\n> 来源：session-inbox/${relativePath}\n\n> 同步时间：${now}\n\n${summary ? `## AI 提炼\n${summary}\n\n` : ''}## 原始会话\n${content}`, createdAt: now, updatedAt: now };
    data.notes.unshift(note);
    if (!data.categories.includes(note.category)) data.categories.push(note.category);
    created.push({ id: note.id, title: note.title, source, projectId });
    state.files[relativePath] = { hash, importedAt: now, noteId: note.id };
  }
  state.lastRunAt = new Date().toISOString();
  state.lastResult = { created: created.length, skipped: skipped.length, files: files.length };
  if (created.length) saveData(data);
  saveSyncState(state);
  return { inbox: SESSION_INBOX_DIR, created, skipped: skipped.length, scanned: files.length, lastRunAt: state.lastRunAt };
}

function walkWorkspaceProject(rootPath) {
  const files = [];
  const visit = directory => {
    if (files.length >= ARCHIVE_MAX_SCANNED_FILES) return;
    let entries = [];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    entries.forEach(entry => {
      if (files.length >= ARCHIVE_MAX_SCANNED_FILES || entry.isSymbolicLink()) return;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!ARCHIVE_IGNORED_DIRECTORIES.has(entry.name.toLowerCase())) visit(fullPath);
        return;
      }
      if (!entry.isFile()) return;
      const extension = path.extname(entry.name).toLowerCase();
      if (!ARCHIVE_ALLOWED_EXTENSIONS.has(extension) || /(^|\.)env($|\.)|\.(pem|key|p12|pfx)$/i.test(entry.name)) return;
      try {
        const stat = fs.statSync(fullPath);
        if (stat.size <= ARCHIVE_MAX_FILE_BYTES) files.push({ fullPath, relativePath: path.relative(rootPath, fullPath).replace(/\\/g, '/'), extension, bytes: stat.size, modifiedAt: stat.mtime.toISOString() });
      } catch {}
    });
  };
  visit(rootPath);
  return files;
}

function readWorkspaceText(file) {
  try { return fs.readFileSync(file.fullPath, 'utf8').replace(/\0/g, '').slice(0, 30000); } catch { return ''; }
}

function workspaceFilePriority(file) {
  const name = path.basename(file.relativePath).toLowerCase();
  if (/^readme/.test(name)) return 0;
  if (['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'cargo.toml'].includes(name)) return 1;
  if (/^(docs?|architecture|design|decision|plan|roadmap|todo)/.test(file.relativePath.toLowerCase())) return 2;
  if (/^(src\/)?(main|index|app|server)\./.test(file.relativePath.toLowerCase())) return 3;
  return 5;
}

function projectScan(folderName) {
  const rootPath = workspaceProjectPath(folderName);
  if (!rootPath || !fs.existsSync(rootPath) || !fs.statSync(rootPath).isDirectory()) return null;
  const files = walkWorkspaceProject(rootPath);
  const byName = new Map(files.map(file => [file.relativePath.toLowerCase(), file]));
  const readme = files.find(file => /^readme(\.[^.]+)?$/i.test(path.basename(file.relativePath)));
  const packageFile = byName.get('package.json');
  const requirementsFile = files.find(file => /(^|\/)(requirements\.txt|pyproject\.toml|go\.mod|cargo\.toml)$/i.test(file.relativePath));
  let packageInfo = null;
  if (packageFile) {
    try {
      const manifest = JSON.parse(readWorkspaceText(packageFile));
      packageInfo = { name: manifest.name || folderName, description: manifest.description || '', scripts: Object.keys(manifest.scripts || {}).slice(0, 8), dependencies: Object.keys({ ...(manifest.dependencies || {}), ...(manifest.devDependencies || {}) }).slice(0, 18) };
    } catch {}
  }
  const extensionMap = files.reduce((map, file) => map.set(file.extension || 'text', (map.get(file.extension || 'text') || 0) + 1), new Map());
  const extensions = [...extensionMap.entries()].sort((left, right) => right[1] - left[1]).slice(0, 8).map(([extension, count]) => ({ extension, count }));
  const candidates = files.slice().sort((left, right) => workspaceFilePriority(left) - workspaceFilePriority(right) || left.relativePath.localeCompare(right.relativePath)).slice(0, ARCHIVE_MAX_NOTES);
  return { folderName, rootPath, scannedAt: new Date().toISOString(), fileCount: files.length, extensions, readme: readme ? readme.relativePath : '', packageInfo, runtimeHint: requirementsFile ? requirementsFile.relativePath : '', candidates: candidates.map(({ relativePath, extension, bytes, modifiedAt }) => ({ relativePath, extension, bytes, modifiedAt })) };
}

function listWorkspaceProjects() {
  let folders = [];
  try { folders = fs.readdirSync(PROJECTS_ROOT, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => entry.name); } catch {}
  return folders.map(projectScan).filter(Boolean);
}

function archiveWorkspaceProject(data, folderName) {
  const scan = projectScan(folderName);
  if (!scan) throw new Error('Project folder is unavailable');
  const existing = data.projects.find(project => project.sourceRoot === scan.rootPath);
  const projectId = existing?.id || `workspace-${contentHash(scan.rootPath)}`;
  const now = new Date().toISOString();
  const descriptionParts = [scan.packageInfo?.description, `本地项目：${scan.folderName}，已扫描 ${scan.fileCount} 个安全文本文件。`, scan.packageInfo?.scripts?.length ? `可用脚本：${scan.packageInfo.scripts.join(', ')}` : '', scan.runtimeHint ? `运行线索：${scan.runtimeHint}` : ''].filter(Boolean);
  const project = { ...(existing || {}), id: projectId, name: scan.packageInfo?.name || scan.folderName, description: descriptionParts.join('\n'), color: existing?.color || '#69d8e2', sourceRoot: scan.rootPath, brainEnabled: true, continuousArchive: true, modelPreference: existing?.modelPreference || '默认', createdAt: existing?.createdAt || now, lastScannedAt: now, scan: { fileCount: scan.fileCount, extensions: scan.extensions, readme: scan.readme, packageInfo: scan.packageInfo, runtimeHint: scan.runtimeHint } };
  if (existing) data.projects[data.projects.indexOf(existing)] = project; else data.projects.push(project);
  data.notes = data.notes.filter(note => !(note.projectId === projectId && normalizeTags(note.tags).includes('自动归档')));
  const summary = [
    `# 项目档案：${project.name}`,
    '',
    `> 来源：${scan.rootPath}`,
    '',
    '## 识别结果',
    `- 扫描范围：${scan.fileCount} 个安全文本文件`,
    `- 主要文件类型：${scan.extensions.map(item => `${item.extension} (${item.count})`).join('、') || '无'}`,
    scan.readme ? `- 说明文档：${scan.readme}` : '- 未发现 README',
    scan.runtimeHint ? `- 运行/依赖线索：${scan.runtimeHint}` : '',
    scan.packageInfo?.scripts?.length ? `- 可用脚本：${scan.packageInfo.scripts.join('、')}` : '',
    scan.packageInfo?.dependencies?.length ? `- 依赖摘要：${scan.packageInfo.dependencies.join('、')}` : '',
    '',
    '## 归档原则',
    '- 此档案由本地扫描生成；每条来源笔记可追溯到项目文件。',
    '- 重新归档只刷新带“自动归档”标签的记录，不删除人工笔记。'
  ].filter(Boolean).join('\n');
  const archiveNotes = [{ id: `archive-${Date.now()}-0`, title: `项目档案 · ${project.name}`, kind: '项目背景', category: '项目档案', projectId, tags: ['自动归档', '项目扫描', `项目:${scan.folderName}`], content: summary, createdAt: now, updatedAt: now }];
  scan.candidates.forEach((candidate, index) => {
    const file = { ...candidate, fullPath: path.join(scan.rootPath, candidate.relativePath) };
    const text = readWorkspaceText(file);
    if (!text.trim()) return;
    const kind = /^readme/i.test(path.basename(candidate.relativePath)) ? '项目背景' : /(^|\/)(docs?|decision|architecture|design|plan|roadmap)/i.test(candidate.relativePath) ? '研究' : '知识';
    archiveNotes.push({ id: `archive-${Date.now()}-${index + 1}`, title: `${scan.folderName} · ${candidate.relativePath}`, kind, category: kind === '项目背景' ? '项目档案' : '项目来源', projectId, tags: ['自动归档', `项目:${scan.folderName}`, `类型:${candidate.extension.slice(1) || 'text'}`], content: `# ${candidate.relativePath}\n\n> 来源：${path.join(scan.rootPath, candidate.relativePath)}\n\n关联档案：[[项目档案 · ${project.name}]]\n\n## 来源摘录\n${text}`, createdAt: now, updatedAt: now });
  });
  data.notes.unshift(...archiveNotes);
  archiveNotes.forEach(note => { if (!data.categories.includes(note.category)) data.categories.push(note.category); });
  return { project, scan, imported: archiveNotes.length };
}

function noteLinks(note) {
  const matches = String(note.content || '').matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g);
  return [...new Set([...matches].map(match => match[1].trim()).filter(Boolean))];
}

function noteKeywords(note) {
  const ignored = new Set(['这个', '那个', '以及', '可以', '需要', '项目', '笔记', '知识', '使用', '关于', 'the', 'and', 'with', 'from', 'that', 'this']);
  return new Set([note.title, ...(normalizeTags(note.tags)), ...(String(note.content || '').toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}|[\u4e00-\u9fff]{2,8}/g) || [])]
    .map(value => String(value).trim().toLowerCase())
    .filter(value => value.length > 1 && !ignored.has(value)));
}

function relatedScore(left, right) {
  const leftTags = new Set(normalizeTags(left.tags).map(tag => tag.toLowerCase()));
  const rightTags = normalizeTags(right.tags).map(tag => tag.toLowerCase());
  const sharedTags = rightTags.filter(tag => leftTags.has(tag));
  const leftWords = noteKeywords(left);
  const sharedWords = [...noteKeywords(right)].filter(word => leftWords.has(word) && word.length > 2);
  return sharedTags.length * 4 + Math.min(sharedWords.length, 3);
}

function buildGraph(notes) {
  const titles = new Map(notes.map(note => [note.title.trim().toLowerCase(), note]));
  const links = [];
  const knownPairs = new Set();
  notes.forEach(note => {
    noteLinks(note).forEach(title => {
      const target = titles.get(title.toLowerCase());
      if (target && target.id !== note.id) {
        const key = `${note.id}:${target.id}`;
        knownPairs.add(key);
        links.push({ source: note.id, target: target.id, type: 'explicit', score: 10 });
      }
    });
  });
  notes.forEach((note, index) => notes.slice(index + 1).forEach(target => {
    if ((note.projectId || 'personal-vault') !== (target.projectId || 'personal-vault')) return;
    if (knownPairs.has(`${note.id}:${target.id}`) || knownPairs.has(`${target.id}:${note.id}`)) return;
    const score = relatedScore(note, target);
    if (score >= 4) links.push({ source: note.id, target: target.id, type: 'suggested', score });
  }));
  return {
    nodes: notes.map(note => ({
      id: note.id,
      title: note.title || '无标题',
      category: note.category || '未分类',
      kind: note.kind || '知识',
      projectId: note.projectId || 'personal-vault',
      tags: normalizeTags(note.tags),
      linkCount: links.filter(link => link.source === note.id || link.target === note.id).length,
      updatedAt: note.updatedAt
    })),
    links
  };
}

function getMemoryContext(notes, query, limit, projectId) {
  const search = String(query || '').trim().toLowerCase();
  const scopedNotes = projectId ? notes.filter(note => (note.projectId || 'personal-vault') === projectId) : notes;
  const terms = search.split(/\s+/).filter(Boolean);
  const scored = scopedNotes.map(note => {
    const haystack = [note.title, note.kind, note.category, ...(normalizeTags(note.tags)), note.content].join(' ').toLowerCase();
    const title = String(note.title || '').toLowerCase();
    const tagText = normalizeTags(note.tags).join(' ').toLowerCase();
    const score = search ? terms.reduce((total, term) => total + (title.includes(term) ? 5 : 0) + (tagText.includes(term) ? 3 : 0) + (haystack.includes(term) ? 1 : 0), 0) : 1;
    const matches = terms.filter(term => haystack.includes(term));
    return { note, score, matches };
  }).filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score || String(right.note.updatedAt).localeCompare(String(left.note.updatedAt)))
    .slice(0, Math.min(Math.max(Number(limit) || 6, 1), 12));

  return scored.map(({ note, score, matches }) => ({
    id: note.id,
    title: note.title,
    kind: note.kind || '知识',
    category: note.category,
    projectId: note.projectId || 'personal-vault',
    tags: normalizeTags(note.tags),
    content: note.content,
    links: noteLinks(note),
    updatedAt: note.updatedAt,
    relevance: score,
    matchedTerms: matches
  }));
}

function archiveSuggestions(notes, graph) {
  const connections = new Map(graph.nodes.map(node => [node.id, node.linkCount]));
  return notes.flatMap(note => {
    const issues = [];
    if (!normalizeTags(note.tags).length) issues.push('缺少标签，未来检索不够精确');
    if (!note.category || note.category === '未分类' || note.category === 'General') issues.push('尚未归入知识分类');
    if (!connections.get(note.id)) issues.push('没有关联笔记；可添加 [[笔记标题]] 或复用标签');
    if (!String(note.content || '').trim()) issues.push('没有记录可供 AI 使用的内容');
    return issues.length ? [{ id: note.id, title: note.title, issues }] : [];
  });
}

function memoryMarkdown(notes, query, project) {
  const header = [
    '# AI Vault Context Pack',
    project ? `项目：${project.name}` : '项目：全部项目',
    query ? `任务：${query}` : '任务：未指定（请先阅读并按需使用以下记忆）',
    '',
    '使用规则：将以下内容作为用户的本地长期记忆。它可能包含过期信息；若与当前任务冲突，先提出澄清问题。不要编造未记录的结论。'
  ].join('\n');
  const body = notes.map((note, index) => [
    `## [${index + 1}] ${note.title}`,
    `分类：${note.category || '未分类'} | 标签：${note.tags.join(', ') || '无'} | 更新：${note.updatedAt}`,
    note.content
  ].join('\n')).join('\n\n');
  return `${header}\n\n${body || '（没有匹配的记忆）'}`;
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); } catch { reject(new Error('Invalid JSON')); }
    });
  });
}

function serveStatic(req, res, pathname) {
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, requested);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== path.join(PUBLIC_DIR, 'index.html')) {
    res.statusCode = 403;
    return res.end('Forbidden');
  }
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
  fs.readFile(filePath, (error, content) => {
    if (error) {
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (fallbackError, fallback) => {
        if (fallbackError) { res.statusCode = 404; return res.end('Not Found'); }
        res.setHeader('Content-Type', mime['.html']);
        res.end(fallback);
      });
      return;
    }
    res.setHeader('Content-Type', mime[path.extname(filePath)] || 'application/octet-stream');
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname, query } = url.parse(req.url, true);
  const method = req.method.toUpperCase();
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (method === 'OPTIONS') { res.statusCode = 204; return res.end(); }

  const data = loadData();
  if (pathname === '/api/notes' && method === 'GET') {
    const search = String(query.search || '').toLowerCase();
    const category = String(query.category || '');
    const notes = data.notes.filter(note => !category || note.category === category)
      .filter(note => !search || [note.title, note.content, note.category, ...normalizeTags(note.tags)].join(' ').toLowerCase().includes(search));
    return sendJson(res, 200, { notes, categories: data.categories, projects: data.projects, graph: buildGraph(data.notes) });
  }
  if (pathname === '/api/graph' && method === 'GET') return sendJson(res, 200, buildGraph(query.project ? data.notes.filter(note => (note.projectId || 'personal-vault') === query.project) : data.notes));
  if (pathname === '/api/templates' && method === 'GET') return sendJson(res, 200, { templates: KNOWLEDGE_TEMPLATES });
  if (pathname === '/api/memory' && method === 'GET') {
    const project = data.projects.find(item => item.id === query.project);
    const notes = getMemoryContext(data.notes, query.q, query.limit, query.project);
    return sendJson(res, 200, { query: query.q || '', project, notes, markdown: memoryMarkdown(notes, query.q, project) });
  }
  if (pathname === '/api/index' && method === 'GET') return sendJson(res, 200, ensureVaultIndex(data));
  if (pathname === '/api/index/rebuild' && method === 'POST') {
    const index = buildVaultIndex(data);
    fs.writeFileSync(INDEX_FILE, JSON.stringify(index, null, 2), 'utf8');
    return sendJson(res, 200, { success: true, index });
  }
  if (pathname === '/api/retrieve' && method === 'GET') return sendJson(res, 200, retrieveIndexedEvidence(data, query.q, query.project, query.limit));
  if (pathname === '/api/proofs' && method === 'GET') return sendJson(res, 200, { runs: (data.proofRuns || []).filter(run => !query.project || run.projectId === query.project).slice(0, 30) });
  if (pathname === '/api/benchmark' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const retrieval = retrieveIndexedEvidence(data, body.q, body.projectId, body.limit || 3);
      const run = { id: `proof-${Date.now()}`, projectId: body.projectId || 'personal-vault', query: body.q || '', createdAt: new Date().toISOString(), proof: retrieval.proof, candidates: retrieval.candidates.map(candidate => ({ id: candidate.id, title: candidate.title, score: candidate.score })) };
      data.proofRuns = [run, ...(data.proofRuns || [])].slice(0, 50);
      saveData(data);
      return sendJson(res, 201, { run, retrieval });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  if (pathname === '/api/ask' && method === 'GET') {
    const project = data.projects.find(item => item.id === query.project);
    const retrieval = retrieveIndexedEvidence(data, query.q, query.project, query.limit || 3);
    const answer = retrieval.candidates.length
      ? `先查索引后锁定 ${retrieval.candidates.length} 份候选资料，并仅萃取相关段落。请优先查看引用笔记；当前结果不会补充未记录的事实。`
      : '我在当前 Vault 中没有找到支持这个问题的资料，因此不能可靠回答。请补充笔记、换一个查询词，或选择其他项目。';
    return sendJson(res, 200, { query: query.q || '', project, found: retrieval.candidates.length > 0, answer, citations: retrieval.candidates.map(note => ({ id: note.id, title: note.title, relevance: note.score })), retrieval });
  }
  if (pathname === '/api/inbox' && method === 'GET') {
    const notes = query.project ? data.notes.filter(note => (note.projectId || 'personal-vault') === query.project) : data.notes;
    return sendJson(res, 200, { suggestions: archiveSuggestions(notes, buildGraph(notes)) });
  }
  if (pathname === '/api/model-config' && method === 'GET') {
    const secrets = loadSecrets();
    const settings = modelSettings(data);
    return sendJson(res, 200, { activeConnectionId: settings.activeConnectionId, connections: settings.connections.map(connection => publicModelConnection(connection, secrets)) });
  }
  if (pathname === '/api/model-config' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const incoming = Array.isArray(body.connections) ? body.connections.slice(0, 8) : [];
      const secrets = loadSecrets();
      const previous = new Map(modelSettings(data).connections.map(connection => [connection.id, connection]));
      const connections = incoming.map((item, index) => {
        const id = String(item.id || `model-${Date.now()}-${index}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60) || `model-${Date.now()}-${index}`;
        const connection = { id, name: String(item.name || '自定义模型').slice(0, 80), baseUrl: normalizeModelBaseUrl(item.baseUrl), model: String(item.model || '').trim().slice(0, 160), enabled: item.enabled !== false, updatedAt: new Date().toISOString() };
        if (typeof item.apiKey === 'string' && item.apiKey.trim()) secrets.apiKeys[id] = item.apiKey.trim();
        else if (previous.has(id) && secrets.apiKeys[id]) secrets.apiKeys[id] = secrets.apiKeys[id];
        return connection;
      });
      const ids = new Set(connections.map(connection => connection.id));
      Object.keys(secrets.apiKeys || {}).forEach(id => { if (!ids.has(id)) delete secrets.apiKeys[id]; });
      const activeConnectionId = ids.has(body.activeConnectionId) ? body.activeConnectionId : (connections.find(connection => connection.enabled)?.id || '');
      connections.forEach(connection => { if (connection.id === activeConnectionId) connection.enabled = true; });
      data.modelSettings = { activeConnectionId, connections };
      saveData(data); saveSecrets(secrets);
      return sendJson(res, 200, { activeConnectionId, connections: connections.map(connection => publicModelConnection(connection, secrets)) });
    } catch (error) { return sendJson(res, 400, { error: error.message || '模型设置保存失败' }); }
  }
  if (pathname === '/api/model-config/test' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const result = await callConfiguredModel(data, body.connectionId, [{ role: 'user', content: 'Reply with exactly: AI Vault connection OK' }], { maxTokens: 24, temperature: 0 });
      return sendJson(res, 200, { success: true, connection: result.connection, reply: result.content.slice(0, 240) });
    } catch (error) { return sendJson(res, 400, { error: error.message || '连接测试失败' }); }
  }
  if (pathname === '/api/model-config/models' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      return sendJson(res, 200, await fetchConfiguredModelList(data, body.connectionId));
    } catch (error) { return sendJson(res, 400, { error: error.message || '获取上游模型失败' }); }
  }
  if (pathname === '/api/model/analyze-import' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const documents = Array.isArray(body.documents) ? body.documents.slice(0, 12).map(item => ({ path: String(item.path || '').slice(0, 240), content: String(item.content || '').slice(0, 6000) })) : [];
      if (!documents.length) return sendJson(res, 400, { error: '没有可分析的资料' });
      const source = documents.map(document => `FILE: ${document.path}\n${document.content}`).join('\n\n---\n\n').slice(0, 50000);
      const prompt = `请为 AI Vault 归档资料生成严格 JSON，不得编造未出现的事实。格式：{"projectSummary":"","documents":[{"path":"","summary":"","kind":"项目背景|研究|知识","tags":[""]}],"suggestedLinks":[{"from":"","to":"","reason":""}]}. 只总结下列文件：\n\n${source}`;
      const result = await callConfiguredModel(data, body.connectionId, [{ role: 'system', content: '你是谨慎的本地知识归档助手。只根据提供的文件作答；无法判断时留空。' }, { role: 'user', content: prompt }], { json: true, maxTokens: 1800 });
      const cleaned = result.content.replace(/^```json\s*|```$/g, '').trim();
      let analysis;
      try { analysis = JSON.parse(cleaned); } catch { throw new Error('模型返回的不是有效 JSON，请调整该反代的 JSON 输出兼容性'); }
      return sendJson(res, 200, { success: true, connection: result.connection, analysis });
    } catch (error) { return sendJson(res, 400, { error: error.message || '资料分析失败' }); }
  }
  if (pathname === '/api/export' && method === 'GET') return sendJson(res, 200, { version: 2, exportedAt: new Date().toISOString(), ...data });
  if (pathname === '/api/sources' && method === 'GET') return sendJson(res, 200, { sources: buildSources(data.notes, query.project) });
  if (pathname === '/api/sync/status' && method === 'GET') {
    ensureSessionInbox();
    const state = loadSyncState();
    return sendJson(res, 200, { inbox: SESSION_INBOX_DIR, settings: { enabled: Boolean(data.syncSettings?.enabled), aiRefinement: data.syncSettings?.aiRefinement !== false }, state, pendingFiles: listSessionFiles().length });
  }
  if (pathname === '/api/sync/settings' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      data.syncSettings = { enabled: Boolean(body.enabled), aiRefinement: body.aiRefinement !== false };
      saveData(data);
      return sendJson(res, 200, { success: true, settings: data.syncSettings });
    } catch { return sendJson(res, 400, { error: '同步设置保存失败' }); }
  }
  if (pathname === '/api/sync/run' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      return sendJson(res, 200, await runSessionSync(data, { force: Boolean(body.force) }));
    } catch (error) { return sendJson(res, 400, { error: error.message || '会话同步失败' }); }
  }
  if (pathname === '/api/workspace-projects' && method === 'GET') {
    const archivedRoots = new Set(data.projects.map(project => project.sourceRoot).filter(Boolean));
    return sendJson(res, 200, { root: PROJECTS_ROOT, projects: listWorkspaceProjects().map(scan => ({ ...scan, archived: archivedRoots.has(scan.rootPath) })) });
  }
  if (pathname === '/api/workspace-projects/archive' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const folderNames = [...new Set(Array.isArray(body.folderNames) ? body.folderNames : [])].slice(0, 12);
      if (!folderNames.length) return sendJson(res, 400, { error: '请选择至少一个项目文件夹' });
      const results = folderNames.map(folderName => archiveWorkspaceProject(data, folderName));
      saveData(data);
      return sendJson(res, 201, { success: true, results });
    } catch (error) { return sendJson(res, 400, { error: error.message || '项目归档失败' }); }
  }
  if (pathname === '/api/import' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      if (!Array.isArray(body.notes)) return sendJson(res, 400, { error: '导入文件缺少 notes 数组' });
      const imported = { projects: Array.isArray(body.projects) && body.projects.length ? body.projects : data.projects, notes: body.notes, categories: Array.isArray(body.categories) ? body.categories : data.categories };
      saveData(imported);
      return sendJson(res, 200, { success: true, notes: imported.notes.length });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  if (pathname === '/api/projects' && method === 'GET') return sendJson(res, 200, { projects: data.projects });
  if (pathname === '/api/projects' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const importRoot = String(body.importRoot || '').slice(0, 240);
      const existing = importRoot && data.projects.find(project => project.importRoot === importRoot);
      if (existing) return sendJson(res, 200, { success: true, project: existing, reused: true });
      const project = { id: `project-${Date.now()}`, name: String(body.name || '未命名项目'), description: String(body.description || ''), color: String(body.color || '#55b8ff'), importRoot, brainEnabled: true, continuousArchive: false, modelPreference: '默认', createdAt: new Date().toISOString() };
      data.projects.push(project); saveData(data);
      return sendJson(res, 201, { success: true, project });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  if (pathname.startsWith('/api/projects/') && method === 'PUT') {
    try {
      const id = decodeURIComponent(pathname.slice('/api/projects/'.length));
      const index = data.projects.findIndex(project => project.id === id);
      if (index === -1) return sendJson(res, 404, { error: 'Project not found' });
      const body = await parseJsonBody(req);
      const current = data.projects[index];
      const project = {
        ...current,
        name: body.name === undefined ? current.name : String(body.name || current.name),
        description: body.description === undefined ? current.description : String(body.description || ''),
        brainEnabled: body.brainEnabled === undefined ? projectSettings(current).brainEnabled : Boolean(body.brainEnabled),
        continuousArchive: body.continuousArchive === undefined ? projectSettings(current).continuousArchive : Boolean(body.continuousArchive),
        modelPreference: body.modelPreference === undefined ? projectSettings(current).modelPreference : String(body.modelPreference || '默认')
      };
      data.projects[index] = project;
      saveData(data);
      return sendJson(res, 200, { success: true, project });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  if (pathname === '/api/notes/batch' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      if (!Array.isArray(body.notes) || !body.notes.length) return sendJson(res, 400, { error: '没有可导入的笔记' });
      if (body.notes.length > 150) return sendJson(res, 400, { error: '单次最多导入 150 条笔记' });
      const projectId = data.projects.some(project => project.id === body.projectId) ? body.projectId : data.projects[0].id;
      const now = new Date().toISOString();
      const imported = body.notes.map((item, index) => ({
        id: `note-${Date.now()}-${index}`,
        title: String(item.title || `导入笔记 ${index + 1}`).slice(0, 160),
        kind: String(item.kind || '知识'),
        category: String(item.category || '项目资料').slice(0, 60),
        projectId,
        tags: normalizeTags(item.tags).slice(0, 12),
        content: String(item.content || '').slice(0, 120000),
        createdAt: now,
        updatedAt: now
      }));
      data.notes.unshift(...imported);
      imported.forEach(note => { if (!data.categories.includes(note.category)) data.categories.push(note.category); });
      saveData(data);
      return sendJson(res, 201, { success: true, imported: imported.length, notes: imported });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  if (pathname === '/api/notes' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const now = new Date().toISOString();
      const projectId = data.projects.some(project => project.id === body.projectId) ? body.projectId : data.projects[0].id;
      const note = { id: `note-${Date.now()}`, title: String(body.title || '未命名笔记'), kind: String(body.kind || '知识'), category: String(body.category || '未分类'), projectId, tags: normalizeTags(body.tags), content: String(body.content || ''), createdAt: now, updatedAt: now };
      data.notes.unshift(note);
      if (!data.categories.includes(note.category)) data.categories.push(note.category);
      saveData(data);
      return sendJson(res, 201, { success: true, note });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  if (pathname.startsWith('/api/notes/') && method === 'PUT') {
    try {
      const id = decodeURIComponent(pathname.slice('/api/notes/'.length));
      const index = data.notes.findIndex(note => note.id === id);
      if (index === -1) return sendJson(res, 404, { error: 'Note not found' });
      const body = await parseJsonBody(req);
      const current = data.notes[index];
      const projectId = body.projectId === undefined ? (current.projectId || 'personal-vault') : body.projectId;
      if (!data.projects.some(project => project.id === projectId)) return sendJson(res, 400, { error: 'Project not found' });
      const note = { ...current, title: body.title === undefined ? current.title : String(body.title || '未命名笔记'), kind: body.kind === undefined ? (current.kind || '知识') : String(body.kind || '知识'), category: body.category === undefined ? current.category : String(body.category || '未分类'), projectId, tags: body.tags === undefined ? current.tags : normalizeTags(body.tags), content: body.content === undefined ? current.content : String(body.content), updatedAt: new Date().toISOString() };
      data.notes[index] = note;
      if (!data.categories.includes(note.category)) data.categories.push(note.category);
      saveData(data);
      return sendJson(res, 200, { success: true, note });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  if (pathname.startsWith('/api/notes/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/notes/'.length));
    const before = data.notes.length;
    data.notes = data.notes.filter(note => note.id !== id);
    if (data.notes.length === before) return sendJson(res, 404, { error: 'Note not found' });
    saveData(data);
    return sendJson(res, 200, { success: true });
  }
  serveStatic(req, res, pathname);
});

async function maybeRunDailySync() {
  const data = loadData();
  if (!data.syncSettings?.enabled) return;
  const state = loadSyncState();
  if (state.lastRunAt && Date.now() - new Date(state.lastRunAt).getTime() < 24 * 60 * 60 * 1000) return;
  try { await runSessionSync(data); } catch (error) { console.error('[AI Vault] daily session sync failed:', error.message); }
}

ensureSessionInbox();
server.listen(PORT, () => {
  console.log(`[AI Vault] running at http://localhost:${PORT}`);
  maybeRunDailySync();
});
setInterval(maybeRunDailySync, 30 * 60 * 1000).unref();
