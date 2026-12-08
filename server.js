const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const os = require('os');
const { spawnSync } = require('child_process');
const zlib = require('zlib');
// [P3-T1] 数据访问层迁移至 store.js（SQLite），server.js 只改 import 不改业务逻辑
const store = require('./store');
const modelPool = require('./model-pool');
const progressMap = require('./progress-map');
// [P2-T1] 向量检索基础设施（本地离线推理 + 可选 hnswlib）
const embedder = require('./embedder');
const vectorStore = require('./vector-store');
const vectorHealth = require('./vector-health');
// [P1-T2] Cross-encoder 精排层
const reranker = require('./reranker');
const onboarding = require('./onboarding');
const lowValueScan = require('./low-value-scan');
const freshnessScan = require('./freshness-scan');
const titleClusterCollapse = require('./title-cluster-collapse');
const graphCache = require('./graph-cache');
const routingEngine = require('./routing-engine');
const { activeProjects, potentialDuplicateProjectPairs, resolveProject, inferProposalProject } = require('./project-resolver');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const SERVER_STARTED_AT = new Date().toISOString();
const API_CONTRACT_VERSION = 1;
const latestRetrievalByProject = {};

// ── Progress Map 配置（阶段 2）──
function progressEnvInt(name, fallback, min, max) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
const PROGRESS_MAP_ENABLED = process.env.AI_VAULT_PROGRESS_ENABLED !== 'false';
const PROGRESS_MAP_TIMEZONE = progressMap.resolveTimezone(process.env.AI_VAULT_TIMEZONE || 'Asia/Shanghai');
const PROGRESS_MAP_HOUR = progressEnvInt('AI_VAULT_PROGRESS_HOUR', 4, 0, 23);
const PROGRESS_MAP_MINUTE = progressEnvInt('AI_VAULT_PROGRESS_MINUTE', 30, 0, 59);
const PROGRESS_MAP_DAILY_LLM_CAP = progressEnvInt('AI_VAULT_PROGRESS_DAILY_LLM_CAP', 100, 1, 10000);
const PROGRESS_MAP_PROJECT_DAILY_CAP = progressEnvInt('AI_VAULT_PROGRESS_PROJECT_DAILY_CAP', 1, 1, 100);
const PROGRESS_MAP_MANUAL_PROJECT_DAILY_CAP = progressEnvInt('AI_VAULT_PROGRESS_MANUAL_PROJECT_DAILY_CAP', 3, 1, 100);
const PROGRESS_MAP_MAX_PROJECTS = progressEnvInt('AI_VAULT_PROGRESS_MAX_PROJECTS', 50, 1, 500);
const PROGRESS_MAP_INPUT_CHARS = progressEnvInt('AI_VAULT_PROGRESS_INPUT_CHARS', 24000, 2000, 200000);
const PROGRESS_MAP_SUMMARY_MAX_CHARS = progressEnvInt('AI_VAULT_PROGRESS_SUMMARY_MAX_CHARS', 600, 100, 4000);

function resolveBuildVersion() {
  try {
    return require('child_process')
      .execSync('git rev-parse --short HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 })
      .toString()
      .trim() || 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

const BUILD_VERSION = resolveBuildVersion();

// [DIAG] 启动诊断日志 - 记录 server.js 的真实启动来源
const DIAG_LOG_DIR = path.join(store.DATA_DIR, 'logs');
const DIAG_LOG_PATH = path.join(DIAG_LOG_DIR, 'server-diag.log');
try {
  if (!fs.existsSync(DIAG_LOG_DIR)) fs.mkdirSync(DIAG_LOG_DIR, { recursive: true });
  const diagData = {
    t: new Date().toISOString(),
    pid: process.pid,
    ppid: process.ppid,
    execPath: process.execPath,
    argv: process.argv,
    cwd: process.cwd(),
    port: PORT,
    stage: 'startup'
  };
  // 尝试获取 commit hash（从 git 命令获取）
  const { execSync } = require('child_process');
  try {
    const hash = execSync('git rev-parse --short HEAD', { cwd: __dirname, stdio: ['pipe', 'pipe', 'ignore'], timeout: 3000 }).toString().trim();
    diagData.commit = hash;
  } catch (_) { diagData.commit = 'unknown'; }
  // 安全写入（不记录 token/env 正文）
  const diagLine = JSON.stringify(diagData) + '\n';
  fs.appendFileSync(DIAG_LOG_PATH, diagLine, 'utf8');
} catch (_) { /* 诊断写入失败不影响服务 */ }
const SESSION_INBOX_DIR = path.join(store.DATA_DIR, 'session-inbox');
// [P3-T1] DATA_FILE/INDEX_FILE/SECRETS_FILE/ARCHIVE/MCP_EVENTS/SYNC_STATE 常量全部移入 store.js
const ARCHIVE_IDLE_THRESHOLD_MS = 10 * 60 * 1000;   // [P2-T5] 10 分钟空闲触发
const ARCHIVE_HOOK_INTERVAL_MS = 30 * 1000;          // [P2-T5] 30 秒检测一次
// [P1-T4-fix] archiveTriggerCheck 兜底触发配置：可开关；idle 阈值钳制 >= 60s；fingerprint 去重窗口
const ARCHIVE_TRIGGER_ENABLED = process.env.ARCHIVE_TRIGGER_ENABLED !== 'false';
const ARCHIVE_TRIGGER_IDLE_MS = Math.max(60000, Number.parseInt(process.env.ARCHIVE_TRIGGER_IDLE_MS || '300000', 10) || 300000);
const ARCHIVE_TRIGGER_WINDOW_MS = 30 * 60 * 1000;
const ARCHIVE_TRIGGER_SWEEP_MS = 60 * 1000;          // 60s 空闲巡检（archiveTriggerCheck 唯一自动入口）

// [Hotfix-2] 会话收尾 LLM 智能提炼 Hook (maybeTriggerArchiveProposal) 配置与防循环机制：
// 【核心区别说明 / Distinct Architecture Roles】:
// 1. ARCHIVE_TRIGGER_ENABLED (默认开启 / true):
//    控制 60 秒轮询的轻量规则兜底触发器 (archiveTriggerCheck)。基于纯静态正则关键字匹配，零外部模型调用，零 token 消耗。
// 2. ARCHIVE_MODEL_HOOK_ENABLED (默认关闭 / false):
//    控制 30 秒轮询的大模型智能提炼 Hook (maybeTriggerArchiveProposal)。基于配置的 LLM 连接提取会话决策与 SOP，
//    会消耗外部大模型 API 配额与 token。为防止配置模型后未收尾会话造成无节制死循环调用，默认严格关闭。
function isArchiveModelHookEnabled() {
  return process.env.ARCHIVE_MODEL_HOOK_ENABLED === 'true' || process.env.ARCHIVE_HOOK_ENABLED === 'true';
}

// 防循环与配额硬限制 (Hard limits for model hook):
const ARCHIVE_HOOK_PROJECT_DAILY_LIMIT = Math.max(1, Number(process.env.ARCHIVE_HOOK_PROJECT_DAILY_LIMIT) || 20);      // 每项目每日上限 20 次
const ARCHIVE_HOOK_GLOBAL_DAILY_LIMIT = Math.max(1, Number(process.env.ARCHIVE_HOOK_GLOBAL_DAILY_LIMIT) || 100);        // 全局每日上限 100 次
const ARCHIVE_HOOK_GLOBAL_DAILY_TOKEN_LIMIT = Math.max(1000, Number(process.env.ARCHIVE_HOOK_GLOBAL_DAILY_TOKEN_LIMIT) || 50000); // 全局每日 50,000 token

// 1. 事件指纹缓存 (LRU/Map): 缓存所有已评估的会话指纹（含 shouldArchive=false "不值得归档" 及失败），杜绝重复调用
const archiveHookFingerprintCache = new Map();
const MAX_ARCHIVE_HOOK_CACHE_SIZE = 1000;

function cacheArchiveHookFingerprint(fingerprint, outcome) {
  if (archiveHookFingerprintCache.size >= MAX_ARCHIVE_HOOK_CACHE_SIZE) {
    const oldestKey = archiveHookFingerprintCache.keys().next().value;
    archiveHookFingerprintCache.delete(oldestKey);
  }
  archiveHookFingerprintCache.set(fingerprint, {
    evaluatedAt: Date.now(),
    ...outcome
  });
}

// 2. 每项目单飞 (Per-project single-flight): 防止同一项目并发重入
const archiveHookInFlightProjects = new Set();

// 3. 失败退避 (Failure backoff): 阶梯递增退避 (5m -> 15m -> 30m -> 60m)
const archiveHookFailures = new Map(); // projectId -> { count, nextEligibleAt }
const ARCHIVE_HOOK_BACKOFF_DELAYS = [5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000];

function recordArchiveHookFailure(projectId) {
  const current = archiveHookFailures.get(projectId) || { count: 0, nextEligibleAt: 0 };
  const count = current.count + 1;
  const delay = ARCHIVE_HOOK_BACKOFF_DELAYS[Math.min(count - 1, ARCHIVE_HOOK_BACKOFF_DELAYS.length - 1)];
  archiveHookFailures.set(projectId, {
    count,
    nextEligibleAt: Date.now() + delay
  });
}

function clearArchiveHookFailure(projectId) {
  archiveHookFailures.delete(projectId);
}

// 4. 每日频次与 token 配额追踪器 (日界线自动重置)
let archiveHookDailyTracker = {
  date: new Date().toISOString().slice(0, 10),
  globalCalls: 0,
  globalTokens: 0,
  projectCalls: new Map()
};

function getArchiveHookDailyTracker() {
  const today = new Date().toISOString().slice(0, 10);
  if (archiveHookDailyTracker.date !== today) {
    archiveHookDailyTracker = {
      date: today,
      globalCalls: 0,
      globalTokens: 0,
      projectCalls: new Map()
    };
  }
  return archiveHookDailyTracker;
}

function resetArchiveHookState() {
  archiveHookFingerprintCache.clear();
  archiveHookInFlightProjects.clear();
  archiveHookFailures.clear();
  archiveHookDailyTracker = {
    date: new Date().toISOString().slice(0, 10),
    globalCalls: 0,
    globalTokens: 0,
    projectCalls: new Map()
  };
}

function setArchiveHookDailyUsage(patch) {
  const tracker = getArchiveHookDailyTracker();
  if (patch.projectCalls) {
    for (const [k, v] of Object.entries(patch.projectCalls)) {
      tracker.projectCalls.set(k, v);
    }
  }
  if (typeof patch.globalCalls === 'number') tracker.globalCalls = patch.globalCalls;
  if (typeof patch.globalTokens === 'number') tracker.globalTokens = patch.globalTokens;
}

function getArchiveHookStatus() {
  const tracker = getArchiveHookDailyTracker();
  return {
    enabled: isArchiveModelHookEnabled(),
    cachedFingerprints: archiveHookFingerprintCache.size,
    inFlightProjects: Array.from(archiveHookInFlightProjects),
    failures: Object.fromEntries(archiveHookFailures.entries()),
    dailyUsage: {
      date: tracker.date,
      globalCalls: tracker.globalCalls,
      globalCallsLimit: ARCHIVE_HOOK_GLOBAL_DAILY_LIMIT,
      globalTokens: tracker.globalTokens,
      globalTokensLimit: ARCHIVE_HOOK_GLOBAL_DAILY_TOKEN_LIMIT,
      projectCalls: Object.fromEntries(tracker.projectCalls.entries()),
      projectLimit: ARCHIVE_HOOK_PROJECT_DAILY_LIMIT
    }
  };
}
// 队列自检默认每天一次；最低一小时，避免错误配置造成高频全表巡检。
const ARCHIVE_QUEUE_AUDIT_INTERVAL_MS = Math.max(60 * 60 * 1000, Number.parseInt(process.env.ARCHIVE_QUEUE_AUDIT_INTERVAL_MS || String(24 * 60 * 60 * 1000), 10) || 24 * 60 * 60 * 1000);
// [P3-auto-bridge] codex 加入同步源，配合 auto-bridge 自动抓取本地会话
const SYNC_SOURCES = new Set(['hermes', 'antigravity', 'trae', 'perplexity', 'codex']);
const PROJECTS_ROOT = path.resolve(process.env.AI_VAULT_PROJECTS_ROOT || path.dirname(__dirname));
const INSTANCE_ID_FILE = process.env.AI_VAULT_INSTANCE_ID_FILE || path.join(__dirname, '.ai-vault-instance-id');
const REMOTE_HOSTS_FILE = process.env.AI_VAULT_REMOTE_HOSTS_FILE || path.join(__dirname, 'vault-remote-hosts.json');
const REMOTE_SSH_BIN = process.env.AI_VAULT_SSH_BIN || 'ssh';

function loadLocalHostId() {
  try {
    const existing = fs.readFileSync(INSTANCE_ID_FILE, 'utf8').trim();
    if (/^[0-9a-f-]{36}$/i.test(existing)) return existing;
  } catch {}
  const hostId = crypto.randomUUID();
  fs.writeFileSync(INSTANCE_ID_FILE, `${hostId}\n`, { encoding: 'utf8', mode: 0o600 });
  return hostId;
}

const LOCAL_HOST_ID = loadLocalHostId();
const LOCAL_HOST_LABEL = String(process.env.AI_VAULT_HOST_LABEL || os.hostname()).trim().slice(0, 120) || os.hostname();
const archiveFilter = require('./public/archive-filter.js');
const ARCHIVE_FILTER_CONFIG = archiveFilter.publicConfig();
const ARCHIVE_ALLOWED_EXTENSIONS = new Set(ARCHIVE_FILTER_CONFIG.allowedExtensions);
const ARCHIVE_MAX_FILE_BYTES = ARCHIVE_FILTER_CONFIG.maxFileBytes;
const ARCHIVE_MAX_SCANNED_FILES = ARCHIVE_FILTER_CONFIG.maxScannedFiles;
const ARCHIVE_MAX_NOTES = ARCHIVE_FILTER_CONFIG.maxNotes;
// Application-level transport guards for client-local JSON uploads. They are
// deliberately independent from curation: only ARCHIVE_MAX_NOTES selects notes.
// Keep the content cap below the parser cap to allow for JSON framing overhead.
const ARCHIVE_MAX_CLIENT_REQUEST_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_BODY_BYTES = (Number(process.env.AI_VAULT_MAX_BODY_BYTES) > 0) ? Number(process.env.AI_VAULT_MAX_BODY_BYTES) : 32 * 1024 * 1024;
const ARCHIVE_MAX_CLIENT_UPLOAD_BYTES = 24 * 1024 * 1024;
// [P3-T2] TLS 配置：环境变量指向证书；未配置时保持 HTTP 绑 127.0.0.1，配置后可绑 0.0.0.0
const TLS_CERT = process.env.AI_VAULT_TLS_CERT || '';
const TLS_KEY = process.env.AI_VAULT_TLS_KEY || '';
const USE_TLS = Boolean(TLS_CERT && TLS_KEY && fs.existsSync(TLS_CERT) && fs.existsSync(TLS_KEY));
// [任务C] 显式 AI_VAULT_HOST 优先（容器端口映射的技术前提是容器内绑 0.0.0.0）；未显式设置时维持原语义：TLS→0.0.0.0，HTTP→127.0.0.1
const BIND_HOST = process.env.AI_VAULT_HOST || (USE_TLS ? '0.0.0.0' : '127.0.0.1');
// [P3-T2] 限流：每 token 每 IP 60 req/min 滑动窗口
const RATE_LIMIT_PER_MIN = 60;
const rateLimitMap = new Map(); // key: ${tokenId}: → [timestamps]

// [P1-LOG] 错误日志限流工具：折叠高频同类警告/错误，避免高频刷屏
const LOG_RATE_LIMIT_MS = 60 * 1000;
const logRateLimitMap = new Map(); // key -> { lastTime, suppressed }

function rateLimitedWarn(key, message, intervalMs = LOG_RATE_LIMIT_MS) {
  const now = Date.now();
  const entry = logRateLimitMap.get(key) || { lastTime: 0, suppressed: 0 };
  if (now - entry.lastTime >= intervalMs) {
    const suppressedSuffix = entry.suppressed > 0 ? ` (已折叠过去 ${(intervalMs / 1000).toFixed(0)} 秒内 ${entry.suppressed} 条同类警告)` : "";
    console.warn(`${message}${suppressedSuffix}`);
    entry.lastTime = now;
    entry.suppressed = 0;
    logRateLimitMap.set(key, entry);
    return true;
  }
  entry.suppressed++;
  logRateLimitMap.set(key, entry);
  return false;
}

function rateLimitedError(key, message, intervalMs = LOG_RATE_LIMIT_MS) {
  const now = Date.now();
  const entry = logRateLimitMap.get(key) || { lastTime: 0, suppressed: 0 };
  if (now - entry.lastTime >= intervalMs) {
    const suppressedSuffix = entry.suppressed > 0 ? ` (已折叠过去 ${(intervalMs / 1000).toFixed(0)} 秒内 ${entry.suppressed} 条同类错误)` : "";
    console.error(`${message}${suppressedSuffix}`);
    entry.lastTime = now;
    entry.suppressed = 0;
    logRateLimitMap.set(key, entry);
    return true;
  }
  entry.suppressed++;
  logRateLimitMap.set(key, entry);
  return false;
}

function resetLogRateLimitState() {
  logRateLimitMap.clear();
}
// [P0-Bridge-Security] Bridge Push 纵深防御限流：每 Token/IP 默认 60 请求/分钟，累计上限 100MB/分钟
const BRIDGE_PUSH_RATE_LIMIT_PER_MIN = parseInt(process.env.BRIDGE_PUSH_RATE_LIMIT_PER_MIN, 10) || 60;
const BRIDGE_PUSH_MAX_BYTES_PER_MIN = parseInt(process.env.BRIDGE_PUSH_MAX_BYTES_PER_MIN, 10) || (100 * 1024 * 1024);
const bridgePushRateMap = new Map(); // key: tokenId/ip -> [{ time, bytes }] // key: `${tokenId}:${ip}` → [timestamps]
const bridgeProfileCache = new routingEngine.ProjectProfileCache({
  embedder,
  minColdStartNotes: routingEngine.MIN_COLD_START_NOTES
});
const bridgeQuotaTracker = new routingEngine.DailyQuotaTracker({
  tier2JudgeCap: routingEngine.TIER2_DAILY_LLM_CAP,
  refineCap: Number(process.env.AI_VAULT_BRIDGE_DAILY_LLM_CAP) || routingEngine.REFINE_DAILY_CAP
});
const bridgeRoutingConfig = routingEngine.loadRoutingConfig();
const vectorInitializationState = {
  phase: 'not_started',
  running: false,
  batchesProcessed: 0,
  chunksLoaded: 0,
  startedAt: null,
  completedAt: null,
  error: null
};
const KNOWLEDGE_TEMPLATES = {
  '决策': '# 决策：\n\n## 结论\n\n## 背景与问题\n\n## 备选方案\n\n## 选择原因\n\n## 风险与复盘时间\n\n## 关联\n',
  'SOP': '# SOP：\n\n## 适用场景\n\n## 前置条件\n\n## 执行步骤\n1. \n\n## 验收标准\n\n## 异常处理\n\n## 关联\n',
  '项目背景': '# 项目背景：\n\n## 目标\n\n## 范围\n\n## 约束\n\n## 当前状态\n\n## 关键链接\n',
  '研究': '# 研究发现：\n\n## 问题\n\n## 证据与来源\n\n## 结论\n\n## 待验证项\n\n## 关联\n',
  '知识': '# 知识：\n\n## 核心结论\n\n## 适用条件\n\n## 示例\n\n## 关联\n'
};

// [SIMPLIFIED] 固定 token 启动日志（敏感信息脱敏，不输出明文）
const VAULT_TOKEN = store.initTokens();
store.ensureBootstrapAdminToken(VAULT_TOKEN); // [P0] 引导 token 幂等入库，防全新库冷启动 401 死锁
console.log(`[AI Vault] token configured: ***${String(VAULT_TOKEN || '').slice(-4)}`);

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
  // [P3-T1] 委托 store.js；首次（DB 空）播种默认数据
  const data = store.loadData();
  if (data.projects.length === 0 && data.notes.length === 0) {
    const seed = defaultData();
    store.saveData(seed);
    return seed;
  }
  return data;
}

// [P3-T1] 归档建议 / MCP 事件 / Secrets / SyncState 全部委托 store.js
const loadArchiveProposals = store.loadArchiveProposals.bind(store);
const getArchiveProposal = store.getArchiveProposal.bind(store);
const createArchiveProposal = store.createArchiveProposal.bind(store);
const deleteArchiveProposal = store.deleteArchiveProposal.bind(store);
const loadMcpEvents = store.loadMcpEvents.bind(store);
const saveMcpEvents = store.saveMcpEvents.bind(store);
const recordMcpEvent = store.recordMcpEvent.bind(store);
function recordRetrievalEvent(query, found, confidence, projectId, adaptive) { recordMcpEvent({ tool: 'retrieve_evidence', query, found, confidence, projectId, ...(adaptive ? { adaptive } : {}) }); }
function recordSaveMemoryEvent(noteId, title, projectId) { recordMcpEvent({ tool: 'save_memory', noteId, title, projectId }); }
function projectDisplayList(data) {
  return activeProjects(data).map(project => `${project.name || project.id} (${project.id})`).join('、');
}

// 首屏会并行请求多个只读接口；在极短窗口内复用同一 SQLite 快照，避免重复反序列化。
// 写请求进入时立即失效，不能把旧快照带入任何写路径。
let requestBurstDataCache = null;
let requestBurstDataCacheAt = 0;
function loadRequestBurstData(method) {
  if (method !== 'GET') {
    requestBurstDataCache = null;
    requestBurstDataCacheAt = 0;
    return loadData();
  }
  if (requestBurstDataCache && Date.now() - requestBurstDataCacheAt < 500) return requestBurstDataCache;
  requestBurstDataCache = loadData();
  requestBurstDataCacheAt = Date.now();
  return requestBurstDataCache;
}
// 写入场景的唯一项目解析入口。resolveProject 的 null/ambiguous 结果必须显式处理。
function resolveProjectId(data, projectHint) {
  const requested = String(projectHint || '').trim();
  const available = projectDisplayList(data) || '（无已注册项目）';
  if (!requested) {
    throw new Error(`project_id is required. 请传入项目名称或精确 projectId；如需归档到个人 Vault，请显式传入 "personal-vault"。可选项目：${available}`);
  }
  const result = resolveProject(data, requested);
  if (result?.ambiguous) {
    throw new Error(`项目标识 "${requested}" 匹配到多个项目：${result.candidates.map(project => `${project.name || project.id} (${project.id})`).join('、')}。请改用精确 projectId。`);
  }
  if (result) return result.id;
  throw new Error(`无法匹配到项目 "${requested}"。请确认项目名称或改用精确 projectId。可选项目：${available}`);
}
function archiveProposalToNote(proposal, data, requestedProjectId) {
  const candidate = requestedProjectId || proposal.projectId || proposal.project_id;
  if (!candidate || String(candidate).trim() === '') {
    throw new Error('草稿归属项目未确定，请在接受前先指定目标入库项目。');
  }
  const projectId = resolveProjectId(data, candidate);
  const kind = ['决策', 'SOP', '项目背景', '研究', '知识'].includes(proposal.kind) ? proposal.kind : '知识';
  const now = new Date().toISOString();
  return {
    id: `note-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    title: String(proposal.title || '未命名归档').slice(0, 160),
    kind,
    category: String(proposal.category || '会话归档'),
    projectId,
    tags: Array.isArray(proposal.suggestedTags) ? proposal.suggestedTags.slice(0, 12) : ['自动归档'],
    content: String(proposal.summary || proposal.content || '').slice(0, 120000),
    source: proposal.source || 'archive-accept',
    kindTier: ['决策', 'SOP', '项目背景'].includes(kind) ? 'permanent' : 'literature',
    createdAt: now,
    updatedAt: now
  };
}
function compatCallerHint(req) {
  return String(req.headers['x-vault-source'] || req.headers['user-agent'] || req.socket.remoteAddress || 'unknown')
    .replace(/\s+/g, ' ')
    .slice(0, 160);
}
function resolveCompatProjectId(data, requestedProjectId, endpoint, req) {
  const requested = String(requestedProjectId || '').trim();
  // 仅供历史读取/草稿兼容调用使用；笔记写入不可调用此函数，必须走 resolveProjectId。
  if (requested) {
    try { return resolveProjectId(data, requested); } catch { /* preserve legacy fallback for non-write callers */ }
  }
  const projects = activeProjects(data);
  const fallback = projects.some(project => project.id === 'personal-vault')
    ? 'personal-vault'
    : projects[0]?.id;
  if (!fallback) throw new Error('No registered AI Vault project is available');
  console.warn(
    `[COMPAT-WARNING] project_id missing/invalid, endpoint=${endpoint}, ` +
    `caller_hint=${compatCallerHint(req)}, defaulted_to=${fallback}, timestamp=${new Date().toISOString()}`
  );
  return fallback;
}
function requireRegisteredProjectId(data, requestedProjectId) {
  return resolveProjectId(data, requestedProjectId);
}
const loadSecrets = store.loadSecrets.bind(store);
const saveSecrets = store.saveSecrets.bind(store);

// [P1-T2] 原子写入：仍用于非 DB 文件（如导出）；DB 写入由 SQLite 事务保证
function writeAtomic(filePath, payload) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

// [P3-T1] saveData 改为走 SQLite 事务（store.saveData），不再写 JSON/INDEX 文件
function saveData(data) {
  store.saveData(data); // [P3-T1] SQLite 事务写入
  // [P2-T1][P2-T4] 后台异步触发向量增量构建 + 自动连线生成（不阻塞响应）
  scheduleVectorAndLinksUpdate(data);
}

// [P2-T1][P2-T4] 防抖：短时间内多次 save 只跑一次向量/autoLinks 更新
let vectorUpdateTimer = null;
const pendingUpdatedNoteIds = new Set();
// [C22-Step3] 嵌入重试（指数退避 5s / 15s / 45s，最多 3 次）
const RETRY_BACKOFF_MS = [5000, 15000, 45000];
const activeRetryTimers = new Set();
let lastRetryAlertAt = 0;

function scheduleVectorRetry(data, targetIds, attempt = 1, customDelay = null) {
  if (!targetIds || targetIds.length === 0) return;
  if (attempt > 3) {
    const now = Date.now();
    if (now - lastRetryAlertAt > 60000) {
      lastRetryAlertAt = now;
      console.warn(`[AI Vault ALERT] Bounded self-healing: vector embedding retry exceeded max (3 attempts) for notes:`, targetIds);
    }
    return;
  }
  const delay = customDelay !== null ? customDelay : (RETRY_BACKOFF_MS[attempt - 1] || 45000);
  console.log(`[AI Vault] scheduling vector embedding retry attempt ${attempt}/3 in ${delay}ms for ${targetIds.length} notes`);
  const timer = setTimeout(async () => {
    activeRetryTimers.delete(timer);
    try {
      await rebuildVectorsAndAutoLinks(data, targetIds);
      console.log(`[AI Vault] vector embedding retry attempt ${attempt} succeeded for ${targetIds.length} notes`);
    } catch (err) {
      console.warn(`[AI Vault] vector embedding retry attempt ${attempt} failed: ${err.message}`);
      scheduleVectorRetry(data, targetIds, attempt + 1);
    }
  }, delay);
  timer.unref();
  activeRetryTimers.add(timer);
}

// [C22-Step3] 空闲扫描器：每 5 分钟最多补 32 个缺嵌入分块，最新笔记优先，批间让出事件循环
// [C26-A2] 保存避让与活动分块统计
let activeSavesCount = 0;
let lastNoteMutationTime = 0;

function trackSaveStart() {
  activeSavesCount++;
  console.log('[AI Vault] save started at: ' + new Date().toISOString());
}
function trackSaveEnd() {
  activeSavesCount = Math.max(0, activeSavesCount - 1);
  lastNoteMutationTime = Date.now();
  console.log('[AI Vault] save ended at: ' + new Date().toISOString());
}

const NOTE_ACTIVE_SQL_PREDICATE = `trim(COALESCE(n.id,'')) <> ''
  AND (n.valid_until IS NULL OR n.valid_until > ?)
  AND (n.supersedes_id IS NULL OR n.supersedes_id = '')
  AND (n.merged_to IS NULL OR n.merged_to = '')`;

let cachedPendingActiveMissingChunks = null;
let lastPendingCheckTime = 0;
let isRefreshingPendingChunks = false;
function refreshPendingActiveMissingChunksAsync(force = false) {
  if (isRefreshingPendingChunks) return;
  if (!force && (activeSavesCount > 0 || (Date.now() - lastNoteMutationTime < 30000))) return;
  if (!force && Date.now() - lastPendingCheckTime < 30000 && cachedPendingActiveMissingChunks !== null) return;
  isRefreshingPendingChunks = true;
  setImmediate(() => {
    try {
      if (!force && (activeSavesCount > 0 || (Date.now() - lastNoteMutationTime < 30000))) return;
      const db = store.getDb();
      const nowIso = new Date().toISOString();
      const row = db.prepare(`
        SELECT COUNT(*) as cnt
        FROM chunks c
        JOIN notes n ON n.id = c.note_id
        LEFT JOIN chunk_embeddings_rowids v ON v.id = c.id
        WHERE ${NOTE_ACTIVE_SQL_PREDICATE}
          AND (v.id IS NULL OR c.embedding IS NULL OR length(c.embedding) <> 2048)
      `).get(nowIso);
      cachedPendingActiveMissingChunks = row ? row.cnt : 0;
      lastPendingCheckTime = Date.now();
    } catch (_) {}
    finally {
      isRefreshingPendingChunks = false;
    }
  });
}
function getPendingActiveMissingChunks() {
  // [C26-1b] 严格纯内存缓存返回（由扫描器与自愈逻辑更新），杜绝在 /api/health 请求路径触发任何联表计数
  return cachedPendingActiveMissingChunks ?? 0;
}

const SERVER_BOOT_TIME_SEC = Math.floor(Date.now() / 1000);
let lastIdleAlertAt = 0;
async function runIdleVectorSelfHealing(limit = 32, options = {}) {
  if (!embedder) return { processed: 0, reason: 'embedder_not_configured' };
  if (embedder.getStatus().status !== 'ready') {
    try { await embedder.ensurePipeline(); } catch(e) {}
  }
  if (embedder.getStatus().status !== 'ready') return { processed: 0, reason: 'embedder_not_ready' };

  // [C26-A2] 有保存在途或最近 30 秒内有保存时暂停
  if (activeSavesCount > 0 || (Date.now() - lastNoteMutationTime < 30000)) {
    return { processed: 0, reason: 'save_activity_backoff' };
  }

  const nowIso = new Date().toISOString();
  const nowSec = Math.floor(Date.now() / 1000);
  const db = store.getDb();
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT c.id, c.note_id, c.heading, c.text, c.embedding, n.valid_until, n.supersedes_id, n.merged_to
      FROM chunks c
      JOIN notes n ON n.id = c.note_id
      LEFT JOIN chunk_embeddings_rowids v ON v.id = c.id
      LEFT JOIN (
        SELECT chunk_id, COUNT(*) as fail_count, MAX(attempted_at) as last_attempted_at
        FROM vector_sync_failures
        WHERE resolved_at IS NULL
        GROUP BY chunk_id
      ) f ON f.chunk_id = c.id
      WHERE ${NOTE_ACTIVE_SQL_PREDICATE}
        AND (v.id IS NULL OR c.embedding IS NULL OR length(c.embedding) <> 2048)
        AND (
          f.fail_count IS NULL
          OR f.fail_count < 3
          OR (? - strftime('%s', f.last_attempted_at)) > min(21600, 60 * (1 << min(9, f.fail_count - 3)))
          OR strftime('%s', f.last_attempted_at) < ?
        )
      ORDER BY n.updated_at DESC, c.seq ASC
      LIMIT ?
    `).all(nowIso, nowSec, SERVER_BOOT_TIME_SEC, Math.max(1, Math.min(32, Number(limit) || 32)));
  } catch (err) {
    console.warn('[AI Vault] idle self-healing query failed:', err.message);
    return { processed: 0, error: err.message };
  }

  if (rows.length === 0) {
    cachedPendingActiveMissingChunks = 0;
    return { processed: 0 };
  }

  const scanStart = Date.now();
  let processed = 0;
  for (const row of rows) {
    if (activeSavesCount > 0 || (Date.now() - lastNoteMutationTime < 30000)) {
      break;
    }
    if (!isNoteActive(row, nowIso)) {
      continue;
    }
    if (Date.now() - scanStart > 300) {
      break; // 单次连续占用主线程 <= 300ms
    }
    try {
      let vec = null;
      if (row.embedding && row.embedding.length === 2048) {
        vec = new Float32Array(row.embedding.buffer, row.embedding.byteOffset, 512);
      } else {
        const res = await embedder.embed([`${row.heading}\n${row.text}`]);
        if (res && res[0]) {
          vec = new Float32Array(res[0]);
          store.saveChunkEmbedding(row.id, vec);
        }
      }
      if (vec) {
        store.saveChunkEmbeddingVec(row.id, vec);
        processed++;
      }
    } catch (err) {
      vectorHealth.failure(row.id, 'idle_healing', err);
      const now = Date.now();
      if (now - lastIdleAlertAt > 60000) {
        lastIdleAlertAt = now;
        console.warn(`[AI Vault ALERT] idle self-healing embedding failed for chunk ${row.id}: ${err.message}`);
      }
    }
    await new Promise(r => setImmediate(r));
  }

  if (cachedPendingActiveMissingChunks !== null) {
    cachedPendingActiveMissingChunks = Math.max(0, cachedPendingActiveMissingChunks - processed);
  }
  // [C26-1b] 扫描器空闲执行完毕后驱动更新缓存
  refreshPendingActiveMissingChunksAsync();

  return { processed };
}

const IDLE_HEALING_INTERVAL_MS = Number(process.env.IDLE_HEALING_INTERVAL_MS) || (5 * 60 * 1000);
setInterval(() => {
  runIdleVectorSelfHealing().catch(err => {
    console.warn('[AI Vault] idle self-healing tick failed:', err.message);
  });
}, IDLE_HEALING_INTERVAL_MS).unref();

function scheduleVectorAndLinksUpdate(data, noteIds = null) {
  if (noteIds) {
    if (Array.isArray(noteIds)) noteIds.forEach(id => pendingUpdatedNoteIds.add(id));
    else pendingUpdatedNoteIds.add(noteIds);
  }
  if (vectorUpdateTimer) clearTimeout(vectorUpdateTimer);
  vectorUpdateTimer = setTimeout(async () => {
    vectorUpdateTimer = null;
    const targetIds = pendingUpdatedNoteIds.size > 0 ? Array.from(pendingUpdatedNoteIds) : null;
    pendingUpdatedNoteIds.clear();
    try {
      await rebuildVectorsAndAutoLinks(data, targetIds);
    } catch (error) {
      try {
        if (store.getDb().open) {
          vectorHealth.failure('', 'background_repair', error);
          console.warn('[AI Vault] background vector/links update failed:', error.message);
          if (targetIds && targetIds.length > 0) {
            scheduleVectorRetry(data, targetIds, 1);
          }
        }
      } catch (_) {}
    }
    // [P3-T2] 检查是否需要自动生成 handoff
    if (!data?.skipAutoHandoff) {
      try { await autoGenerateHandoffIfNeeded(data); }
      catch (error) { console.warn('[AI Vault] auto handoff generation failed:', error.message); }
    }
  }, 800);
}

// [P3-T2] Handoff 自动再生成：当项目有重大更新时（新增决策/SOP/项目背景），自动生成新的 handoff
async function autoGenerateHandoffIfNeeded(data) {
  const projects = data.projects || [];
  for (const project of projects) {
    await new Promise(r => setImmediate(r));
    const projectNotes = data.notes.filter(n => n.projectId === project.id);
    // 检查最近 24 小时内是否有重大更新（决策/SOP/项目背景）
    const recentMajorUpdates = projectNotes.filter(n => {
      if (!['决策', 'SOP', '项目背景'].includes(n.kind)) return false;
      const updatedAt = new Date(n.updatedAt).getTime();
      return Date.now() - updatedAt < 24 * 60 * 60 * 1000;
    });
    if (recentMajorUpdates.length === 0) continue;
    // 检查是否已有最新 handoff（24 小时内）
    const latestHandoff = store.getLatestHandoff(project.id);
    if (latestHandoff && Date.now() - new Date(latestHandoff.createdAt).getTime() < 24 * 60 * 60 * 1000) continue;
    // 生成新的 handoff
    const handoffContent = generateHandoffContent(project, recentMajorUpdates, data);
    const newHandoff = {
      id: `handoff-${Date.now()}`,
      projectId: project.id,
      content: handoffContent,
      supersedesId: latestHandoff ? latestHandoff.id : null,
      createdAt: new Date().toISOString()
    };
    store.saveHandoff(newHandoff);
    console.log(`[AI Vault] auto-generated handoff for project ${project.name}: ${newHandoff.id}`);
  }
}

// [P3-T2] 生成 handoff 内容：汇总项目状态、关键决策、待办事项
function generateHandoffContent(project, recentMajorUpdates, data) {
  const projectNotes = data.notes.filter(n => n.projectId === project.id);
  const decisions = projectNotes.filter(n => n.kind === '决策');
  const sops = projectNotes.filter(n => n.kind === 'SOP');
  const research = projectNotes.filter(n => n.kind === '研究');
  // 提取最近更新的笔记标题
  const recentUpdates = recentMajorUpdates.map(n => `- ${n.kind}: ${n.title}`).join('\n');
  // 提取关键决策（最近 5 条）
  const keyDecisions = decisions.slice(0, 5).map(d => `- ${d.title}`).join('\n') || '暂无';
  // 提取 SOP（最近 3 条）
  const activeSOPs = sops.slice(0, 3).map(s => `- ${s.title}`).join('\n') || '暂无';
  // 提取研究发现（最近 3 条）
  const recentResearch = research.slice(0, 3).map(r => `- ${r.title}`).join('\n') || '暂无';
  return `# 项目交接文档：${project.name}

生成时间：${new Date().toISOString()}

## 最近重大更新（24 小时内）
${recentUpdates}

## 关键决策
${keyDecisions}

## 活跃 SOP
${activeSOPs}

## 最新研究发现
${recentResearch}

## 待办事项
- 检查 get_archive_queue 中是否有待补充元数据/链接的笔记
- 审阅最新的决策和 SOP
- 更新项目状态

## 注意事项
- 本 handoff 已 supersede 旧版本
- 如需更多信息，请使用 retrieve_evidence 检索具体笔记
`;
}

// [P2-T1][P2-T4][P1-T1] 全量重建向量 + 自动连线（防抖后调用）
async function rebuildVectorsAndAutoLinks(data, targetIds = null) {
  return vectorHealth.exclusive(async () => {
  await waitForVaultIndexReady(data);
  let docsToCheck = [];
  if (targetIds && targetIds.length > 0) {
    if (cachedIncrementalIndex) {
      docsToCheck = targetIds.map(id => {
        let doc = cachedIncrementalIndex.docMap.get(id);
        if (!doc) {
          const n = data?.notes?.find(item => item.id === id) || store.getNote(id);
          if (n) {
            cachedIncrementalIndex.updateNote(n, 'upsert');
            doc = cachedIncrementalIndex.docMap.get(id);
          }
        }
        return doc;
      }).filter(Boolean);
    } else {
      const index = ensureVaultIndex(data);
      docsToCheck = index.documents.filter(d => targetIds.includes(d.id));
      if (docsToCheck.length < targetIds.length) {
        const seen = new Set(docsToCheck.map(d => d.id));
        for (const id of targetIds) {
          if (seen.has(id)) continue;
          const n = data?.notes?.find(item => item.id === id) || store.getNote(id);
          if (n && isNoteActive(n)) {
            const chunks = chunkNote(n);
            docsToCheck.push({ id: n.id, projectId: n.projectId || 'personal-vault', title: n.title, hash: contentHash(n.content), chunks });
          }
        }
      }
    }
  } else {
    const index = ensureVaultIndex(data);
    docsToCheck = index.documents;
  }
  const changedNotes = [];
  const getFirstChunkStmt = store.getDb().prepare('SELECT hash, embedding FROM chunks WHERE note_id=? AND seq=0');
  for (const doc of docsToCheck) {
    if (!String(doc.id || '').trim()) continue;
    const first = doc.chunks[0];
    const existingRow = getFirstChunkStmt.get(doc.id);
    const hashMatches = first && existingRow && existingRow.hash === contentHash(`${doc.hash}:${first.heading}:${first.text.slice(0, 200)}`);
    const hasEmbedding = existingRow && existingRow.embedding && existingRow.embedding.length === 2048;

    if (hashMatches && hasEmbedding) continue;

    if (!hashMatches) {
      const changed = store.getDb().transaction(() => {
        const current = store.getNote(doc.id);
        if (!current || contentHash(current.content) !== doc.hash || current.projectId !== doc.projectId || !isNoteActive(current)) return false;
        vectorHealth.deleteNoteVectors(doc.id);
        store.replaceChunks(doc.id, doc.chunks.map(c => ({ id:c.id,heading:c.heading,text:c.text,hash:contentHash(`${doc.hash}:${c.heading}:${c.text.slice(0, 200)}`) })));
        return true;
      }).immediate();
      if (changed) changedNotes.push(doc.id);
    } else if (!hasEmbedding) {
      changedNotes.push(doc.id);
    }
  }
  await new Promise(r => setImmediate(r));
  // Embed changed notes directly without calling full database repair or triggering backup
  console.time("rebuild:docsCheckLoop");
  // ...
  console.timeEnd("rebuild:docsCheckLoop");
  let generated = 0;
  console.time("rebuild:embedLoop");
  for (const noteId of changedNotes) {
    const rows = store.getDb().prepare('SELECT id, heading, text, embedding FROM chunks WHERE note_id=?').all(noteId);
    for (const row of rows) {
      if (row.embedding && row.embedding.length === 2048) continue;
      await new Promise(r => setImmediate(r));
      try {
        const res = await embedder.embed([`${row.heading}\n${row.text}`]);
        if (res && res[0]) {
          const vec = new Float32Array(res[0]);
          store.saveChunkEmbedding(row.id, vec);
          store.saveChunkEmbeddingVec(row.id, vec);
          generated++;
        }
      } catch (e) {
        console.warn('[AI Vault] per-note embedding failed for chunk:', row.id, e.message);
      }
      await new Promise(r => setImmediate(r));
    }
  }
  // Generate links from persisted vectors, without materializing the whole index.
  console.timeEnd("rebuild:embedLoop");
  console.time("rebuild:linksLoop");
  await new Promise(r => setImmediate(r));
  for (const noteId of changedNotes) {
    await new Promise(r => setImmediate(r));
    const row = store.getDb().prepare('SELECT embedding,project_id FROM chunks WHERE note_id=? AND length(embedding)=2048 LIMIT 1').get(noteId);
    if (!row) continue;
    const vec = new Float32Array(row.embedding.buffer.slice(row.embedding.byteOffset,row.embedding.byteOffset+row.embedding.byteLength));
    const rejected = new Set((data.rejectedLinks || []).filter(pair=>pair.from===noteId || pair.to===noteId).map(pair=>pair.from===noteId?pair.to:pair.from));
    const neighbors = store.searchVecKnn(vec,6,row.project_id, { firstChunkOnly: true });
    store.deleteLinksForNotes([noteId],'semantic');
    for (const hit of neighbors) {
      if(hit.docId!==noteId && hit.similarity>0.72 && !rejected.has(hit.docId)) store.saveLink(noteId,hit.docId,'semantic',Number((hit.similarity*12).toFixed(2)),hit.similarity,'similar');
    }
  }
  console.timeEnd("rebuild:linksLoop");
  const totalVec = generated;
  return {total:totalVec,added:generated,reused:Math.max(0, totalVec-generated),backend:'sqlite-vec',changed:changedNotes.length>0};
  });
}

function normalizeModelBaseUrl(value) {
  const endpoint = new URL(String(value || '').trim());
  if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('模型地址必须是 http 或 https URL');
  return endpoint.toString().replace(/\/$/, '');
}

function publicModelConnection(connection, secrets) {
  return {
    id: connection.id,
    name: connection.name,
    baseUrl: connection.baseUrl,
    model: connection.model,
    enabled: connection.enabled !== false,
    priority: connection.priority,
    fallbackModels: Array.isArray(connection.fallbackModels) ? connection.fallbackModels : [],
    enabledForFallback: connection.enabledForFallback !== false,
    hasApiKey: Boolean(secrets.apiKeys?.[connection.id]),
    updatedAt: connection.updatedAt
  };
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

function classifyModelError(err) {
  if (!err) return 'unknown_error';
  if (err.code === 'MODEL_EMPTY_CONTENT') return 'empty_content';
  if (err.code && /^MODEL_(FALLBACK|POOL)_/.test(err.code)) return String(err.code).toLowerCase().replace(/^model_/, '');
  const msg = String(err.message || '').toLowerCase();
  if (msg.includes('未配置') || msg.includes('请先') || msg.includes('尚未保存 api key') || msg.includes('invalid') || msg.includes('required')) {
    return 'validation';
  }
  if (err.name === 'AbortError' || msg.includes('timeout') || msg.includes('aborted') || msg.includes('超时')) {
    return 'timeout';
  }
  if (msg.includes('模型请求失败') || msg.includes('模型没有返回可用内容') || msg.includes('json') || msg.includes('rate limit')) {
    return 'model_error';
  }
  if (msg.includes('fetch failed') || msg.includes('econnrefused') || msg.includes('enotfound') || msg.includes('network') || msg.includes('500') || msg.includes('502') || msg.includes('503') || msg.includes('504')) {
    return 'upstream_error';
  }
  if (msg.includes('sqlite') || msg.includes('db') || msg.includes('database')) {
    return 'db_error';
  }
  return 'unknown_error';
}

function classifyGeneralError(err) {
  if (!err) return 'unknown_error';
  const msg = String(err.message || '').toLowerCase();
  if (msg.includes('required') || msg.includes('invalid') || msg.includes('缺少') || msg.includes('必须') || msg.includes('格式') || msg.includes('类型') || msg.includes('最多')) {
    return 'validation';
  }
  if (msg.includes('sqlite') || msg.includes('db') || msg.includes('database')) {
    return 'db_error';
  }
  return 'unknown_error';
}

async function callConfiguredModel(data, connectionId, messages, options = {}) {
  const single = options.single || Boolean(options.overrideBaseUrl);
  const routedOptions = single ? options : { ...options, overrideModel: undefined, overrideApiKey: undefined, overrideBaseUrl: undefined };
  return modelPool.route(connectionId, (connection, attempt) => callSingleConfiguredModel(data, connection.id, messages, {
    ...routedOptions,
    poolConnection: connection,
    timeoutMs: attempt?.timeoutMs || routedOptions.timeoutMs
  }), { ...routedOptions, single });
}

async function callSingleConfiguredModel(data, connectionId, messages, options = {}) {
  const startTime = Date.now();
  const source = options.source || 'callConfiguredModel';
  const projectId = options.projectId || options.project || null;
  let connId = connectionId || null;
  let modelName = null;
  let callSuccess = false;
  let callError = null;
  let tokenUsage = null;

  try {
    const settings = modelSettings(data);
    const id = connectionId || settings.activeConnectionId;
    connId = id;
    const connection = options.poolConnection || settings.connections.find(item => item.id === id && item.enabled !== false);
    if (!connection && !options.overrideBaseUrl) throw new Error('未配置启用中的大模型连接');
    const targetBaseUrl = options.overrideBaseUrl || connection?.baseUrl;
    if (!targetBaseUrl) throw new Error('未配置 API Base URL');
    modelName = (options.overrideModel !== undefined) ? options.overrideModel : connection?.model;
    if (!modelName) throw new Error('请先从上游选择或手动填写模型名称');
    const secrets = loadSecrets();
    const apiKey = options.overrideApiKey || (connection?.id ? secrets.apiKeys?.[connection.id] : null);
    if (!apiKey) throw new Error('该模型连接尚未保存 API Key');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs || 45000);
    try {
      const response = await fetch(modelEndpoint(targetBaseUrl), { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ model: modelName, messages, temperature: options.temperature ?? 0.2, max_tokens: options.maxTokens ?? 800, response_format: options.json ? { type: 'json_object' } : undefined }) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const upstreamMsg = payload.error?.message || (typeof payload.error === 'string' ? payload.error : null) || payload.message;
        const error = new Error(upstreamMsg || `模型请求失败（HTTP ${response.status}）`);
        error.status = response.status;
        throw error;
      }
      const providerUsage = payload.usage || {};
      tokenUsage = {
        inputTokens: Number(providerUsage.prompt_tokens ?? providerUsage.input_tokens) || 0,
        outputTokens: Number(providerUsage.completion_tokens ?? providerUsage.output_tokens) || 0,
        totalTokens: Number(providerUsage.total_tokens) || 0,
        // Reasoning tokens are already included in completion_tokens; do not add twice.
        reasoningTokens: Number(providerUsage.completion_tokens_details?.reasoning_tokens) || 0
      };
      if (!tokenUsage.totalTokens) tokenUsage.totalTokens = tokenUsage.inputTokens + tokenUsage.outputTokens;
      const rawContent = payload.choices?.[0]?.message?.content;
      if (rawContent === undefined || rawContent === null || (typeof rawContent === 'string' && !rawContent.trim())) {
        const error = new Error('模型没有返回可用回复内容');
        error.code = 'MODEL_EMPTY_CONTENT';
        error.usage = tokenUsage;
        throw error;
      }
      callSuccess = true;
      const effectiveConn = connection || { id: connId, name: '临时测试', baseUrl: targetBaseUrl, model: modelName, enabled: true };
      return { connection: publicModelConnection({ ...effectiveConn, model: modelName }, secrets), content: typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent), durationMs: Date.now() - startTime, usage: tokenUsage };
    } finally { clearTimeout(timer); }
  } catch (err) {
    callError = err;
    throw err;
  } finally {
    const durationMs = Date.now() - startTime;
    const errorCode = callError ? classifyModelError(callError) : null;
    if (!options.poolConnection) store.recordUsageEvent({
      eventType: 'model_call',
      source,
      projectId,
      connectionId: connId,
      model: modelName,
      success: callSuccess ? 1 : 0,
      durationMs,
      errorCode,
      metadata: tokenUsage || undefined
    });
  }
}

// [suggest-tags] 模型 JSON 输出清洗：去 ```json 围栏 + parse（analyze-import / suggest-tags 共用）
function parseModelJson(content) {
  const cleaned = String(content || '').replace(/^```json\s*|```$/g, '').trim();
  try { return JSON.parse(cleaned); } catch { throw new Error('模型返回的不是有效 JSON，请调整该反代的 JSON 输出兼容性'); }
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

// [P1-T3] CJK bigram 分词：latin 词 + 中文 bigram，保证「向量检索」可命中「向量检索方案」
function tokenize(value) {
  const text = String(value || '').toLowerCase();
  const latin = text.match(/[a-z0-9][a-z0-9_-]{1,}/g) || [];
  const cjkRuns = text.match(/[\u4e00-\u9fff]+/g) || [];
  const bigrams = cjkRuns.flatMap(run =>
    run.length === 1 ? [run] : Array.from({ length: run.length - 1 }, (_, i) => run.slice(i, i + 2)));
  return [...new Set([...latin, ...bigrams])];
}

function contentHash(value) {
  return crypto.createHash('sha1').update(String(value || ''), 'utf8').digest('hex').slice(0, 12);
}

// [P3-lite] chunk overlap: 15% of previous block text, capped at 200 chars
const CHUNK_OVERLAP_RATIO = 0.15;
const CHUNK_MAX_OVERLAP = 200;

function chunkNote(note) {
  let heading = '正文';
  const chunks = [];
  const blocks = String(note.content || '').split(/\n\s*\n/).map(block => block.trim()).filter(Boolean);
  blocks.forEach((block, index) => {
    const title = block.match(/^#{1,4}\s+(.+)$/m)?.[1];
    if (title) heading = title.trim();
    let text = block.slice(0, 1800);
    // [P3-lite] Add overlap from previous block for context continuity (skip first chunk)
    if (index > 0) {
      const prevBlock = blocks[index - 1];
      const overlapLen = Math.min(Math.floor(prevBlock.length * CHUNK_OVERLAP_RATIO), CHUNK_MAX_OVERLAP);
      if (overlapLen > 0) {
        text = prevBlock.slice(-overlapLen) + '\n' + text;
      }
    }
    chunks.push({ id: `${note.id}:${index}`, heading, text, bytes: byteSize(text), tokens: tokenize(`${heading} ${text}`) });
  });
  return chunks;
}

function isNoteActive(note, nowIso = new Date().toISOString()) {
  if (!note) return false;
  const id = note.id || note.note_id;
  if (!id || !String(id).trim()) return false;
  if (note.supersedesId || note.supersedes_id) return false;
  if (note.mergedTo || note.merged_to) return false;
  const until = note.validUntil || note.valid_until || note.expiresAt || note.expires_at;
  if (until && until <= nowIso) return false;
  return true;
}

// 速览历史用于 UI 回顾，不应和当前结论一起进入 RAG。每个项目只保留最新的自动生成版本。
// [2A] 默认排除已失效（valid_until <= now）的笔记；支持 options.includeExpired=true 保留
function retrievalIndexNotes(notes, options = {}) {
  const includeExpired = options?.includeExpired === true;
  const nowIso = options?.nowIso || new Date().toISOString();
  const latestDigestByProject = new Map();
  const candidates = includeExpired
    ? (options?.includeCollapsed === true ? notes : notes.filter(n => !n.supersedesId && !n.supersedes_id && !n.mergedTo && !n.merged_to))
    : notes.filter(note => (!note.supersedesId && !note.supersedes_id && !note.mergedTo && !note.merged_to) && isNoteActive(note, nowIso));
  candidates.forEach(note => {
    if (note.kind !== 'project-digest' || note.source !== 'project-digest-generated') return;
    const projectId = note.projectId || 'personal-vault';
    const current = latestDigestByProject.get(projectId);
    const currentKey = current ? `${current.createdAt || current.updatedAt || ''}:${current.id}` : '';
    const candidateKey = `${note.createdAt || note.updatedAt || ''}:${note.id}`;
    if (!current || candidateKey > currentKey) latestDigestByProject.set(projectId, note);
  });
  return candidates.filter(note => {
    if (note.kind !== 'project-digest' || note.source !== 'project-digest-generated') return true;
    return latestDigestByProject.get(note.projectId || 'personal-vault')?.id === note.id;
  });
}

// [C20] 增量倒排索引类：就地维护 docMap、inverted postings、totalDocLen
class IncrementalVaultIndex {
  constructor(initialData, options = {}) {
    this.includeExpired = options.includeExpired === true;
    this.options = options;
    this.docMap = new Map();
    this.inverted = Object.create(null);
    this.totalDocLen = 0;
    this.version = 2;
    this.generatedAt = new Date().toISOString();
    if (initialData?.notes) {
      this.rebuildFull(initialData);
    }
  }

  _buildDoc(note) {
    const chunks = chunkNote(note);
    const metaTokens = tokenize([note.title, note.kind, note.category, ...normalizeTags(note.tags), sourcePath(note)].join(' '));
    const docLen = chunks.reduce((sum, chunk) => sum + chunk.tokens.length, 0);
    return {
      id: note.id,
      projectId: note.projectId || 'personal-vault',
      title: note.title || '无标题',
      kind: note.kind || '知识',
      category: note.category || '未分类',
      tags: normalizeTags(note.tags),
      source: sourcePath(note),
      bytes: byteSize(note.content),
      contentLength: typeof note.content === 'string' ? note.content.length : 0,
      hash: contentHash(note.content),
      updatedAt: note.updatedAt,
      kindTier: note.kindTier || 'literature',
      hitCount: Number(note.hitCount || 0),
      helpfulCount: Number(note.helpfulCount || 0),
      unhelpfulCount: Number(note.unhelpfulCount || 0),
      lastFeedbackAt: note.lastFeedbackAt || null,
      tokens: metaTokens,
      chunks,
      docLen,
      supersedesId: note.supersedesId || note.supersedes_id || null,
      supersededBy: note.supersededBy || note.superseded_by || null,
      mergedTo: note.mergedTo || note.merged_to || null,
      expiresAt: note.expiresAt || note.expires_at || null
    };
  }

  _addDocToInverted(doc) {
    const tfMap = new Map();
    const chunkMap = new Map();
    doc.tokens.forEach(token => tfMap.set(token, (tfMap.get(token) || 0) + 1));
    doc.chunks.forEach(chunk => {
      chunk.tokens.forEach(token => {
        tfMap.set(token, (tfMap.get(token) || 0) + 1);
        if (!chunkMap.has(token)) chunkMap.set(token, new Set());
        chunkMap.get(token).add(chunk.id);
      });
    });
    tfMap.forEach((tf, token) => {
      if (!Array.isArray(this.inverted[token])) this.inverted[token] = [];
      this.inverted[token].push({ docId: doc.id, tf, chunkIds: chunkMap.has(token) ? Array.from(chunkMap.get(token)) : [] });
    });
  }

  _removeDocFromInverted(doc) {
    const tokens = new Set(doc.tokens);
    doc.chunks.forEach(c => {
      if (c.tokens) c.tokens.forEach(t => tokens.add(t));
    });
    tokens.forEach(token => {
      const postings = this.inverted[token];
      if (!postings) return;
      const idx = postings.findIndex(p => p.docId === doc.id);
      if (idx !== -1) {
        if (postings.length === 1) {
          delete this.inverted[token];
        } else {
          postings.splice(idx, 1);
        }
      }
    });
  }
  reconcile(data, options = {}) {
    const notes = data?.notes || [];
    const seenIds = new Set();
    const nowIso = options.nowIso || new Date().toISOString();

    for (const note of notes) {
      if (!note || !String(note.id || '').trim()) continue;
      seenIds.add(note.id);
      const doc = this.docMap.get(note.id);
      const noteContentLen = typeof note.content === 'string' ? note.content.length : 0;
      const noteUpdated = note.updatedAt || '';

      const active = this.includeExpired
        ? (!note.supersedesId && !note.supersedes_id && !note.mergedTo && !note.merged_to)
        : (isNoteActive(note, nowIso) && !note.supersedesId && !note.supersedes_id && !note.mergedTo && !note.merged_to);

      if (!active) {
        if (doc) {
          this.updateNote({ id: note.id }, 'delete', { nowIso });
        }
        continue;
      }

      if (!doc) {
        this.updateNote(note, 'upsert', { nowIso });
      } else if (doc.updatedAt !== noteUpdated || doc.contentLength !== noteContentLen || doc.projectId !== (note.projectId || 'personal-vault') || doc.hash !== contentHash(note.content)) {
        this.updateNote(note, 'upsert', { nowIso });
      }
    }

    for (const [docId, doc] of this.docMap.entries()) {
      if (!seenIds.has(docId)) {
        this.updateNote({ id: docId }, 'delete', { nowIso });
      }
    }
  }
  updateNote(note, action = 'upsert', options = {}) {
    if (!note || !String(note.id || '').trim()) return;
    const nowIso = options.nowIso || this.options.nowIso || new Date().toISOString();
    const active = this.includeExpired
      ? (!note.supersedesId && !note.supersedes_id && !note.mergedTo && !note.merged_to)
      : (isNoteActive(note, nowIso) && !note.supersedesId && !note.supersedes_id && !note.mergedTo && !note.merged_to);

    const oldDoc = this.docMap.get(note.id);
    if (oldDoc) {
      this._removeDocFromInverted(oldDoc);
      this.totalDocLen -= oldDoc.docLen;
      this.docMap.delete(note.id);
    }

    if (action !== 'delete' && active) {
      const newDoc = this._buildDoc(note);
      this.docMap.set(newDoc.id, newDoc);
      this.totalDocLen += newDoc.docLen;
      this._addDocToInverted(newDoc);
    }

    this.generatedAt = new Date().toISOString();
    this._dirty = true;
  }
  rebuildFull(data) {
    const nowIso = this.options.nowIso || new Date().toISOString();
    const indexedNotes = retrievalIndexNotes(data.notes, { includeExpired: this.includeExpired, nowIso });
    this.docMap.clear();
    this.inverted = Object.create(null);
    this.totalDocLen = 0;

    for (const note of indexedNotes) {
      const doc = this._buildDoc(note);
      this.docMap.set(doc.id, doc);
      this.totalDocLen += doc.docLen;
      this._addDocToInverted(doc);
    }
    this.generatedAt = new Date().toISOString();
  }

  getIndex() {
    if (!this._dirty && this._cachedIndex) {
      return this._cachedIndex;
    }
    const documents = Array.from(this.docMap.values());
    const docCount = documents.length;
    const avgDocLen = docCount ? this.totalDocLen / docCount : 0;
    this._cachedIndex = {
      version: 2,
      generatedAt: this.generatedAt,
      fingerprint: documents.map(d => `${d.id}:${d.updatedAt}:${d.hash}`).join('|'),
      docCount,
      avgDocLen,
      documents,
      inverted: this.inverted
    };
    this._dirty = false;
    return this._cachedIndex;
  }
}

// [C22-Step1] 启动时分片预构建索引
// 分片大小反推：本地实测全量构建 3,134 篇耗时约 4,800ms，每篇均摊约 1.53ms。
// 为保证单次分片执行时间控制在约 40ms 以内（远低于 100ms 探活周期），反推分片大小为 25 篇。
const INDEX_PREBUILD_TIME_BUDGET_MS = 50;

let cachedIncrementalIndex = null;
let vaultIndexReady = false;
let isIndexBuilding = false;
let vaultIndexReadyPromise = null;
let resolveVaultIndexReady = null;

if (typeof store.addNoteChangeListener === 'function') {
  store.addNoteChangeListener((note, action) => {
    if (cachedIncrementalIndex) {
      cachedIncrementalIndex.updateNote(note, action);
    }
  });
}

function resetVaultIndexReadyPromise() {
  vaultIndexReady = false;
  isIndexBuilding = false;
  vaultIndexReadyPromise = new Promise(resolve => {
    resolveVaultIndexReady = resolve;
  });
}
resetVaultIndexReadyPromise();

async function initializeVaultIndexAsync(data, options = {}) {
  if (isIndexBuilding) return vaultIndexReadyPromise;
  isIndexBuilding = true;
  try {
    const nowIso = options.nowIso || new Date().toISOString();
    const includeExpired = options.includeExpired === true;
    if (!cachedIncrementalIndex || cachedIncrementalIndex.includeExpired !== includeExpired) {
      cachedIncrementalIndex = new IncrementalVaultIndex(null, { includeExpired, nowIso });
    }
    const notes = data?.notes || (typeof loadData === 'function' ? loadData().notes : []);
    const indexedNotes = retrievalIndexNotes(notes, { includeExpired, nowIso });
    let sliceStart = performance.now();
    for (let i = 0; i < indexedNotes.length; i++) {
      cachedIncrementalIndex.updateNote(indexedNotes[i], 'upsert');
      if (performance.now() - sliceStart >= INDEX_PREBUILD_TIME_BUDGET_MS) {
        await new Promise(r => setImmediate(r));
        sliceStart = performance.now();
      }
    }
    vaultIndexReady = true;
    if (resolveVaultIndexReady) resolveVaultIndexReady();
    return cachedIncrementalIndex;
  } finally {
    isIndexBuilding = false;
  }
}

function triggerIndexPrebuildIfNeeded(data, options = {}) {
  if (!isIndexBuilding && !vaultIndexReady) {
    initializeVaultIndexAsync(data, options).catch(err => {
      console.warn('[AI Vault] index prebuild failed:', err.message);
    });
  }
}

async function waitForVaultIndexReady(data = null, timeoutMs = 60000) {
  if (vaultIndexReady && cachedIncrementalIndex) return cachedIncrementalIndex;
  triggerIndexPrebuildIfNeeded(data);
  const deadline = Date.now() + timeoutMs;
  while (!vaultIndexReady) {
    await Promise.race([
      vaultIndexReadyPromise,
      new Promise(r => setTimeout(r, 20))
    ]);
    if (Date.now() > deadline) {
      console.warn('[AI Vault] index ready timeout, proceeding with current index state');
      break;
    }
  }
  return cachedIncrementalIndex;
}

function ensureVaultIndex(data, options = {}) {
  const includeExpired = options?.includeExpired === true;
  if (!cachedIncrementalIndex || cachedIncrementalIndex.includeExpired !== includeExpired) {
    cachedIncrementalIndex = new IncrementalVaultIndex(null, options);
    triggerIndexPrebuildIfNeeded(data, options);
  } else if (vaultIndexReady && data?.notes) {
    cachedIncrementalIndex.reconcile(data, options);
  }
  return cachedIncrementalIndex.getIndex();
}

function buildVaultIndex(data, options = {}) {
  const temp = new IncrementalVaultIndex(data, options);
  return temp.getIndex();
}

function buildSources(notes, projectId, options = {}) {
  const includeExpired = options?.includeExpired === true;
  const nowIso = options?.nowIso || new Date().toISOString();
  const sources = new Map();
  const activeNotes = includeExpired ? notes : notes.filter(n => isNoteActive(n, nowIso));
  activeNotes.filter(note => !projectId || (note.projectId || 'personal-vault') === projectId).forEach(note => {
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

// [P1-T5] extractRelevantSegments 无匹配时返回空数组，不再注入首段落
function extractRelevantSegments(content, terms) {
  const segments = String(content || '').split(/\n\s*\n/).map(segment => segment.trim()).filter(Boolean);
  const matched = segments.filter(segment => terms.some(term => segment.toLowerCase().includes(term)));
  return matched.slice(0, 3).map(segment => segment.slice(0, 1800));
}

// [P1-T5][P1-T6][P1-T7][P2-T2] 检索内核：拆分为 keyword / vector / hybrid 三模式
// [Adaptive Retrieval] 参数配置（支持环境变量动态调优）
const RETENTION_RATIO_DEFAULT = Number(process.env.AI_VAULT_RETENTION_RATIO) || 0.90;
const ELBOW_THRESHOLD_DEFAULT = Number(process.env.AI_VAULT_ELBOW_THRESHOLD) || 0.020;

// [Adaptive Retrieval] 检索意图检测（三层双触发架构：显式覆盖 > 工具职责 > 文本正则）
function detectRetrievalIntent(query, explicitIntent, callerContext) {
  if (explicitIntent === 'broad' || explicitIntent === 'precise') {
    return explicitIntent;
  }
  if (callerContext === 'context_pack') {
    return 'broad';
  }
  const q = String(query || '').trim().toLowerCase();
  if (!q) return 'precise';
  const broadPatterns = [
    /速览|概览|全貌|总结|架构|设计|背景|现状|历史|规划|复盘|治理|脉络|演进|清单/,
    /\b(overview|summary|digest|architecture|design|background|roadmap|status|history|evolution|list)\b/i
  ];
  if (broadPatterns.some(pattern => pattern.test(q))) {
    return 'broad';
  }
  return 'precise';
}

// [Adaptive Retrieval] 基于 pureRelevance 的动态肘部截断算法
function computeAdaptiveCutoff(candidates, query, requestedLimit, options = {}) {
  const intent = detectRetrievalIntent(query, options.intent, options.callerContext);
  const retentionRatio = Number(process.env.AI_VAULT_RETENTION_RATIO) || RETENTION_RATIO_DEFAULT;
  const elbowThreshold = Number(process.env.AI_VAULT_ELBOW_THRESHOLD) || ELBOW_THRESHOLD_DEFAULT;

  let minK = intent === 'broad' ? 6 : 3;
  let maxK = intent === 'broad' ? 12 : 6;

  const explicitLimit = Number(requestedLimit);
  if (Number.isFinite(explicitLimit) && explicitLimit > 0) {
    const clampedLimit = Math.min(Math.max(Math.floor(explicitLimit), 1), 20);
    maxK = clampedLimit;
    minK = Math.min(minK, clampedLimit);
  }

  const total = candidates.length;
  if (total <= minK) {
    return {
      selected: candidates,
      meta: {
        intent,
        chosenK: total,
        minK,
        maxK,
        elbowAt: null,
        reason: 'candidates_le_min_k',
        retentionRatio,
        elbowThreshold
      }
    };
  }

  const topRelevance = candidates[0].pureRelevance ?? candidates[0].score ?? 1;
  let chosenK = minK;
  let elbowAt = null;
  let reason = 'max_reached';

  for (let k = minK; k < Math.min(total, maxK); k++) {
    const current = candidates[k - 1];
    const next = candidates[k];
    const currRel = current.pureRelevance ?? current.score ?? 0;
    const nextRel = next.pureRelevance ?? next.score ?? 0;

    // 1. 相对保持率检查
    const relativeRatio = topRelevance > 0 ? currRel / topRelevance : 0;
    if (relativeRatio < retentionRatio) {
      chosenK = k;
      elbowAt = k;
      reason = 'retention_ratio_drop';
      break;
    }

    // 2. 肘部跳降断崖检查
    const stepDrop = currRel - nextRel;
    if (stepDrop >= elbowThreshold) {
      chosenK = k;
      elbowAt = k;
      reason = 'elbow_cliff_drop';
      break;
    }

    chosenK = k + 1;
  }

  const finalChosenK = Math.min(Math.max(chosenK, minK), Math.min(total, maxK));
  return {
    selected: candidates.slice(0, finalChosenK),
    meta: {
      intent,
      chosenK: finalChosenK,
      minK,
      maxK,
      elbowAt,
      reason,
      retentionRatio,
      elbowThreshold
    }
  };
}

// retrieveKeywordMode — Phase 1 同步纯关键词路径（保留作为 benchmark baseline 与降级方案）
function retrieveKeywordMode(data, query, projectId, limit = 3, options = {}) {
  const index = options?.index || ensureVaultIndex(data, options);
  const terms = tokenize(query); // [P1-T3]
  const documents = index.documents.filter(document => !projectId || document.projectId === projectId);
  const allowed = new Set(documents.map(document => document.id));
  const scores = new Map();
  // [P1-T5] 仅基于倒排表 token 精确匹配计分（删除 substring includes）
  terms.forEach(term => (index.inverted[term] || []).forEach(posting => {
    if (!allowed.has(posting.docId)) return;
    const tfCapped = Math.min(posting.tf, 3); // [P1-T4] 词频上限防爆
    scores.set(posting.docId, (scores.get(posting.docId) || 0) + tfCapped);
  }));
  // [P1-T5] title/tags token 交集计分（精确匹配，非 substring）
  documents.forEach(document => {
    const docTokens = new Set(document.tokens);
    let metaBonus = 0;
    terms.forEach(term => { if (docTokens.has(term)) metaBonus += 2; });
    if (metaBonus) scores.set(document.id, (scores.get(document.id) || 0) + metaBonus);
  });
  const candidateDocuments = documents.filter(document => scores.has(document.id)).map(document => ({ ...document, score: scores.get(document.id), pureRelevance: Number(scores.get(document.id).toFixed(4)) }))
    .sort((left, right) => right.score - left.score || String(right.updatedAt).localeCompare(String(left.updatedAt)) || String(left.id).localeCompare(String(right.id)))
    .slice(0, Math.min(Math.max(Number(limit) || 3, 1), 30));
  const topScore = candidateDocuments[0]?.score || 0;
  const maxPossible = Math.max(terms.length * 5, 1);
  const bm25Score = Math.min(topScore / maxPossible, 1);
  return { candidateDocuments, terms, bm25Score, documents, index };
}

// [P2-T2] RRF（Reciprocal Rank Fusion）融合：score += 1/(k + rank)
function rrfMerge(rankings, k = 60) {
  const fused = new Map();
  rankings.forEach(ranking => {
    ranking.forEach((hit, rank) => {
      const id = hit.docId || hit.id;
      const score = 1 / (k + rank + 1); // rank 从 0 开始
      fused.set(id, (fused.get(id) || 0) + score);
    });
  });
  return fused;
}

// [P2-T2][P1-T1] 向量召回：优先 sqlite-vec，降级到内存 vectorStore
// [2A] 支持 options.includeExpired=true 透传至 store.searchVecKnn / store.listNoteIdsWithChunks
async function vectorRank(query, projectId, topK = 20, options = {}) {
  const embedStatus = embedder.getStatus();
  if (embedStatus.status !== 'ready') await embedder.ensurePipeline();
  if (embedder.getStatus().status !== 'ready') return { hits: [], available: false };
  const vectors = await embedder.embed([query]);
  if (!vectors.length || !vectors[0].length) return { hits: [], available: false };
  const queryVec = vectors[0];
  let hits = [];
  // [P1-T1] 优先 sqlite-vec 持久化检索
  // [P1-OOM] searchVecKnn 已直接返回 note_id；此前 listChunks 全量物化 17 万行 chunks 仅为建 chunkId→docId 映射，是高频检索路径的堆压力主源（2026-08-17 堆 OOM），禁止回退
  if (store.hasVecSupport()) {
    const vecHits = store.searchVecKnn(queryVec, topK * 2, projectId, options);
    const docMap = new Map();
    vecHits.forEach(h => {
      const docId = h.docId;
      if (!docId) return;
      const existing = docMap.get(docId);
      if (!existing || h.similarity > existing.similarity) docMap.set(docId, { docId, similarity: h.similarity });
    });
    hits = [...docMap.values()].sort((a, b) => b.similarity - a.similarity).slice(0, topK);
  }
  // 降级到内存 vectorStore
  if (!hits.length) {
    // [P1-OOM] DISTINCT note_id 查询取代 listChunks 全量物化
    const allowedDocIds = store.listNoteIdsWithChunks(projectId, options);
    hits = vectorStore.searchKnn(queryVec, topK, docId => allowedDocIds.has(docId));
  }
  return { hits, available: true, queryVec };
}

// [P2-T2] 多信号重排：时间衰减 + 图中心度 + 类型加权（附加 pureRelevance）
function multiSignalRerank(candidates, notes, scores, mode = 'hybrid') {
  const noteById = new Map(notes.map(n => [n.id, n]));
  const degree = new Map();
  notes.forEach(n => { (noteLinks(n) || []).forEach(() => degree.set(n.id, (degree.get(n.id) || 0) + 1)); });
  const now = Date.now();
  const kindWeights = { '决策': 1.15, 'SOP': 1.10, '项目背景': 1.08, '研究': 1.05, '知识': 1.0 };
  const envSessionWeight = process.env.AI_VAULT_SESSION_RERANK_WEIGHT;
  const sessionWeight = envSessionWeight !== undefined && !isNaN(parseFloat(envSessionWeight))
    ? parseFloat(envSessionWeight)
    : 0.85;

  return candidates.map(candidate => {
    const note = noteById.get(candidate.id);
    const ageDays = note?.updatedAt ? Math.max(0, (now - new Date(note.updatedAt).getTime()) / 86400000) : 365;
    const recency = 1 / (1 + ageDays / 30); // 30 天衰减一半
    const graph = 1 + Math.min((degree.get(candidate.id) || 0) / 10, 0.5);
    const kindWeight = kindWeights[note?.kind] || 1.0;
    const rrfScore = scores.get(candidate.id) || 0;
    const bm25Score = candidate.bm25Score || 0;
    const vectorScore = candidate.vectorScore || 0;
    const pureRelevance = mode === 'keyword'
      ? Math.min(bm25Score, 1)
      : (mode === 'vector' ? Math.min(vectorScore, 1) : Math.min(rrfScore * 60, 1));

    const isSession = (candidate.id && String(candidate.id).startsWith('session-')) ||
                      (candidate.title && String(candidate.title).startsWith('会话 · ')) ||
                      (note?.id && String(note.id).startsWith('session-')) ||
                      (note?.title && String(note.title).startsWith('会话 · '));

    // 归一化各信号到 0-1
    let finalScore = (0.55 * pureRelevance) + (0.15 * recency) + (0.15 * Math.min(graph - 1, 1)) + (0.15 * kindWeight / 1.15);
    if (isSession) {
      finalScore = finalScore * sessionWeight;
    }

    return {
      ...candidate,
      isSession: Boolean(isSession),
      sessionWeight: isSession ? sessionWeight : 1.0,
      pureRelevance: Number(pureRelevance.toFixed(4)),
      scores: {
        vector: Number(vectorScore.toFixed(4)),
        bm25: Number(bm25Score.toFixed(4)),
        pureRelevance: Number(pureRelevance.toFixed(4)),
        recency: Number(recency.toFixed(4)),
        graph: Number(Math.min(graph - 1, 1).toFixed(4)),
        sessionWeight: isSession ? Number(sessionWeight.toFixed(4)) : 1.0,
        final: Number(finalScore.toFixed(4))
      },
      score: finalScore
    };
  });
}

// [EvoX] citationTrace 技术性表述转译为自然语言
function humanizeHitReason(hitReason, matchedKeywords = [], matchMode = '', score = 0, options = {}) {
  if (typeof hitReason === 'object' && hitReason !== null && !Array.isArray(hitReason)) {
    options = hitReason;
    hitReason = options.hitReason || '';
    matchedKeywords = options.matchedKeywords || [];
    matchMode = options.matchMode || '';
    score = options.score || 0;
  }

  const raw = typeof hitReason === 'string' ? hitReason : '';
  let kws = Array.isArray(matchedKeywords) ? matchedKeywords : [];
  if (kws.length === 0 && raw) {
    const kwMatch = raw.match(/匹配关键词\s*\[([^\]]+)\]/);
    if (kwMatch) {
      kws = kwMatch[1].split(',').map(s => s.trim()).filter(Boolean);
    }
  }

  let mode = matchMode;
  if (!mode && raw) {
    if (raw.includes('宽泛探索召回')) mode = '宽泛探索召回';
    else if (raw.includes('精准匹配召回')) mode = '精准匹配召回';
  }

  const vectorScore = options.vectorScore ?? (raw.match(/语义相似度\s*([\d.]+)/) ? parseFloat(raw.match(/语义相似度\s*([\d.]+)/)[1]) : 0);
  const ceScore = options.ceScore ?? (raw.match(/(?:精排得分|交叉重排分)\s*([\d.]+)/) ? parseFloat(raw.match(/(?:精排得分|交叉重排分)\s*([\d.]+)/)[1]) : 0);

  let primaryDesc = '';
  if (kws.length > 0) {
    const kwFormatted = kws.slice(0, 3).map(k => `「${k}」`).join('');
    primaryDesc = `因为任务里提到了${kwFormatted}，与这条内容高度相关`;
  } else if (vectorScore > 0 || ceScore > 0 || raw.includes('语义相似度') || raw.includes('精排得分') || raw.includes('交叉重排分')) {
    primaryDesc = '内容主题和当前任务的语义高度吻合';
  } else {
    primaryDesc = '内容与当前任务的上下文高度吻合';
  }

  let suffix = '';
  if (mode === '精准匹配召回') {
    suffix = '且是精确匹配到的结果';
  } else if (mode === '宽泛探索召回') {
    suffix = '并在广泛探索中被关联召回';
  }

  let result = suffix ? `${primaryDesc}，${suffix}` : primaryDesc;
  if (raw.includes('会话类降权')) {
    const swMatch = raw.match(/会话类降权\s*(×[\d.]+)/);
    const tag = swMatch ? swMatch[1] : '×0.85';
    result += `（会话类降权 ${tag}）`;
  }
  return result;
}

// [EvoX] 检索决策过程 (topK 自适应截断与模式判定) 结构化与自然语言转译
function buildRetrievalDecision(adaptiveMeta, query = '', totalCandidates = 0, options = {}) {
  const meta = adaptiveMeta || {};
  const intent = meta.intent || 'precise';
  const chosenK = meta.chosenK ?? 0;
  const minK = meta.minK ?? (intent === 'broad' ? 6 : 3);
  const maxK = meta.maxK ?? (intent === 'broad' ? 12 : 6);
  const elbowAt = meta.elbowAt ?? null;
  const reason = meta.reason || 'max_reached';

  const q = String(query || '').trim().toLowerCase();
  const broadPatterns = [
    /速览|概览|全貌|总结|架构|设计|背景|现状|历史|规划|复盘|治理|脉络|演进|清单/,
    /\b(overview|summary|digest|architecture|design|background|roadmap|status|history|evolution|list)\b/i
  ];
  const matchedBroad = broadPatterns.some(pattern => pattern.test(q));
  const isHeuristicBroad = !options.explicitIntent && matchedBroad;

  let intentReason = '';
  if (intent === 'broad') {
    intentReason = isHeuristicBroad
      ? '根据你的问题包含概览/汇总类词汇，采用了更宽泛的检索模式'
      : (options.callerContext === 'context_pack' ? '针对上下文构建任务，采用了宽泛探索模式' : '按设定采用了宽泛探索检索模式');
  } else {
    intentReason = '针对具体明确的目标任务，采用了精准匹配检索模式';
  }

  let cutoffReason = '';
  let summary = '';

  if (reason === 'elbow_cliff_drop') {
    cutoffReason = `检索到第 ${chosenK} 条时，相关性明显下降（在第 ${elbowAt} 条后出现断崖），所以在这里停住了`;
    summary = `检索到第 ${chosenK} 条时，相关性明显下降，所以在这里停住了`;
  } else if (reason === 'retention_ratio_drop') {
    cutoffReason = `检索到第 ${chosenK} 条时，相对相关度衰减超过阈值，已自动在此截断以保证经验精准度`;
    summary = `检索到第 ${chosenK} 条时，相关性衰减过大，已自动截断以保持经验质量`;
  } else if (reason === 'max_reached') {
    if (intent === 'broad') {
      cutoffReason = `这是一个综合性问题，检索放宽到了 ${chosenK} 条以覆盖更全面的信息`;
      summary = `这是一个综合性问题，检索放宽到了 ${chosenK} 条以覆盖更全面的信息`;
    } else {
      cutoffReason = `按精准模式检索并达到了上限（${chosenK} 条），相关经验已全部呈现`;
      summary = `按精准模式检索，已为你呈现最相关的 ${chosenK} 条经验`;
    }
  } else if (reason === 'candidates_le_min_k') {
    if (chosenK === 0) {
      cutoffReason = '未检索到与当前问题足够相关的候选经验记录';
      summary = '未检索到高置信度的候选经验记录';
    } else {
      cutoffReason = `候选经验数量较少（共 ${chosenK} 条），已全部保留展示`;
      summary = `候选经验数量较少（共 ${chosenK} 条），已全部保留展示`;
    }
  } else {
    cutoffReason = `自适应筛选完成，共保留 ${chosenK} 条最相关经验`;
    summary = `已自适应检索并呈现 ${chosenK} 条经验`;
  }

  const detail = `${intentReason}；${cutoffReason}（自适应范围: ${minK}~${maxK} 条${elbowAt ? `，断崖截断点: 第 ${elbowAt} 条` : ''}）。`;

  return {
    intent,
    chosenK,
    minK,
    maxK,
    elbowAt,
    reason,
    summary,
    detail,
    intentReason,
    cutoffReason
  };
}

// [EvoX] 构建引用解释性条目 (为何命中 + 凭什么可信)
function buildCitationItem(doc, query, terms = [], mode = 'hybrid', intent = null) {
  const reasons = [];
  const matchedTerms = (terms || []).filter(t => {
    const s = String(t).toLowerCase();
    return s.length > 1 && (
      (doc.title && doc.title.toLowerCase().includes(s)) ||
      (doc.tokens && doc.tokens.includes(t)) ||
      (doc.tags && doc.tags.some(tag => tag.toLowerCase().includes(s)))
    );
  });
  if (matchedTerms.length > 0) {
    const sample = matchedTerms.slice(0, 3).join(', ');
    reasons.push(`匹配关键词 [${sample}]`);
  }
  if (doc.bm25Score && doc.bm25Score > 0.05) {
    reasons.push(`字词得分 ${(doc.bm25Score).toFixed(2)}`);
  }
  if (doc.vectorScore && doc.vectorScore > 0.1) {
    reasons.push(`语义相似度 ${(doc.vectorScore).toFixed(2)}`);
  }
  if (doc.ceScore && doc.ceScore > 0.1) {
    reasons.push(`精排得分 ${(doc.ceScore).toFixed(2)}`);
  }
  if (intent === 'broad') {
    reasons.push('宽泛探索召回');
  } else if (intent === 'precise') {
    reasons.push('精准匹配召回');
  }
  const isSession = (doc.id && String(doc.id).startsWith('session-')) ||
                    (doc.title && String(doc.title).startsWith('会话 · '));
  const envSessionWeight = process.env.AI_VAULT_SESSION_RERANK_WEIGHT;
  const sessionWeight = doc.sessionWeight ?? (
    envSessionWeight !== undefined && !isNaN(parseFloat(envSessionWeight))
      ? parseFloat(envSessionWeight)
      : 0.85
  );
  if (isSession && sessionWeight !== 1.0) {
    reasons.push(`会话类降权 ×${sessionWeight}`);
  }
  const hitReason = reasons.length > 0 ? reasons.join(' 且 ') : `${mode}综合相关度匹配`;

  const tier = doc.kindTier || 'literature';
  const tierLabels = {
    permanent: '永久经验',
    literature: '参考知识',
    fleeting: '临时记录'
  };
  const tierLabel = tierLabels[tier] || '参考知识';
  const hitCount = Number(doc.hitCount || 0);
  const helpfulCount = Number(doc.helpfulCount || 0);
  const unhelpfulCount = Number(doc.unhelpfulCount || 0);
  const totalFeedback = helpfulCount + unhelpfulCount;
  const approvalRate = totalFeedback > 0 ? Number(((helpfulCount / totalFeedback) * 100).toFixed(1)) : null;

  let trustSummary = '';
  if (helpfulCount > 0) {
    trustSummary = `已验证 · ${approvalRate}%好评 (${helpfulCount}/${totalFeedback}) · 累计复用 ${hitCount} 次`;
  } else if (tier === 'permanent') {
    trustSummary = `高信度核心经验 · 累计复用 ${hitCount} 次，暂无用户反馈`;
  } else if (doc.kind === 'SOP' || doc.kind === '决策') {
    trustSummary = `权威${doc.kind} · 累计复用 ${hitCount} 次，暂无用户反馈`;
  } else {
    trustSummary = `${tierLabel} · 累计复用 ${hitCount} 次，暂无用户反馈`;
  }

  const trustBadge = {
    tier,
    tierLabel,
    hitCount,
    helpfulCount,
    unhelpfulCount,
    approvalRate,
    summary: trustSummary
  };

  const matchMode = intent === 'broad' ? '宽泛探索召回' : (intent === 'precise' ? '精准匹配召回' : '');
  const humanHitReason = humanizeHitReason(hitReason, matchedTerms, matchMode, doc.score, {
    bm25Score: doc.bm25Score,
    vectorScore: doc.vectorScore,
    ceScore: doc.ceScore
  });

  return {
    noteId: doc.id,
    title: doc.title,
    kind: doc.kind,
    kindTier: tier,
    score: Number((doc.score || 0).toFixed(4)),
    hitReason,
    humanHitReason,
    trustBadge
  };
}

// [P2-T2] hybridRetrieve：关键词召回 + 向量召回 + RRF 融合 + 多信号重排
// mode: 'keyword' | 'vector' | 'hybrid'（默认 hybrid）
// [2A] 默认排除已失效（valid_until <= now）的笔记；支持 options.includeExpired=true 保留
async function hybridRetrieve(data, query, projectId, limit, mode = 'hybrid', options = {}) {
  await waitForVaultIndexReady(data);
  const startTime = Date.now();
  const includeExpired = options?.includeExpired === true || options?.includeExpired === '1';
  const nowIso = options?.nowIso || new Date().toISOString();
  const retrieveOpts = { ...options, includeExpired, nowIso };
  const index = ensureVaultIndex(data, retrieveOpts);
  const documents = index.documents.filter(document => !projectId || document.projectId === projectId);
  const allowed = new Set(documents.map(document => document.id));
  const trace = ['索引'];
  let kwRanking = [];
  let vecRanking = [];
  let vectorAvailable = false;

  if (mode === 'keyword' || mode === 'hybrid') {
    const coarseKwLimit = Math.max(Number(limit) || 0, 30);
    const kw = retrieveKeywordMode(data, query, projectId, coarseKwLimit, retrieveOpts);
    kwRanking = kw.candidateDocuments.map(doc => ({ docId: doc.id, rank: 0, score: doc.score, doc: kw.candidateDocuments.find(d => d.id === doc.id) }));
    // 重写 rank 索引
    kwRanking.forEach((hit, i) => { hit.rank = i; });
    trace.push('关键词召回');
  }
  if (mode === 'vector' || mode === 'hybrid') {
    const coarseVecLimit = Math.max(Number(limit) || 0, 30);
    const vec = await vectorRank(query, projectId, coarseVecLimit, retrieveOpts);
    vectorAvailable = vec.available;
    if (vec.available) {
      vecRanking = vec.hits
        .filter(hit => allowed.has(hit.docId))
        .map((hit, i) => ({ docId: hit.docId, rank: i, similarity: hit.similarity }));
      trace.push('向量召回');
    } else if (mode === 'vector') {
      // 向量模式但不可用：直接返回空
      trace.push('向量召回(不可用)');
    } else {
      trace.push('向量召回(不可用,降级)');
    }
  }

  // RRF 融合
  const rankings = [];
  if (kwRanking.length) rankings.push(kwRanking);
  if (vecRanking.length) rankings.push(vecRanking);
  const fused = rankings.length ? rrfMerge(rankings, 60) : new Map();
  if (rankings.length) trace.push('RRF融合');

  // 单模式直接用该模式分数
  const docById = new Map(documents.map(d => [d.id, d]));
  const candidateDocs = [];
  if (mode === 'keyword' && kwRanking.length) {
    kwRanking.forEach(hit => { if (allowed.has(hit.docId)) candidateDocs.push({ ...docById.get(hit.docId), bm25Score: hit.score / Math.max(1, kwRanking[0].score), vectorScore: 0 }); });
  } else if (mode === 'vector' && vecRanking.length) {
    vecRanking.forEach(hit => { if (allowed.has(hit.docId)) candidateDocs.push({ ...docById.get(hit.docId), bm25Score: 0, vectorScore: hit.similarity }); });
  } else {
    fused.forEach((rrfScore, docId) => {
      const doc = docById.get(docId);
      if (!doc) return;
      const vecHit = vecRanking.find(h => h.docId === docId);
      const kwHit = kwRanking.find(h => h.docId === docId);
      candidateDocs.push({ ...doc, bm25Score: kwHit ? kwHit.score / Math.max(1, kwRanking[0]?.score || 1) : 0, vectorScore: vecHit?.similarity || 0, rrfScore });
    });
    candidateDocs.sort((a, b) => (b.rrfScore || 0) - (a.rrfScore || 0));
  }

  // [P1-T2] 粗排放宽至 30~40，供 cross-encoder 或多信号精排
  const coarseLimit = Math.max(Math.min(Math.max(Number(limit) || 3, 1) * 4, 40), 30);
  const coarseN = candidateDocs.slice(0, coarseLimit);
  // [P1-T2] Cross-encoder 精排（可选，降级到规则重排）
  let reranked;
  const rerankerStatus = reranker.getStatus();
  if (rerankerStatus.status === 'ready' && coarseN.length > 0) {
    trace.push('cross-encoder精排');
    try {
      const pairs = coarseN.flatMap(doc =>
        doc.chunks.slice(0, 2).map(c => ({ doc, text: `${c.heading}\n${c.text}`.slice(0, 512) })));
      if (pairs.length > 0) {
        const scores = await reranker.score(query, pairs.map(p => p.text));
        const docScores = new Map();
        pairs.forEach((p, i) => {
          const prev = docScores.get(p.doc.id);
          if (prev === undefined || scores[i] > prev) docScores.set(p.doc.id, scores[i]);
        });
        reranked = coarseN.map(doc => {
          const ceScore = docScores.get(doc.id) || 0;
          return {
            ...doc,
            ceScore,
            pureRelevance: Number(ceScore.toFixed(4)),
            score: ceScore,
            scores: { ...(doc.scores || {}), ce: Number(ceScore.toFixed(4)), pureRelevance: Number(ceScore.toFixed(4)) }
          };
        }).sort((a, b) => b.ceScore - a.ceScore);
      }
    } catch (e) { console.warn('[AI Vault] reranker failed, fallback:', e.message); }
  }
  if (!reranked) {
    trace.push('规则重排(降级)');
    reranked = multiSignalRerank(coarseN, data.notes, fused, mode);
    reranked.sort((a, b) => b.score - a.score || String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }
  // [Adaptive Retrieval] 动态自适应截断（肘部检测 + 意图自适应）
  const adaptiveResult = computeAdaptiveCutoff(reranked, query, limit, {
    intent: options.intent,
    callerContext: options.callerContext
  });
  const candidateDocuments = adaptiveResult.selected;
  const retrievalDecision = buildRetrievalDecision(adaptiveResult.meta, query, reranked.length, {
    explicitIntent: options.intent,
    callerContext: options.callerContext
  });

  // [P1-T3] 置信度校准：sigmoid 替代 Math.min(topScore, 1)
  const topScore = candidateDocuments[0]?.score || 0;
  const confidence = 1 / (1 + Math.exp(-(topScore * 5 - 2.5))); // sigmoid 校准
  const found = candidateDocuments.length > 0 && confidence >= 0.35; // [P1-T6] 兜底阈值保留
  const terms = tokenize(query);

  const excerpts = found ? candidateDocuments.map(document => {
    // [P2-T2] chunk 提取：优先 token 精确匹配；无匹配时若向量召回命中该文档则返回首 chunk（已确认候选）
    const matchedChunks = document.chunks.filter(chunk => terms.some(term => chunk.tokens.includes(term)));
    const chunks = (matchedChunks.length ? matchedChunks.slice(0, 3) : (document.vectorScore > 0.5 ? document.chunks.slice(0, 1) : []))
      .map(chunk => ({ id: chunk.id, heading: chunk.heading, text: chunk.text, bytes: chunk.bytes }));
    const citation = buildCitationItem(document, query, terms, mode, adaptiveResult.meta.intent);
    return {
      id: document.id,
      title: document.title,
      kind: document.kind,
      kindTier: document.kindTier || 'literature',
      source: document.source,
      score: document.score,
      scores: document.scores,
      hitReason: citation.hitReason,
      humanHitReason: citation.humanHitReason,
      trustBadge: citation.trustBadge,
      chunks,
      bytesRead: chunks.reduce((sum, chunk) => sum + chunk.bytes, 0)
    };
  }) : [];

  const citationTrace = excerpts.map(excerpt => ({
    noteId: excerpt.id,
    title: excerpt.title,
    kind: excerpt.kind,
    kindTier: excerpt.kindTier,
    score: excerpt.score,
    hitReason: excerpt.hitReason,
    humanHitReason: excerpt.humanHitReason,
    trustBadge: excerpt.trustBadge,
    matchedChunks: excerpt.chunks.map(c => c.heading || c.id)
  }));

  const totalBytes = documents.reduce((sum, document) => sum + document.bytes, 0);
  const bytesRead = excerpts.reduce((sum, excerpt) => sum + excerpt.bytesRead, 0);
  const proof = { indexedFiles: documents.length, candidateFiles: candidateDocuments.length, extractedChunks: excerpts.reduce((sum, excerpt) => sum + excerpt.chunks.length, 0), baselineBytes: totalBytes, optimizedBytes: bytesRead, bytesAvoided: Math.max(totalBytes - bytesRead, 0), reductionPercent: totalBytes ? Math.round((1 - bytesRead / totalBytes) * 100) : 0, vectorAvailable, mode };
  trace.push('段落萃取');
  const result = {
    query: query || '',
    index: { generatedAt: index.generatedAt, documents: documents.map(({ id, title, kind, category, tags, source, bytes, hash }) => ({ id, title, kind, category, tags, source, bytes, hash })) },
    candidates: candidateDocuments.map(({ id, title, kind, category, tags, source, bytes, score, scores, pureRelevance }) => ({ id, title, kind, category, tags, source, bytes, score, scores, pureRelevance })),
    excerpts, citationTrace, proof, trace, confidence, found, mode, vectorAvailable,
    adaptive: adaptiveResult.meta,
    retrievalDecision
  };
  if (!found) result.message = 'Vault 中没有足够相关的记录，请补充笔记或更换查询词';
  store.recordUsageEvent({
    eventType: 'retrieval',
    source: options.source || '/api/retrieve',
    projectId: projectId || null,
    success: found ? 1 : 0,
    durationMs: Date.now() - startTime,
    resultCount: candidateDocuments.length,
    errorCode: found ? null : (candidateDocuments.length === 0 ? 'no_candidates' : 'low_confidence'),
    metadata: {
      candidateCount: candidateDocuments.length,
      extractedChunkCount: excerpts.reduce((sum, excerpt) => sum + excerpt.chunks.length, 0),
      bytesRead,
      bytesAvoided: proof.bytesAvoided,
      found: Boolean(found),
      mode: mode || 'hybrid',
      adaptive: adaptiveResult.meta
    }
  });
  if (projectId) {
    latestRetrievalByProject[projectId] = {
      query: query || '',
      found: Boolean(found),
      confidence,
      citationTrace,
      retrievalDecision,
      timestamp: new Date().toISOString()
    };
  }
  return result;
}

// [P1-T5][P1-T6][P1-T7] 检索入口（保留同步签名用于向后兼容；新增 mode 参数走 hybrid）
function retrieveIndexedEvidence(data, query, projectId, limit = 3) {
  // 同步调用：返回 keyword 模式结果（与 Phase 1 行为一致）
  return retrieveKeywordOnly(data, query, projectId, limit);
}
// [P2-T2] 同步 keyword-only 路径（保留给无法 await 的调用方）
function retrieveKeywordOnly(data, query, projectId, limit = 3) {
  const kw = retrieveKeywordMode(data, query, projectId, limit);
  const candidateDocuments = kw.candidateDocuments.slice(0, Math.min(Math.max(Number(limit) || 3, 1), 20));
  const confidence = Math.min(kw.bm25Score, 1);
  const found = candidateDocuments.length > 0 && confidence >= 0.35;
  const terms = kw.terms;
  const excerpts = found ? candidateDocuments.map(document => {
    const matchedChunks = document.chunks.filter(chunk => terms.some(term => chunk.tokens.includes(term)));
    const chunks = matchedChunks.slice(0, 3).map(chunk => ({ id: chunk.id, heading: chunk.heading, text: chunk.text, bytes: chunk.bytes }));
    return { id: document.id, title: document.title, kind: document.kind, source: document.source, score: document.score, chunks, bytesRead: chunks.reduce((sum, chunk) => sum + chunk.bytes, 0) };
  }) : [];
  const totalBytes = kw.documents.reduce((sum, document) => sum + document.bytes, 0);
  const bytesRead = excerpts.reduce((sum, excerpt) => sum + excerpt.bytesRead, 0);
  const proof = { indexedFiles: kw.documents.length, candidateFiles: candidateDocuments.length, extractedChunks: excerpts.reduce((sum, excerpt) => sum + excerpt.chunks.length, 0), baselineBytes: totalBytes, optimizedBytes: bytesRead, bytesAvoided: Math.max(totalBytes - bytesRead, 0), reductionPercent: totalBytes ? Math.round((1 - bytesRead / totalBytes) * 100) : 0, vectorAvailable: false, mode: 'keyword' };
  const result = { query: query || '', index: { generatedAt: kw.index.generatedAt, documents: kw.documents.map(({ id, title, kind, category, tags, source, bytes, hash }) => ({ id, title, kind, category, tags, source, bytes, hash })) }, candidates: candidateDocuments.map(({ id, title, kind, category, tags, source, bytes, score }) => ({ id, title, kind, category, tags, source, bytes, score })), excerpts, proof, trace: ['索引', '关键词召回', '段落萃取'], confidence, found, mode: 'keyword', vectorAvailable: false };
  if (!found) result.message = 'Vault 中没有足够相关的记录，请补充笔记或更换查询词';
  return result;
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
  // [P0] files（每文件 hash/noteId 追踪）此前在 P3-T1 迁移时被整表丢弃 → prior 恒空 → 每轮全量重处理；
  // 2026-08-19 回归测试 S10 暴露，store.js 已补 files_json 持久化
  const state = store.loadSyncState();
  return { files: state.files || {}, lastRunAt: state.lastRunAt || '', lastResult: state.lastResult || null };
}


function pruneProcessedInboxFiles(state, maxAgeDays = 7, maxZombieDays = 30) {
  try {
    const files = listSessionFiles();
    const now = Date.now();
    const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
    const maxZombieMs = maxZombieDays * 24 * 60 * 60 * 1000;
    let prunedCount = 0;
    let zombieCount = 0;
    let quarantinedCount = 0;
    const deadLetterDir = path.join(SESSION_INBOX_DIR, '.dead-letter');

    for (const filePath of files) {
      if (filePath.includes('.dead-letter')) continue;
      const relativePath = path.relative(SESSION_INBOX_DIR, filePath).replace(/\\/g, '/');
      const record = state.files?.[relativePath];
      try {
        const stat = fs.statSync(filePath);
        const fileAgeMs = now - stat.mtimeMs;

        if (record && record.noteId) {
          // 场景 1：已成功同步入库，超过 7 天正常清理
          if (fileAgeMs > maxAgeMs) {
            fs.unlinkSync(filePath);
            prunedCount++;
          }
        } else {
          // 场景 2：未成功提炼（解析失败/LLM超时等）
          // 超过 30 天仍未生成 noteId 的僵尸文件：隔离至 .dead-letter 目录，并发出审计告警
          if (fileAgeMs > maxZombieMs) {
            if (!fs.existsSync(deadLetterDir)) fs.mkdirSync(deadLetterDir, { recursive: true });
            const deadLetterPath = path.join(deadLetterDir, path.basename(filePath));
            fs.renameSync(filePath, deadLetterPath);
            quarantinedCount++;
            console.warn(`[session-inbox:dead-letter] Quarantined zombie session file: ${relativePath} (age: ${Math.round(fileAgeMs/86400000)}d)`);
          } else if (fileAgeMs > maxAgeMs) {
            zombieCount++;
          }
        }
      } catch {}
    }
    if (prunedCount > 0) {
      console.log(`[session-inbox] Pruned ${prunedCount} processed inbox files older than ${maxAgeDays} days`);
    }
    if (quarantinedCount > 0) {
      console.warn(`[session-inbox] Quarantined ${quarantinedCount} zombie files (> ${maxZombieDays} days) to .dead-letter directory for inspection`);
    }
  } catch (e) {
    console.warn('[session-inbox] Pruning failed:', e.message);
  }
}

function saveSyncState(state) {
  pruneProcessedInboxFiles(state);

  store.saveSyncState({ files: state.files || {}, lastRunAt: state.lastRunAt, lastResult: state.lastResult });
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
  // session-sync 的无项目提示历史上明确归属个人 Vault；它不是用户提交的笔记写入路径。
  // 用户/MCP 的写入一律使用 resolveProjectId，绝不允许走这里的兜底。
  if (!String(projectHint || '').trim()) return 'personal-vault';
  try { return resolveProjectId(data, projectHint); } catch { return 'personal-vault'; }
}

function onboardingProjectStatus(data, project) {
  return onboarding.inspectProjectOnboarding({
    project,
    notes: data.notes,
    projectsRoot: PROJECTS_ROOT,
    vaultRoot: __dirname
  });
}

function onboardingProposalFor(data, project, status) {
  if (status.complete) return null;
  const draft = onboarding.buildOnboardingProposal(project, data.notes, status);
  return store.getArchiveProposalByFingerprint(draft.fingerprint);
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
    ], { source: 'session_sync_refine', maxTokens: 700, temperature: 0.1 });
    return result.content.slice(0, 9000);
  } catch { return ''; }
}

// [P0-竞态] 互斥锁：2026-08-16 17:35Z maintenance 双发（37s 间隔两轮各 created=189，合计 378 条大笔记
// 物化直接引爆 V8 堆 OOM）的直接触发因子——与"过时快照回写吞行"同属旧状态被并发绕过的 bug 家族。
// 单进程架构下内存标志位即可互斥；被拒绝的并发请求留 session_sync_blocked 审计，用于观察双发是否复发。
let sessionSyncRunning = false;
async function runSessionSync(data, options = {}) {
  if (sessionSyncRunning) {
    store.writeAudit({ tokenId: null, tokenName: 'system', action: 'session_sync_blocked', ip: '127.0.0.1', detail: JSON.stringify({ reason: 'concurrent_sync_rejected', at: new Date().toISOString() }) });
    return { blocked: true, created: [], updated: [], skipped: 0, scanned: 0 };
  }
  sessionSyncRunning = true;
  try {
    return await runSessionSyncInner(data, options);
  } finally {
    sessionSyncRunning = false;
  }
}

async function runSessionSyncInner(data, options = {}) {
  ensureSessionInbox();
  const state = loadSyncState();
  const files = listSessionFiles();
  const created = [];
  const updated = [];
  const skipped = [];
  const affectedIds = [];
  for (const filePath of files) {
    const relativePath = path.relative(SESSION_INBOX_DIR, filePath).replace(/\\/g, '/');
    let content = '';
    try { content = fs.readFileSync(filePath, 'utf8').replace(/\0/g, '').slice(0, 120000); } catch { continue; }
    const hash = contentHash(content);
    const prior = state.files[relativePath];
    if (!options.force && prior?.hash === hash) { skipped.push(relativePath); continue; }
    const { source, projectHint } = sessionSourceAndProject(relativePath);
    const projectId = matchingProjectId(data, projectHint);
    const title = sessionTitle(relativePath, content);
    const summary = await refineSessionSummary(data, source, title, content);
    const now = new Date().toISOString();
    // [P0-fix] 去重键从内容 hash 改为相对路径（稳定会话标识）：活跃会话文件持续追加 → hash 必然漂移，
    // 旧逻辑每次漂移都新建笔记（"会话·"标题簇 189 条/次重复导入的根因）。同文件变化时按 state 记录的
    // noteId 原地更新；已被归并的旧笔记不复用，视同新建，避免复活已折叠条目。
    // [P0-v2] noteId 失效回退：8-17 部署后首轮 created=189/updated=0 的根因是 state.noteId 指向的笔记
    // 已被标题簇折叠（mergedTo 非空），而折叠幸存者是更早批次 → 189 条全部误判为新建，折叠↔重导
    // 循环未闭合。回退锚点=正文头部「> 来源：session-inbox/<相对路径>」+ source 前缀 + 未折叠三重
    // 条件，只复用当前幸存者，不会召回已折叠副本（与"避免复活已折叠条目"约束兼容）。
    let priorNote = prior?.noteId ? data.notes.find(n => n.id === prior.noteId && !n.mergedTo && !n.merged_to) : null;
    if (!priorNote) {
      const pathMarker = `session-inbox/${relativePath}\n`;
      priorNote = data.notes.find(n => !n.mergedTo && !n.merged_to && typeof n.source === 'string' && n.source.startsWith('session-sync:') && typeof n.content === 'string' && n.content.includes(`> 来源：${pathMarker}`)) || null;
    }
    if (priorNote) {
      priorNote.title = `会话 · ${source} · ${title}`;
      priorNote.content = `# 会话：${title}\n\n> 来源：session-inbox/${relativePath}\n\n> 最近同步：${now}\n\n${summary ? `## AI 提炼\n${summary}\n\n` : ''}## 原始会话\n${content}`;
      priorNote.updatedAt = now;
      priorNote.hash = store.computeContentHash(priorNote.content);
      store.saveNote(priorNote);
      store.replaceChunks(priorNote.id, chunkNote(priorNote).map(c => ({ id: c.id, heading: c.heading, text: c.text, hash: contentHash(`${priorNote.hash}:${c.heading}:${c.text.slice(0, 200)}`) })));
      if (cachedIncrementalIndex) cachedIncrementalIndex.updateNote(priorNote, 'upsert');
      affectedIds.push(priorNote.id);
      updated.push({ id: priorNote.id, title: priorNote.title, source, projectId });
      state.files[relativePath] = { hash, importedAt: now, noteId: priorNote.id };
      continue;
    }
    const note = { id: `session-${Date.now()}-${created.length}`, title: `会话 · ${source} · ${title}`, kind: '研究', category: '会话归档', projectId, tags: ['会话同步', '自动归档', `来源:${source}`], content: `# 会话：${title}\n\n> 来源：session-inbox/${relativePath}\n\n> 同步时间：${now}\n\n${summary ? `## AI 提炼\n${summary}\n\n` : ''}## 原始会话\n${content}`, source: `session-sync:${source}`, kindTier: 'literature', createdAt: now, updatedAt: now };
    note.hash = store.computeContentHash(note.content);
    data.notes.unshift(note);
    if (!data.categories.includes(note.category)) {
      data.categories.push(note.category);
    }
    store.getDb().prepare('INSERT OR IGNORE INTO categories (project_id, name) VALUES (?, ?)').run(note.projectId, note.category);
    store.saveNote(note);
    store.replaceChunks(note.id, chunkNote(note).map(c => ({ id: c.id, heading: c.heading, text: c.text, hash: contentHash(`${note.hash}:${c.heading}:${c.text.slice(0, 200)}`) })));
    if (cachedIncrementalIndex) cachedIncrementalIndex.updateNote(note, 'upsert');
    store.enqueueJob('entity-extract', { noteId: note.id }, { dedupeKey: note.id });
    affectedIds.push(note.id);
    created.push({ id: note.id, title: note.title, source, projectId });
    state.files[relativePath] = { hash, importedAt: now, noteId: note.id };
  }
  state.lastRunAt = new Date().toISOString();
  state.lastResult = { created: created.length, updated: updated.length, skipped: skipped.length, files: files.length };
  if (created.length || updated.length) {
    scheduleVectorAndLinksUpdate({ notes: [], projects: data.projects || [], rejectedLinks: [], skipAutoHandoff: true }, affectedIds);
    // [规则6] 旁路批量写入必须留审计：daily maintenance 每日触发；updated=原地更新的既有会话笔记数
    store.writeAudit({ tokenId: null, tokenName: 'system', action: 'session_sync_notes', ip: '127.0.0.1', detail: JSON.stringify({ created: created.length, updated: updated.length, skipped: skipped.length, bySource: created.concat(updated).reduce((m, c) => (m[c.source] = (m[c.source] || 0) + 1, m), {}), projects: [...new Set(created.concat(updated).map(c => c.projectId))] }) });
  }
  saveSyncState(state);
  return { inbox: SESSION_INBOX_DIR, created, updated, skipped: skipped.length, scanned: files.length, lastRunAt: state.lastRunAt };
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
        if (!archiveFilter.isIgnoredDirectory(entry.name, ARCHIVE_FILTER_CONFIG)) visit(fullPath);
        return;
      }
      if (!entry.isFile()) return;
      const extension = path.extname(entry.name).toLowerCase();
      try {
        const stat = fs.statSync(fullPath);
        const file = { fullPath, relativePath: path.relative(rootPath, fullPath).replace(/\\/g, '/'), extension, bytes: stat.size, modifiedAt: stat.mtime.toISOString() };
        if (archiveFilter.isArchivableFile(file, ARCHIVE_FILTER_CONFIG)) files.push(file);
      } catch {}
    });
  };
  visit(rootPath);
  return files;
}

function readWorkspaceText(file) {
  if (typeof file.text === 'string') return file.text.replace(/\0/g, '').slice(0, 30000);
  try { return fs.readFileSync(file.fullPath, 'utf8').replace(/\0/g, '').slice(0, 30000); } catch { return ''; }
}

function isArchivableScannedFile(file) {
  return archiveFilter.isArchivableFile(file, ARCHIVE_FILTER_CONFIG);
}

function archiveLocationLabel(type) {
  if (type === 'remote') return '远程';
  if (type === 'client-local') return '浏览器本地';
  return '本地';
}

function normaliseClientLocalFiles(rawFiles) {
  if (!Array.isArray(rawFiles) || !rawFiles.length) throw new Error('请选择至少一个安全文本文件');
  if (rawFiles.length > ARCHIVE_MAX_SCANNED_FILES) throw new Error(`单次最多上传 ${ARCHIVE_MAX_SCANNED_FILES} 个文件`);
  const paths = new Set();
  return rawFiles.map((input, index) => {
    const relativePath = archiveFilter.normaliseRelativePath(input?.relativePath);
    if (!archiveFilter.isSafeRelativePath(input?.relativePath)) throw new Error(`文件路径无效：第 ${index + 1} 项`);
    if (paths.has(relativePath.toLowerCase())) throw new Error(`上传文件路径重复：${relativePath}`);
    paths.add(relativePath.toLowerCase());
    if (typeof input?.content !== 'string') throw new Error(`文件内容无效：${relativePath}`);
    const bytes = Buffer.byteLength(input.content, 'utf8');
    // content is the source of truth. Client byte metadata can be stale or generated by
    // an older cached browser asset; rejecting the entire batch would discard valid files.
    const file = { relativePath, extension: archiveFilter.extensionFor(relativePath), bytes, modifiedAt: input.modifiedAt, text: input.content.replace(/\0/g, '').slice(0, 30000) };
    if (!isArchivableScannedFile(file)) throw new Error(`文件不符合安全归档规则：${relativePath}`);
    return file;
  });
}

function clientLocalLocation(input, folderName) {
  const hostId = String(input?.hostId || '').trim();
  const hostLabel = String(input?.hostLabel || '我的电脑').trim().slice(0, 120);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(hostId)) throw new Error('浏览器本地标识无效，请刷新页面后重试');
  if (!hostLabel) throw new Error('请填写客户端设备标签');
  return { type: 'client-local', hostId, hostLabel, rootPath: folderName };
}

function workspaceProjectFingerprint(files) {
  const hash = crypto.createHash('sha256');
  files.slice().sort((left, right) => left.relativePath.localeCompare(right.relativePath)).forEach(file => {
    hash.update(file.relativePath, 'utf8');
    hash.update('\0');
    try { hash.update(typeof file.text === 'string' ? file.text : fs.readFileSync(file.fullPath)); } catch { hash.update('<unreadable>', 'utf8'); }
    hash.update('\0');
  });
  return hash.digest('hex');
}

function workspaceProjectRoot(project) {
  return project?.location?.rootPath || project?.settings?.projectRoot || project?.sourceRoot || '';
}

function workspaceFilePriority(file) {
  return archiveFilter.filePriority(file);
}

function projectScanFromFiles(rootPath, folderName, files) {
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
  const scan = { folderName, rootPath, scannedAt: new Date().toISOString(), fingerprint: workspaceProjectFingerprint(files), fileCount: files.length, extensions, readme: readme ? readme.relativePath : '', packageInfo, runtimeHint: requirementsFile ? requirementsFile.relativePath : '', candidates: candidates.map(({ relativePath, extension, bytes, modifiedAt }) => ({ relativePath, extension, bytes, modifiedAt })) };
  Object.defineProperty(scan, 'fileContents', { value: new Map(files.map(file => [file.relativePath, readWorkspaceText(file)])), enumerable: false });
  return scan;
}

function projectScanAt(rootPath, folderName) {
  return projectScanFromFiles(rootPath, folderName, walkWorkspaceProject(rootPath));
}

function projectScan(folderName) {
  const rootPath = workspaceProjectPath(folderName);
  if (!rootPath) return null;
  try { if (!fs.statSync(rootPath).isDirectory()) return null; } catch { return null; }
  return projectScanAt(rootPath, folderName);
}

function listWorkspaceProjects() {
  let entries;
  try { entries = fs.readdirSync(PROJECTS_ROOT, { withFileTypes: true }); } catch (error) {
    if (error.code === 'ENOENT') return { projects: [], error: `项目根目录不存在：${PROJECTS_ROOT}。请设置环境变量 AI_VAULT_PROJECTS_ROOT 指向项目库目录并确保服务进程可读，或创建该目录后重试。` };
    if (error.code === 'EACCES' || error.code === 'EPERM') return { projects: [], error: `无权限读取目录 ${PROJECTS_ROOT}，请检查文件权限或 AI_VAULT_PROJECTS_ROOT 配置。` };
    return { projects: [], error: `无法读取项目根目录 ${PROJECTS_ROOT}：${error.message}` };
  }
  const folders = entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => entry.name);
  return { projects: folders.map(projectScan).filter(Boolean), error: null };
}

function normalizeRemoteHost(input) {
  const id = String(input?.id || '').trim();
  const label = String(input?.label || '').trim();
  const sshTarget = String(input?.sshTarget || '').trim();
  const allowedRoots = Array.isArray(input?.allowedRoots) ? input.allowedRoots.map(root => String(root || '').trim()).filter(Boolean) : [];
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id)) throw new Error('远程主机 ID 只能包含字母、数字、连字符和下划线');
  if (!label || label.length > 120) throw new Error('请填写不超过 120 个字符的远程主机名称');
  if (!/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._:-]+$/.test(sshTarget)) throw new Error('SSH 目标格式必须为 user@host');
  if (!allowedRoots.length || allowedRoots.some(root => !path.posix.isAbsolute(root) || root.includes('\0') || root.split('/').includes('..'))) throw new Error('远程根目录必须是安全的绝对路径');
  return { id, label, sshTarget, allowedRoots: [...new Set(allowedRoots.map(root => path.posix.normalize(root).replace(/\/$/, '') || '/'))] };
}

function loadRemoteHosts() {
  try {
    const payload = JSON.parse(fs.readFileSync(REMOTE_HOSTS_FILE, 'utf8'));
    return (Array.isArray(payload?.hosts) ? payload.hosts : []).map(normalizeRemoteHost);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    console.warn('[AI Vault] remote host configuration ignored:', error.message);
    return [];
  }
}

function saveRemoteHosts(hosts) {
  writeAtomic(REMOTE_HOSTS_FILE, { hosts: hosts.map(normalizeRemoteHost) });
}

function listFsRoots() {
  const roots = [{ id: 'local', type: 'local', hostId: LOCAL_HOST_ID, hostLabel: LOCAL_HOST_LABEL, label: `本地 · ${LOCAL_HOST_LABEL}`, rootPath: PROJECTS_ROOT }];
  loadRemoteHosts().forEach(host => host.allowedRoots.forEach((rootPath, index) => roots.push({
    id: `remote:${host.id}:${index}`, type: 'remote', hostId: host.id, hostLabel: host.label, label: `远程 · ${host.label}`, rootPath, sshTarget: host.sshTarget
  })));
  return roots;
}

function resolveFsRoot(rootId) {
  const root = listFsRoots().find(item => item.id === String(rootId || ''));
  if (!root) throw new Error('扫描位置不存在或已被移除');
  return root;
}

function safeRelativePath(subPath) {
  const normalized = String(subPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized) return '';
  if (normalized.includes('\0') || normalized.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('目录路径必须位于已配置根目录内');
  return normalized;
}

function resolveFsSelection(root, subPath) {
  const relativePath = safeRelativePath(subPath);
  if (root.type === 'remote') return { root, relativePath, rootPath: relativePath ? path.posix.join(root.rootPath, relativePath) : root.rootPath };
  const rootPath = path.resolve(root.rootPath, relativePath || '.');
  if (rootPath !== root.rootPath && !rootPath.startsWith(`${root.rootPath}${path.sep}`)) throw new Error('目录路径必须位于本地项目根目录内');
  return { root, relativePath, rootPath };
}

function remoteNode(host, remotePath, code) {
  const script = `#!/usr/bin/env bash\nset -euo pipefail\nnode -e ${JSON.stringify(code)} "$1"\n`;
  const result = spawnSync(REMOTE_SSH_BIN, ['-o', 'BatchMode=yes', host.sshTarget, 'sudo', 'bash', '-s', '--', remotePath], { input: script, encoding: 'utf8', timeout: 45000, maxBuffer: 6 * 1024 * 1024, windowsHide: true, shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(REMOTE_SSH_BIN) });
  if (result.error) throw new Error(`远程 SSH 执行失败：${result.error.message}`);
  if (result.status !== 0) throw new Error(`远程 SSH 执行失败：${String(result.stderr || result.stdout || '未知错误').trim().slice(0, 400)}`);
  try { return JSON.parse(String(result.stdout || '').trim()); } catch { throw new Error('远程主机返回了无效的扫描结果'); }
}

const REMOTE_BROWSE_NODE = String.raw`const fs=require('fs');const root=process.argv[1];try{const dirs=fs.readdirSync(root,{withFileTypes:true}).filter(e=>e.isDirectory()&&!e.isSymbolicLink()).map(e=>e.name).sort((a,b)=>a.localeCompare(b));console.log(JSON.stringify({directories:dirs}));}catch(error){console.log(JSON.stringify({error:error.message}));process.exitCode=2;}`;
const REMOTE_SCAN_NODE = String.raw`const fs=require('fs'),path=require('path'),crypto=require('crypto');const root=process.argv[1],allowed=new Set(${JSON.stringify([...ARCHIVE_ALLOWED_EXTENSIONS])}),ignoredPatterns=${JSON.stringify(archiveFilter.ignoredDirectoryPatterns(ARCHIVE_FILTER_CONFIG).map(pattern => pattern.source))}.map(source=>new RegExp(source,'i')),maxBytes=${ARCHIVE_MAX_FILE_BYTES},maxFiles=${ARCHIVE_MAX_SCANNED_FILES};const files=[];function isIgnoredDirectory(name){return ignoredPatterns.some(pattern=>pattern.test(String(name||'').toLowerCase()))}function visit(dir){if(files.length>=maxFiles)return;let entries=[];try{entries=fs.readdirSync(dir,{withFileTypes:true})}catch{return}for(const entry of entries){if(files.length>=maxFiles||entry.isSymbolicLink())continue;const full=path.join(dir,entry.name);if(entry.isDirectory()){if(!isIgnoredDirectory(entry.name))visit(full);continue}if(!entry.isFile())continue;const ext=path.extname(entry.name).toLowerCase();if(!allowed.has(ext)||/(^|\\.)env($|\\.)|\\.(pem|key|p12|pfx)$/i.test(entry.name))continue;try{const stat=fs.statSync(full);if(stat.size<=maxBytes)files.push({relativePath:path.relative(root,full).replace(/\\\\/g,'/'),extension:ext,bytes:stat.size,modifiedAt:stat.mtime.toISOString(),text:fs.readFileSync(full,'utf8').replace(/\\0/g,'').slice(0,30000)})}catch{}}}try{visit(root);console.log(JSON.stringify({files}))}catch(error){console.log(JSON.stringify({error:error.message}));process.exitCode=2}`;

function browseFsSelection(rootId, subPath) {
  const selection = resolveFsSelection(resolveFsRoot(rootId), subPath);
  if (selection.root.type === 'local') {
    let entries;
    try { entries = fs.readdirSync(selection.rootPath, { withFileTypes: true }); } catch (error) { throw new Error(`无法读取目录：${error.message}`); }
    return { ...selection, directories: entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => entry.name).sort((a, b) => a.localeCompare(b)) };
  }
  const result = remoteNode(selection.root, selection.rootPath, REMOTE_BROWSE_NODE);
  if (result.error) throw new Error(`无法读取远程目录：${result.error}`);
  return { ...selection, directories: Array.isArray(result.directories) ? result.directories : [] };
}

function scanFsSelection(rootId, subPath) {
  const selection = resolveFsSelection(resolveFsRoot(rootId), subPath);
  const folderName = path.basename(selection.rootPath);
  if (selection.root.type === 'local') {
    try { if (!fs.statSync(selection.rootPath).isDirectory()) throw new Error('不是目录'); } catch { throw new Error('本地目录不存在或无权读取'); }
    return { ...selection, scan: projectScanAt(selection.rootPath, folderName) };
  }
  const result = remoteNode(selection.root, selection.rootPath, REMOTE_SCAN_NODE);
  if (result.error || !Array.isArray(result.files)) throw new Error(`远程扫描失败：${result.error || '返回格式无效'}`);
  return { ...selection, scan: projectScanFromFiles(selection.rootPath, folderName, result.files.filter(isArchivableScannedFile).slice(0, ARCHIVE_MAX_SCANNED_FILES)) };
}

function archiveWorkspaceProject(data, folderName) {
  const scan = projectScan(folderName);
  if (!scan) throw new Error(`无法访问项目文件夹 ${folderName}：目录不存在、无权限，或不在项目根目录 ${PROJECTS_ROOT} 内`);
  return archiveScannedProject(data, scan, { location: { type: 'local', hostId: LOCAL_HOST_ID, hostLabel: LOCAL_HOST_LABEL, rootPath: scan.rootPath } });
}

function projectLocationCompleteness(location) {
  if (!location || typeof location !== 'object') return 0;
  return ['type', 'hostId', 'hostLabel', 'rootPath'].reduce((score, key) => score + (String(location[key] || '').trim() ? 1 : 0), 0);
}

function preferredProjectLocation(existingLocation, scannedLocation) {
  return projectLocationCompleteness(scannedLocation) >= projectLocationCompleteness(existingLocation)
    ? scannedLocation
    : existingLocation;
}

function archiveScannedProject(data, scan, options = {}) {
  const sourceRoot = options.sourceRoot || scan.rootPath;
  const sourceLabel = options.sourceLabel || scan.rootPath;
  const fileLabel = candidate => options.fileLabelBase ? `${options.fileLabelBase}/${candidate.relativePath}` : path.join(scan.rootPath, candidate.relativePath);
  const location = options.location || { type: 'local', hostId: LOCAL_HOST_ID, hostLabel: LOCAL_HOST_LABEL, rootPath: sourceRoot };
  const expectedProjectId = `${options.projectIdPrefix || 'workspace'}-${contentHash(`${location.hostId}\0${sourceRoot}`)}`;
  const projectHint = options.projectName || scan.packageInfo?.name || scan.folderName;
  const exactLocationMatch = activeProjects(data).find(project => (project.location?.hostId === location.hostId && workspaceProjectRoot(project) === sourceRoot) || (!project.location && workspaceProjectRoot(project) === sourceRoot) || project.id === expectedProjectId);
  // A path is only comparable on the same host.  Name-based matching may join
  // an old location-less MCP project, but must not collapse two distinct remote
  // hosts that happen to have identically named repositories.
  const sameHostCandidates = activeProjects(data).filter(project => !project.location || project.location.hostId === location.hostId);
  const resolved = exactLocationMatch || resolveProject(data, projectHint, { projects: sameHostCandidates });
  if (resolved?.ambiguous) {
    throw new Error(`项目 "${projectHint}" 匹配到多个已有项目：${resolved.candidates.map(project => `${project.name} (${project.id})`).join('、')}。请使用更精确的项目名称或先人工合并。`);
  }
  const existing = resolved || null;
  const projectId = existing?.id || expectedProjectId;
  const now = new Date().toISOString();
  const descriptionParts = [scan.packageInfo?.description, `${archiveLocationLabel(location.type)}项目：${scan.folderName}，已扫描 ${scan.fileCount} 个安全文本文件。`, scan.packageInfo?.scripts?.length ? `可用脚本：${scan.packageInfo.scripts.join(', ')}` : '', scan.runtimeHint ? `运行线索：${scan.runtimeHint}` : '', location.type === 'client-local' ? '重新同步时需在浏览器中重新选择此文件夹。' : ''].filter(Boolean);
  const selectedLocation = preferredProjectLocation(existing?.location, location);
  const projectRoot = selectedLocation?.rootPath || (options.projectRoot !== undefined ? options.projectRoot : scan.rootPath);
  const project = { ...(existing || {}), id: projectId, name: existing?.name || projectHint, description: descriptionParts.join('\n'), color: existing?.color || '#69d8e2', settings: { ...(existing?.settings || {}), projectRoot, workspaceArchiveFingerprint: scan.fingerprint, workspaceArchivedAt: now, ...(options.extraSettings || {}) }, sourceRoot: selectedLocation?.rootPath || sourceRoot, location: selectedLocation, brainEnabled: true, continuousArchive: options.continuousArchive ?? true, modelPreference: existing?.modelPreference || '默认', createdAt: existing?.createdAt || now, lastScannedAt: now, scan: { fileCount: scan.fileCount, extensions: scan.extensions, readme: scan.readme, packageInfo: scan.packageInfo, runtimeHint: scan.runtimeHint } };
  if (existing) data.projects[data.projects.indexOf(existing)] = project; else data.projects.push(project);
  const selectedPaths = new Set(scan.candidates.map(candidate => candidate.relativePath));
  const sourceTitlePrefix = `${scan.folderName} · `;
  const isSelectedSourceNote = note => {
    const title = String(note.title || '');
    return title.startsWith(sourceTitlePrefix) && selectedPaths.has(title.slice(sourceTitlePrefix.length));
  };
  data.notes = data.notes.filter(note => {
    if (note.projectId !== projectId || !normalizeTags(note.tags).includes('自动归档')) return true;
    if (!options.preserveClientArchiveSources) return false;
    // Client-local uploads are incremental: replace the summary and any re-submitted
    // source file notes, but retain prior selected files that were omitted as unchanged.
    if (normalizeTags(note.tags).includes('项目扫描')) return false;
    return !isSelectedSourceNote(note);
  });
  const summary = [
    `# 项目档案：${project.name}`,
    '',
    `> 来源：${sourceLabel}`,
    `> 位置：${archiveLocationLabel(location.type)} · ${location.hostLabel} · ${location.rootPath}`,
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
    `- 此档案由${archiveLocationLabel(location.type)}扫描生成；每条来源笔记可追溯到项目文件。`,
    location.type === 'client-local' ? '- 该位置无法由服务端重新读取；重新同步时需要在浏览器中重新选择文件夹。' : '- 重新归档只刷新带“自动归档”标签的记录，不删除人工笔记。'
  ].filter(Boolean).join('\n');
  const sourceLocation = { hostId: location.hostId, type: location.type };
  const archiveNotes = [{ id: `archive-${Date.now()}-0`, title: `项目档案 · ${project.name}`, kind: '项目背景', category: '项目档案', projectId, tags: ['自动归档', '项目扫描', `项目:${scan.folderName}`, `位置:${location.type}`], content: summary, sourceLocation, createdAt: now, updatedAt: now }];
  const archivedFiles = [];
  scan.candidates.forEach((candidate, index) => {
    const file = { ...candidate, fullPath: path.join(scan.rootPath, candidate.relativePath), text: scan.fileContents?.get(candidate.relativePath) || '' };
    const text = readWorkspaceText(file);
    if (!text.trim()) return;
    const kind = /^readme/i.test(path.basename(candidate.relativePath)) ? '项目背景' : /(^|\/)(docs?|decision|architecture|design|plan|roadmap)/i.test(candidate.relativePath) ? '研究' : '知识';
    const note = { id: `archive-${Date.now()}-${index + 1}`, title: `${scan.folderName} · ${candidate.relativePath}`, kind, category: kind === '项目背景' ? '项目档案' : '项目来源', projectId, tags: ['自动归档', `项目:${scan.folderName}`, `类型:${candidate.extension.slice(1) || 'text'}`, `位置:${location.type}`], content: `# ${candidate.relativePath}\n\n> 来源：${fileLabel(candidate)}\n\n关联档案：[[项目档案 · ${project.name}]]\n\n## 来源摘录\n${text}`, sourceLocation, createdAt: now, updatedAt: now };
    archiveNotes.push(note);
    archivedFiles.push({ relativePath: candidate.relativePath, noteId: note.id, hash: contentHash(text), archivedAt: now });
  });
  data.notes.unshift(...archiveNotes);
  archiveNotes.forEach(note => { if (!data.categories.includes(note.category)) data.categories.push(note.category); });
  return { project, scan, imported: archiveNotes.length, archivedFiles };
}

const { createClientArchiveJobs, sha256: clientArchiveHash } = require('./client-archive-jobs');
const clientArchiveJobs = createClientArchiveJobs({
  store, normaliseFiles: normaliseClientLocalFiles, validateLocation: clientLocalLocation, filter: archiveFilter,
  startSave: trackSaveStart, endSave: trackSaveEnd,
  prepare(job, files) {
    const location = JSON.parse(job.location_json);
    const scan = projectScanFromFiles(job.folder_name, job.folder_name, files);
    const subset = { projects: store.listProjects(), notes: [], categories: [] };
    const result = archiveScannedProject(subset, scan, {
      location, sourceRoot: `browser:${location.hostId}:${job.folder_name}`, projectRoot: `browser:${job.folder_name}`,
      fileLabelBase: `browser-local:${job.folder_name}`, continuousArchive: false, preserveClientArchiveSources: true
    });
    const summary = subset.notes.find(note => normalizeTags(note.tags).includes('项目扫描'));
    const oldSummary = store.getDb().prepare("SELECT id,created_at FROM notes WHERE project_id=? AND title=? AND tags_json LIKE '%项目扫描%' ORDER BY created_at LIMIT 1")
      .get(result.project.id, summary.title);
    summary.id = oldSummary?.id || `client-summary-${clientArchiveHash(result.project.id)}`;
    summary.createdAt = oldSummary?.created_at || summary.createdAt;
    return { project: result.project, summary, summaryCreated: !oldSummary, selectedPaths: scan.candidates.filter(f => scan.fileContents.get(f.relativePath)?.trim()).map(f => f.relativePath) };
  },
  buildNote(job, plan, file) {
    const location = JSON.parse(job.location_json);
    const scan = projectScanFromFiles(job.folder_name, job.folder_name, [{ relativePath: file.relative_path, text: file.text, bytes: file.bytes, extension: archiveFilter.extensionFor(file.relative_path) }]);
    const subset = { projects: [plan.project], notes: [], categories: [] };
    archiveScannedProject(subset, scan, { location, sourceRoot: `browser:${location.hostId}:${job.folder_name}`, fileLabelBase: `browser-local:${job.folder_name}`, continuousArchive: false, preserveClientArchiveSources: true });
    const note = subset.notes.find(n => !normalizeTags(n.tags).includes('项目扫描'));
    note.id = `client-source-${clientArchiveHash(`${plan.project.id}\0${file.hash}`)}`;
    // Reuse older synchronous imports too; their note hash includes the source wrapper.
    const legacy = store.getDb().prepare("SELECT id,content FROM notes WHERE project_id=? AND title=? AND tags_json LIKE '%自动归档%' ORDER BY created_at")
      .all(plan.project.id, note.title).find(n => n.content.split('## 来源摘录\n').slice(1).join('## 来源摘录\n') === file.text);
    if (legacy) note.id = legacy.id;
    return note;
  },
  afterWrite(note, project) {
    if (cachedIncrementalIndex) cachedIncrementalIndex.updateNote(note, 'upsert');
    requestBurstDataCache = null;
    pendingUpdatedNoteIds.add(note.id);
  },
  afterFinish() { scheduleVectorAndLinksUpdate(loadData(), [...pendingUpdatedNoteIds]); }
});

const GITHUB_REPO_URL_PATTERN = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9._-]{0,100})\/([A-Za-z0-9][A-Za-z0-9._-]{0,100})(?:\.git)?\/?$/;
const GITHUB_CLONE_TIMEOUT_MS = 60000;
const GITHUB_MAX_CLONE_BYTES = 500 * 1024 * 1024;
const GITHUB_RATE_WINDOW_MS = 60000;
const GITHUB_RATE_MAX_PER_WINDOW = 6;
const githubCloneLocks = new Set();
const githubCloneRateLog = [];

function githubRepoInfo(repoUrl) {
  const match = GITHUB_REPO_URL_PATTERN.exec(String(repoUrl || '').trim());
  if (!match) return null;
  return { url: `https://github.com/${match[1]}/${match[2]}`, owner: match[1], repo: match[2] };
}

function githubProjectName(value) {
  const name = String(value || '').trim();
  return /^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,60}$/.test(name) ? name : '';
}

function githubDirectorySizeBytes(directory) {
  let total = 0;
  const visit = dir => {
    if (total > GITHUB_MAX_CLONE_BYTES) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (total > GITHUB_MAX_CLONE_BYTES) return;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) { visit(fullPath); continue; }
      if (!entry.isFile()) continue;
      try { total += fs.statSync(fullPath).size; } catch {}
    }
  };
  visit(directory);
  return total;
}

function githubCloneShallow(repoUrl, targetDir) {
  const { execFile } = require('child_process');
  return new Promise((resolve, reject) => {
    execFile('git', ['clone', '--depth', '1', '--no-tags', repoUrl, targetDir], { timeout: GITHUB_CLONE_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || '').trim();
        if (error.killed || /timed? ?out/i.test(detail)) return reject(Object.assign(new Error('克隆超时（60 秒），仓库可能过大或网络受限'), { status: 504 }));
        if (/Repository not found|not found|does not exist/i.test(detail)) return reject(Object.assign(new Error('仓库不存在或为私有仓库，目前仅支持公开仓库'), { status: 404 }));
        if (/Authentication|credentials|403|Permission denied/i.test(detail)) return reject(Object.assign(new Error('仓库需要认证（私有仓库），目前仅支持公开仓库'), { status: 404 }));
        if (/Could not resolve|Connection|network|unreachable/i.test(detail)) return reject(Object.assign(new Error('无法连接 GitHub：' + detail.slice(0, 180)), { status: 502 }));
        return reject(Object.assign(new Error('克隆失败：' + (detail.slice(0, 200) || error.message)), { status: 502 }));
      }
      resolve(true);
    });
  });
}

async function withGithubClone(repoUrl, task) {
  const info = githubRepoInfo(repoUrl);
  if (!info) throw Object.assign(new Error('仅支持 GitHub 公开仓库 URL，格式：https://github.com/用户名/仓库名'), { status: 400 });
  if (githubCloneLocks.has(info.url)) throw Object.assign(new Error('该仓库正在克隆中，请稍后再试'), { status: 429 });
  const now = Date.now();
  while (githubCloneRateLog.length && now - githubCloneRateLog[0] > GITHUB_RATE_WINDOW_MS) githubCloneRateLog.shift();
  if (githubCloneRateLog.length >= GITHUB_RATE_MAX_PER_WINDOW) throw Object.assign(new Error('GitHub 克隆请求过于频繁，请 1 分钟后重试'), { status: 429 });
  githubCloneRateLog.push(now);
  githubCloneLocks.add(info.url);
  const cloneParent = path.join(store.DATA_DIR, 'temp', 'github-clones');
  fs.mkdirSync(cloneParent, { recursive: true });
  const cloneDir = fs.mkdtempSync(path.join(cloneParent, `${info.owner}-${info.repo}-`));
  try {
    await githubCloneShallow(info.url, cloneDir);
    const sizeBytes = githubDirectorySizeBytes(cloneDir);
    if (sizeBytes > GITHUB_MAX_CLONE_BYTES) throw Object.assign(new Error(`仓库过大（约 ${(sizeBytes / 1048576).toFixed(0)}MB），超过 500MB 限制`), { status: 413 });
    return await task(cloneDir, info);
  } finally {
    githubCloneLocks.delete(info.url);
    fs.rmSync(cloneDir, { recursive: true, force: true });
  }
}

function noteLinks(note) {
  const matches = String(note.content || '').matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g);
  return [...new Set([...matches].map(match => match[1].trim()).filter(Boolean))];
}

// [P1-T3] noteKeywords 复用 tokenize，保证图谱关键词与检索分词一致
function noteKeywords(note) {
  const ignored = new Set(['这个', '那个', '以及', '可以', '需要', '项目', '笔记', '知识', '使用', '关于', 'the', 'and', 'with', 'from', 'that', 'this']);
  return new Set([note.title, ...(normalizeTags(note.tags)), ...tokenize([note.title, note.content].join(' '))]
    .map(value => String(value).trim().toLowerCase())
    .filter(value => value.length > 1 && !ignored.has(value)));
}

function relatedScore(left, right, keywordCache) {
  const leftTags = new Set(normalizeTags(left.tags).map(tag => tag.toLowerCase()));
  const rightTags = normalizeTags(right.tags).map(tag => tag.toLowerCase());
  const sharedTags = rightTags.filter(tag => leftTags.has(tag));
  const leftWords = keywordCache.get(left.id) || noteKeywords(left);
  const rightWords = keywordCache.get(right.id) || noteKeywords(right);
  const sharedWords = [...rightWords].filter(word => leftWords.has(word) && word.length > 2);
  return sharedTags.length * 4 + Math.min(sharedWords.length, 3);
}

// [P2-T4] buildGraph 输出三类边：explicit（人工[[链接]]）/ semantic（autoLinks）/ suggested（关键词重叠降级）
// 性能：预计算 noteKeywords 缓存消除内层正则；semantic 与 suggested 允许跨项目，同项目 ×1.5
function buildGraph(notes, options = {}) {
  // [T9] includeSuggested=false 时跳过 suggested 边计算（/api/notes 默认不下发，前端按需懒加载）
  const includeSuggested = options.includeSuggested !== false;
  const start = Date.now();
  const titles = new Map(notes.map(note => [note.title.trim().toLowerCase(), note]));
  const links = [];
  const knownPairs = new Set();
  // [P2-T4] noteKeywords 缓存：每篇笔记只 tokenize 一次
  const keywordCache = new Map();
  notes.forEach(note => keywordCache.set(note.id, noteKeywords(note)));

  // 1. explicit 边：人工 [[链接]]（同项目或跨项目均允许，但同项目 ×1.5）
  // [P3-T3-fix] rel_type 透传：从 links 表建立 (source:target:type) → rel_type 索引，供 Live Map 着色
  // [C4] 允许调用方传入已查好的 allLinks（指纹计算已查过一次），避免重复 SQL
  const allLinks = options.allLinks || store.listLinks();
  const relTypeOf = new Map(allLinks.map(l => [`${l.source_id}:${l.target_id}:${l.type}`, l.rel_type || 'similar']));
  notes.forEach(note => {
    noteLinks(note).forEach(title => {
      const target = titles.get(title.toLowerCase());
      if (target && target.id !== note.id) {
        const key = `${note.id}:${target.id}`;
        if (knownPairs.has(key)) return;
        knownPairs.add(key);
        const sameProject = (note.projectId || 'personal-vault') === (target.projectId || 'personal-vault');
        links.push({ source: note.id, target: target.id, type: 'explicit', score: sameProject ? 15 : 10, relType: relTypeOf.get(`${key}:explicit`) || 'similar' });
      }
    });
  });

  // 2. semantic 边：[P3-T1] 改从 links 表读取（type=semantic），不再用 note.autoLinks
  const seenSemantic = new Set();
  const noteById = new Map(notes.map(n => [n.id, n]));
  allLinks.filter(l => l.type === 'semantic').forEach(link => {
    const note = noteById.get(link.source_id);
    const target = noteById.get(link.target_id);
    if (!note || !target) return;
    const key = [note.id, target.id].sort().join('::');
    if (seenSemantic.has(key)) return;
    seenSemantic.add(key);
    const explicitKey = `${note.id}:${target.id}`;
    if (knownPairs.has(explicitKey) || knownPairs.has(`${target.id}:${note.id}`)) return;
    const sameProject = (note.projectId || 'personal-vault') === (target.projectId || 'personal-vault');
    links.push({ source: note.id, target: target.id, type: 'semantic', score: Number(((link.similarity || 0.5) * (sameProject ? 12 : 8)).toFixed(2)), similarity: link.similarity, relType: link.rel_type || 'similar' });
  });

  // 3. suggested 边：关键词重叠 ≥ 4（保留作为无向量时的降级），允许跨项目
  // [M1] Top-5 并集截断：每节点（source+target 双向）按分数排序只保留 Top-5，并集策略
  if (includeSuggested) {
  const suggestedCandidates = [];
  notes.forEach((note, index) => notes.slice(index + 1).forEach(target => {
    if (knownPairs.has(`${note.id}:${target.id}`) || knownPairs.has(`${target.id}:${note.id}`)) return;
    const semanticKey = [note.id, target.id].sort().join('::');
    if (seenSemantic.has(semanticKey)) return;
    const score = relatedScore(note, target, keywordCache);
    if (score < 4) return;
    const sameProject = (note.projectId || 'personal-vault') === (target.projectId || 'personal-vault');
    suggestedCandidates.push({ source: note.id, target: target.id, type: 'suggested', score: sameProject ? Math.round(score * 1.5) : score });
  }));
  // 每节点按分数降序取 Top-5（并集：source 或 target 任一方向进入即保留）
  // 注意：O(N²) 遍历中 edge 的 source 始终在前（slice(index+1)），因此需将 edge 同时加入两端节点的候选列表
  const nodeCandidates = new Map(); // nodeId → [edge, ...]
  suggestedCandidates.forEach(edge => {
    for (const nodeId of [edge.source, edge.target]) {
      if (!nodeCandidates.has(nodeId)) nodeCandidates.set(nodeId, []);
      nodeCandidates.get(nodeId).push(edge);
    }
  });
  // 并集：一条边只要在其任一端点的 Top-5 中即被保留
  const keptEdges = new Set();
  nodeCandidates.forEach((edges, nodeId) => {
    const sorted = [...edges].sort((a, b) => b.score - a.score);
    sorted.slice(0, 5).forEach(e => keptEdges.add(e));
  });
  links.push(...keptEdges);
  }

  const explicit = links.filter(link => link.type === 'explicit').length;
  const semantic = links.filter(link => link.type === 'semantic').length;
  const suggested = links.filter(link => link.type === 'suggested').length;
  // [C4] linkCount 复杂度修复：一次遍历 links 累计度数，替代每节点 O(L) 的 filter（原 O(N·L)）
  const connectionCounts = new Map();
  links.forEach(link => {
    connectionCounts.set(link.source, (connectionCounts.get(link.source) || 0) + 1);
    connectionCounts.set(link.target, (connectionCounts.get(link.target) || 0) + 1);
  });
  return {
    nodes: notes.map(note => ({
      id: note.id,
      title: note.title || '无标题',
      category: note.category || '未分类',
      kind: note.kind || '知识',
      projectId: note.projectId || 'personal-vault',
      tags: normalizeTags(note.tags),
      linkCount: connectionCounts.get(note.id) || 0,
      autoLinkCount: (note.autoLinks || []).length,
      updatedAt: note.updatedAt
    })),
    links,
    meta: { generatedIn: Date.now() - start, explicit, semantic, suggested, visibleLinks: explicit + semantic, hiddenLinks: suggested }
  };
}

// [C4] 指纹缓存包装：同一数据状态下的重复构图直接命中缓存（/api/graph 全量重算实测 3.4s 级）
function buildGraphCached(notes, options, cacheKey) {
  const allLinks = store.listLinks();
  const fingerprint = graphCache.fingerprintOf(notes, allLinks);
  const cached = graphCache.get(cacheKey, fingerprint);
  if (cached) return cached;
  const graph = buildGraph(notes, { ...options, allLinks });
  graphCache.set(cacheKey, fingerprint, graph);
  return graph;
}

// [P1-T7] getMemoryContext 改用 retrieveIndexedEvidence 的 excerpts 组装 Context Pack
function getMemoryContext(data, query, limit, projectId) {
  const retrieval = retrieveIndexedEvidence(data, query, projectId, limit);
  const noteById = new Map(data.notes.map(note => [note.id, note]));
  return retrieval.excerpts.map(excerpt => {
    const note = noteById.get(excerpt.id);
    return {
      id: excerpt.id,
      title: excerpt.title,
      kind: excerpt.kind || '知识',
      category: note?.category || '未分类',
      projectId: note?.projectId || 'personal-vault',
      tags: note ? normalizeTags(note.tags) : [],
      content: excerpt.chunks.map(chunk => chunk.text).join('\n\n'),
      links: note ? noteLinks(note) : [],
      updatedAt: note?.updatedAt || '',
      relevance: excerpt.score,
      matchedTerms: []
    };
  });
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

const GZIP_MIN_BYTES = 16384;
function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  // [C6] 大响应 gzip：客户端声明 Accept-Encoding 且体积超阈值时压缩；未声明则明文回退
  const acceptEncoding = String((res.req && res.req.headers && res.req.headers['accept-encoding']) || '');
  if (/\bgzip\b/i.test(acceptEncoding) && Buffer.byteLength(payload, 'utf8') >= GZIP_MIN_BYTES) {
    const compressed = zlib.gzipSync(payload);
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Length', compressed.length);
    return res.end(compressed);
  }
  res.end(payload);
}

function getDatabaseHealth() {
  try {
    const probe = store.getDb().prepare('SELECT 1 AS ok').get();
    return { ok: probe?.ok === 1 };
  } catch (_) {
    return { ok: false };
  }
}

function buildSystemOverview(data, projectId) {
  const projects = activeProjects(data);
  // [C5] 笔记侧统计改 SQL 聚合（store.getOverviewNoteStats），不再遍历全量 notes；
  // 快照 diff 验证：改动前后 /api/system/overview 响应逐字段一致（artifacts/overview-before/after.json）
  const noteAgg = store.getOverviewNoteStats();
  const perProject = new Map(noteAgg.perProject.map(row => [row.project_id, row]));
  const communityCounts = noteAgg.communityCounts;

  const settings = modelSettings(data);
  const embedStatus = embedder.getStatus();
  const vectorStatus = vectorStore.getStatus();
  const selectedProjectId = projectId || undefined;

  return {
    stats: {
      totalNotes: noteAgg.totalNotes,
      totalProjects: projects.length,
      totalTags: noteAgg.totalTags,
      totalKinds: noteAgg.totalKinds,
      projectStats: projects.map(project => ({
        id: project.id,
        name: project.name,
        noteCount: perProject.get(project.id)?.note_count || 0,
        updatedAt: perProject.get(project.id)?.updated_at || project.updatedAt || project.createdAt || null
      })),
      communityCounts
    },
    proposals: {
      projectId: selectedProjectId || null,
      proposals: [],
      retired: true
    },
    model: {
      activeConnectionId: settings.activeConnectionId,
      connections: settings.connections.map(publicModelConnection)
    },
    index: {
      vectorStatus: embedStatus.status === 'ready' && vectorStatus.backend !== 'none' ? 'ready' : 'unavailable',
      vectorBackend: vectorStatus.backend,
      vectorChunkCount: vectorStatus.chunkCount,
      vectorDimension: vectorStatus.dimension,
      embedderModel: embedStatus.model
    },
    usage: store.getUsageSummary({ range: '7d', project: selectedProjectId, recentLimit: 8 })
  };
}

function parseJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES, options = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let firstChunkAt = null;
    const startedAt = Date.now();
    const report = status => {
      try { options.onMetrics?.({ bodyBytes: total, bodyReadMs: Date.now() - startedAt, firstByteMs: firstChunkAt === null ? null : firstChunkAt - startedAt, stage: status }); } catch {}
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      report('body_failed');
      reject(error);
    };
    const complete = value => {
      if (settled) return;
      settled = true;
      report('body_complete');
      resolve(value);
    };

    const encoding = (req.headers['content-encoding'] || '').toLowerCase();
    let stream = req;
    if (encoding.includes('gzip')) {
      const gunzip = zlib.createGunzip();
      gunzip.on('error', fail);
      stream = req.pipe(gunzip);
    } else if (encoding.includes('deflate')) {
      const inflate = zlib.createInflate();
      inflate.on('error', fail);
      stream = req.pipe(inflate);
    }

    stream.on('data', chunk => {
      if (settled) return;
      if (firstChunkAt === null) firstChunkAt = Date.now();
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        const err = new Error(`Payload Too Large: 请求体大小超过上限 (${maxBytes} bytes)`);
        err.statusCode = 413;
        fail(err);
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      if (settled) return;
      if (chunks.length === 0) return complete({});
      try {
        const rawBuffer = Buffer.concat(chunks, total);
        const decoded = rawBuffer.toString('utf8');
        complete(JSON.parse(decoded));
      } catch {
        fail(new Error('Invalid JSON'));
      }
    });
    req.on('aborted', () => fail(new Error('请求体上传提前中断')));
    req.on('error', fail);
  });
}
function parseRawBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) { req.pause(); const err = new Error(`Payload Too Large: 请求体超过大小上限 (${maxBytes} bytes)`); err.statusCode = 413; reject(err); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function parseMultipartImport(buffer, contentType) {
  const match = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!match) throw new Error('multipart boundary is required');
  const boundary = `--${match[1] || match[2]}`;
  const raw = buffer.toString('latin1');
  const fields = {};
  for (const part of raw.split(boundary).slice(1, -1)) {
    const section = part.replace(/^\r?\n|\r?\n--?\r?\n?$/g, '');
    const split = section.indexOf('\r\n\r\n');
    if (split < 0) continue;
    const header = section.slice(0, split);
    const value = section.slice(split + 4).replace(/\r\n$/, '');
    const name = header.match(/name="([^"]+)"/i)?.[1];
    if (!name) continue;
    const filename = header.match(/filename="([^"]*)"/i)?.[1] || '';
    fields[name] = filename ? { filename, content: Buffer.from(value, 'latin1') } : Buffer.from(value, 'latin1').toString('utf8');
  }
  return fields;
}

const VERSIONED_PUBLIC_ASSETS = new Set(['archive-filter.js', 'client-directory-scan.js', 'client-local-upload.js', 'client-archive-history.js', 'usage-panel.js', 'progress-map-ui.js', 'progress-map-ui.css', 'model-pool-ui.js']);

function publicAssetVersion(assetName) {
  if (!VERSIONED_PUBLIC_ASSETS.has(assetName)) return '';
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, assetName))).digest('hex').slice(0, 12);
  } catch {
    return '';
  }
}

function renderVersionedIndex(content) {
  return content.toString('utf8').replace(/__ASSET_VERSION_([A-Za-z0-9._-]+)__/g, (_marker, assetName) => publicAssetVersion(assetName) || 'unavailable');
}

function serveStatic(req, res, pathname) {
  if (pathname.startsWith('/api/')) {
    return sendJson(res, 404, { error: 'API route not found', path: pathname });
  }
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
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.end(renderVersionedIndex(fallback));
      });
      return;
    }
    res.setHeader('Content-Type', mime[path.extname(filePath)] || 'application/octet-stream');
    const extension = path.extname(filePath);
    if (extension === '.html') {
      // .html 保持 no-store：保证重启/发版后前端立即拿到新版本（apiContractVersion 校验依赖此约定）
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      res.end(renderVersionedIndex(content));
      return;
    } else {
      // 版本化 JS 用内容哈希 URL：可长期缓存且内容变化后 URL 自动变化；其余资源保留 ETag revalidate。
      const etag = `"${crypto.createHash('sha1').update(content).digest('hex')}"`;
      res.setHeader('ETag', etag);
      const requestedVersion = new URL(req.url, 'http://localhost').searchParams.get('v');
      const contentVersion = crypto.createHash('sha256').update(content).digest('hex').slice(0, 12);
      const isVersionedAsset = extension === '.js' && VERSIONED_PUBLIC_ASSETS.has(requested) && requestedVersion === contentVersion;
      res.setHeader('Cache-Control', isVersionedAsset ? 'public, max-age=31536000, immutable' : 'no-cache');
      if (String(req.headers['if-none-match'] || '') === etag) {
        res.statusCode = 304;
        return res.end();
      }
    }
    res.end(content);
  });
}

// [P1-T1] 字段白名单（复用 /api/notes/batch 逻辑，供 import 复用）
function sanitizeNoteInput(item, index, data, fallbackProjectId, now) {
  const title = String(item.title || `导入笔记 ${index + 1}`).slice(0, 160);
  const kind = String(item.kind || '知识');
  const category = String(item.category || '项目资料').slice(0, 60);
  const projectId = data.projects.some(project => project.id === item.projectId) ? item.projectId : fallbackProjectId;
  return {
    id: `note-${Date.now()}-${index}`,
    title,
    kind,
    category,
    projectId,
    tags: normalizeTags(item.tags).slice(0, 12),
    pin: item.pin === true,
    content: String(item.content || '').slice(0, 120000),
    createdAt: item.createdAt || now,
    updatedAt: item.updatedAt || now
  };
}

function migrateStoredLocations() {
  const data = loadData();
  let migratedProjects = 0;
  let migratedNotes = 0;
  let unresolvedLegacyProjects = 0;
  for (const project of data.projects) {
    const rootPath = workspaceProjectRoot(project);
    if (!rootPath || project.location || project.settings?.locationMigration?.status === 'unresolved') continue;
    const isFilesystemPath = path.isAbsolute(rootPath) || path.posix.isAbsolute(rootPath);
    if (!isFilesystemPath) {
      project.settings = { ...(project.settings || {}), locationMigration: { status: 'unresolved', reason: 'legacy_non_filesystem_import_root', rootHint: rootPath } };
      unresolvedLegacyProjects += 1;
      store.updateProjectLocation(project.id, null, project.settings);
      continue;
    }
    project.location = { type: 'local', hostId: LOCAL_HOST_ID, hostLabel: LOCAL_HOST_LABEL, rootPath };
    migratedProjects += 1;
    store.updateProjectLocation(project.id, project.location, project.settings);
    const affectedNotes = store.updateNotesSourceLocation(project.id, { hostId: LOCAL_HOST_ID, type: 'local' });
    migratedNotes += affectedNotes;
    for (const note of data.notes) {
      if (note.projectId === project.id && !note.sourceLocation) {
        note.sourceLocation = { hostId: LOCAL_HOST_ID, type: 'local' };
      }
    }
  }
  if (!migratedProjects && !unresolvedLegacyProjects) return;
  store.writeAudit({ tokenId: null, tokenName: 'system', action: 'location_migration', ip: '127.0.0.1', detail: JSON.stringify({ migratedProjects, migratedNotes, unresolvedLegacyProjects, hostId: LOCAL_HOST_ID }) });
  console.log(`[AI Vault] migrated location metadata for ${migratedProjects} project(s); marked ${unresolvedLegacyProjects} legacy import(s) unresolved`);
}

migrateStoredLocations();

const DEBUG = process.env.AI_VAULT_DEBUG === '1' || process.env.DEBUG === '1';
const server = http.createServer(async (req, res) => {
  const startedAt = process.hrtime.bigint();
  // [M3] url.parse() → new URL()（消除 DEP0169 警告）
  const parsedUrl = new URL(req.url, 'http://localhost');
  const rawPathname = parsedUrl.pathname;
  const isApiPath = rawPathname === '/api' || rawPathname.startsWith('/api/');
  const pathname = isApiPath ? (rawPathname.replace(/\/+$/, '') || '/') : rawPathname;
  const query = Object.fromEntries(parsedUrl.searchParams);
  const method = req.method.toUpperCase();
  // [debug] 响应结束时打印请求日志（受 AI_VAULT_DEBUG=1 控制）
  if (DEBUG) {
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
      const tokenHdr = req.headers['x-vault-token'];
      const tokenTag = tokenHdr ? `${tokenHdr.slice(0, 8)}…` : 'no-token';
      console.log(`[vault] ${method} ${pathname} → ${res.statusCode} ${ms.toFixed(1)}ms (token=${tokenTag} ip=${req.socket.remoteAddress})`);
    });
  }
  // [P1-T1] CORS 收紧：仅允许无 Origin（本地 curl/MCP）或 localhost/null/127.0.0.1
  const origin = req.headers.origin;
  const allowedOrigin = !origin || origin === 'null' ||
    origin === `http://localhost:${PORT}` ||
    origin === `https://localhost:${PORT}` ||
    origin === `http://127.0.0.1:${PORT}` ||
    origin === `https://127.0.0.1:${PORT}` ||
    (USE_TLS && origin === `https://${BIND_HOST}:${PORT}`);
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin ? (origin || (USE_TLS ? `https://localhost:${PORT}` : `http://localhost:${PORT}`)) : 'null');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-vault-token');
  if (method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  // [P3-T2] 多 token 认证 + scope 校验 + 审计 + 限流
  let authInfo = null;

  // Readiness endpoint: intentionally unauthenticated for the local watchdog.
  // Keep this payload free of paths, tokens, and database contents.
  if (pathname === '/api/health' && method === 'GET') {
    const db = getDatabaseHealth();
    // [OOM 预警] 2026-08-16 17:37Z V8 堆 OOM 崩溃（better-sqlite3 .all() 大结果集物化）后新增：
    // 崩溃前趋势预警替代崩溃后取证；数值摘要不含路径/token/库内容，保持本端点既有安全约束。
    const mem = process.memoryUsage();
    return sendJson(res, db.ok ? 200 : 503, {
      ok: db.ok,
      service: 'ai-vault',
      version: BUILD_VERSION,
      pid: process.pid,
      startedAt: SERVER_STARTED_AT,
      apiContractVersion: API_CONTRACT_VERSION,
      memory: { heapUsedMb: Math.round(mem.heapUsed / 1048576), heapTotalMb: Math.round(mem.heapTotal / 1048576), rssMb: Math.round(mem.rss / 1048576) },
      db,
      pendingActiveMissingChunks: getPendingActiveMissingChunks()
    });
  }

  // Legacy liveness endpoint retained for existing local launchers.
  if (pathname === '/api/ping' && method === 'GET') {
    return sendJson(res, 200, { ok: true, service: 'ai-vault' });
  }


  if (pathname.startsWith('/api/')) {
    const authHeader = req.headers['authorization'];
    const token = req.headers['x-vault-token'] || (authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader);
    authInfo = store.findTokenByValue(token);
    if (!authInfo) {
      store.writeAudit({ action: 'auth_failed', ip: req.socket.remoteAddress, detail: `path=${pathname} method=${method}` }); // [P3-T2] 认证失败入审计
      return sendJson(res, 401, { error: 'Unauthorized: missing or invalid token' });
    }
    // [P3-T2] 限流：每 token 每 IP 60 req/min 滑动窗口
    const rlKey = `${authInfo.id}:${req.socket.remoteAddress}`;
    const now = Date.now();
    const hits = (rateLimitMap.get(rlKey) || []).filter(t => now - t < 60000);
    if (hits.length >= RATE_LIMIT_PER_MIN) {
      store.writeAudit({ tokenId: authInfo.id, tokenName: authInfo.name, action: 'rate_limited', ip: req.socket.remoteAddress, detail: pathname });
      res.setHeader('Retry-After', '60');
      return sendJson(res, 429, { error: 'Too Many Requests', retryAfter: 60 });
    }
    hits.push(now);
    rateLimitMap.set(rlKey, hits);
    // [P3-T2] scope 拦截：write/admin 才能写，admin 才能删/管理 token
    const isWrite = method === 'POST' || method === 'PUT' || method === 'DELETE';
    const isAdminOnly = pathname.startsWith('/api/tokens') || pathname.startsWith('/api/audit') || pathname.startsWith('/api/health/vectors') || pathname === '/api/sync/git' || pathname === '/api/maintenance/low-value-scan' || pathname === '/api/maintenance/freshness-scan' || pathname === '/api/maintenance/archive-queue' || (pathname === '/api/progress-map/backfill' && method === 'POST') || pathname.startsWith('/api/archive/proposals') && method === 'DELETE';
    if (isWrite && !['write', 'admin'].includes(authInfo.scope)) {
      store.writeAudit({ tokenId: authInfo.id, tokenName: authInfo.name, action: 'forbidden_write', ip: req.socket.remoteAddress, detail: pathname });
      return sendJson(res, 403, { error: 'Forbidden: write scope required' });
    }
    if (isAdminOnly && authInfo.scope !== 'admin') {
      store.writeAudit({ tokenId: authInfo.id, tokenName: authInfo.name, action: 'forbidden_admin', ip: req.socket.remoteAddress, detail: pathname });
      return sendJson(res, 403, { error: 'Forbidden: admin scope required' });
    }
  }

  // Admit/poll before the legacy full-data loader. No archive work in HTTP handlers.
  if (pathname === '/api/fs/client-jobs' || pathname.startsWith('/api/fs/client-jobs/')) {
    let deadline;
    try {
      if (!['write', 'admin'].includes(authInfo.scope)) return sendJson(res, 403, { error: 'write scope required' });
      deadline = setTimeout(() => {
        if (!res.writableEnded) sendJson(res, 408, { error: '任务请求超过 25 秒，请先查询任务状态' });
        req.destroy();
      }, 25000);
      const parts = pathname.split('/').slice(4);
      if (!parts.length && method === 'POST') return sendJson(res, 202, clientArchiveJobs.create(await parseJsonBody(req, 512 * 1024), authInfo.id));
      const [id, operation, batchId] = parts;
      if (parts.length === 1 && method === 'GET') return sendJson(res, 200, clientArchiveJobs.status(id, authInfo.id));
      if (parts.length === 2 && operation === 'seal' && method === 'POST') return sendJson(res, 202, clientArchiveJobs.seal(id, authInfo.id));
      if (parts.length === 3 && operation === 'batches' && method === 'POST') return sendJson(res, 202, clientArchiveJobs.upload(id, batchId, await parseJsonBody(req, 8 * 1024 * 1024), authInfo.id));
      return sendJson(res, 404, { error: '任务接口不存在' });
    } catch (error) {
      if (!res.writableEnded) return sendJson(res, error.statusCode || error.status || 400, { error: error.message });
    } finally { clearTimeout(deadline); }
    return;
  }

  // ── [Phase 2] 使用统计 REST APIs ──
  if (pathname === '/api/usage/summary' && method === 'GET') {
    try {
      const summary = store.getUsageSummary({ range: query.range, project: query.project, from: query.from, to: query.to });
      return sendJson(res, 200, summary);
    } catch (error) {
      return sendJson(res, 500, { error: error.message || '获取使用统计失败' });
    }
  }
  if (pathname === '/api/usage/timeseries' && method === 'GET') {
    try {
      const timeseries = store.getUsageTimeseries({ range: query.range, groupBy: query.groupBy, project: query.project });
      return sendJson(res, 200, timeseries);
    } catch (error) {
      return sendJson(res, 500, { error: error.message || '获取时序统计失败' });
    }
  }
  if (pathname === '/api/usage/breakdown' && method === 'GET') {
    try {
      const breakdown = store.getUsageBreakdown({ range: query.range, groupBy: query.groupBy, project: query.project });
      return sendJson(res, 200, breakdown);
    } catch (error) {
      return sendJson(res, 500, { error: error.message || '获取事件细分失败' });
    }
  }
  if (pathname === '/api/usage/recent' && method === 'GET') {
    try {
      const recent = store.getRecentUsageEvents({ limit: query.limit, project: query.project });
      return sendJson(res, 200, { items: recent });
    } catch (error) {
      return sendJson(res, 500, { error: error.message || '获取最近事件失败' });
    }
  }

  if (pathname === '/api/health/vectors' && method === 'GET') {
    const chunkIds = String(query.chunkId || '').split(',').map(value => value.trim()).filter(Boolean);
    const result = store.checkVectorConsistency({
      noteId: query.noteId || undefined,
      chunkIds
    });
    const healthy = result.mismatches.length === 0 && result.orphanedInVec.length === 0 && result.orphanedInChunks.length === 0;
    const failures = store.listVectorSyncFailures({ unresolvedOnly: true, limit: 100 });
    return sendJson(res, 200, { healthy, initialization: { ...vectorInitializationState }, failures, pendingActiveMissingChunks: getPendingActiveMissingChunks(), ...result });
  }

  if (pathname === '/api/system/vector-health' && method === 'GET') {
    const failures = store.listVectorSyncFailures({ unresolvedOnly: true, limit: 100 });
    return sendJson(res, 200, { ...vectorHealth.health(), initialization: { ...vectorInitializationState }, failures, pendingActiveMissingChunks: getPendingActiveMissingChunks() });
  }

  if (pathname === '/api/system/run-self-healing' && method === 'POST') {
    const limit = Number(query.limit) || 32;
    const result = await runIdleVectorSelfHealing(limit);
    return sendJson(res, 200, { success: true, ...result });  }

  // Repair directly from persisted chunks, before loading the note snapshot.
  // One pass, bounded inference, backup first; failures are persisted and visible.
  if (pathname === '/api/index/rebuild-vectors' && method === 'POST') {
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      const body = await parseJsonBody(req);
      if (body.force) throw new Error('强制全量重嵌入不受支持，请使用增量检查/修复');
      const ids = store.getDb().prepare("SELECT n.id FROM notes n WHERE trim(COALESCE(n.id,''))<>'' AND (n.valid_until IS NULL OR n.valid_until>?) AND NOT EXISTS(SELECT 1 FROM chunks c WHERE c.note_id=n.id)").all(new Date().toISOString());
      const chunkPlan = ids.map(row => {
        const note=store.getNote(row.id);
        return {id:row.id,title:note.title,chunkIds:chunkNote(note).map(c=>c.id)};
      });
      const prepareAndRepair = async () => {
        let chunkBackupPath = null;
        if(body.dryRun !== true && ids.length) {
          chunkBackupPath=path.join(store.DATA_DIR, `vector-chunks-backup-${Date.now()}.db`);
          await store.getDb().backup(chunkBackupPath);
          for(const row of ids) {
            if(controller.signal.aborted) break;
            store.getDb().transaction(()=>{
              const note=store.getNote(row.id);
              if(!note || !isNoteActive(note)) return;
              if(store.getDb().prepare('SELECT 1 FROM chunks WHERE note_id=? LIMIT 1').get(note.id)) return;
              const hash=contentHash(note.content);
              store.replaceChunks(note.id,chunkNote(note).map(c=>({id:c.id,heading:c.heading,text:c.text,hash:contentHash(`${hash}:${c.heading}:${c.text.slice(0,200)}`)})));
            }).immediate();
            await new Promise(resolve=>setImmediate(resolve));
          }
        }
        const result=await vectorHealth.repair({dryRun:body.dryRun===true,batchSize:body.batchSize,maxBatches:body.maxBatches,signal:controller.signal,lockHeld:body.dryRun!==true,backupPath:chunkBackupPath});
        return {...result,chunkBackupPath,chunkPlan,plannedNewChunks:chunkPlan.reduce((sum,n)=>sum+n.chunkIds.length,0)};
      };
      const result=body.dryRun===true ? await prepareAndRepair() : await vectorHealth.exclusive(prepareAndRepair);
      return sendJson(res,200,{success:true,...result,vectorResult:{total:result.after?.coverage?.actual ?? result.before.coverage.actual,added:result.processed||0,removed:0,backend:'sqlite-vec'},embedderStatus:embedder.getStatus()});
    } catch(error) {
      vectorHealth.failure('', 'api_repair', error);
      return sendJson(res, 500, { error:error.message, embedderStatus:embedder.getStatus() });
    }
  }

  // The Index page only needs metadata.  Do this before loadData() so opening
  // the page cannot deserialize every note body or build the full token index.
  if (pathname === '/api/index' && method === 'GET' && query.summary === '1') {
    const summary = store.getIndexSummary();
    const embedStatus = embedder.getStatus();
    const vecStatus = vectorStore.getStatus();
    const persisted = vectorHealth.health();
    const vectorReady = persisted.extensionLoaded && persisted.coverage?.actual > 0;
    return sendJson(res, 200, {
      ...summary,
      vectorStatus: vectorReady ? (embedStatus.status === 'ready' ? 'ready' : 'deferred') : 'unavailable',
      vectorBackend: vectorReady ? 'sqlite-vec' : vecStatus.backend,
      vectorDimension: persisted.dimension,
      vectorChunkCount: persisted.coverage?.actual || 0,
      vectorHealth: persisted,
      embedderModel: embedStatus.model
    });
  }

  if (pathname === '/api/notes' && method === 'GET' && query.summary === '1') {
    return sendJson(res, 200, store.getNotesSummary(String(query.project || '').trim()));
  }

  // [C3] 归档问题清单：SQL 侧计算，供 MCP get_archive_queue 使用，避免拉取全量 notes（46MB 级）
  if (pathname === '/api/notes/issues' && method === 'GET') {
    return sendJson(res, 200, store.getNoteIssues(String(query.project || '').trim()));
  }

  // The first page only needs an empty inbox placeholder.  Generating archive
  // suggestions requires a full graph and is deferred to the Inbox view.
  if (pathname === '/api/inbox' && method === 'GET' && query.summary === '1') {
    return sendJson(res, 200, { suggestions: [], deferred: true });
  }

  // Chat configuration and supplied text requests never load the notes snapshot.
  if (pathname.startsWith('/api/model-config') || ['/api/model/analyze-import', '/api/model/suggest-tags'].includes(pathname)) {
    try {
    const data = { modelSettings: await modelPool.settings() };
  if (pathname === '/api/model-config' && method === 'GET') {
    return sendJson(res, 200, await modelPool.settings());
  }
  if (pathname === '/api/model-config' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const saved = await modelPool.save(body);
      data.modelSettings = { activeConnectionId: saved.activeConnectionId, connections: saved.connections };
      return sendJson(res, 200, saved);
    } catch (error) { return sendJson(res, 400, { error: error.message || '模型设置保存失败' }); }
  }
  if (pathname === '/api/model-config/test' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const result = await callConfiguredModel(data, body.connectionId, [{ role: 'user', content: 'Reply with exactly: ok' }], {
        source: body.model ? '/api/model-config/test-model' : '/api/model-config/test',
        single: true,
        maxTokens: 48,
        temperature: 0,
        overrideModel: body.model !== undefined ? String(body.model).trim() : undefined,
        overrideBaseUrl: body.baseUrl ? String(body.baseUrl).trim() : undefined,
        overrideApiKey: body.apiKey ? String(body.apiKey).trim() : undefined
      });
      return sendJson(res, 200, {
        success: true,
        connection: result.connection,
        reply: (result.content || '').trim().slice(0, 240),
        durationMs: result.durationMs
      });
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
      const result = await callConfiguredModel(data, body.connectionId, [{ role: 'system', content: '你是谨慎的本地知识归档助手。只根据提供的文件作答；无法判断时留空。' }, { role: 'user', content: prompt }], { source: '/api/model/analyze-import', json: true, maxTokens: 1800 });
      const analysis = parseModelJson(result.content);
      return sendJson(res, 200, { success: true, connection: result.connection, analysis });
    } catch (error) { return sendJson(res, 400, { error: error.message || '资料分析失败' }); }
  }
  // [suggest-tags] 轻量标签建议：只接收 { connectionId, title, content }，仅返回 { tags }，复用 parseModelJson 清洗
  if (pathname === '/api/model/suggest-tags' && method === 'POST') {
    const t0 = Date.now();
    let body = {};
    try {
      body = await parseJsonBody(req);
      const title = String(body.title || '').trim().slice(0, 200);
      const content = String(body.content || '').trim().slice(0, 4000);
      if (!title && !content) {
        store.recordUsageEvent({ eventType: 'tag_suggest', source: '/api/model/suggest-tags', projectId: body.projectId, success: 0, durationMs: Date.now() - t0, resultCount: 0, errorCode: 'validation' });
        return sendJson(res, 400, { error: '标题和内容不能同时为空' });
      }
      const prompt = `请为以下知识库内容生成 3-8 个标签。要求：简体中文；贴合内容主题；避免"笔记"这类过于宽泛的词；仅返回 JSON 数组（例如 ["标签1","标签2"]），不要输出任何其他内容。\n\n标题：${title || '（无）'}\n\n内容：\n${content || '（无）'}`;
      const result = await callConfiguredModel(data, body.connectionId, [{ role: 'system', content: '你是谨慎的本地知识归档助手。只根据提供的内容生成标签，仅返回 JSON 数组。' }, { role: 'user', content: prompt }], { source: '/api/model/suggest-tags', projectId: body.projectId, json: true, maxTokens: 300 });
      const parsed = parseModelJson(result.content);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tags) ? parsed.tags : [];
      const tags = [...new Set(list.map(String).map(tag => tag.trim()).filter(Boolean))].slice(0, 8);
      if (!tags.length) throw new Error('模型未返回可用标签');
      store.recordUsageEvent({ eventType: 'tag_suggest', source: '/api/model/suggest-tags', projectId: body.projectId, success: 1, durationMs: Date.now() - t0, resultCount: tags.length, metadata: { addedTags: tags.length } });
      return sendJson(res, 200, { success: true, tags });
    } catch (error) {
      store.recordUsageEvent({ eventType: 'tag_suggest', source: '/api/model/suggest-tags', projectId: body?.projectId, success: 0, durationMs: Date.now() - t0, resultCount: 0, errorCode: classifyModelError(error) });
      return sendJson(res, 400, { error: error.message || '标签生成失败' });
    }
  }
    } catch (error) { return sendJson(res, 500, { error: error.message || '模型池初始化失败' }); }
  }

  if (pathname === '/api/sync/bridge/status' && method === 'GET') {
    try {
      const stats = store.getBridgeIngestStats(10);
      return sendJson(res, 200, {
        ok: true,
        supportedTools: ['codex', 'trae', 'hermes', 'antigravity'],
        quota: bridgeQuotaTracker.snapshot(),
        ...stats
      });
    } catch (error) {
      return sendJson(res, 500, { error: error.message || 'Bridge status failed' });
    }
  }

  if (pathname === '/api/sync/bridge/ingest' && method === 'POST') {
    const nowMs = Date.now();
    const tokenKey = authInfo ? authInfo.id : req.socket.remoteAddress;
    const bridgeHits = (bridgePushRateMap.get(tokenKey) || []).filter(h => nowMs - h.time < 60000);
    if (bridgeHits.length >= BRIDGE_PUSH_RATE_LIMIT_PER_MIN) {
      store.writeAudit({
        tokenId: authInfo ? authInfo.id : null,
        tokenName: authInfo ? authInfo.name : 'anonymous',
        action: 'bridge_ingest_rate_limited',
        ip: req.socket.remoteAddress,
        resourceId: 'bridge-ingest',
        detail: `rate limit exceeded: ${bridgeHits.length} reqs/min`
      });
      res.setHeader('Retry-After', '60');
      return sendJson(res, 429, { error: 'Too Many Requests: bridge ingest rate limit exceeded', retryAfter: 60 });
    }
    const contentLength = parseInt(req.headers['content-length'] || '0', 10);
    const recentBytes = bridgeHits.reduce((acc, h) => acc + (h.bytes || 0), 0);
    if (recentBytes + contentLength > BRIDGE_PUSH_MAX_BYTES_PER_MIN) {
      store.writeAudit({
        tokenId: authInfo ? authInfo.id : null,
        tokenName: authInfo ? authInfo.name : 'anonymous',
        action: 'bridge_ingest_bandwidth_limited',
        ip: req.socket.remoteAddress,
        resourceId: 'bridge-ingest',
        detail: `bandwidth limit exceeded: ${((recentBytes + contentLength) / 1024 / 1024).toFixed(1)} MB/min`
      });
      res.setHeader('Retry-After', '60');
      return sendJson(res, 429, { error: 'Too Many Requests: bridge ingest bandwidth limit exceeded', retryAfter: 60 });
    }
    bridgeHits.push({ time: nowMs, bytes: contentLength });
    bridgePushRateMap.set(tokenKey, bridgeHits);

    trackSaveStart();
    try {
      const body = await parseJsonBody(req, 50 * 1024 * 1024);
      const items = Array.isArray(body?.items) ? body.items : [];
      if (!items.length) {
        return sendJson(res, 400, { error: 'items array is required' });
      }
      if (items.length > 200) {
        return sendJson(res, 400, { error: 'Maximum 200 items per bridge ingest request' });
      }

      const db = store.getDb();
      let projects = store.loadProjects();
      if (Array.isArray(bridgeRoutingConfig.newProjectsToEnsure) && bridgeRoutingConfig.newProjectsToEnsure.length) {
        const existingIds = new Set(projects.map(p => p.id));
        let insertedProject = false;
        for (const p of bridgeRoutingConfig.newProjectsToEnsure) {
          if (!p?.id || existingIds.has(p.id)) continue;
          db.prepare(`
            INSERT OR IGNORE INTO projects (id, name, description, color, brain_enabled, continuous_archive, model_preference, settings_json, location_json, merged_into, created_at)
            VALUES (?, ?, ?, ?, 1, 0, '默认', '{}', ?, NULL, ?)
          `).run(p.id, p.name || p.id, p.description || '', p.color || '#38bdf8', JSON.stringify(p.location || null), new Date().toISOString());
          insertedProject = true;
        }
        if (insertedProject) projects = store.loadProjects();
      }

      const metaNotes = store.loadProfileNoteMetadata();
      const useVector = embedder.getStatus().status === 'ready';
      if (bridgeProfileCache.isStale(metaNotes.length)) {
        await bridgeProfileCache.build({ projects, notes: metaNotes, computeCentroids: useVector, config: bridgeRoutingConfig });
      }

      const settings = await modelPool.settings();
      const syncRow = db.prepare('SELECT ai_refinement FROM sync_settings WHERE id = 1').get();
      const aiRefinementEnabled = syncRow ? Boolean(syncRow.ai_refinement) : true;

      const llmJudge = settings.activeConnectionId ? async (payload) => {
        const candidateText = (payload.candidates || []).map(c =>
          `- id=${c.id}, name=${c.name}, score=${c.score}, summary=${String(c.coreSummary || '').replace(/\s+/g, ' ').slice(0, 220)}`
        ).join('\n');
        const resModel = await callConfiguredModel(
          { modelSettings: settings },
          settings.activeConnectionId,
          [
            { role: 'system', content: '你是项目路由裁决器。仅从候选项目列表中选择最匹配的一项；若均不匹配或不确定，返回 confidence < 0.5。严格输出 JSON：{"projectId":"<id>","confidence":0.0,"reason":"..."}' },
            { role: 'user', content: `标题：${payload.title}\n摘要：\n${payload.excerpt}\n\n候选项目：\n${candidateText}` }
          ],
          { source: 'bridge_tier2_judge', json: true, maxTokens: 250, temperature: 0.1 }
        );
        const cleaned = String(resModel.content || '').replace(/^```json\s*|\s*```$/g, '').trim();
        return JSON.parse(cleaned);
      } : null;

      const batchId = routingEngine.generateBatchId('bridge');
      let created = 0;
      let updated = 0;
      let skippedDedup = 0;
      let skippedUnchanged = 0;
      let skippedLowValue = 0;
      let refinedCount = 0;
      const byTier = { tier1: 0, tier2: 0, tier3: 0 };
      const byProject = {};
      const affectedIds = [];
      const results = [];

      for (const rawItem of items) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const sourceTool = String(rawItem.sourceTool || rawItem.source || 'bridge').trim().toLowerCase().slice(0, 40) || 'bridge';
        const rawContent = String(rawItem.rawContent ?? rawItem.content ?? '').replace(/\0/g, '').slice(0, 100000);
        const sourceSessionId = String(rawItem.sourceSessionId || rawItem.sessionId || rawItem.id || '').trim() || store.computeContentHash(rawContent).slice(0, 16);
        const itemTitle = String(rawItem.title || sourceSessionId).trim().slice(0, 140);

        const lv = routingEngine.isLowValueInput({
          ...rawItem,
          title: itemTitle,
          content: rawContent,
          summary: rawContent,
          source: sourceTool
        }, { mode: 'session' });
        if (lv.lowValue) {
          skippedLowValue++;
          results.push({ sourceTool, sourceSessionId, status: 'skipped_low_value', reason: lv.reason });
          continue;
        }

        const route = await routingEngine.routeItem({
          ...rawItem,
          title: itemTitle,
          sourceTool,
          content: rawContent,
          summary: rawContent
        }, {
          projects,
          notes: metaNotes,
          config: bridgeRoutingConfig,
          profileCache: bridgeProfileCache,
          embedder,
          llmJudge,
          quotaTracker: bridgeQuotaTracker,
          useVector
        });

        const sourceSessionKey = `${sourceTool}:${sourceSessionId}`;
        const existing = store.findActiveNoteBySessionKey(sourceSessionKey);
        const rawContentHash = store.computeContentHash(rawContent);

        if (existing && existing.derivedFrom && existing.derivedFrom.rawContentHash === rawContentHash) {
          skippedUnchanged++;
          results.push({ sourceTool, sourceSessionId, noteId: existing.id, projectId: existing.projectId, tier: route.tier, status: 'skipped_unchanged' });
          continue;
        }

        const targetProjectId = (existing && route.tier === 'tier3') ? existing.projectId : route.projectId;

        const refineDecision = routingEngine.shouldRefineSession({
          prevContentHash: existing?.derivedFrom?.rawContentHash || '',
          prevRawLength: existing?.derivedFrom?.rawLength || 0,
          prevRefinedAt: existing?.derivedFrom?.lastRefinedAt || null,
          newContentHash: rawContentHash,
          newRawLength: rawContent.length,
          quotaTracker: bridgeQuotaTracker
        });

        let aiSummary = '';
        let refinedThisTurn = false;
        if (aiRefinementEnabled && settings.activeConnectionId && refineDecision.refine) {
          aiSummary = await refineSessionSummary(
            { modelSettings: settings, syncSettings: { aiRefinement: true } },
            sourceTool,
            itemTitle,
            rawContent
          );
          if (aiSummary) {
            bridgeQuotaTracker.consumeRefineSession();
            refinedThisTurn = true;
            refinedCount++;
          }
        } else if (existing?.content) {
          const prevMatch = String(existing.content).match(/## AI 提炼\n([\s\S]*?)(?=\n## 原始会话)/);
          if (prevMatch && prevMatch[1]) aiSummary = prevMatch[1].trim();
        }

        const nowIso = new Date().toISOString();
        const noteTitle = itemTitle.startsWith('会话 ·') ? itemTitle : `会话 · ${sourceTool} · ${itemTitle}`;
        const wsDisplay = rawItem.workspacePath || rawItem.cwd || rawItem.gitRepoRoot || '';
        const finalContent = [
          `# 会话：${itemTitle}`,
          '',
          `> 来源：bridge:${sourceTool}/${sourceSessionId}`,
          wsDisplay ? `> 工作区：\`${String(wsDisplay).slice(0, 300)}\`` : null,
          `> 路由：${route.tier} (${route.confidence}) · ${route.reason}`,
          `> 批次：\`${batchId}\` · 同步时间：${nowIso}`,
          '',
          aiSummary ? `## AI 提炼\n${aiSummary}\n` : null,
          `## 原始会话\n${rawContent}`
        ].filter(line => line !== null).join('\n').slice(0, 120000);

        const finalHash = store.computeContentHash(finalContent);
        if (!existing) {
          const dupId = store.findNoteIdByHash(targetProjectId, finalHash);
          if (dupId) {
            skippedDedup++;
            results.push({ sourceTool, sourceSessionId, noteId: dupId, projectId: targetProjectId, tier: route.tier, status: 'skipped_dedup' });
            continue;
          }
        }

        const existingCleanTags = Array.isArray(existing?.tags)
          ? existing.tags.filter(t => !String(t).startsWith('batch:') && !String(t).startsWith('auto-routed:'))
          : [];
        const mergedTags = [...new Set([
          ...existingCleanTags,
          '会话同步',
          '自动桥接',
          `来源:${sourceTool}`,
          ...route.routeTags,
          `batch:${batchId}`,
          ...(Array.isArray(rawItem.tags) ? rawItem.tags.map(t => String(t).trim()).filter(Boolean) : [])
        ])].slice(0, 20);

        const noteId = existing ? existing.id : `bridge-${sourceTool}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        const note = {
          id: noteId,
          title: noteTitle,
          kind: ['决策', 'SOP', '项目背景', '研究', '知识'].includes(rawItem.kind) ? rawItem.kind : (existing?.kind || '研究'),
          category: existing?.category || '会话归档',
          projectId: targetProjectId,
          tags: mergedTags,
          pin: Boolean(existing?.pin),
          content: finalContent,
          source: `bridge-ingest:${sourceTool}`,
          kindTier: existing?.kindTier || 'literature',
          createdAt: existing?.createdAt || rawItem.createdAt || nowIso,
          updatedAt: nowIso,
          hash: finalHash,
          derivedFrom: {
            sourceSessionKey,
            sourceTool,
            sourceSessionId,
            rawContentHash,
            rawLength: rawContent.length,
            lastRefinedAt: refinedThisTurn ? nowIso : (existing?.derivedFrom?.lastRefinedAt || null),
            batchId,
            routeTier: route.tier,
            routeConfidence: route.confidence,
            routeSignal: route.matchedSignal || null,
            workspacePath: wsDisplay || null
          }
        };

        store.saveNote(note);
        db.prepare('INSERT OR IGNORE INTO categories (project_id, name) VALUES (?, ?)').run(note.projectId, note.category);
        store.replaceChunks(note.id, chunkNote(note).map(c => ({
          id: c.id,
          heading: c.heading,
          text: c.text,
          hash: contentHash(`${finalHash}:${c.heading}:${c.text.slice(0, 200)}`)
        })));
        if (cachedIncrementalIndex) cachedIncrementalIndex.updateNote(note, 'upsert');
        store.enqueueJob('entity-extract', { noteId: note.id }, { dedupeKey: note.id });
        affectedIds.push(note.id);

        if (existing) updated++;
        else created++;
        byTier[route.tier] = (byTier[route.tier] || 0) + 1;
        byProject[note.projectId] = (byProject[note.projectId] || 0) + 1;
        results.push({
          sourceTool,
          sourceSessionId,
          noteId: note.id,
          projectId: note.projectId,
          tier: route.tier,
          confidence: route.confidence,
          refined: refinedThisTurn,
          status: existing ? 'updated' : 'created'
        });
      }

      if (affectedIds.length) {
        scheduleVectorAndLinksUpdate({ notes: [], projects, rejectedLinks: [], skipAutoHandoff: true }, affectedIds);
      }

      store.writeAudit({
        tokenId: authInfo ? authInfo.id : null,
        tokenName: authInfo ? authInfo.name : 'bridge',
        action: 'bridge_ingest_batch',
        resourceId: batchId,
        ip: req.socket.remoteAddress,
        detail: JSON.stringify({
          batchId,
          processed: items.length,
          created,
          updated,
          skippedDedup,
          skippedUnchanged,
          skippedLowValue,
          refinedCount,
          byTier,
          byProject
        })
      });

      try {
        store.recordUsageEvent({
          eventType: 'archive',
          source: '/api/sync/bridge/ingest',
          success: 1,
          resultCount: created + updated,
          metadata: { batchId, created, updated, skippedDedup, skippedUnchanged, skippedLowValue, refinedCount }
        });
      } catch (_) {}

      return sendJson(res, 200, {
        success: true,
        batchId,
        processed: items.length,
        created,
        updated,
        skippedDedup,
        skippedUnchanged,
        skippedLowValue,
        refinedCount,
        byTier,
        byProject,
        quota: bridgeQuotaTracker.snapshot(),
        results
      });
    } catch (error) {
      const status = error.statusCode || 400;
      return sendJson(res, status, { error: error.message || 'Bridge ingest failed' });
    } finally {
      trackSaveEnd();
    }
  }
  // ── Progress Map REST APIs（阶段 2）──
  if (pathname === '/api/progress-map' || pathname.startsWith('/api/progress-map/')) {
    const projects = store.listProjects();
    const data = { projects: projects.length ? projects : loadData().projects };
  if (pathname === '/api/progress-map' && method === 'GET') {
    try {
      const payload = buildProgressMapPayload(data, query, req, query.includeMarkdown === '1');
      return sendJson(res, 200, payload);
    } catch (error) {
      return sendJson(res, error.statusCode || 400, { error: error.message || '读取进程地图失败' });
    }
  }
  if (pathname === '/api/progress-map/export' && method === 'GET') {
    try {
      const payload = buildProgressMapPayload(data, query, req, true);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="PROGRESS_MAP.md"');
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      return res.end(payload.markdown || '');
    } catch (error) {
      return sendJson(res, error.statusCode || 400, { error: error.message || '导出进程地图失败' });
    }
  }
  if (pathname === '/api/progress-map/refresh' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const date = body.date ? String(body.date) : progressMap.todayInTimeZone(PROGRESS_MAP_TIMEZONE);
      if (!progressMap.isValidDate(date)) return sendJson(res, 400, { error: 'date must be YYYY-MM-DD' });
      const projectId = body.projectId ? resolveProjectId(data, body.projectId) : null;
      const result = await runProgressMapForDate(date, {
        projectId,
        force: body.force === true,
        trigger: 'manual',
        usageSource: 'progress_map_manual',
        tokenInfo: authInfo,
        ip: req.socket.remoteAddress
      });
      store.writeAudit({
        tokenId: authInfo?.id,
        tokenName: authInfo?.name,
        action: 'progress_map_refresh',
        ip: req.socket.remoteAddress,
        detail: JSON.stringify({ date, projectId, force: body.force === true, results: result.results.map(item => ({ projectId: item.projectId, status: item.status })) })
      });
      return sendJson(res, 200, { success: true, ...result });
    } catch (error) {
      return sendJson(res, error.statusCode || 400, { error: error.message || '刷新日进展失败' });
    }
  }
  if (pathname === '/api/progress-map/backfill' && method === 'POST') {
    if (authInfo.scope !== 'admin') return sendJson(res, 403, { error: 'Forbidden: admin scope required' });
    try {
      const body = await parseJsonBody(req);
      const today = progressMap.todayInTimeZone(PROGRESS_MAP_TIMEZONE);
      const to = body.to ? String(body.to) : today;
      const from = body.from ? String(body.from) : progressMap.addDays(to, -29);
      if (!progressMap.isValidDate(from) || !progressMap.isValidDate(to)) return sendJson(res, 400, { error: 'from/to must be YYYY-MM-DD' });
      if (from > to) return sendJson(res, 400, { error: 'from must be <= to' });
      if (progressMap.diffDays(from, to) + 1 > progressMap.MAX_RANGE_DAYS) return sendJson(res, 400, { error: `date range exceeds ${progressMap.MAX_RANGE_DAYS} days` });
      const requestedProjects = Array.isArray(body.projectIds) && body.projectIds.length
        ? body.projectIds.map(value => resolveProjectId(data, value))
        : activeProjects(data).map(project => project.id);
      const projects = activeProjects(data).filter(project => requestedProjects.includes(project.id));
      if (!projects.length) return sendJson(res, 400, { error: '没有可回填的活跃项目' });
      const bounds = progressMap.rangeBounds(from, to, PROGRESS_MAP_TIMEZONE);
      const notesByProject = {};
      for (const project of projects) {
        notesByProject[project.id] = store.listNotesForProjectInRange(project.id, bounds);
      }
      const estimate = progressMap.estimateBackfill({ projects, notesByProject, from, to, timeZone: PROGRESS_MAP_TIMEZONE });
      const dryRun = body.dryRun !== false;
      if (dryRun) {
        store.writeAudit({
          tokenId: authInfo?.id,
          tokenName: authInfo?.name,
          action: 'progress_map_backfill',
          ip: req.socket.remoteAddress,
          detail: JSON.stringify({ dryRun: true, from, to, estimate })
        });
        return sendJson(res, 200, { success: true, dryRun: true, from, to, estimate });
      }
      const maxCallsPerDay = Math.min(PROGRESS_MAP_DAILY_LLM_CAP, Math.max(1, Number(body.maxCallsPerDay) || PROGRESS_MAP_DAILY_LLM_CAP));
      const jobs = [];
      for (const project of projects) {
        for (const chunk of splitProgressDateRange(from, to, 31)) {
          const job = store.enqueueJob('progress-map-backfill', {
            projectId: project.id,
            from: chunk.from,
            to: chunk.to,
            timeZone: PROGRESS_MAP_TIMEZONE,
            maxCallsPerDay
          }, { dedupeKey: `progress-map-backfill:${project.id}:${chunk.from}:${chunk.to}` });
          jobs.push({ projectId: project.id, from: chunk.from, to: chunk.to, ...job });
        }
      }
      store.writeAudit({
        tokenId: authInfo?.id,
        tokenName: authInfo?.name,
        action: 'progress_map_backfill',
        ip: req.socket.remoteAddress,
        detail: JSON.stringify({ dryRun: false, from, to, jobs: jobs.map(job => job.id), estimate })
      });
      return sendJson(res, 202, { success: true, dryRun: false, from, to, jobs, estimate });
    } catch (error) {
      return sendJson(res, error.statusCode || 400, { error: error.message || '启动历史回填失败' });
    }
  }
  {
    const backfillMatch = pathname.match(/^\/api\/progress-map\/backfill\/([^/]+)$/);
    if (backfillMatch && method === 'GET') {
      const job = store.getJob(decodeURIComponent(backfillMatch[1]));
      if (!job) return sendJson(res, 404, { error: 'Backfill job not found' });
      const payload = job.payload || {};
      let progress = null;
      if (payload.projectId && payload.from && payload.to) {
        const total = progressMap.diffDays(payload.from, payload.to) + 1;
        const done = store.countDailyProgressInRange(payload.projectId, payload.from, payload.to);
        progress = { done, total };
      }
      return sendJson(res, 200, { ...job, progress });
    }
  }
  {
    const dailyMatch = pathname.match(/^\/api\/progress-map\/daily\/([^/]+)\/(\d{4}-\d{2}-\d{2})$/);
    if (dailyMatch && method === 'PUT') {
      try {
        const projectId = resolveProjectId(data, decodeURIComponent(dailyMatch[1]));
        const date = dailyMatch[2];
        if (!progressMap.isValidDate(date)) return sendJson(res, 400, { error: 'date must be YYYY-MM-DD' });
        const body = await parseJsonBody(req);
        const editedSummary = String(body.editedSummary === undefined ? body.edited_summary : body.editedSummary || '');
        if (editedSummary.length > 2000) return sendJson(res, 400, { error: 'editedSummary must be <= 2000 characters' });
        const existing = store.getDailyProgress(projectId, date);
        if (body.expectedUpdatedAt && existing && existing.updatedAt !== body.expectedUpdatedAt) {
          return sendJson(res, 409, { error: 'Daily progress changed since it was loaded', current: existing });
        }
        const item = store.saveEditedDailyProgress({
          projectId,
          date,
          editedSummary,
          isLocked: body.isLocked !== false && body.is_locked !== false,
          editedBy: authInfo?.id || authInfo?.name || 'manual'
        });
        store.writeAudit({
          tokenId: authInfo?.id,
          tokenName: authInfo?.name,
          action: 'progress_daily_edit',
          resourceId: `${projectId}:${date}`,
          ip: req.socket.remoteAddress,
          detail: JSON.stringify({ projectId, date, isLocked: item.isLocked, length: editedSummary.length })
        });
        return sendJson(res, 200, { success: true, item });
      } catch (error) {
        return sendJson(res, error.statusCode || 400, { error: error.message || '编辑日进展失败' });
      }
    }
  }
  {
    const unlockMatch = pathname.match(/^\/api\/progress-map\/daily\/([^/]+)\/(\d{4}-\d{2}-\d{2})\/lock$/);
    if (unlockMatch && method === 'DELETE') {
      try {
        const projectId = resolveProjectId(data, decodeURIComponent(unlockMatch[1]));
        const date = unlockMatch[2];
        const changes = store.unlockDailyProgress(projectId, date);
        store.writeAudit({
          tokenId: authInfo?.id,
          tokenName: authInfo?.name,
          action: 'progress_daily_unlock',
          resourceId: `${projectId}:${date}`,
          ip: req.socket.remoteAddress,
          detail: JSON.stringify({ projectId, date, changes })
        });
        return sendJson(res, 200, { success: true, isLocked: false, changes });
      } catch (error) {
        return sendJson(res, error.statusCode || 400, { error: error.message || '解锁日进展失败' });
      }
    }
  }
  if (pathname === '/api/progress-map/plans/reorder' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const projectId = resolveProjectId(data, body.projectId || body.project_id);
      const orderedIds = Array.isArray(body.orderedIds) ? body.orderedIds.map(String).filter(Boolean) : [];
      if (!orderedIds.length) return sendJson(res, 400, { error: 'orderedIds is required' });
      const changes = store.reorderPlanItems(projectId, orderedIds);
      store.writeAudit({
        tokenId: authInfo?.id,
        tokenName: authInfo?.name,
        action: 'progress_plan_reorder',
        ip: req.socket.remoteAddress,
        detail: JSON.stringify({ projectId, count: orderedIds.length, changes })
      });
      return sendJson(res, 200, { success: true, changes });
    } catch (error) {
      return sendJson(res, error.statusCode || 400, { error: error.message || '调整计划排序失败' });
    }
  }
  if (pathname === '/api/progress-map/plans' && method === 'GET') {
    try {
      const projectId = query.project ? resolveCompatProjectId(data, query.project, '/api/progress-map/plans', req) : null;
      const projectIds = projectId ? [projectId] : activeProjects(data).map(project => project.id);
      const items = store.listPlanItemsForProjects(projectIds, query.status);
      return sendJson(res, 200, { items, projectId });
    } catch (error) {
      return sendJson(res, error.statusCode || 400, { error: error.message || '读取计划项失败' });
    }
  }
  if (pathname === '/api/progress-map/plans' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const projectId = resolveProjectId(data, body.projectId || body.project_id);
      const title = String(body.title || '').trim();
      if (!title) return sendJson(res, 400, { error: 'title is required' });
      if (title.length > 200) return sendJson(res, 400, { error: 'title must be <= 200 characters' });
      const item = store.createPlanItem({
        projectId,
        title,
        status: body.status,
        progressNote: body.progressNote !== undefined ? body.progressNote : body.progress_note,
        remainingGaps: body.remainingGaps !== undefined ? body.remainingGaps : body.remaining_gaps,
        priority: body.priority,
        sortOrder: body.sortOrder !== undefined ? body.sortOrder : body.sort_order,
        targetDate: body.targetDate !== undefined ? body.targetDate : body.target_date
      });
      store.writeAudit({
        tokenId: authInfo?.id,
        tokenName: authInfo?.name,
        action: 'progress_plan_create',
        resourceId: item.id,
        ip: req.socket.remoteAddress,
        detail: JSON.stringify({ projectId, title: item.title, status: item.status })
      });
      return sendJson(res, 201, { success: true, item });
    } catch (error) {
      return sendJson(res, error.statusCode || 400, { error: error.message || '创建计划项失败' });
    }
  }
  {
    const planMatch = pathname.match(/^\/api\/progress-map\/plans\/([^/]+)$/);
    if (planMatch && method === 'PUT') {
      try {
        const id = decodeURIComponent(planMatch[1]);
        const existing = store.getPlanItem(id);
        if (!existing) return sendJson(res, 404, { error: 'Plan item not found' });
        const body = await parseJsonBody(req);
        const item = store.updatePlanItem(id, {
          title: body.title,
          status: body.status,
          progressNote: body.progressNote !== undefined ? body.progressNote : body.progress_note,
          remainingGaps: body.remainingGaps !== undefined ? body.remainingGaps : body.remaining_gaps,
          priority: body.priority,
          sortOrder: body.sortOrder !== undefined ? body.sortOrder : body.sort_order,
          targetDate: body.targetDate !== undefined ? body.targetDate : body.target_date
        });
        store.writeAudit({
          tokenId: authInfo?.id,
          tokenName: authInfo?.name,
          action: 'progress_plan_update',
          resourceId: id,
          ip: req.socket.remoteAddress,
          detail: JSON.stringify({ projectId: item.projectId, oldStatus: existing.status, newStatus: item.status })
        });
        return sendJson(res, 200, { success: true, item });
      } catch (error) {
        return sendJson(res, error.statusCode || 400, { error: error.message || '更新计划项失败' });
      }
    }
    if (planMatch && method === 'DELETE') {
      try {
        const id = decodeURIComponent(planMatch[1]);
        const existing = store.getPlanItem(id);
        if (!existing) return sendJson(res, 404, { error: 'Plan item not found' });
        const changes = store.deletePlanItem(id);
        store.writeAudit({
          tokenId: authInfo?.id,
          tokenName: authInfo?.name,
          action: 'progress_plan_delete',
          resourceId: id,
          ip: req.socket.remoteAddress,
          detail: JSON.stringify({ projectId: existing.projectId, title: existing.title, changes })
        });
        return sendJson(res, 200, { success: true, changes });
      } catch (error) {
        return sendJson(res, error.statusCode || 400, { error: error.message || '删除计划项失败' });
      }
    }
  }
  if (pathname === '/api/progress-map/suggestions' && method === 'GET') {
    try {
      const projectId = query.project ? resolveCompatProjectId(data, query.project, '/api/progress-map/suggestions', req) : null;
      const items = store.listPlanSuggestions({ projectId, status: query.status || 'pending' });
      return sendJson(res, 200, { items, projectId });
    } catch (error) {
      return sendJson(res, error.statusCode || 400, { error: error.message || '读取计划建议失败' });
    }
  }
  {
    const applyMatch = pathname.match(/^\/api\/progress-map\/suggestions\/([^/]+)\/apply$/);
    if (applyMatch && method === 'POST') {
      try {
        const result = store.applyPlanSuggestion(decodeURIComponent(applyMatch[1]), {
          tokenId: authInfo?.id,
          tokenName: authInfo?.name
        });
        if (!result) return sendJson(res, 404, { error: 'Pending suggestion not found' });
        store.writeAudit({
          tokenId: authInfo?.id,
          tokenName: authInfo?.name,
          action: 'progress_plan_suggestion_apply',
          resourceId: result.suggestion.id,
          ip: req.socket.remoteAddress,
          detail: JSON.stringify({ planItemId: result.item.id, status: result.item.status })
        });
        return sendJson(res, 200, { success: true, ...result });
      } catch (error) {
        return sendJson(res, error.statusCode || 400, { error: error.message || '采纳建议失败' });
      }
    }
    const dismissMatch = pathname.match(/^\/api\/progress-map\/suggestions\/([^/]+)\/dismiss$/);
    if (dismissMatch && method === 'POST') {
      try {
        const changes = store.dismissPlanSuggestion(decodeURIComponent(dismissMatch[1]));
        if (!changes) return sendJson(res, 404, { error: 'Pending suggestion not found' });
        store.writeAudit({
          tokenId: authInfo?.id,
          tokenName: authInfo?.name,
          action: 'progress_plan_suggestion_dismiss',
          resourceId: decodeURIComponent(dismissMatch[1]),
          ip: req.socket.remoteAddress,
          detail: JSON.stringify({ changes })
        });
        return sendJson(res, 200, { success: true, changes });
      } catch (error) {
        return sendJson(res, error.statusCode || 400, { error: error.message || '忽略建议失败' });
      }
    }
  }
  }
  const tLoad0 = Date.now();
  const data = loadRequestBurstData(method);
  const loadDataMs = Date.now() - tLoad0;
  if (pathname === '/api/system/overview' && method === 'GET') {
    try {
      const projectId = query.project ? resolveCompatProjectId(data, query.project, '/api/system/overview', req) : undefined;
      return sendJson(res, 200, buildSystemOverview(data, projectId));
    } catch (error) {
      return sendJson(res, 500, { error: error.message || '系统总览加载失败' });
    }
  }
  if (pathname === '/api/notes' && method === 'GET') {
    const t0 = Date.now();
    const projectId = resolveCompatProjectId(data, query.project, '/api/notes', req);
    const search = String(query.search || '').toLowerCase();
    const category = String(query.category || '');
    const nowIso = new Date().toISOString();
    let notes = data.notes.filter(note => note.projectId === projectId)
      // [P0-3][2A] 默认隐藏已折叠/已失效笔记；includeCollapsed=1 或 includeExpired=1 可查看
      .filter(note => (query.includeCollapsed === '1' || query.includeExpired === '1') || (!note.supersedesId && isNoteActive(note, nowIso)))
      .filter(note => !category || note.category === category)
      .filter(note => !search || [note.title, note.content, note.category, ...normalizeTags(note.tags)].join(' ').toLowerCase().includes(search));
    if (search && notes.length) store.recordRetrievalHits({ noteIds: notes.slice(0, 12).map(note => note.id) });
    const tFilter = Date.now();
    // [C2] opt-in 传输控制：不传新参数时响应与旧版逐字段一致。
    // graph=0 跳过 buildGraph；limit=N 服务端截断；page/pageSize 分页（仅在分页时附加 total/page/pageSize）。
    const wantGraph = query.graph !== '0';
    const total = notes.length;
    const limitN = Math.min(Math.max(Number.parseInt(query.limit, 10) || 0, 0), 500);
    const pageN = Math.max(Number.parseInt(query.page, 10) || 0, 0);
    const pageSizeN = Math.min(Math.max(Number.parseInt(query.pageSize, 10) || 0, 0), 500);
    if (pageN > 0 && pageSizeN > 0) notes = notes.slice((pageN - 1) * pageSizeN, pageN * pageSizeN);
    else if (limitN > 0) notes = notes.slice(0, limitN);
    // [T9] suggested 边默认不下发（前端默认隐藏且未加载），?includeSuggested=1 时按需返回
    const graph = wantGraph
      ? buildGraphCached(notes, { includeSuggested: query.includeSuggested === '1' }, `notes:${projectId}:${search}:${category}:${pageN}:${pageSizeN}:${limitN}:${query.includeSuggested === '1'}`)
      : { nodes: [], links: [], meta: { skipped: true, reason: 'graph=0' } };
    const tGraph = Date.now();
    const payload = { projectId, notes, categories: data.categories, projects: activeProjects(data), graph };
    if (pageN > 0 && pageSizeN > 0) { payload.total = total; payload.page = pageN; payload.pageSize = pageSizeN; }
    sendJson(res, 200, payload);
    console.log(`[perf] /api/notes loadData=${loadDataMs}ms filter=${tFilter - t0}ms buildGraph=${tGraph - tFilter}ms send=${Date.now() - tGraph}ms total=${Date.now() - tLoad0}ms notes=${notes.length}/${total} links=${graph.links.length} meta=${JSON.stringify(graph.meta)}`);
    return;
  }
  if (pathname === '/api/graph' && method === 'GET') {
    const graphNotes = query.project ? data.notes.filter(note => (note.projectId || 'personal-vault') === query.project) : data.notes;
    return sendJson(res, 200, buildGraphCached(graphNotes, { includeSuggested: query.includeSuggested === '1' }, `graph:${query.project || 'all'}:${query.includeSuggested === '1'}`));
  }
  if (pathname === '/api/templates' && method === 'GET') return sendJson(res, 200, { templates: KNOWLEDGE_TEMPLATES });
  if (pathname === '/api/memory' && method === 'GET') {
    await waitForVaultIndexReady(data);
    const project = data.projects.find(item => item.id === query.project);
    const notes = getMemoryContext(data, query.q, query.limit, query.project); // [P1-T7]
    return sendJson(res, 200, { query: query.q || '', project: projectId, notes, markdown: memoryMarkdown(notes, query.q, project) });
  }
  if (pathname === '/api/index' && method === 'GET') {
    await waitForVaultIndexReady(data);
    const index = ensureVaultIndex(data);
    const embedStatus = embedder.getStatus();
    const vecStatus = vectorStore.getStatus();
    return sendJson(res, 200, { ...index, vectorStatus: embedStatus.status === 'ready' && vecStatus.backend !== 'none' ? 'ready' : 'unavailable', vectorBackend: vecStatus.backend, vectorDimension: vecStatus.dimension, vectorChunkCount: vecStatus.chunkCount, embedderModel: embedStatus.model });
  }
  if (pathname === '/api/index/rebuild' && method === 'POST') {
    resetVaultIndexReadyPromise();
    await initializeVaultIndexAsync(data);
    const index = ensureVaultIndex(data);
    store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'index_rebuild', ip: req.socket.remoteAddress });
    return sendJson(res, 200, { success: true, index });
  }
  // [P2-T2] /api/retrieve 升级为 hybrid 检索（mode 参数：keyword|vector|hybrid，默认 hybrid）
  if (pathname === '/api/retrieve' && method === 'GET') {
    const projectId = resolveCompatProjectId(data, query.project, '/api/retrieve', req);
    const mode = ['keyword', 'vector', 'hybrid'].includes(query.mode) ? query.mode : 'hybrid';
    const retrieval = await hybridRetrieve(data, query.q, projectId, query.limit, mode, { source: '/api/retrieve', intent: query.intent, includeExpired: query.includeExpired === '1' });
    recordRetrievalEvent(query.q, retrieval.found, retrieval.confidence, projectId, retrieval.adaptive); // [P2-T5]
    if (retrieval.found) store.recordRetrievalHits({
      noteIds: (retrieval.candidates || []).map(candidate => candidate.id),
      chunkIds: (retrieval.excerpts || []).flatMap(excerpt => (excerpt.chunks || []).map(chunk => chunk.id)).filter(Boolean)
    });
    return sendJson(res, 200, { projectId, found: retrieval.found, confidence: retrieval.confidence, ...(retrieval.message ? { message: retrieval.message } : {}), ...retrieval });
  }
  if (pathname === '/api/evox/last-retrieval' && method === 'GET') {
    const projectId = resolveCompatProjectId(data, query.project, '/api/evox/last-retrieval', req);
    const last = latestRetrievalByProject[projectId] || null;
    return sendJson(res, 200, { projectId, lastRetrieval: last });
  }
  if (pathname === '/api/proofs' && method === 'GET') return sendJson(res, 200, { runs: (data.proofRuns || []).filter(run => !query.project || run.projectId === query.project).slice(0, 30) });
  // [P2-T3] /api/benchmark 三模式 + suite 评测
  if (pathname === '/api/benchmark' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const mode = ['keyword', 'vector', 'hybrid'].includes(body.mode) ? body.mode : 'hybrid';
      const retrieval = await hybridRetrieve(data, body.q, body.projectId, body.limit, mode, { source: '/api/benchmark', intent: body.intent });
      const run = { id: `proof-${Date.now()}`, projectId: body.projectId || 'personal-vault', query: body.q || '', mode, createdAt: new Date().toISOString(), proof: retrieval.proof, candidates: retrieval.candidates.map(candidate => ({ id: candidate.id, title: candidate.title, score: candidate.score, scores: candidate.scores })) };
      data.proofRuns = [run, ...(data.proofRuns || [])].slice(0, 50);
      saveData(data); // [P3-T1] 走 SQLite 事务
      return sendJson(res, 201, { run, retrieval });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  // [P2-T3] /api/benchmark/suite 一键跑完 eval-queries.json
  if (pathname === '/api/benchmark/suite' && method === 'POST') {
    try {
      const evalFile = path.join(__dirname, 'eval-queries.json');
      const evals = JSON.parse(fs.readFileSync(evalFile, 'utf8'));
      const results = [];
      for (const item of evals.queries || []) {
        const perMode = {};
        for (const mode of ['keyword', 'vector', 'hybrid']) {
          const r = await hybridRetrieve(data, item.query, item.projectId, 3, mode, { source: '/api/benchmark/suite' });
          perMode[mode] = { found: r.found, confidence: r.confidence, candidates: r.candidates.map(c => ({ id: c.id, title: c.title, score: c.score })), topHitId: r.candidates[0]?.id || null };
        }
        const expectedHit = item.expectedNoteId;
        const hitKeyword = perMode.keyword.candidates.some(c => c.id === expectedHit);
        const hitVector = perMode.vector.candidates.some(c => c.id === expectedHit);
        const hitHybrid = perMode.hybrid.candidates.some(c => c.id === expectedHit);
        results.push({ query: item.query, expectedNoteId: expectedHit, hit: { keyword: hitKeyword, vector: hitVector, hybrid: hitHybrid }, perMode });
      }
      return sendJson(res, 200, { results, summary: { total: results.length, keywordHits: results.filter(r => r.hit.keyword).length, vectorHits: results.filter(r => r.hit.vector).length, hybridHits: results.filter(r => r.hit.hybrid).length } });
    } catch (error) { return sendJson(res, 400, { error: error.message || '评测套件失败' }); }
  }
  if (pathname === '/api/ask' && method === 'GET') {
    const projectId = resolveCompatProjectId(data, query.project, '/api/ask', req);
    const mode = ['keyword', 'vector', 'hybrid'].includes(query.mode) ? query.mode : 'hybrid';
    const retrieval = await hybridRetrieve(data, query.q, projectId, query.limit, mode, { source: '/api/ask', intent: query.intent });
    recordRetrievalEvent(query.q, retrieval.found, retrieval.confidence, projectId);
    const confidence = retrieval.confidence;
    const found = retrieval.found;
    let answer;
    if (found && retrieval.excerpts.length) {
      const settings = modelSettings(data);
      if (settings.activeConnectionId) {
        try {
          const excerptsText = retrieval.excerpts.map(excerpt => excerpt.chunks.map(chunk => `[${excerpt.title} / ${chunk.heading}]\n${chunk.text}`).join('\n')).join('\n\n---\n\n');
          const result = await callConfiguredModel(data, settings.activeConnectionId, [
            { role: 'system', content: '只根据以下 Vault 证据片段回答，证据不足时明确说明。不要编造未记录的事实。' },
            { role: 'user', content: `问题：${query.q || ''}\n\n证据片段：\n${excerptsText}` }
          ], { source: '/api/ask', projectId: query.project, maxTokens: 800, temperature: 0.2 });
          answer = result.content;
        } catch (error) {
          answer = `检索到证据但模型调用失败：${error.message}。请优先查看引用笔记；当前结果不会补充未记录的事实。`;
        }
      } else {
        answer = `先查索引后锁定 ${retrieval.candidates.length} 份候选资料，并仅萃取相关段落。请优先查看引用笔记；当前结果不会补充未记录的事实。`;
      }
    } else {
      answer = retrieval.message || '我在当前 Vault 中没有找到足够相关的资料（置信度不足），因此不能可靠回答。请补充笔记、换一个查询词，或选择其他项目。';
    }
    return sendJson(res, 200, { query: query.q || '', project: projectId, found, confidence, answer, citations: retrieval.candidates.map(note => ({ id: note.id, title: note.title, relevance: note.score, scores: note.scores })), retrieval });
  }
  // [P2-T4] 接受/忽略/否决 autoLinks 候选
  if (pathname === '/api/notes/auto-links' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const note = data.notes.find(n => n.id === body.noteId);
      if (!note) return sendJson(res, 404, { error: 'Note not found' });
      const target = body.targetId;
      note.autoLinks = (note.autoLinks || []).filter(l => l.targetId !== target);
      if (body.action === 'accept') {
        // 接受为显式 [[链接]]
        note.content = `${String(note.content || '').trim()}\n\n关联：[[${body.targetTitle || target}]]`;
      } else if (body.action === 'reject') {
        // 否决：记录到 rejectedLinks 避免重复推荐
        data.rejectedLinks = [...(data.rejectedLinks || []), { from: note.id, to: target, at: new Date().toISOString() }].slice(-200);
      }
      saveData(data);
      return sendJson(res, 200, { success: true, autoLinks: note.autoLinks });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  if (pathname === '/api/archive/proposals/summary' && method === 'GET') {
    return sendJson(res, 200, {
      retired: true,
      total: 0,
      archiveTotal: 0,
      maintenanceTotal: 0,
      otherTotal: 0,
      stale7dTotal: 0,
      projects: [],
      unassigned: { count: 0 },
      maintenanceBreakdown: { lowValueScan: 0, freshnessScan: 0, other: 0 }
    });
  }
  if (pathname === '/api/archive/proposals' && method === 'GET') {
    const requestedProject = query.project ? String(query.project).trim() : null;
    return sendJson(res, 200, {
      retired: true,
      projectId: requestedProject,
      proposals: [],
      total: 0,
      reviewCandidates: []
    });
  }
  if (pathname.startsWith('/api/archive/proposals') && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    return sendJson(res, 410, {
      error: 'Archive proposal queue is retired; use POST /api/notes or POST /api/sync/bridge/ingest',
      retired: true
    });
  }
  // [P3-T1-fix] handoffs HTTP 端点：供 MCP create_handoff/get_handoff 工具调用
  if (pathname === '/api/handoffs' && method === 'GET') {
    const projectId = query.project || data.projects[0]?.id || 'personal-vault';
    return sendJson(res, 200, { projectId, latest: store.getLatestHandoff(projectId), history: store.listHandoffs(projectId, 10) });
  }
  if (pathname === '/api/handoffs' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const projectId = data.projects.some(p => p.id === body.projectId) ? body.projectId : (data.projects[0]?.id || 'personal-vault');
      const latest = store.getLatestHandoff(projectId);
      const handoff = { id: `handoff-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`, projectId, content: String(body.content || '').slice(0, 60000), supersedesId: latest?.id || null, createdAt: new Date().toISOString() };
      store.saveHandoff(handoff);
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'handoff_create', resource_id: handoff.id, ip: req.socket.remoteAddress });
      return sendJson(res, 201, { success: true, handoff });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  if (pathname === '/api/inbox' && method === 'GET') {
    const notes = query.project ? data.notes.filter(note => (note.projectId || 'personal-vault') === query.project) : data.notes;
    return sendJson(res, 200, { suggestions: archiveSuggestions(notes, buildGraphCached(notes, { includeSuggested: false }, `inbox:${query.project || 'all'}`)) });
  }
  if (pathname === '/api/export' && method === 'GET') return sendJson(res, 200, { version: 2, exportedAt: new Date().toISOString(), ...data });
  if (pathname === '/api/export/markdown' && method === 'POST') {
    if (process.env.AI_VAULT_ENABLE_MARKDOWN_EXPORT_API !== 'true') {
      store.writeAudit({
        tokenId: authInfo?.id,
        tokenName: authInfo?.name,
        action: 'forbidden_export_disabled',
        ip: req.socket.remoteAddress,
        detail: pathname
      });
      return sendJson(res, 403, { error: 'Forbidden: Markdown export HTTP API is disabled by default. Set AI_VAULT_ENABLE_MARKDOWN_EXPORT_API=true to enable, or use CLI scripts/export-markdown.js instead.' });
    }
    if (authInfo?.scope !== 'admin') {
      store.writeAudit({
        tokenId: authInfo?.id,
        tokenName: authInfo?.name,
        action: 'forbidden_admin',
        ip: req.socket.remoteAddress,
        detail: pathname
      });
      return sendJson(res, 403, { error: 'Forbidden: admin scope required' });
    }
    try {
      const body = await parseJsonBody(req);
      const requestedDir = String(body.outDir || 'artifacts/markdown-export').trim();
      const allowedBase = path.resolve(__dirname, 'artifacts');
      const resolvedDir = path.resolve(__dirname, requestedDir);
      const relative = path.relative(allowedBase, resolvedDir);
      if (relative.startsWith('..') || path.isAbsolute(relative) || resolvedDir === __dirname) {
        return sendJson(res, 400, { error: 'Forbidden outDir: export target must reside strictly inside artifacts/' });
      }
      const { exportMarkdown } = require('./scripts/export-markdown');
      const result = exportMarkdown({
        dbFile: store.DB_FILE,
        outDir: resolvedDir,
        projectId: body.projectId ? String(body.projectId).trim() : null,
        dryRun: Boolean(body.dryRun)
      });
      store.writeAudit({
        tokenId: authInfo?.id,
        tokenName: authInfo?.name,
        action: 'export_markdown',
        ip: req.socket.remoteAddress,
        detail: JSON.stringify({ outDir: resolvedDir, totalNotes: result.totalNotes || 0, dryRun: Boolean(result.dryRun) })
      });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 500, { error: err.message || 'Export failed' });
    }
  }
  if (pathname === '/api/sources' && method === 'GET') return sendJson(res, 200, { sources: buildSources(data.notes, query.project, { includeExpired: query.includeExpired === '1' }) });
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
  // [P3-auto-bridge] 自动桥接：扫描 Codex/Trae/Hermes 本地存储 → session-inbox → 异步入库
  // [P0-Bridge-Agent] 远程/本地双模接收端点：接收来自本地桥接 Agent 推送的会话数据
  if (pathname === '/api/sync/bridge/push' && method === 'POST') {
    // 纵深防御：在解析 50MB 巨型请求体前先进行令牌频次与累计流量拦截
    const now = Date.now();
    const tokenKey = authInfo ? authInfo.id : req.socket.remoteAddress;
    const bridgeHits = (bridgePushRateMap.get(tokenKey) || []).filter(h => now - h.time < 60000);
    if (bridgeHits.length >= BRIDGE_PUSH_RATE_LIMIT_PER_MIN) {
      store.writeAudit({
        tokenId: authInfo ? authInfo.id : null,
        tokenName: authInfo ? authInfo.name : 'anonymous',
        action: 'bridge_push_rate_limited',
        ip: req.socket.remoteAddress,
        resourceId: 'session-inbox',
        detail: "rate limit exceeded: " + bridgeHits.length + " reqs/min"
      });
      res.setHeader('Retry-After', '60');
      return sendJson(res, 429, {
        error: 'Too Many Requests: bridge push rate limit exceeded',
        retryAfter: 60
      });
    }

    const contentLength = parseInt(req.headers['content-length'] || '0', 10);
    const recentBytes = bridgeHits.reduce((acc, h) => acc + (h.bytes || 0), 0);
    if (recentBytes + contentLength > BRIDGE_PUSH_MAX_BYTES_PER_MIN) {
      store.writeAudit({
        tokenId: authInfo ? authInfo.id : null,
        tokenName: authInfo ? authInfo.name : 'anonymous',
        action: 'bridge_push_bandwidth_limited',
        ip: req.socket.remoteAddress,
        resourceId: 'session-inbox',
        detail: "bandwidth limit exceeded: " + ((recentBytes + contentLength) / 1024 / 1024).toFixed(1) + " MB/min"
      });
      res.setHeader('Retry-After', '60');
      return sendJson(res, 429, {
        error: 'Too Many Requests: bridge push bandwidth limit exceeded',
        retryAfter: 60
      });
    }

    bridgeHits.push({ time: now, bytes: contentLength });
    bridgePushRateMap.set(tokenKey, bridgeHits);

    try {
      // 允许单批次最大 50MB，避免会话体积较大时被默认 8MB 上限切断
      const body = await parseJsonBody(req, 50 * 1024 * 1024);
      const items = Array.isArray(body?.items) ? body.items : [];
      if (!items.length) {
        return sendJson(res, 400, { error: '未提供待推送的会话条目 items 数组' });
      }
      // 修复：必须使用 SESSION_INBOX_DIR (指向 store.DATA_DIR)，避免 VPS systemd ProtectSystem=strict 下只读报错
      const inboxBase = SESSION_INBOX_DIR;
      if (!fs.existsSync(inboxBase)) {
        fs.mkdirSync(inboxBase, { recursive: true });
      }
      let writtenCount = 0;
      for (const item of items) {
        if (!item.source || !item.filename || item.content === undefined) continue;
        // 安全校验：禁止路径穿越
        const safeFilename = path.basename(item.filename);
        const safeSource = path.basename(item.source);
        const sourceDir = path.join(inboxBase, safeSource);
        if (!fs.existsSync(sourceDir)) fs.mkdirSync(sourceDir, { recursive: true });
        const targetPath = path.join(sourceDir, safeFilename);
        fs.writeFileSync(targetPath, item.content, 'utf8');
        writtenCount++;
      }
      store.writeAudit({
        tokenId: authInfo ? authInfo.id : null,
        tokenName: authInfo ? authInfo.name : 'anonymous',
        action: 'bridge_push_receive',
        ip: req.socket.remoteAddress,
        resourceId: 'session-inbox',
        detail: JSON.stringify({ received: items.length, written: writtenCount })
      });
      if (writtenCount > 0 && body.autoSync !== false) {
        setImmediate(async () => {
          try {
            const syncResult = await runSessionSync(store.loadData(), { force: false });
            console.log(`[bridge-push] background sync: ${syncResult?.created?.length || 0} created, ${syncResult?.skipped || 0} skipped`);
          } catch (e) { console.warn('[bridge-push] background sync failed:', e.message); }
        });
      }
      return sendJson(res, 200, { success: true, written: writtenCount, syncQueued: writtenCount > 0 && body.autoSync !== false });
    } catch (error) {
      const status = error.statusCode || 400;
      return sendJson(res, status, { error: error.message || '接收桥接推送失败' });
    }
  }

  if (pathname === '/api/sync/auto-bridge' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const { runAutoBridge } = require('./scripts/auto-bridge');
      const bridgeReport = await runAutoBridge({ dryRun: Boolean(body.dryRun), sourceFilter: body.source || null });
      // 非 dry-run 时，桥接写入 inbox 后异步触发同步入库（不阻塞响应）
      if (!body.dryRun && (bridgeReport.totalWritten || 0) > 0) {
        setImmediate(async () => {
          try {
            const syncResult = await runSessionSync(data, { force: false });
            console.log(`[bridge] background sync: ${syncResult.created.length} created, ${syncResult.skipped} skipped`);
          } catch (e) { console.warn('[bridge] background sync failed:', e.message); }
        });
      }
      return sendJson(res, 200, { bridge: bridgeReport, syncQueued: !body.dryRun && (bridgeReport.totalWritten || 0) > 0 });
    } catch (error) { return sendJson(res, 400, { error: error.message || '自动桥接失败' }); }
  }
  // [P3-auto-bridge] 获取桥接状态（各工具本地目录是否可达、文件数量）
  if (pathname === '/api/sync/auto-bridge/status' && method === 'GET') {
    try {
      const { SOURCES } = require('./scripts/auto-bridge');
      const status = {};
      for (const [key, src] of Object.entries(SOURCES)) {
        const dirs = [];
        if (src.sessionsDir) dirs.push(src.sessionsDir);
        if (src.memoryDir) dirs.push(src.memoryDir);
        if (src.memoriesDir) dirs.push(src.memoriesDir);
        let totalFiles = 0;
        let reachable = false;
        for (const d of dirs) {
          if (fs.existsSync(d)) {
            reachable = true;
            try {
              const entries = fs.readdirSync(d, { withFileTypes: true, recursive: true });
              totalFiles += entries.filter(e => e.isFile()).length;
            } catch { totalFiles += 0; }
          }
        }
        status[key] = { label: src.label, reachable, totalFiles, dirs };
      }
      return sendJson(res, 200, { sources: status });
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }
  if (pathname === '/api/remote-hosts' && method === 'GET') return sendJson(res, 200, { hosts: loadRemoteHosts() });
  if (pathname === '/api/remote-hosts' && method === 'POST') {
    try {
      const host = normalizeRemoteHost((await parseJsonBody(req))?.host);
      const hosts = loadRemoteHosts();
      const existing = hosts.findIndex(item => item.id === host.id);
      if (existing >= 0) hosts[existing] = host; else hosts.push(host);
      saveRemoteHosts(hosts);
      store.writeAudit({ tokenId: authInfo.id, tokenName: authInfo.name, action: 'remote_host_config_save', ip: req.socket.remoteAddress, resourceId: host.id, detail: JSON.stringify({ allowedRoots: host.allowedRoots.length }) });
      return sendJson(res, 200, { success: true, hosts });
    } catch (error) { return sendJson(res, 400, { error: error.message || '远程主机配置无效' }); }
  }
  if (pathname.startsWith('/api/remote-hosts/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/remote-hosts/'.length));
    const hosts = loadRemoteHosts();
    const next = hosts.filter(host => host.id !== id);
    if (next.length === hosts.length) return sendJson(res, 404, { error: '远程主机不存在' });
    saveRemoteHosts(next);
    store.writeAudit({ tokenId: authInfo.id, tokenName: authInfo.name, action: 'remote_host_config_delete', ip: req.socket.remoteAddress, resourceId: id });
    return sendJson(res, 200, { success: true, hosts: next });
  }
  if (pathname === '/api/fs/roots' && method === 'GET') return sendJson(res, 200, { roots: listFsRoots() });
  if (pathname === '/api/archive-config' && method === 'GET') return sendJson(res, 200, { ...ARCHIVE_FILTER_CONFIG, maxClientUploadBytes: ARCHIVE_MAX_CLIENT_UPLOAD_BYTES });
  if (pathname === '/api/fs/browse' && method === 'GET') {
    try {
      const result = browseFsSelection(query.rootId, query.subPath);
      return sendJson(res, 200, { root: result.root, subPath: result.relativePath, directories: result.directories });
    } catch (error) { return sendJson(res, 400, { error: error.message || '目录浏览失败' }); }
  }
  if (pathname === '/api/fs/scan' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const result = scanFsSelection(body?.rootId, body?.subPath);
      return sendJson(res, 200, { root: result.root, subPath: result.relativePath, scan: result.scan });
    } catch (error) { return sendJson(res, 400, { error: error.message || '项目扫描失败' }); }
  }
  if (pathname === '/api/fs/archive' && method === 'POST') {
    const t0 = Date.now();
    try {
      const body = await parseJsonBody(req);
      const result = scanFsSelection(body?.rootId, body?.subPath);
      const location = { type: result.root.type, hostId: result.root.hostId, hostLabel: result.root.hostLabel, rootPath: result.rootPath };
      const archived = archiveScannedProject(data, result.scan, { location });
      saveData(data);
      store.recordUsageEvent({ eventType: 'workspace_archive', source: '/api/fs/archive', success: 1, durationMs: Date.now() - t0, resultCount: archived.imported, projectId: archived.project.id });
      return sendJson(res, 201, { success: true, ...archived });
    } catch (error) {
      store.recordUsageEvent({ eventType: 'workspace_archive', source: '/api/fs/archive', success: 0, durationMs: Date.now() - t0, resultCount: 0, errorCode: classifyGeneralError(error) });
      return sendJson(res, 400, { error: error.message || '项目归档失败' });
    }
  }
  if (pathname === '/api/fs/scan-client' && method === 'POST') {
    return sendJson(res, 410, { error: '旧版同步上传接口已停用，请刷新页面后使用后台归档任务', jobsUrl: '/api/fs/client-jobs' });
  }
  if (pathname === '/api/workspace-projects' && method === 'GET') {
    const listing = listWorkspaceProjects();
    if (listing.error) return sendJson(res, 200, { root: PROJECTS_ROOT, error: listing.error, projects: [] });
    const archivedProjects = new Map(activeProjects(data).map(project => [workspaceProjectRoot(project), project]).filter(([root]) => root));
    return sendJson(res, 200, { root: PROJECTS_ROOT, projects: listing.projects.map(scan => {
      const project = archivedProjects.get(scan.rootPath);
      const archived = Boolean(project && project.settings?.workspaceArchiveFingerprint === scan.fingerprint);
      return { ...scan, archived, archiveState: archived ? 'archived' : project ? 'changed' : 'pending' };
    }) });
  }
  if (pathname === '/api/workspace-projects/archive' && method === 'POST') {
    const t0 = Date.now();
    try {
      const body = await parseJsonBody(req);
      const folderNames = [...new Set(Array.isArray(body.folderNames) ? body.folderNames : [])].slice(0, 12);
      if (!folderNames.length) {
        store.recordUsageEvent({ eventType: 'workspace_archive', source: '/api/workspace-projects/archive', success: 0, durationMs: Date.now() - t0, resultCount: 0, errorCode: 'validation' });
        return sendJson(res, 400, { error: '请选择至少一个项目文件夹' });
      }
      const results = folderNames.map(folderName => archiveWorkspaceProject(data, folderName));
      saveData(data);
      store.recordUsageEvent({ eventType: 'workspace_archive', source: '/api/workspace-projects/archive', success: 1, durationMs: Date.now() - t0, resultCount: results.length });
      return sendJson(res, 201, { success: true, results });
    } catch (error) {
      store.recordUsageEvent({ eventType: 'workspace_archive', source: '/api/workspace-projects/archive', success: 0, durationMs: Date.now() - t0, resultCount: 0, errorCode: classifyGeneralError(error) });
      return sendJson(res, 400, { error: error.message || '项目归档失败' });
    }
  }
  if (pathname === '/api/github/scan' && method === 'POST') {
    const t0 = Date.now();
    try {
      const body = await parseJsonBody(req);
      const info = githubRepoInfo(body?.repoUrl);
      if (!info) {
        store.recordUsageEvent({ eventType: 'github_scan', source: '/api/github/scan', success: 0, durationMs: Date.now() - t0, resultCount: 0, errorCode: 'validation' });
        return sendJson(res, 400, { error: '仅支持 GitHub 公开仓库 URL，格式：https://github.com/用户名/仓库名' });
      }
      const preview = await withGithubClone(info.url, (cloneDir, repoInfo) => {
        const scan = projectScanAt(cloneDir, repoInfo.repo);
        return { repoUrl: repoInfo.url, projectName: githubProjectName(body.projectName) || repoInfo.repo, fileCount: scan.fileCount, extensions: scan.extensions, readme: scan.readme, packageInfo: scan.packageInfo, runtimeHint: scan.runtimeHint, candidates: scan.candidates.slice(0, 10) };
      });
      store.recordUsageEvent({ eventType: 'github_scan', source: '/api/github/scan', success: 1, durationMs: Date.now() - t0, resultCount: preview.fileCount });
      return sendJson(res, 200, preview);
    } catch (error) {
      store.recordUsageEvent({ eventType: 'github_scan', source: '/api/github/scan', success: 0, durationMs: Date.now() - t0, resultCount: 0, errorCode: classifyGeneralError(error) });
      return sendJson(res, error.status || 400, { error: error.message || 'GitHub 仓库扫描失败' });
    }
  }
  if (pathname === '/api/github/archive' && method === 'POST') {
    const t0 = Date.now();
    try {
      const body = await parseJsonBody(req);
      const info = githubRepoInfo(body?.repoUrl);
      if (!info) {
        store.recordUsageEvent({ eventType: 'github_archive', source: '/api/github/archive', success: 0, durationMs: Date.now() - t0, resultCount: 0, errorCode: 'validation' });
        return sendJson(res, 400, { error: '仅支持 GitHub 公开仓库 URL，格式：https://github.com/用户名/仓库名' });
      }
      const projectName = githubProjectName(body.projectName) || undefined;
      const results = [await withGithubClone(info.url, (cloneDir, repoInfo) => {
        const scan = projectScanAt(cloneDir, repoInfo.repo);
        return archiveScannedProject(data, scan, { projectIdPrefix: 'github', sourceRoot: repoInfo.url, sourceLabel: repoInfo.url, fileLabelBase: `${repoInfo.url}#HEAD`, projectName, extraSettings: { githubRepoUrl: repoInfo.url } });
      })];
      saveData(data);
      store.recordUsageEvent({ eventType: 'github_archive', source: '/api/github/archive', success: 1, durationMs: Date.now() - t0, resultCount: results.length });
      return sendJson(res, 201, { success: true, results });
    } catch (error) {
      store.recordUsageEvent({ eventType: 'github_archive', source: '/api/github/archive', success: 0, durationMs: Date.now() - t0, resultCount: 0, errorCode: classifyGeneralError(error) });
      return sendJson(res, error.status || 400, { error: error.message || 'GitHub 仓库入库失败' });
    }
  }
  if (pathname === '/api/import' && method === 'POST') {
    const t0 = Date.now();
    try {
      const body = await parseJsonBody(req);
      if (!Array.isArray(body.notes)) {
        store.recordUsageEvent({ eventType: 'snapshot_import', source: '/api/import', success: 0, durationMs: Date.now() - t0, resultCount: 0, errorCode: 'validation' });
        return sendJson(res, 400, { error: '导入文件缺少 notes 数组' });
      }
      if (body.notes.length > 150) {
        store.recordUsageEvent({ eventType: 'snapshot_import', source: '/api/import', success: 0, durationMs: Date.now() - t0, resultCount: 0, errorCode: 'validation' });
        return sendJson(res, 400, { error: '单次最多导入 150 条笔记' });
      }
      const now = new Date().toISOString();
      const fallbackProjectId = data.projects[0]?.id || 'personal-vault';
      const notes = body.notes.map((item, index) => {
        if (typeof item.title !== 'string' || typeof item.content !== 'string') throw new Error(`笔记 ${index + 1} 缺少 title/content 字符串字段`);
        return sanitizeNoteInput(item, index, data, fallbackProjectId, now);
      });
      const imported = { projects: Array.isArray(body.projects) && body.projects.length ? body.projects : data.projects, notes, categories: Array.isArray(body.categories) ? body.categories : data.categories };
      saveData(imported);
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'import', ip: req.socket.remoteAddress, detail: `notes=${imported.notes.length}` });
      store.recordUsageEvent({ eventType: 'snapshot_import', source: '/api/import', projectId: fallbackProjectId, success: 1, durationMs: Date.now() - t0, resultCount: imported.notes.length });
      return sendJson(res, 200, { success: true, notes: imported.notes.length });
    } catch (error) {
      store.recordUsageEvent({ eventType: 'snapshot_import', source: '/api/import', success: 0, durationMs: Date.now() - t0, resultCount: 0, errorCode: classifyGeneralError(error) });
      return sendJson(res, 400, { error: error.message || 'Invalid JSON' });
    }
  }
  if (pathname === '/api/onboarding' && method === 'GET') {
    const requestedId = query.project || '';
    const projects = requestedId ? data.projects.filter(project => project.id === requestedId) : data.projects;
    if (requestedId && !projects.length) return sendJson(res, 404, { error: 'Project not found' });
    const statuses = projects.map(project => {
      const status = onboardingProjectStatus(data, project);
      return { ...status, proposal: onboardingProposalFor(data, project, status) };
    });
    return sendJson(res, 200, { projects: statuses });
  }
  if (pathname === '/api/maintenance/low-value-scan' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const result = lowValueScan.runLowValueScan({
        days: body.days,
        maxHitCount: body.maxHitCount,
        reviewFile: body.reviewFile,
        now: body.now,
        createProposals: false
      });
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'low_value_scan', ip: req.socket.remoteAddress, detail: `candidates=${result.candidates.length}` });
      return sendJson(res, 200, result);
    } catch (error) { return sendJson(res, 400, { error: error.message || 'Low-value scan failed' }); }
  }
  // [P1-B] 新鲜度扫描端点
  if (pathname === '/api/maintenance/freshness-scan' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const result = freshnessScan.runFreshnessScan({
        permanentDays: body.permanentDays,
        coreDays: body.coreDays,
        now: body.now,
        createProposals: false
      });
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'freshness_scan', ip: req.socket.remoteAddress, detail: `candidates=${result.candidateCount}` });
      return sendJson(res, 200, result);
    } catch (error) { return sendJson(res, 400, { error: error.message || 'Freshness scan failed' }); }
  }
  // [P0-4] 自检：体量增速 / 同名簇重复率 / pending 积压（admin，可手动触发，与每日调度共用实现）
  if (pathname === '/api/maintenance/self-check' && method === 'GET') {
    const result = runDailySelfCheck();
    lastSelfCheckResult = result;
    return sendJson(res, 200, result);
  }
  // [P0-3] 标题簇分级折叠：默认 dry-run；仅高置信"会话 · "快照簇自动 supersedes_id 标记（原文不删、可回滚），其他同名簇仅生成复核提案
  if (pathname === '/api/maintenance/title-cluster-collapse' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const dryRun = body.dryRun !== false;
      const result = titleClusterCollapse.runTitleClusterCollapse({ dryRun, autoConfident: body.autoConfident !== false, minClusterSize: body.minClusterSize, proposalCap: body.proposalCap, createProposals: false });
      if (!dryRun && result.executed) {
        const collapsed = new Map((result.executed.collapsedNotes || []).map(item => [item.noteId, item.retainedId]));
        // 直写 DB 后同步内存快照，防止后续 saveData 全量回写把 supersedes_id 冲回 NULL
        data.notes.forEach(note => { if (collapsed.has(note.id)) note.supersedesId = collapsed.get(note.id); });
        store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'title_cluster_collapse', ip: req.socket.remoteAddress, detail: JSON.stringify({ clusters: result.executed.clusters, collapsed: result.executed.collapsedCount }) });
      }
      return sendJson(res, 200, result);
    } catch (error) { return sendJson(res, 400, { error: error.message || 'Title cluster collapse failed' }); }
  }
  // 项目进展速览：叙事性综合，不与 MOC 的结构导航混用。
  if (pathname === '/api/project-digest' && method === 'GET') {
    try {
      const projectId = resolveCompatProjectId(data, query.project, '/api/project-digest', req);
      const history = store.listProjectDigests(projectId, query.limit);
      return sendJson(res, 200, { projectId, digest: history[0] || null, history });
    } catch (error) { return sendJson(res, 400, { error: error.message || '读取项目速览失败' }); }
  }
  if (pathname === '/api/project-digest/generate' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const projectId = resolveCompatProjectId(data, body.projectId, '/api/project-digest/generate', req);
      const allBaseNotes = store.getProjectDigestBaseNotes(projectId);
      if (!allBaseNotes.length) return sendJson(res, 400, { error: '没有可用于生成速览的决策、SOP、研究或项目背景笔记' });
      const cap = 40;
      const baseNotes = allBaseNotes.slice(0, cap);
      const scopeKey = `project-digest:${projectId}`;
      const setHash = crypto.createHash('sha256')
        .update(baseNotes.map(note => `${note.id}:${note.hash || contentHash(note.content)}:${note.updatedAt || ''}`).join('\n'))
        .digest('hex');
      const latest = store.findLatestProjectDigest(projectId);
      const auditBase = { projectId, scopeKey, setHash, baseCount: baseNotes.length, matchedCount: allBaseNotes.length, trigger: 'manual' };
      if (latest?.derivedFrom?.setHash === setHash && body.force !== true) {
        store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'project_digest_generate', resourceId: latest.id, ip: req.socket.remoteAddress, detail: JSON.stringify({ ...auditBase, generated: false, reason: 'unchanged' }) });
        return sendJson(res, 200, { generated: false, reason: 'unchanged', digestId: latest.id, digest: latest, baseCount: baseNotes.length, matchedCount: allBaseNotes.length, setHash });
      }
      const activity = data.notes
        .filter(note => (note.projectId || 'personal-vault') === projectId && !note.autoGenerated && !note.mergedTo && !note.supersedesId)
        .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')))
        .slice(0, 10)
        .map(note => `- ${note.updatedAt || note.createdAt || '未知时间'} · ${note.title}（${note.kind} · ${note.source || '人工归档'}）`)
        .join('\n');
      let remainingChars = 48000;
      const material = baseNotes.map(note => {
        const header = `## ${note.title}\n类型：${note.kind}${(note.tags || []).length ? ` · 标签：${(note.tags || []).slice(0, 8).join('、')}` : ''}\n更新时间：${note.updatedAt || note.createdAt || '未知'}`;
        const room = Math.max(0, remainingChars - header.length - 20);
        const excerpt = String(note.content || '').slice(0, Math.min(1800, room));
        remainingChars -= header.length + excerpt.length + 20;
        return `${header}\n内容：\n${excerpt}`;
      }).join('\n\n---\n\n');
      const result = await callConfiguredModel(data, body.connectionId, [
        { role: 'system', content: '你是一个项目档案分析助手。只根据用户提供的项目笔记和动态生成中文项目进展速览；证据不足时明确说明，绝不编造。不要逐条复述原文，要做综合归纳。' },
        { role: 'user', content: `项目：${projectId}\n\n历史笔记（共匹配 ${allBaseNotes.length} 条，本次按更新时间纳入 ${baseNotes.length} 条）：\n${material}\n\n近期归档/更新动态：\n${activity || '暂无可用动态'}\n\n请生成面向人类阅读的 Markdown 项目进展速览，必须包含：\n1. 项目现状概览（2-3 句话）\n2. 近期关键决策及背后原因（列点，每条附简短依据）\n3. 已解决的问题与经验教训\n4. 尚未解决/悬而未决的事项\n5. 建议关注的下一步方向\n\n语言简洁、口语化但专业。` }
      ], { source: '/api/project-digest/generate', projectId, maxTokens: 1800, temperature: 0.2 });
      const content = String(result.content || '').trim();
      if (!content) throw new Error('模型返回内容为空');
      const now = new Date().toISOString();
      const modelCall = { connectionId: result.connection?.id || body.connectionId || null, name: result.connection?.model || null };
      const digestNote = {
        id: `project-digest-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        projectId,
        title: `项目进展速览 · ${projectId}`,
        content,
        tags: ['项目速览', 'auto-generated'],
        derivedFrom: { ...auditBase, baseIds: baseNotes.map(note => note.id), generatedAt: now, model: modelCall }
      };
      store.saveProjectDigestNote(digestNote);
      const saved = store.getNote(digestNote.id) || digestNote;
      data.notes.push(saved);
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'project_digest_generate', resourceId: saved.id, ip: req.socket.remoteAddress, detail: JSON.stringify({ ...auditBase, generated: true, model: modelCall }) });
      return sendJson(res, 200, { generated: true, digestId: saved.id, digest: saved, baseCount: baseNotes.length, matchedCount: allBaseNotes.length, setHash });
    } catch (error) { return sendJson(res, 400, { error: error.message || '生成项目速览失败' }); }
  }
  // [P1] MOC 手动生成：基线笔记 → setHash 幂等检查 → LLM 生成导航笔记 → saveMocNote → 回读同步内存快照（防 saveData 全量回写丢行）
  if (pathname === '/api/moc/generate' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const projectId = String(body.projectId || 'personal-vault').trim();
      const kind = body.kind ? String(body.kind) : null;
      const tag = body.tag ? String(body.tag) : null;
      const force = body.force === true;
      const baseNotes = store.getMocBaseNotes(projectId, { kind, tag });
      if (baseNotes.length < 5) return sendJson(res, 400, { error: `基线笔记仅 ${baseNotes.length} 条（需 ≥5），不足以生成 MOC` });
      const scopeKey = `moc:${projectId}${kind ? ':kind=' + kind : ''}${tag ? ':tag=' + tag : ''}`;
      const raw = baseNotes.map(n => `${n.id}:${n.hash || ''}`).join('\n');
      let h = 5381; for (let i = 0; i < raw.length; i++) h = ((h << 5) + h + raw.charCodeAt(i)) >>> 0;
      const setHash = h.toString(16).padStart(8, '0');
      const existing = store.findActiveMoc(projectId, scopeKey);
      if (existing && existing.derivedFrom && existing.derivedFrom.setHash === setHash && !force) {
        return sendJson(res, 200, { generated: false, reason: 'unchanged', mocId: existing.id, title: existing.title, baseCount: baseNotes.length, setHash });
      }
      const cap = 40;
      const digest = baseNotes.slice(0, cap).map(n => `- ${n.title}（${n.kind}${(n.tags || []).length ? ' · ' + (n.tags || []).slice(0, 4).join('/') : ''}）`).join('\n');
      const result = await callConfiguredModel(data, body.connectionId, [
        { role: 'system', content: '你是本地知识库的内容策展助手，负责把散落笔记组织成结构清晰的 MOC 导航页。只使用用户提供的笔记清单，不得虚构条目。' },
        { role: 'user', content: `项目「${projectId}」共 ${baseNotes.length} 条核心笔记（按置顶/命中/更新时间排序，以下展示前 ${Math.min(cap, baseNotes.length)} 条）：\n${digest}\n\n请生成中文 MOC 导航笔记：1) 开头一段话概括该知识域的主题与结构；2) 按主题分 3-6 个小节，每节列出相关笔记标题并用一句话说明关联；3) 结尾给出 3 条推荐阅读路径。输出 Markdown 正文，不要额外说明。` }
      ], { source: '/api/moc/generate', projectId, maxTokens: 1600, temperature: 0.3 });
      const content = String(result.content || '').trim();
      if (!content) throw new Error('模型返回内容为空');
      const mocNote = {
        id: existing ? existing.id : ('moc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)),
        projectId, title: `MOC · ${projectId}${kind ? ' · ' + kind : ''}${tag ? ' · #' + tag : ''}`,
        kind: kind || '知识', category: 'MOC', content,
        tags: ['MOC', 'auto-generated'].concat(tag ? [tag] : []), kindTier: 'permanent',
        derivedFrom: { scopeKey, setHash, baseIds: baseNotes.slice(0, cap).map(n => n.id), baseCount: baseNotes.length, model: result.connection ? result.connection.model : null, generatedAt: new Date().toISOString() }
      };
      store.saveMocNote(mocNote);
      const saved = store.findActiveMoc(projectId, scopeKey) || mocNote;
      const idx = data.notes.findIndex(n => n.id === saved.id);
      if (idx >= 0) data.notes[idx] = saved; else data.notes.push(saved);
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'moc_generate', resourceId: saved.id, ip: req.socket.remoteAddress, detail: JSON.stringify({ projectId, scopeKey, setHash, baseCount: baseNotes.length, updatedExisting: existing ? existing.id : null }) });
      return sendJson(res, 200, { generated: true, mocId: saved.id, title: mocNote.title, baseCount: baseNotes.length, setHash, updatedExistingId: existing ? existing.id : null });
    } catch (error) { return sendJson(res, 400, { error: error.message || 'MOC generation failed' }); }
  }
  if (pathname === '/api/maintenance/archive-queue' && method === 'POST') {
    try {
      const result = await store.runArchiveQueueMaintenanceAsync({ executeExactDedupe: true });
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'archive_queue_maintenance', ip: req.socket.remoteAddress, detail: JSON.stringify({ integrityOk: result.integrityOk, superseded: result.exactDuplicates.supersededCount, reviewCandidates: result.metadataReview.candidateCount }) });
      return sendJson(res, 200, { success: true, result });
    } catch (error) { return sendJson(res, 500, { error: error.message || 'Archive queue maintenance failed' }); }
  }
  if (pathname === '/api/onboarding/check' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const projectId = String(body.projectId || '').trim();
      const project = data.projects.find(item => item.id === projectId);
      if (!projectId || !project) return sendJson(res, 400, { error: 'Registered project_id is required' });
      const result = onboarding.runProjectOnboardingCheck({
        project,
        notes: data.notes,
        projectsRoot: PROJECTS_ROOT,
        vaultRoot: __dirname,
        createProposalIfAbsent: () => ({ created: false, retired: true, proposal: null })
      });
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'onboarding_check', resourceId: projectId, ip: req.socket.remoteAddress, detail: result.status.complete ? 'complete' : result.status.missingItems.join('; ') });
      return sendJson(res, 200, result);
    } catch (error) { return sendJson(res, 400, { error: error.message || 'Onboarding check failed' }); }
  }
  if (pathname === '/api/onboarding/proposals/confirm' && method === 'POST') {
    return sendJson(res, 410, {
      error: 'Archive proposal queue is retired; use POST /api/notes or POST /api/sync/bridge/ingest',
      retired: true
    });
  }
  if (pathname === '/api/system/stats' && method === 'GET') {
    const totalNotes = data.notes.length;
    const visibleProjects = activeProjects(data);
    const totalProjects = visibleProjects.length;
    const tagsSet = new Set();
    const kindsSet = new Set();
    const categoriesSet = new Set();
    data.notes.forEach(note => {
      (note.tags || []).forEach(t => { if (t) tagsSet.add(t); });
      if (note.kind) kindsSet.add(note.kind);
      if (note.category) categoriesSet.add(note.category);
    });

    const projectStats = visibleProjects.map(p => {
      const pNotes = data.notes.filter(n => (n.projectId || 'personal-vault') === p.id);
      let latestUpdate = p.updatedAt || p.createdAt || null;
      pNotes.forEach(n => {
        const t = n.updatedAt || n.createdAt;
        if (t && (!latestUpdate || t > latestUpdate)) latestUpdate = t;
      });
      return {
        id: p.id,
        name: p.name,
        description: p.description || '',
        noteCount: pNotes.length,
        updatedAt: latestUpdate
      };
    });

    const communityCounts = {};
    ['项目背景', '决策', 'SOP', '研究', '知识'].forEach(k => communityCounts[k] = 0);
    data.notes.forEach(n => {
      const k = n.kind || '知识';
      communityCounts[k] = (communityCounts[k] || 0) + 1;
    });

    return sendJson(res, 200, {
      totalNotes,
      totalProjects,
      totalTags: tagsSet.size,
      totalKinds: kindsSet.size,
      totalCategories: categoriesSet.size,
      projectStats,
      communityCounts
    });
  }
  if (pathname === '/api/projects' && method === 'GET') return sendJson(res, 200, { projects: activeProjects(data) });
  if (pathname === '/api/projects/duplicates' && method === 'GET') {
    const noteCounts = data.notes.reduce((counts, note) => (counts[note.projectId] = (counts[note.projectId] || 0) + 1, counts), {});
    const duplicates = potentialDuplicateProjectPairs(data).map(([left, right]) => ({
      projects: [left, right].map(project => ({ ...project, noteCount: noteCounts[project.id] || 0 }))
    }));
    return sendJson(res, 200, { duplicates });
  }
  if (pathname === '/api/projects' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      if (body.importRoot) return sendJson(res, 400, { error: '目录项目必须通过 /api/fs/browse → /api/fs/scan → /api/fs/archive 导入' });
      if (body.manual !== true) return sendJson(res, 400, { error: '请先扫描目录；如需不关联目录的项目，请显式传入 manual=true' });
      const requestedName = String(body.name || '未命名项目').trim();
      const match = resolveProject(data, requestedName);
      if (match?.ambiguous) return sendJson(res, 409, { error: `项目名称 "${requestedName}" 匹配到多个已有项目：${match.candidates.map(project => `${project.name} (${project.id})`).join('、')}。请使用已有项目或提供更精确的名称。`, candidates: match.candidates });
      if (match) return sendJson(res, 409, { error: `项目名称 "${requestedName}" 已匹配已有项目 ${match.name} (${match.id})；不会重复新建。`, project: match });
      const project = { id: `project-${Date.now()}`, name: requestedName, description: String(body.description || ''), color: String(body.color || '#55b8ff'), settings: { ...(body.settings && typeof body.settings === 'object' ? body.settings : {}) }, brainEnabled: true, continuousArchive: false, modelPreference: '默认', createdAt: new Date().toISOString() };
      data.projects.push(project); saveData(data);
      return sendJson(res, 201, { success: true, project });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  if (pathname === '/api/projects/merge' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const keepProjectId = String(body.keepProjectId || '').trim();
      const mergeFromProjectId = String(body.mergeFromProjectId || '').trim();
      if (!keepProjectId || !mergeFromProjectId) return sendJson(res, 400, { error: 'keepProjectId and mergeFromProjectId are required' });
      if (keepProjectId === mergeFromProjectId) return sendJson(res, 400, { error: 'Cannot merge a project into itself' });
      const result = store.mergeProjects({ keepProjectId, mergeFromProjectId, audit: { tokenId: authInfo?.id, tokenName: authInfo?.name, ip: req.socket.remoteAddress } });
      const keep = data.projects.find(project => project.id === keepProjectId);
      const source = data.projects.find(project => project.id === mergeFromProjectId);
      if (keep) keep.location = result.location;
      if (source) source.mergedInto = keepProjectId;
      data.notes.forEach(note => { if (note.projectId === mergeFromProjectId) note.projectId = keepProjectId; });
      scheduleVectorAndLinksUpdate(loadData());
      return sendJson(res, 200, { success: true, keepProjectId, mergeFromProjectId, migratedNoteCount: result.notesMoved, location: result.location, mergedAt: result.mergedAt });
    } catch (error) { return sendJson(res, 400, { error: error.message || 'Project merge failed' }); }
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
  if (pathname === '/api/notes/import' && method === 'POST') {
    trackSaveStart();
    try {
      const contentType = String(req.headers['content-type'] || '');
      let input;
      if (contentType.toLowerCase().startsWith('multipart/form-data')) {
        const fields = parseMultipartImport(await parseRawBody(req), contentType);
        const file = fields.file && typeof fields.file === 'object' ? fields.file : null;
        if (file) {
          const filename = String(file.filename || '').trim();
          const extension = path.extname(filename).toLowerCase();
          if (!['.txt', '.md'].includes(extension)) return sendJson(res, 400, { error: 'Only .txt and .md files are supported' });
          input = { projectId: fields.project_id || fields.projectId, title: fields.title || filename.replace(/\.[^.]+$/, ''), kind: fields.kind, tags: fields.tags, content: file.content.toString('utf8') };
        } else input = fields;
      } else input = await parseJsonBody(req);
      const projectId = requireRegisteredProjectId(data, input.project_id || input.projectId);
      const content = String(input.content || '');
      if (!content.trim()) return sendJson(res, 400, { error: 'content is required' });
      const now = new Date().toISOString();
      const note = sanitizeNoteInput({ title: input.title, kind: input.kind, category: input.category || '导入内容', projectId, tags: input.tags, content }, 0, data, projectId, now);
      // [P0-2] 单条导入幂等：同 project+contentHash 已存在则复用现有笔记，不再新增精确重复
      const existingByHash = store.findNoteIdByHash(projectId, store.computeContentHash(note.content));
      if (existingByHash) {
        const existing = store.getNote(existingByHash);
        if (existing) {
          store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'note_import_dedup', resource_id: existingByHash, ip: req.socket.remoteAddress, detail: `project=${projectId} reused=true` });
          return sendJson(res, 200, { success: true, note: existing, reused: true });
        }
      }
      data.notes.unshift(note);
      if (!data.categories.includes(note.category)) {
        data.categories.push(note.category);
        store.getDb().prepare("INSERT OR IGNORE INTO categories (project_id,name) VALUES (?,?)").run(projectId, note.category);
      }
      store.saveNote(note);
      if (cachedIncrementalIndex) cachedIncrementalIndex.updateNote(note, 'upsert');
      scheduleVectorAndLinksUpdate(data, note.id);
      recordSaveMemoryEvent(note.id, note.title, projectId);
      setImmediate(() => {
        try {
          store.clearPendingAutoProposals(projectId);
        } catch (err) {
          console.warn('[AI Vault] clearPendingAutoProposals background error (' + projectId + '):', err.message);
        }
      });
      store.enqueueJob('entity-extract', { noteId: note.id }, { dedupeKey: note.id });
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'note_import', resource_id: note.id, ip: req.socket.remoteAddress, detail: `project=${projectId}` });
      return sendJson(res, 201, { success: true, note, mode: contentType.toLowerCase().startsWith('multipart/form-data') ? 'file' : 'text' });
    } catch (error) { const status = error.statusCode || error.status || 400; return sendJson(res, status, { error: error.message || 'Import failed' }); }
    finally { trackSaveEnd(); }
  }
  if (pathname === '/api/notes/batch' && method === 'POST') {
    trackSaveStart();
    try {
      const body = await parseJsonBody(req);
      if (!Array.isArray(body.notes) || !body.notes.length) return sendJson(res, 400, { error: '没有可导入的笔记' });
      if (body.notes.length > 150) return sendJson(res, 400, { error: '单次最多导入 150 条笔记' });
      const projectId = resolveProjectId(data, body.projectId ?? body.project_id);
      const now = new Date().toISOString();
      // 批量接口是单项目写入；每条记录都以已解析的目标项目为准，避免 payload 内混入另一项目。
      const sanitized = body.notes.map((item, index) => sanitizeNoteInput({ ...item, projectId }, index, data, projectId, now)); // [P1-T1] 复用字段白名单
      // [P0-2] batch 幂等：按 project_id+contentHash 精确查重（库内已有与本批内重复均跳过），阻断精确重复噪音增量
      const imported = []; const skipped = []; const seenHashes = new Set();
      sanitized.forEach((note, index) => {
        const hash = store.computeContentHash(note.content);
        if (seenHashes.has(hash)) { skipped.push({ index, title: note.title, reason: 'duplicate-in-payload' }); return; }
        const existingId = store.findNoteIdByHash(projectId, hash);
        if (existingId) { skipped.push({ index, title: note.title, reason: 'duplicate-hash', existingId }); return; }
        seenHashes.add(hash);
        imported.push(note);
      });
      if (imported.length) {
        data.notes.unshift(...imported);
        imported.forEach(note => { if (!data.categories.includes(note.category)) data.categories.push(note.category); });
        saveData(data);
        if (cachedIncrementalIndex) imported.forEach(n => cachedIncrementalIndex.updateNote(n, 'upsert'));
      }
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'note_batch', ip: req.socket.remoteAddress, detail: `imported=${imported.length} skipped=${skipped.length}` });
      if (!imported.length && skipped.length) return sendJson(res, 200, { success: true, imported: 0, skipped, notes: [] });
      return sendJson(res, 201, { success: true, imported: imported.length, skipped, notes: imported });
    } catch (error) { const status = error.statusCode || error.status || 400; return sendJson(res, status, { error: error.message || 'Invalid JSON' }); }
  }
    // [EvoX] 经验效果反馈接口
  if (pathname.startsWith('/api/notes/') && pathname.endsWith('/feedback') && method === 'POST') {
    const id = decodeURIComponent(pathname.slice('/api/notes/'.length, -'/feedback'.length));
    try {
      const body = await parseJsonBody(req);
      const feedback = body.feedback;
      if (!feedback) return sendJson(res, 400, { error: 'Missing required field: feedback (helpful | unhelpful)' });
      const meta = {
        tokenId: authInfo?.id || null,
        tokenName: authInfo?.name || 'api_caller',
        reason: body.reason || null
      };
      const stats = store.recordNoteFeedback(id, feedback, meta);
      if (!stats) return sendJson(res, 404, { error: 'Note not found' });
      return sendJson(res, 200, { success: true, stats });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  // [EvoX] 主动提炼 SOP 规则直接保存为正式 permanent SOP 笔记（草稿队列已下线）
  if (pathname === '/api/notes/distill-sop' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const projectId = resolveProjectId(data, body.projectId ?? body.project_id);
      const title = body.title ? String(body.title).trim() : '';
      const context = body.context ? String(body.context).trim() : '';
      const steps = Array.isArray(body.executionSteps)
        ? body.executionSteps.map((s, i) => `${i + 1}. ${s}`).join('\n')
        : (body.executionSteps ? String(body.executionSteps).trim() : '');
      const pitfalls = Array.isArray(body.pitfalls)
        ? body.pitfalls.map(p => `- ${p}`).join('\n')
        : (body.pitfalls ? String(body.pitfalls).trim() : '');
      const verification = body.verification ? String(body.verification).trim() : '';
      const rawSummary = body.summary ? String(body.summary).trim() : '';

      if (!title && !rawSummary) {
        return sendJson(res, 400, { error: 'Missing required title or summary for SOP distillation' });
      }

      let content = '';
      if (rawSummary && !steps && !context) {
        content = rawSummary;
      } else {
        const sections = [];
        if (context) sections.push(`## 适用场景\n${context}`);
        if (steps) sections.push(`## 标准执行步骤\n${steps}`);
        if (pitfalls) sections.push(`## 核心禁忌与避坑点\n${pitfalls}`);
        if (verification) sections.push(`## 验证与验收标准\n${verification}`);
        content = sections.join('\n\n');
      }

      const sopTitle = title.startsWith('SOP') || title.startsWith('【SOP】') ? title : `SOP：${title || '通用规则'}`;
      const suggestedTags = Array.isArray(body.tags) && body.tags.length ? body.tags : ['SOP', '自进化', '经验沉淀'];
      const nowIso = new Date().toISOString();
      const noteContent = `# ${sopTitle}\n\n${content}`;
      const hash = store.computeContentHash(noteContent);
      const existingId = store.findNoteIdByHash(projectId, hash);
      if (existingId) {
        const existing = store.getNote(existingId);
        if (existing) {
          return sendJson(res, 200, {
            success: true,
            reused: true,
            message: '已存在相同内容的 SOP 笔记，已复用',
            note: existing
          });
        }
      }
      const note = {
        id: `sop-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        title: sopTitle,
        kind: 'SOP',
        category: body.category || '工程SOP',
        projectId,
        tags: normalizeTags(suggestedTags),
        pin: false,
        content: noteContent,
        source: 'distilled-sop',
        kindTier: 'permanent',
        createdAt: nowIso,
        updatedAt: nowIso,
        hash
      };
      store.saveNote(note);
      store.getDb().prepare('INSERT OR IGNORE INTO categories (project_id, name) VALUES (?, ?)').run(projectId, note.category);
      store.replaceChunks(note.id, chunkNote(note).map(c => ({ id: c.id, heading: c.heading, text: c.text, hash: contentHash(`${hash}:${c.heading}:${c.text.slice(0, 200)}`) })));
      if (cachedIncrementalIndex) cachedIncrementalIndex.updateNote(note, 'upsert');
      scheduleVectorAndLinksUpdate({ notes: [], projects: data.projects || [], rejectedLinks: [], skipAutoHandoff: true }, [note.id]);
      store.enqueueJob('entity-extract', { noteId: note.id }, { dedupeKey: note.id });
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'distill_sop_save', resourceId: note.id, ip: req.socket.remoteAddress, detail: `project=${projectId}` });
      return sendJson(res, 201, {
        success: true,
        reused: false,
        message: 'SOP 已直接保存为正式笔记',
        note
      });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  // [P3-T4] 跨项目实体共现分析
  if (pathname === '/api/entities/cross-project' && method === 'GET') {
    const minProjects = Math.max(1, Math.min(10, Number(query.minProjects) || 2));
    const entities = store.getCrossProjectEntities(minProjects);
    return sendJson(res, 200, { entities, count: entities.length });
  }
  // [P3-T4] 实体列表查询
  if (pathname === '/api/entities' && method === 'GET') {
    const entities = store.listEntities(query.project);
    return sendJson(res, 200, { entities, count: entities.length });
  }
  // [P1-A] 归并动作：将 source 笔记内容摘要追加到 target permanent 笔记
  if (pathname === '/api/notes/merge' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const sourceId = String(body.sourceId || '').trim();
      const targetId = String(body.targetId || '').trim();
      if (!sourceId || !targetId) return sendJson(res, 400, { error: 'sourceId and targetId are required' });
      if (sourceId === targetId) return sendJson(res, 400, { error: 'Cannot merge a note into itself' });
      const result = store.mergeNote(sourceId, targetId);
      if (result.merged) {
        // 直写 DB 后同步内存快照，防止后续 saveData 全量回写把 merged_to/source 冲回旧值（既有隐患，随 P0 一并修复）
        const memSource = data.notes.find(item => item.id === sourceId);
        if (memSource) {
          memSource.mergedTo = targetId;
          memSource.source = `merged:${new Date().toISOString().slice(0, 10)}`;
          if (cachedIncrementalIndex) {
            cachedIncrementalIndex.updateNote(memSource, 'upsert');
            const targetNote = store.getNote(targetId);
            if (targetNote) cachedIncrementalIndex.updateNote(targetNote, 'upsert');
          }
        }
      }
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'note_merge', resource_id: sourceId, details: JSON.stringify({ targetId, merged: result.merged }), ip: req.socket.remoteAddress });
      return sendJson(res, 200, { success: true, ...result });
    } catch (error) { return sendJson(res, 400, { error: error.message || 'Merge failed' }); }
  }
  if (pathname === '/api/notes' && method === 'POST') {
    trackSaveStart();
    try {
      const body = await parseJsonBody(req);
      const now = new Date().toISOString();
      const projectId = resolveProjectId(data, body.projectId ?? body.project_id);
      const rawKind = String(body.kind || '知识');
      const validKind = ['决策', 'SOP', '项目背景', '研究', '知识'].includes(rawKind) ? rawKind : '知识';
      // [P0] pin 权限收窄：仅 permanent-eligible kind 允许 pin=true
      const requestedPin = body.pin === true;
      const pinAllowed = ['决策', 'SOP', '项目背景'].includes(validKind);
      const note = { id: `note-${Date.now()}`, title: String(body.title || '未命名笔记'), kind: validKind, category: String(body.category || '未分类'), projectId, tags: normalizeTags(body.tags), pin: requestedPin && pinAllowed, content: String(body.content || ''), source: body.source || 'api-notes', kindTier: body.kind_tier || (pinAllowed ? 'permanent' : 'literature'), createdAt: now, updatedAt: now };
      // [任务A] opt-in 幂等去重：调用方显式传 dedupe=true 时，同 project+title+content 且未归并的笔记已存在则复用，不新建
      // （复用 createOrReuseArchiveProposal 的"存在即复用"思路；不传 dedupe 的调用方行为零变化）
      if (body.dedupe === true) {
        const existing = data.notes.find(item => item.projectId === projectId && !item.mergedTo
          && item.title === note.title && item.content === note.content);
        if (existing) return sendJson(res, 200, { success: true, note: existing, reused: true });
      }
      data.notes.unshift(note);
      if (!data.categories.includes(note.category)) {
        data.categories.push(note.category);
        store.getDb().prepare("INSERT OR IGNORE INTO categories (project_id,name) VALUES (?,?)").run(projectId, note.category);
      }
      store.saveNote(note);
      if (cachedIncrementalIndex) cachedIncrementalIndex.updateNote(note, 'upsert');
      scheduleVectorAndLinksUpdate(data, note.id);
      recordSaveMemoryEvent(note.id, note.title, projectId); // [P1-T4-fix] save_memory 成功后刷新触发条件（不新建 proposal）
      setImmediate(() => {
        try {
          store.clearPendingAutoProposals(projectId);
        } catch (err) {
          console.warn('[AI Vault] clearPendingAutoProposals background error (' + projectId + '):', err.message);
        }
      });            // [P1-T4-fix] 清理本项目 pending 自动建议
      store.enqueueJob('entity-extract', { noteId: note.id }, { dedupeKey: note.id }); // [P2-T5-fix] 低风险队列闭环证明（幂等入队）
      store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'note_create', resource_id: note.id, ip: req.socket.remoteAddress }); // [P3-T2]
      // [P2] permanent 笔记写入时检查相似度
      if (note.kindTier === 'permanent') {
        try {
          await new Promise(r => setImmediate(r));
          const similar = await store.findSimilarPermanent(note.content, projectId, note.id);
          if (similar) {
            note.warning = `发现高度相似的现有 permanent 笔记"${similar.existingTitle}"（相似度: ${similar.similarity}），建议使用 /api/notes/merge 更新现有笔记而不是新建`;
            note.existing_note_id = similar.existingNoteId;
          }
        } catch (e) { console.warn('[AI Vault] P2 similarity check failed:', e.message); }
      }
      return sendJson(res, 201, { success: true, note });
    } catch (error) { const status = error.statusCode || error.status || 400; return sendJson(res, status, { error: error.message || 'Invalid JSON' }); }
    finally { trackSaveEnd(); }
  }
  if (pathname.startsWith('/api/notes/') && pathname.endsWith('/version-chain') && method === 'GET') {
    const id = decodeURIComponent(pathname.slice('/api/notes/'.length, -'/version-chain'.length));
    const chain = store.getVersionChain(id);
    if (!chain) return sendJson(res, 404, { error: 'Note not found' });
    return sendJson(res, 200, chain);
  }
  if (pathname.startsWith('/api/notes/') && pathname.endsWith('/supersede') && method === 'POST') {
    if (authInfo?.scope !== 'admin') {
      store.writeAudit({
        tokenId: authInfo?.id,
        tokenName: authInfo?.name,
        action: 'forbidden_admin',
        ip: req.socket.remoteAddress,
        detail: pathname
      });
      return sendJson(res, 403, { error: 'Forbidden: admin scope required' });
    }
    const oldId = decodeURIComponent(pathname.slice('/api/notes/'.length, -'/supersede'.length));
    try {
      const body = await parseJsonBody(req);
      const newNoteId = body.newNoteId ? String(body.newNoteId).trim() : '';
      const reason = body.reason ? String(body.reason).trim() : '';
      const allowCrossProject = Boolean(body.allowCrossProject);

      const result = store.supersedeNote({
        oldId,
        newNoteId,
        reason,
        allowCrossProject,
        operator: authInfo?.name || 'api',
        tokenId: authInfo?.id,
        ip: req.socket.remoteAddress
      });

      const oldInMemory = data.notes.find(n => n.id === oldId);
      if (oldInMemory) {
        oldInMemory.supersedesId = newNoteId;
        oldInMemory.validUntil = result.validUntil;
        oldInMemory.updatedAt = result.updatedAt;
        if (cachedIncrementalIndex) cachedIncrementalIndex.updateNote(oldInMemory, 'upsert');
      }
      const newNote = store.getNote(newNoteId);
      if (cachedIncrementalIndex && newNote) cachedIncrementalIndex.updateNote(newNote, 'upsert');

      return sendJson(res, 200, { success: true, ...result });
    } catch (err) {
      const status = err.statusCode || (err.message && err.message.includes('not found') ? 404 : 400);
      return sendJson(res, status, { error: err.message || 'Supersede operation failed' });
    }
  }
  if (pathname.startsWith('/api/notes/') && method === 'GET') {
    const id = decodeURIComponent(pathname.slice('/api/notes/'.length));
    let note = data.notes.find(item => item.id === id);
    if (!note) {
      const dbRow = store.getDb().prepare('SELECT * FROM notes WHERE id = ?').get(id);
      if (!dbRow) return sendJson(res, 404, { error: 'Note not found' });
      note = store.rowToNote(dbRow);
    }
    let supersededBy = null;
    const targetSupersedeId = note.supersedesId || note.supersedes_id;
    if (targetSupersedeId) {
      const target = store.getDb().prepare('SELECT id, title, created_at, updated_at FROM notes WHERE id = ?').get(targetSupersedeId);
      if (target) {
        supersededBy = { id: target.id, title: target.title, createdAt: target.created_at, updatedAt: target.updated_at };
      } else {
        supersededBy = { id: targetSupersedeId, title: '未知笔记' };
      }
    }
    const prevRows = store.getDb().prepare('SELECT id, title, created_at, updated_at FROM notes WHERE supersedes_id = ?').all(note.id);
    const supersededNotes = prevRows.map(r => ({ id: r.id, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at }));

    return sendJson(res, 200, {
      note: {
        ...note,
        supersededBy,
        supersededNotes
      }
    });
  }
  if (pathname.startsWith('/api/notes/') && method === 'PUT') {
    trackSaveStart();
    try {
      const id = decodeURIComponent(pathname.slice('/api/notes/'.length));
      const index = data.notes.findIndex(note => note.id === id);
      if (index === -1) return sendJson(res, 404, { error: 'Note not found' });
      const body = await parseJsonBody(req);
      const current = data.notes[index];
      const projectId = body.projectId === undefined ? (current.projectId || 'personal-vault') : body.projectId;
      if (!data.projects.some(project => project.id === projectId)) return sendJson(res, 400, { error: 'Project not found' });
      const rawKindUpdate = body.kind === undefined ? (current.kind || '知识') : String(body.kind || '知识');
      const validKindUpdate = ['决策', 'SOP', '项目背景', '研究', '知识'].includes(rawKindUpdate) ? rawKindUpdate : '知识';
      // [P0] pin 权限收窄：更新时也校验，非 permanent-eligible kind 不允许 pin=true
      const pinAllowedUpdate = ['决策', 'SOP', '项目背景'].includes(validKindUpdate);
      const effectivePin = body.pin === undefined ? (current.pin === true && pinAllowedUpdate) : (body.pin === true && pinAllowedUpdate);
      const effectiveKindTier = body.kind_tier || (body.kind !== undefined ? (pinAllowedUpdate ? 'permanent' : 'literature') : (current.kindTier || 'literature'));
      const note = { ...current, title: body.title === undefined ? current.title : String(body.title || '未命名笔记'), kind: validKindUpdate, category: body.category === undefined ? current.category : String(body.category || '未分类'), projectId, tags: body.tags === undefined ? current.tags : normalizeTags(body.tags), pin: effectivePin, content: body.content === undefined ? current.content : String(body.content), source: body.source === undefined ? (current.source || '') : String(body.source), kindTier: effectiveKindTier, updatedAt: new Date().toISOString() };
      data.notes[index] = note;
      if (!data.categories.includes(note.category)) {
        data.categories.push(note.category);
        store.getDb().prepare("INSERT OR IGNORE INTO categories (project_id,name) VALUES (?,?)").run(projectId, note.category);
      }
      store.saveNote(note);
      if (cachedIncrementalIndex) cachedIncrementalIndex.updateNote(note, 'upsert');
      scheduleVectorAndLinksUpdate(data, note.id);
      store.enqueueJob('entity-extract', { noteId: note.id }, { dedupeKey: note.id }); // [P2-T5-fix] 更新后幂等重提取
      return sendJson(res, 200, { success: true, note });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
    finally { trackSaveEnd(); }
  }
  if (pathname.startsWith('/api/notes/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/notes/'.length));
    // [P0-fix] 改为显式 deleteNote（连带清 chunks），不再依赖 saveData 差集删除（已移除，防过时快照吞行）
    const existed = data.notes.some(note => note.id === id);
    if (!existed) return sendJson(res, 404, { error: 'Note not found' });
    store.deleteNote(id);
    data.notes = data.notes.filter(note => note.id !== id);
    if (cachedIncrementalIndex) cachedIncrementalIndex.updateNote({ id }, 'delete');
    store.writeAudit({ tokenId: authInfo?.id, tokenName: authInfo?.name, action: 'note_delete', resource_id: id, ip: req.socket.remoteAddress }); // [P3-T2]
    return sendJson(res, 200, { success: true });
  }
  // [P3-T2] Token 管理（admin scope，中间件已拦截）
  if (pathname === '/api/tokens' && method === 'GET') return sendJson(res, 200, { tokens: store.listTokens() });
  if (pathname === '/api/tokens' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const created = store.createToken(body.name || 'token', body.scope || 'read');
      store.writeAudit({ tokenId: authInfo.id, tokenName: authInfo.name, action: 'token_create', resource_id: created.id, ip: req.socket.remoteAddress, detail: `name=${created.name} scope=${created.scope}` });
      return sendJson(res, 201, created); // plaintext 仅此一次返回
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  if (pathname.startsWith('/api/tokens/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/tokens/'.length));
    store.revokeToken(id);
    store.writeAudit({ tokenId: authInfo.id, tokenName: authInfo.name, action: 'token_revoke', resource_id: id, ip: req.socket.remoteAddress });
    return sendJson(res, 200, { success: true });
  }
  // [P3-T2] 审计日志查询（admin scope）
  if (pathname === '/api/audit' && method === 'GET') {
    const limit = Math.min(Number(query.limit) || 100, 500);
    const offset = Math.max(Number(query.offset) || 0, 0);
    return sendJson(res, 200, { entries: store.listAudit(limit, offset), total: store.countAudit() });
  }
  // [P3-T2] TLS / 绑定状态
  if (pathname === '/api/tls-status' && method === 'GET') {
    return sendJson(res, 200, { tls: USE_TLS, host: BIND_HOST, port: PORT, protocol: USE_TLS ? 'https' : 'http' });
  }
  // [P3-T4] Git 同步触发（admin scope）
  if (pathname === '/api/sync/git' && method === 'POST') {
    try {
      const { execSync } = require('child_process');
      const exportDir = path.join(store.DATA_DIR, 'vault-export');
      // 1. 导出 Vault 为 Markdown 文件树
      fs.mkdirSync(exportDir, { recursive: true });
      const existing = new Set(fs.readdirSync(exportDir).filter(f => f.endsWith('.md')).map(f => f));
      const written = new Set();
      data.notes.forEach(note => {
        // [P2-T4] 获取笔记关联实体，生成 [[实体]] 双向链接
        const entities = store.getNoteEntities(note.id);
        const entityLinks = entities.length > 0
          ? '\n\n## 相关实体\n' + entities.map(e => `- [[${e.name}]]`).join('\n')
          : '';

        const frontmatter = `---\nid: ${note.id}\ntitle: ${note.title || ''}\nkind: ${note.kind || '知识'}\ncategory: ${note.category || ''}\ntags: ${(note.tags || []).join(',')}\nproject: ${note.projectId || 'personal-vault'}\nupdated: ${note.updatedAt}\n---\n\n`;
        const safe = (note.title || note.id).replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) + '.md';
        fs.writeFileSync(path.join(exportDir, safe), frontmatter + (note.content || '') + entityLinks, 'utf8');
        written.add(safe);
      });
      // 删除已不存在的导出文件
      existing.forEach(f => { if (!written.has(f)) { try { fs.unlinkSync(path.join(exportDir, f)); } catch {} } });
      const cfg = store.getSyncConfig();
      if (!cfg.remoteUrl) return sendJson(res, 400, { error: 'sync_config 未配置 remote_url，请先在 sync_config 表设置' });
      const branch = cfg.branch || 'main';
      const gitOpts = { cwd: exportDir, encoding: 'utf8', timeout: 30000 };
      try { execSync('git init', gitOpts); } catch {}
      if (cfg.authorName) execSync(`git config user.name "${cfg.authorName}"`, gitOpts);
      if (cfg.authorEmail) execSync(`git config user.email "${cfg.authorEmail}"`, gitOpts);
      execSync('git add -A', gitOpts);
      try { execSync(`git commit -m "vault sync ${new Date().toISOString()}"`, gitOpts); } catch {}
      try { execSync(`git pull --rebase origin ${branch}`, gitOpts); } catch (e) { /* 首次无远程 */ }
      // 检测冲突文件
      const conflicts = [];
      try { execSync('git status --porcelain', gitOpts).split('\n').forEach(line => { if (line.includes('UU') || line.includes('AA')) conflicts.push(line.trim()); }); } catch {}
      // 冲突文件改名为 .conflict.md
      if (conflicts.length) {
        conflicts.forEach(c => {
          const file = c.split(/\s+/).pop();
          if (file && file.endsWith('.md')) { try { fs.renameSync(path.join(exportDir, file), path.join(exportDir, file.replace(/\.md$/, '.conflict.md'))); } catch {} }
        });
      }
      // 导回 SQLite（从 vault-export 重新读取）
      const importResults = { conflicts, committed: written.size };
      store.writeAudit({ tokenId: authInfo.id, tokenName: authInfo.name, action: 'sync_git', ip: req.socket.remoteAddress, detail: JSON.stringify(importResults) });
      try { execSync(`git push origin ${branch}`, gitOpts); } catch (e) { return sendJson(res, 200, { success: true, warning: 'push 失败（可能需先 set-url remote）', results: importResults, error: e.message }); }
      return sendJson(res, 200, { success: true, results: importResults });
    } catch (e) { return sendJson(res, 500, { error: 'sync failed: ' + e.message }); }
  }
  // [P3-T4] Git 同步配置
  if (pathname === '/api/sync/git/config' && method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      store.saveSyncConfig({ remoteUrl: body.remoteUrl || '', branch: body.branch || 'main', authorName: body.authorName || '', authorEmail: body.authorEmail || '' });
      store.writeAudit({ tokenId: authInfo.id, tokenName: authInfo.name, action: 'sync_git_config', ip: req.socket.remoteAddress });
      return sendJson(res, 200, { success: true });
    } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
  }
  if (pathname === '/api/sync/git/config' && method === 'GET') return sendJson(res, 200, store.getSyncConfig());
  serveStatic(req, res, pathname);
});

// ── Progress Map 聚合与执行 ──
function resolveProgressProject(data, hint) {
  const requested = String(hint || '').trim();
  if (!requested) {
    const error = new Error('project is required');
    error.statusCode = 400;
    throw error;
  }
  const match = resolveProject(data, requested);
  if (match?.ambiguous) {
    const error = new Error(`项目标识 "${requested}" 匹配到多个项目：${match.candidates.map(project => `${project.name || project.id} (${project.id})`).join('、')}`);
    error.statusCode = 409;
    throw error;
  }
  if (!match) {
    const error = new Error(`项目不存在：${requested}`);
    error.statusCode = 404;
    throw error;
  }
  return match;
}

function buildProgressMapPayload(data, query, req, includeMarkdown) {
  const requested = String(query.project || '').trim();
  const projects = requested
    ? [resolveProgressProject(data, requested)]
    : activeProjects(data);
  const range = progressMap.resolveRange({
    from: query.from,
    to: query.to,
    days: query.days,
    cursor: query.cursor,
    timeZone: PROGRESS_MAP_TIMEZONE
  });
  const projectIds = projects.map(project => project.id);
  const dailyRows = store.listDailyProgress({ projectIds, from: range.from, to: range.to });
  const planItems = store.listPlanItemsForProjects(projectIds);
  const suggestions = projectIds.length ? store.listPlanSuggestions({ projectIds, status: 'pending' }) : [];
  const model = progressMap.buildProgressMapModel({
    projects,
    dailyRows,
    planItems,
    suggestions,
    range,
    timeZone: PROGRESS_MAP_TIMEZONE,
    includeEmpty: query.includeEmpty === '1' || query.include_empty === '1'
  });
  const hasMore = store.hasDailyProgressBefore(projectIds, range.from);
  return {
    ...model,
    hasMore,
    nextCursor: hasMore ? range.from : null,
    markdown: includeMarkdown ? model.markdown : undefined
  };
}

function splitProgressDateRange(from, to, maxDays = 31) {
  const chunks = [];
  let start = from;
  while (start <= to) {
    let end = progressMap.addDays(start, Math.max(1, maxDays) - 1);
    if (end > to) end = to;
    chunks.push({ from: start, to: end });
    start = progressMap.addDays(end, 1);
  }
  return chunks;
}

async function runProgressMapForDate(date, options = {}) {
  const projectsList = store.listProjects();
  const data = { projects: projectsList.length ? projectsList : loadData().projects };
  const timeZone = PROGRESS_MAP_TIMEZONE;
  const allProjects = activeProjects(data);
  let projects = allProjects;
  if (options.projectId) {
    const match = allProjects.find(project => project.id === options.projectId);
    if (!match) {
      const error = new Error(`项目不存在：${options.projectId}`);
      error.statusCode = 404;
      throw error;
    }
    projects = [match];
  }
  projects = projects.slice(0, PROGRESS_MAP_MAX_PROJECTS);
  const dayStart = progressMap.dayBounds(date, timeZone).startIso;
  const usageSource = options.usageSource || 'progress_map_manual';
  const results = [];
  let calls = 0;
  for (const project of projects) {
    if (options.maxCallsPerDay && calls >= options.maxCallsPerDay) {
      results.push({ projectId: project.id, status: 'run_cap_reached' });
      break;
    }
    const globalCalls = store.countUsageEvents({ sourcePrefix: 'progress_map_', since: dayStart });
    if (globalCalls >= PROGRESS_MAP_DAILY_LLM_CAP) {
      results.push({ projectId: project.id, status: 'global_quota_exceeded' });
      break;
    }
    if (usageSource === 'progress_map_daily') {
      const projectCalls = store.countUsageEvents({ source: 'progress_map_daily', projectId: project.id, since: dayStart });
      if (projectCalls >= PROGRESS_MAP_PROJECT_DAILY_CAP) {
        results.push({ projectId: project.id, status: 'project_quota_exceeded' });
        continue;
      }
    }
    if (usageSource === 'progress_map_manual') {
      const projectCalls = store.countUsageEvents({ source: 'progress_map_manual', projectId: project.id, since: dayStart });
      if (projectCalls >= PROGRESS_MAP_MANUAL_PROJECT_DAILY_CAP) {
        results.push({ projectId: project.id, status: 'project_manual_quota_exceeded' });
        continue;
      }
    }
    try {
      const planItems = store.listPlanItems(project.id);
      const result = await progressMap.generateDailyProgress({
        store,
        callModel: async (messages, modelOptions) => callConfiguredModel({ modelSettings: await modelPool.settings() }, null, messages, modelOptions),
        project,
        date,
        timeZone,
        force: options.force === true,
        usageSource,
        maxInputChars: PROGRESS_MAP_INPUT_CHARS,
        maxSummaryChars: PROGRESS_MAP_SUMMARY_MAX_CHARS,
        timeoutMs: 90000,
        planItems
      });
      results.push(result);
      if (result.status === 'generated' || result.status === 'error') calls += 1;
    } catch (error) {
      results.push({ projectId: project.id, date, status: 'error', error: error.message });
      calls += 1;
    }
  }
  return { date, timezone: timeZone, results };
}

let progressMapDoneDate = '';
async function maybeRunDailyProgressMap() {
  if (!PROGRESS_MAP_ENABLED) return;
  const clock = progressMap.localClock(new Date(), PROGRESS_MAP_TIMEZONE);
  if (progressMapDoneDate === clock.date) return;
  if (clock.hour < PROGRESS_MAP_HOUR || (clock.hour === PROGRESS_MAP_HOUR && clock.minute < PROGRESS_MAP_MINUTE)) return;
  progressMapDoneDate = clock.date;
  try {
    const result = await runProgressMapForDate(clock.date, {
      trigger: 'daily',
      usageSource: 'progress_map_daily'
    });
    const detail = {
      date: clock.date,
      timezone: PROGRESS_MAP_TIMEZONE,
      generated: result.results.filter(item => item.status === 'generated').length,
      unchanged: result.results.filter(item => item.status === 'unchanged').length,
      locked: result.results.filter(item => item.status === 'locked').length,
      empty: result.results.filter(item => item.status === 'empty').length,
      errors: result.results.filter(item => item.status === 'error').length,
      quota: result.results.filter(item => String(item.status).includes('quota')).length
    };
    store.writeAudit({ tokenId: null, tokenName: 'system', action: 'progress_map_daily_run', ip: '127.0.0.1', detail: JSON.stringify(detail) });
    console.log(`[AI Vault] progress map daily run done: ${JSON.stringify(detail)}`);
  } catch (error) {
    console.warn('[AI Vault] progress map daily run failed:', error.message);
    store.writeAudit({ tokenId: null, tokenName: 'system', action: 'progress_map_daily_run', ip: '127.0.0.1', detail: JSON.stringify({ error: error.message }) });
  }
}

async function maybeRunDailySync() {
  const data = loadData();
  if (!data.syncSettings?.enabled) return;
  const state = loadSyncState();
  if (state.lastRunAt && Date.now() - new Date(state.lastRunAt).getTime() < 24 * 60 * 60 * 1000) return;
  try { await runSessionSync(data); } catch (error) { console.error('[AI Vault] daily session sync failed:', error.message); }
}

// [P2-T5][P1-T4][Hotfix-2] 归档 Hook：检测会话收尾信号（10 分钟空闲 / 有 retrieve 无 save / 新笔记未归档）
// 增加严格防循环机制：指纹去重（不值得归档亦缓存）、每项目单飞、失败退避、项目与全局每日限流、token 上限、环境变量默认关闭
async function maybeTriggerArchiveProposal() {
  return { created: false, changes: 0, lastInsertRowid: null, reason: 'retired' };
}

async function legacyMaybeTriggerArchiveProposalUnused() {
  if (!isArchiveModelHookEnabled()) {
    return { created: false, changes: 0, lastInsertRowid: null, reason: 'hook-disabled' };
  }

  const events = loadMcpEvents();
  if (events.length === 0) return { created: false, changes: 0, lastInsertRowid: null, reason: 'no-events' };
  const retrieveEvents = events.filter(e => e.tool === 'retrieve_evidence' || e.tool === 'get_context_pack');
  const saveEvents = events.filter(e => e.tool === 'save_memory');
  if (retrieveEvents.length === 0) return { created: false, changes: 0, lastInsertRowid: null, reason: 'no-retrieve-events' };

  const lastRetrieve = retrieveEvents[retrieveEvents.length - 1];
  const lastAny = events[events.length - 1];
  const lastRetrieveTime = new Date(lastRetrieve.timestamp).getTime();
  const idleMs = Date.now() - lastRetrieveTime;

  // 条件 1：距上次 retrieve 调用超过 10 分钟无新调用
  const idleTriggered = idleMs >= ARCHIVE_IDLE_THRESHOLD_MS;
  // 条件 2：retrieve 命中过但从未 save_memory
  const noSaveTriggered = saveEvents.length === 0 && retrieveEvents.some(e => e.found);
  if (!idleTriggered && !noSaveTriggered) return { created: false, changes: 0, lastInsertRowid: null, reason: 'conditions-not-met' };

  // 规范化 recentQueries
  const recentQueries = [...new Set(retrieveEvents.slice(-5).map(e => String(e.query || '').trim().toLowerCase()).filter(Boolean))].sort();
  if (recentQueries.length === 0) return { created: false, changes: 0, lastInsertRowid: null, reason: 'no-valid-queries' };
  const sessionSummary = recentQueries.join('\n');

  const data = loadData();
  const rawCandidate = String(lastRetrieve.projectId || '').trim();
  let projectId = 'personal-vault';
  if (rawCandidate && rawCandidate !== 'personal-vault') {
    try { projectId = resolveProjectId(data, rawCandidate); } catch { projectId = rawCandidate; }
  }

  // 守卫 2: 每项目单飞 (Per-project single-flight)
  if (archiveHookInFlightProjects.has(projectId)) {
    return { created: false, changes: 0, lastInsertRowid: null, reason: 'project-in-flight' };
  }

  // 守卫 3: 失败退避 (Failure backoff: 发生错误时不缓存指纹，由退避窗口抑制高频重试)
  const failState = archiveHookFailures.get(projectId);
  if (failState && Date.now() < failState.nextEligibleAt) {
    const waitSec = Math.ceil((failState.nextEligibleAt - Date.now()) / 1000);
    return { created: false, changes: 0, lastInsertRowid: null, reason: 'failure-backoff', waitSeconds: waitSec };
  }

  // 守卫 4: 事件指纹去重（“不值得归档”的结果亦缓存，绝不重复触发）
  const eventFingerprint = crypto.createHash('sha256')
    .update(`${projectId}::${sessionSummary}::${lastRetrieve.timestamp}`)
    .digest('hex');

  if (archiveHookFingerprintCache.has(eventFingerprint)) {
    const cached = archiveHookFingerprintCache.get(eventFingerprint);
    return { created: false, changes: 0, lastInsertRowid: null, reason: 'duplicate-fingerprint-cached', cachedOutcome: cached.shouldArchive };
  }

  // 守卫 5: 每日配额与 token 上限 (任一先到即停)
  const tracker = getArchiveHookDailyTracker();
  const projCalls = tracker.projectCalls.get(projectId) || 0;

  if (projCalls >= ARCHIVE_HOOK_PROJECT_DAILY_LIMIT) {
    rateLimitedWarn(`archive_hook_proj_limit_${projectId}`, `[AI Vault] archive hook skipped: project ${projectId} daily limit reached (${projCalls}/${ARCHIVE_HOOK_PROJECT_DAILY_LIMIT})`);
    return { created: false, changes: 0, lastInsertRowid: null, reason: 'project-daily-limit-reached' };
  }

  if (tracker.globalCalls >= ARCHIVE_HOOK_GLOBAL_DAILY_LIMIT) {
    rateLimitedWarn('archive_hook_global_limit', `[AI Vault] archive hook skipped: global daily limit reached (${tracker.globalCalls}/${ARCHIVE_HOOK_GLOBAL_DAILY_LIMIT})`);
    return { created: false, changes: 0, lastInsertRowid: null, reason: 'global-daily-limit-reached' };
  }

  if (tracker.globalTokens >= ARCHIVE_HOOK_GLOBAL_DAILY_TOKEN_LIMIT) {
    rateLimitedWarn('archive_hook_token_limit', `[AI Vault] archive hook skipped: global daily token limit reached (${tracker.globalTokens}/${ARCHIVE_HOOK_GLOBAL_DAILY_TOKEN_LIMIT})`);
    return { created: false, changes: 0, lastInsertRowid: null, reason: 'global-token-limit-reached' };
  }

  const settings = modelSettings(data);
  let proposal = { id: `prop-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`, source: idleTriggered ? 'idle' : 'no-save', triggerEvent: lastAny.tool, projectId, queries: recentQueries, createdAt: new Date().toISOString(), status: 'pending' };

  archiveHookInFlightProjects.add(projectId);
  try {
    if (settings.activeConnectionId) {
      try {
        const result = await callConfiguredModel(data, settings.activeConnectionId, [
          { role: 'system', content: '判断以下会话摘要是否包含值得长期保存的决策/SOP/研究结论。输出严格 JSON：{"shouldArchive":true|false,"kind":"决策|SOP|项目背景|研究|知识","title":"","summary":"","suggestedTags":[""]}。无价值时 shouldArchive=false。不要编造未在摘要中出现的内容。' },
          { role: 'user', content: `会话最近 5 条查询：\n${sessionSummary}` }
        ], { source: 'archive_trigger_check', projectId, json: true, maxTokens: 600, temperature: 0.1 });

        // 记入调用数与 token 消耗
        tracker.globalCalls++;
        tracker.projectCalls.set(projectId, projCalls + 1);
        const tokensUsed = Number(result?.usage?.totalTokens || (result?.usage?.inputTokens || 0) + (result?.usage?.outputTokens || 0)) || 0;
        tracker.globalTokens += tokensUsed;

        clearArchiveHookFailure(projectId);

        const cleaned = result.content.replace(/^\`\`\`json\s*|\`\`\`$/g, '').trim();
        try { Object.assign(proposal, JSON.parse(cleaned)); } catch { proposal.shouldArchive = false; proposal.parseError = '模型未返回有效 JSON'; }
      } catch (error) {
        recordArchiveHookFailure(projectId);
        proposal.shouldArchive = false;
        proposal.modelError = error.message;
        rateLimitedWarn('archive_hook_model_err', `[AI Vault] archive hook model call failed: ${error.message}`);
      }
    } else {
      // 未配置模型时降级为规则判断
      const rulePattern = /决定|采用|步骤|SOP|结论|方案|约束|原则|选型|部署|实施|验收/i;
      const matched = rulePattern.test(sessionSummary);
      proposal.shouldArchive = matched;
      proposal.kind = matched ? '知识' : null;
      proposal.title = matched ? `会话归档 · ${recentQueries[0]?.slice(0, 40) || '未命名'}` : '';
      proposal.summary = matched ? `基于规则匹配的会话归档草稿。查询关键词：\n${sessionSummary}` : '';
      proposal.suggestedTags = matched ? ['自动归档', '规则触发'] : [];
      proposal.ruleBased = true;
    }

    // 无论模型判断是 true 还是 false（"不值得归档"），均缓存指纹；若为网络/调用异常则不缓存指纹，走失败退避
    if (!proposal.modelError) {
      cacheArchiveHookFingerprint(eventFingerprint, {
        shouldArchive: Boolean(proposal.shouldArchive),
        title: proposal.title || null
      });
    }

    if (proposal.shouldArchive) {
      const result = store.createOrReuseArchiveProposal(proposal);
      if (result.created) console.log(`[AI Vault] archive proposal created: ${proposal.title} (source=${proposal.source}, rowid=${result.lastInsertRowid})`);
      return result;
    }
    return { created: false, changes: 0, lastInsertRowid: null, reason: 'not-archive-worthy' };
  } finally {
    archiveHookInFlightProjects.delete(projectId);
  }
}

// [P1-T4] 服务端归档兜底 Trigger：不依赖 Agent 自觉，确定性判断
// [P1-T4-fix] 仅由 60s 空闲巡检调用；触发条件可配置；fingerprint 稳定计算，由 SQLite 唯一索引 + 事务保证去重；只写 pending 建议。
function archiveTriggerCheck(projectId) {
  return { created: false, retired: true };
}

function legacyArchiveTriggerCheckUnused(projectId) {
  if (!ARCHIVE_TRIGGER_ENABLED) return;
  const rawId = String(projectId || '').trim();
  if (!rawId) return; // 空 project_id 巡检静默跳过，不再报错
  let pid = 'personal-vault';
  if (rawId !== 'personal-vault') {
    try {
      const data = loadData();
      pid = resolveProjectId(data, rawId);
    } catch {
      pid = rawId;
    }
  }
  const events = loadMcpEvents().filter(e => {
    const ep = String(e.projectId || '').trim();
    return (ep || 'personal-vault') === pid || ep === rawId;
  });
  const retrieveEvents = events.filter(e => e.tool === 'retrieve_evidence');
  if (retrieveEvents.length === 0) return;
  if (!retrieveEvents.some(e => e.found)) return; // 条件 1：近期存在命中检索
  const lastRetrieveTime = new Date(retrieveEvents[retrieveEvents.length - 1].timestamp).getTime();
  const saveEvents = events.filter(e => e.tool === 'save_memory');
  const lastSaveTime = saveEvents.length ? new Date(saveEvents[saveEvents.length - 1].timestamp).getTime() : 0;
  if (lastSaveTime >= lastRetrieveTime) return;   // 条件 2：末次检索后尚未归档
  if (Date.now() - lastRetrieveTime < ARCHIVE_TRIGGER_IDLE_MS) return; // 条件 3：空闲超过阈值
  // 规范化 recentQueries：去空白、小写、去重、排序，保证同会话语义等价查询得到同一 fingerprint
  const recentQueries = [...new Set(retrieveEvents.slice(-5).map(e => String(e.query || '').trim().toLowerCase()).filter(Boolean))].sort();
  const proposal = {
    id: `prop-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    source: 'auto-trigger', triggerEvent: 'retrieve', projectId: pid,
    queries: recentQueries, createdAt: new Date().toISOString(), status: 'pending',
    shouldArchive: true, kind: '知识',
    title: `会话归档 · ${recentQueries[0]?.slice(0, 40) || '未命名'}`,
    summary: `基于服务端兜底触发的会话归档。查询关键词：\n${recentQueries.join('\n')}`,
    suggestedTags: ['自动归档', '兜底触发'], ruleBased: true
  };
  const created = store.createOrReuseArchiveProposal(proposal);
  if (created.created) console.log(`[AI Vault] auto-trigger archive proposal: ${proposal.title} (rowid=${created.lastInsertRowid})`);
  return created;
}

// [P1-T4-fix] 60s 空闲巡检入口：对近期有检索活动的项目逐一执行兜底检查
function archiveTriggerSweep() {
  return [];
}

function legacyArchiveTriggerSweepUnused() {
  const events = loadMcpEvents();
  const projectIds = [...new Set(events
    .filter(e => e.tool === 'retrieve_evidence')
    .map(e => String(e.projectId || '').trim())
    .filter(Boolean))];
  if (projectIds.length === 0) return;
  projectIds.forEach(id => {
    try {
      archiveTriggerCheck(id);
    } catch (err) {
      console.warn("[AI Vault] archiveTriggerCheck skipped for \"" + id + "\":", err.message);
    }
  });
}

let archiveQueueMaintenanceBusy = false;
async function runScheduledArchiveQueueMaintenance() {
  return { retired: true };
}

async function legacyRunScheduledArchiveQueueMaintenanceUnused() {
  if (archiveQueueMaintenanceBusy) return null;
  archiveQueueMaintenanceBusy = true;
  const startIso = new Date().toISOString();
  console.log('[AI Vault] archive queue maintenance started at: ' + startIso);
  try {
    const result = await store.runArchiveQueueMaintenanceAsync({ executeExactDedupe: true });
    const exact = result.exactDuplicates;
    const endIso = new Date().toISOString();
    console.log('[AI Vault] archive queue maintenance finished at: ' + endIso + ' (integrity=' + (result.integrityOk ? 'ok' : 'failed') + ' exact_superseded=' + exact.supersededCount + ' metadata_review=' + result.metadataReview.candidateCount + ')');    return result;
  } catch (error) {
    console.warn('[AI Vault] archive queue maintenance failed:', error.message);
    return null;
  } finally {
    archiveQueueMaintenanceBusy = false;
  }
}

// ── [P2-T5-fix] jobs worker：单循环 5s 轮询、unref、进程内防重入；仅 SQLite，无外部 MQ ──
const JOB_HANDLERS = new Map();
let jobWorkerBusy = false;
async function jobWorkerTick() {
  if (jobWorkerBusy) return; // 防重入：上一 tick 未结束时跳过
  jobWorkerBusy = true;
  try {
    store.recoverStaleJobs(); // 周期回收超时 running job（启动时另执行一次，见文件底部）
    const job = store.claimJob();
    if (!job) return;
    const handler = JOB_HANDLERS.get(job.type);
    if (!handler) { store.failJob(job.id, `unknown job type: ${job.type}`, { exhausted: true }); return; } // 未知 type 直接 failed
    try {
      await handler(job.payload, job);
      store.completeJob(job.id);
    } catch (error) {
      store.failJob(job.id, error.message || String(error));
    }
  } catch (error) {
    console.warn('[AI Vault] job worker tick failed:', error.message);
  } finally {
    jobWorkerBusy = false;
  }
}

// [P2-T5-fix] 低风险证明任务：entity-extract。从笔记内容提取 [[实体]] 写入 entities/entity_links。
// 幂等：实体按确定性 id upsert；entity_links 先清后插；noteId 级入队去重由 enqueueJob(dedupeKey) 保证。
JOB_HANDLERS.set('entity-extract', async (payload) => {
  const noteId = String(payload?.noteId || '');
  if (!noteId) throw new Error('entity-extract: missing noteId');
  const note = store.getNote(noteId);
  if (!note) return { entities: 0 }; // 笔记已删除：幂等完成，不视为失败
  const names = [...new Set([...String(note.content || '').matchAll(/\[\[([^\[\]]+)\]\]/g)]
    .map(m => m[1].trim()).filter(n => n && n.length <= 80))];
  const conn = store.getDb();
  const tx = conn.transaction(() => {
    store.deleteEntityLinksForNote(noteId);
    for (const name of names) {
      const id = 'ent-' + crypto.createHash('sha256').update(`${note.projectId || 'personal-vault'}|${name.toLowerCase()}`).digest('hex').slice(0, 20);
      store.saveEntity({ id, name, type: 'concept', projectId: note.projectId || 'personal-vault' });
      store.saveEntityLink(id, noteId, 1);
    }
  });
  tx();
  return { entities: names.length };
});

// Progress Map 历史回填：按项目串行逐日生成，单 job 有调用上限，超出后自然结束，次日可重跑。
JOB_HANDLERS.set('progress-map-backfill', async (payload, job) => {
  const projectId = String(payload?.projectId || '').trim();
  const from = String(payload?.from || '').trim();
  const to = String(payload?.to || '').trim();
  if (!projectId || !progressMap.isValidDate(from) || !progressMap.isValidDate(to)) {
    throw new Error('progress-map-backfill: missing projectId/from/to');
  }
  const maxCallsPerDay = Math.max(1, Math.min(PROGRESS_MAP_DAILY_LLM_CAP, Number(payload?.maxCallsPerDay) || PROGRESS_MAP_DAILY_LLM_CAP));
  const dates = progressMap.dateList(from, to);
  let calls = 0;
  let generated = 0;
  for (const date of dates) {
    if (calls >= maxCallsPerDay) break;
    // Keep the jobs.locked_at fresh; a 31-day chunk can exceed the 10-minute stale-job timeout.
    if (job && job.id) store.getDb().prepare("UPDATE jobs SET locked_at=datetime('now') WHERE id=? AND status='running'").run(job.id);
    let result = await runProgressMapForDate(date, {
      projectId,
      trigger: 'backfill',
      usageSource: 'progress_map_backfill',
      maxCallsPerDay: maxCallsPerDay - calls
    });
    if (result.results.some(item => item.status === 'error' && /冷却|全部模型不可用/.test(String(item.error || '')))) {
      if (job && job.id) store.getDb().prepare("UPDATE jobs SET locked_at=datetime('now') WHERE id=? AND status='running'").run(job.id);
      await new Promise(resolve => setTimeout(resolve, 65000));
      if (job && job.id) store.getDb().prepare("UPDATE jobs SET locked_at=datetime('now') WHERE id=? AND status='running'").run(job.id);
      result = await runProgressMapForDate(date, {
        projectId,
        trigger: 'backfill',
        usageSource: 'progress_map_backfill',
        maxCallsPerDay: maxCallsPerDay - calls
      });
    }
    const generatedThisDay = result.results.filter(item => item.status === 'generated').length;
    const attemptedThisDay = result.results.filter(item => item.status === 'generated' || item.status === 'error').length;
    generated += generatedThisDay;
    calls += attemptedThisDay;
    if (result.results.some(item => item.status === 'global_quota_exceeded' || item.status === 'run_cap_reached')) break;
    if (attemptedThisDay) await new Promise(resolve => setTimeout(resolve, 1500));
  }
  store.writeAudit({
    tokenId: null,
    tokenName: 'system',
    action: 'progress_map_backfill_job',
    ip: '127.0.0.1',
    detail: JSON.stringify({ projectId, from, to, calls, generated, dates: dates.length })
  });
  return { projectId, from, to, calls, generated, dates: dates.length };
});

ensureSessionInbox();
// [T9-followup] 服务先监听；SQLite 向量在后台分批反序列化并让出事件循环，避免大库冷启动阻断 /api/notes。
async function initializeVectorStore() {
  // [C22-Perf] 冷启动轻量诊断：避免启动时对全量分块执行阻塞性全表扫描
  const db = store.getDb();
  let extensionLoaded = false;
  try { extensionLoaded = Boolean(db.prepare('SELECT vec_version()').get()); } catch {}
  const hasEmbeddings = Boolean(db.prepare('SELECT 1 FROM chunks WHERE embedding IS NOT NULL LIMIT 1').get());
  Object.assign(vectorInitializationState, {
    phase: extensionLoaded && hasEmbeddings ? 'deferred' : 'unavailable',
    running: false,
    chunksLoaded: hasEmbeddings ? 1 : 0,
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    error: null
  });
}

// [P3-T2] HTTPS 支持：配置 TLS 证书时启动 https，否则 http 绑 127.0.0.1
const initialDataForStartup = loadData();
const listener = () => {
  const proto = USE_TLS ? 'https' : 'http';
  const host = BIND_HOST === '0.0.0.0' ? 'localhost' : BIND_HOST;
  console.log(`[AI Vault] running at ${proto}://${host}:${PORT} (bind=${BIND_HOST}, tls=${USE_TLS})`);
  console.log(`[AI Vault] token configured: ***${String(VAULT_TOKEN || '').slice(-4)}`);
  console.log(`[AI Vault] embedder status: ${embedder.getStatus().status}`); // [P2-T1]
  console.log(`[AI Vault] vector backend: ${vectorStore.getStatus().backend} (chunks=${vectorStore.getStatus().chunkCount})`); // [P2-T1]
  maybeRunDailySync();
  setTimeout(() => { initializeVectorStore().catch(e => console.warn('[AI Vault] startup vector build failed:', e.message)); }, 0);
  setTimeout(async () => {
    try {
      await embedder.warmup();
      const sampleText1800 = "这是一段用于嵌入器初始推理预热的标准技术文本。".repeat(78);
      await store.findSimilarPermanent(sampleText1800, "personal-vault", "__warmup__");
      console.log("[AI Vault] startup permanent similarity warmup complete");
    } catch (e) {}
  }, 1000);
  setTimeout(() => { initializeVaultIndexAsync(initialDataForStartup).catch(e => console.warn('[AI Vault] startup index build failed:', e.message)); }, 0);
};
// [任务C] 无 TLS 且绑定非回环地址时的显著启动警告：容器内绑 0.0.0.0 是端口映射前提，但是否暴露公网应由宿主侧端口映射/反代控制
if (!USE_TLS && BIND_HOST !== '127.0.0.1' && BIND_HOST !== 'localhost' && BIND_HOST !== '::1') {
  console.warn(`[AI Vault] 安全警告：当前未启用 TLS，且绑定了所有网络接口（${BIND_HOST}）。请勿直接暴露到公网，请通过反向代理终止 TLS。/ WARNING: TLS is disabled while binding ${BIND_HOST}; do not expose to the public internet directly — terminate TLS at a reverse proxy.`);
}
if (USE_TLS) {
  const tlsOptions = { cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) };
  const handler = server.listeners('request')[0] || ((req, res) => res.end('handler missing'));
  https.createServer(tlsOptions, handler).listen(PORT, BIND_HOST, listener);
} else {
  server.listen(PORT, BIND_HOST, listener);
}
setInterval(maybeRunDailySync, 30 * 60 * 1000).unref();
// [P2-T5-fix] jobs worker 启动：先回收一次超时 running job，再 5s 轮询（unref，不阻碍进程退出）
store.recoverStaleJobs();
setInterval(() => { jobWorkerTick().catch(e => rateLimitedWarn('job_worker_failed', '[AI Vault] job worker failed: ' + e.message)); }, 5000).unref();

// ── [P0-4] 每日自检：体量增速 / 同名簇重复率 / pending 积压三项告警（只读查询，结果写审计）──
const ALERT_MAX_DAILY_NOTES = Number(process.env.AI_VAULT_ALERT_MAX_DAILY_NOTES) || 300;
const ALERT_DUP_TITLE_RATIO = Number(process.env.AI_VAULT_ALERT_DUP_TITLE_RATIO) || 0.6;
const ALERT_PENDING_BACKLOG = Number(process.env.AI_VAULT_ALERT_PENDING_BACKLOG) || 150;
let lastSelfCheckResult = null;
function runDailySelfCheck() {
  const db = store.getDb();
  const total = db.prepare('SELECT COUNT(*) c FROM notes').get().c;
  const last24h = db.prepare("SELECT COUNT(*) c FROM notes WHERE datetime(created_at) >= datetime('now','-1 day')").get().c;
  const clusterAgg = db.prepare(`
    SELECT COUNT(*) AS clusters, COALESCE(SUM(size),0) AS clustered
    FROM (SELECT COUNT(*) AS size FROM notes
          WHERE COALESCE(merged_to,'')='' AND COALESCE(supersedes_id,'')=''
          GROUP BY project_id, title HAVING COUNT(*)>=2)`).get();
  const pending = db.prepare("SELECT COUNT(*) c FROM archive_queue WHERE status='pending'").get().c;
  const dupRatio = total ? Number(clusterAgg.clustered) / total : 0;
  const alerts = [];
  if (last24h > ALERT_MAX_DAILY_NOTES) alerts.push({ type: 'note-influx', message: `近24h新增笔记 ${last24h} 条，超过阈值 ${ALERT_MAX_DAILY_NOTES}，疑似批量噪音写入`, value: last24h, threshold: ALERT_MAX_DAILY_NOTES });
  if (dupRatio > ALERT_DUP_TITLE_RATIO) alerts.push({ type: 'duplicate-title-ratio', message: `同名标题簇笔记占比 ${(dupRatio * 100).toFixed(1)}%（${clusterAgg.clusters} 组 / ${clusterAgg.clustered} 条），超过阈值 ${(ALERT_DUP_TITLE_RATIO * 100).toFixed(0)}%`, value: Number(dupRatio.toFixed(3)), threshold: ALERT_DUP_TITLE_RATIO });
  alerts.forEach(alert => console.warn(`[AI Vault][self-check][${alert.type}] ${alert.message}`));
  return { ranAt: new Date().toISOString(), totalNotes: total, notesLast24h: last24h, duplicateTitleClusters: clusterAgg.clusters, duplicateTitleRatio: Number(dupRatio.toFixed(3)), pendingProposals: pending, alerts };
}

async function runDailySelfCheckAsync() {
  const db = store.getDb();
  const total = db.prepare('SELECT COUNT(*) c FROM notes').get().c;
  await new Promise(resolve => setImmediate(resolve));
  const last24h = db.prepare("SELECT COUNT(*) c FROM notes WHERE datetime(created_at) >= datetime('now','-1 day')").get().c;
  await new Promise(resolve => setImmediate(resolve));
  const clusterAgg = db.prepare(`
    SELECT COUNT(*) AS clusters, COALESCE(SUM(size),0) AS clustered
    FROM (SELECT COUNT(*) AS size FROM notes
          WHERE COALESCE(merged_to,'')='' AND COALESCE(supersedes_id,'')=''
          GROUP BY project_id, title HAVING COUNT(*)>=2)`).get();
  await new Promise(resolve => setImmediate(resolve));
  const pending = db.prepare("SELECT COUNT(*) c FROM archive_queue WHERE status='pending'").get().c;
  const dupRatio = total ? Number(clusterAgg.clustered) / total : 0;
  const alerts = [];
  if (last24h > ALERT_MAX_DAILY_NOTES) alerts.push({ type: 'note-influx', message: `近24h新增笔记 ${last24h} 条，超过阈值 ${ALERT_MAX_DAILY_NOTES}，疑似批量噪音写入`, value: last24h, threshold: ALERT_MAX_DAILY_NOTES });
  if (dupRatio > ALERT_DUP_TITLE_RATIO) alerts.push({ type: 'duplicate-title-ratio', message: `同名标题簇笔记占比 ${(dupRatio * 100).toFixed(1)}%（${clusterAgg.clusters} 组 / ${clusterAgg.clustered} 条），超过阈值 ${(ALERT_DUP_TITLE_RATIO * 100).toFixed(0)}%`, value: Number(dupRatio.toFixed(3)), threshold: ALERT_DUP_TITLE_RATIO });
  alerts.forEach(alert => console.warn(`[AI Vault][self-check][${alert.type}] ${alert.message}`));
  return { ranAt: new Date().toISOString(), totalNotes: total, notesLast24h: last24h, duplicateTitleClusters: clusterAgg.clusters, duplicateTitleRatio: Number(dupRatio.toFixed(3)), pendingProposals: pending, alerts };
}

// ── [P0-1] 每日维护扫描调度：低价值 + 新鲜度扫描首次接入真实定时器（此前从未被任何调度器执行）──
const DAILY_SCAN_HOUR = Math.min(Math.max(Number(process.env.AI_VAULT_DAILY_SCAN_HOUR) || 4, 0), 23);
let dailyScanDoneDate = '';
async function maybeRunDailyMaintenanceScans() {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  if (dailyScanDoneDate === today || now.getHours() < DAILY_SCAN_HOUR) return;
  dailyScanDoneDate = today; // 当天只执行一次（含失败）；提案侧另有按日指纹幂等兜底
  try {
    const triggerEvent = 'daily-timer';
    await new Promise(resolve => setImmediate(resolve));
    const low = lowValueScan.runLowValueScan({ triggerEvent, summaryCap: 80, createProposals: false });
    await new Promise(resolve => setImmediate(resolve));
    const fresh = freshnessScan.runFreshnessScan({ triggerEvent, createProposals: false });
    await new Promise(resolve => setImmediate(resolve));
    lastSelfCheckResult = await runDailySelfCheckAsync();
    const detail = { lowValueCandidates: low.candidates.length, lowValueProposals: low.proposals.filter(p => p.inserted).length, freshnessCandidates: fresh.candidateCount, freshnessProposals: fresh.proposals.filter(p => p.inserted).length, alerts: lastSelfCheckResult.alerts.map(a => a.type) };
    store.writeAudit({ tokenId: null, tokenName: 'system', action: 'daily_maintenance_scan', ip: '127.0.0.1', detail: JSON.stringify(detail) });
    console.log(`[AI Vault] daily maintenance scan done: ${JSON.stringify(detail)}`);
  } catch (error) {
    console.warn('[AI Vault] daily maintenance scan failed:', error.message);
    store.writeAudit({ tokenId: null, tokenName: 'system', action: 'daily_maintenance_scan', ip: '127.0.0.1', detail: JSON.stringify({ error: error.message }) });
  }
}
setInterval(() => { maybeRunDailyMaintenanceScans().catch(() => {}); }, 10 * 60 * 1000).unref();
// [ASYNC-BOOT] 启动解耦：延后 15 秒并在异步宏任务中执行，绝不阻塞启动阶段的事件循环与端口探活
setTimeout(() => { maybeRunDailyMaintenanceScans().catch(() => {}); }, 15000).unref();
// Progress Map：10 分钟轮询 + 启动 20 秒后补跑；当天 04:30（配置时区）后只执行一次
if (PROGRESS_MAP_ENABLED) {
  setInterval(() => { maybeRunDailyProgressMap().catch(() => {}); }, 10 * 60 * 1000).unref();
  setTimeout(() => { maybeRunDailyProgressMap().catch(() => {}); }, 20000).unref();
}

module.exports = {
  chunkNote,
  rebuildVectorsAndAutoLinks,
  isNoteActive,
  retrievalIndexNotes,
  resolveProjectId,
  archiveProposalToNote,
  server,
  maybeTriggerArchiveProposal,
  getArchiveHookStatus,
  resetArchiveHookState,
  setArchiveHookDailyUsage,
  archiveTriggerCheck,
  runScheduledArchiveQueueMaintenance,
  runSessionSync,
  getVectorInitializationState: () => ({ ...vectorInitializationState }),
  detectRetrievalIntent,
  computeAdaptiveCutoff,
  hybridRetrieve,
  retrieveKeywordMode,
  buildCitationItem,
  waitForVaultIndexReady,
  initializeVaultIndexAsync,
  getVaultIndexReady: () => vaultIndexReady,
  resetVaultIndexReadyPromise,
  runIdleVectorSelfHealing,
  getPendingActiveMissingChunks,
  refreshPendingActiveMissingChunksAsync,
  NOTE_ACTIVE_SQL_PREDICATE,
  scheduleVectorRetry,
  humanizeHitReason,
  multiSignalRerank,
  buildRetrievalDecision,
  tokenize,
  normalizeTags,
  buildVaultIndex,
  SERVER_BOOT_TIME_SEC,
  trackSaveStart,
  trackSaveEnd,
  setLastNoteMutationTime: (ts) => { lastNoteMutationTime = ts; },
  rateLimitedWarn,
  rateLimitedError,
  resetLogRateLimitState,
  ensureVaultIndex
};
