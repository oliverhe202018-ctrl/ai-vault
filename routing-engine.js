'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { GENERIC_TAG_STOPWORDS } = require('./project-resolver');

const DEFAULT_ALIASES_PATH = path.join(__dirname, 'config', 'project-aliases.json');

const DEFAULT_CONFIG = {
  version: 1,
  newProjectsToEnsure: [],
  projectAliases: {},
  pathRules: [],
  profileAliases: {},
  titleKeywordRules: [],
  unmappedLocalPlaceholders: {}
};

const TIER2_DIRECT_SCORE = 28;
const TIER2_DIRECT_MARGIN = 10;
const TIER2_GRAY_MIN_SCORE = 18;
const TIER2_LLM_CONFIDENCE = 0.75;
const TIER2_DAILY_LLM_CAP = 30;
const REFINE_DAILY_CAP = 80;
const REFINE_MIN_DELTA_CHARS = 600;
const REFINE_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const MIN_COLD_START_NOTES = 5;

function loadRoutingConfig(configPath = DEFAULT_ALIASES_PATH) {
  try {
    if (fs.existsSync(configPath)) {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      return {
        ...DEFAULT_CONFIG,
        ...raw,
        projectAliases: normalizeAliasMap(raw.projectAliases || {}),
        profileAliases: normalizeAliasMap(raw.profileAliases || {}),
        pathRules: Array.isArray(raw.pathRules) ? raw.pathRules : [],
        titleKeywordRules: Array.isArray(raw.titleKeywordRules) ? raw.titleKeywordRules : [],
        newProjectsToEnsure: Array.isArray(raw.newProjectsToEnsure) ? raw.newProjectsToEnsure : []
      };
    }
  } catch (err) {
    console.warn(`[routing-engine] Failed to load config ${configPath}: ${err.message}`);
  }
  return { ...DEFAULT_CONFIG };
}

function normalizeAliasMap(map) {
  const out = {};
  for (const [k, v] of Object.entries(map || {})) {
    const cleanKey = String(k || '').trim().toLowerCase();
    const cleanVal = String(v || '').trim();
    if (cleanKey && cleanVal) out[cleanKey] = cleanVal;
  }
  return out;
}

function normalizePath(rawPath) {
  let value = String(rawPath || '').trim();
  if (!value) return '';
  if (/^file:\/\//i.test(value)) {
    try {
      value = decodeURIComponent(value.replace(/^file:\/\/\/?/i, ''));
    } catch (_) {
      value = value.replace(/^file:\/\/\/?/i, '');
    }
  }
  value = value.replace(/\\/g, '/');
  // Strip Trae encoded workspace hash suffixes like --p2-abcd1234
  value = value.replace(/--p2-[a-z0-9_-]+$/i, '');
  value = value.replace(/\/+$/, '');
  return value.toLowerCase();
}

function extractFolderName(rawPath) {
  const norm = normalizePath(rawPath);
  if (!norm) return '';
  if (norm.startsWith('browser:')) {
    return norm.slice(norm.lastIndexOf(':') + 1);
  }
  const parts = norm.split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function globToRegex(pattern) {
  const norm = normalizePath(pattern);
  const escaped = norm.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

function safeParseJson(raw, fallback) {
  if (raw == null) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function getMergedTarget(projectMap, projectId) {
  const visited = new Set();
  let currentId = projectId;
  while (currentId && projectMap.has(currentId) && !visited.has(currentId)) {
    visited.add(currentId);
    const proj = projectMap.get(currentId);
    const mergedInto = proj.merged_into || proj.mergedInto || '';
    if (!mergedInto) return currentId;
    currentId = mergedInto;
  }
  return currentId;
}

function buildProjectIndex(projects = []) {
  const projectMap = new Map();
  for (const p of projects) {
    if (!p || !p.id) continue;
    const loc = safeParseJson(p.location_json, p.location || null);
    const rootPath = p.sourceRoot || (loc && loc.rootPath) || (p.settings && p.settings.projectRoot) || '';
    projectMap.set(p.id, {
      ...p,
      location: loc,
      rootPath,
      mergedInto: p.merged_into || p.mergedInto || null
    });
  }

  const activeList = [];
  for (const p of projectMap.values()) {
    if (!p.mergedInto) activeList.push(p);
  }
  return { projectMap, activeList };
}

function resolveViaAliasesAndProjects(hint, { projectMap, activeList, config }) {
  const raw = String(hint || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();

  // 1. Exact alias mapping first (then follow merged_into if any)
  if (config.projectAliases[lower]) {
    const aliased = config.projectAliases[lower];
    const finalId = getMergedTarget(projectMap, aliased);
    if (projectMap.has(finalId)) {
      return { projectId: finalId, via: `alias(${raw}->${finalId})` };
    }
  }

  // 2. Exact project ID (including merged projects -> follow merged_into)
  if (projectMap.has(raw)) {
    const finalId = getMergedTarget(projectMap, raw);
    return { projectId: finalId, via: finalId !== raw ? `merged_into(${raw}->${finalId})` : `exact_id(${finalId})` };
  }
  const byLowerId = Array.from(projectMap.values()).find(p => p.id.toLowerCase() === lower);
  if (byLowerId) {
    const finalId = getMergedTarget(projectMap, byLowerId.id);
    return { projectId: finalId, via: finalId !== byLowerId.id ? `merged_into(${byLowerId.id}->${finalId})` : `exact_id(${finalId})` };
  }

  // 3. Exact active project name
  const byName = activeList.find(p => String(p.name || '').trim().toLowerCase() === lower);
  if (byName) {
    return { projectId: byName.id, via: `exact_name(${byName.name})` };
  }

  // 4. Merged project name -> follow merged_into
  const byMergedName = Array.from(projectMap.values()).find(p => p.mergedInto && String(p.name || '').trim().toLowerCase() === lower);
  if (byMergedName) {
    const finalId = getMergedTarget(projectMap, byMergedName.id);
    return { projectId: finalId, via: `merged_name(${byMergedName.name}->${finalId})` };
  }

  return null;
}

function matchWorkspacePath(paths, { projectMap, activeList, config }) {
  const normPaths = paths.map(normalizePath).filter(Boolean);
  if (!normPaths.length) return null;

  // 1. Configured pathRules (most specific/longest pattern wins)
  const sortedRules = [...(config.pathRules || [])].sort((a, b) => String(b.pattern || '').length - String(a.pattern || '').length);
  for (const np of normPaths) {
    for (const rule of sortedRules) {
      if (!rule || !rule.pattern || !rule.projectId) continue;
      if (globToRegex(rule.pattern).test(np)) {
        const targetId = getMergedTarget(projectMap, rule.projectId);
        if (projectMap.has(targetId)) {
          return { projectId: targetId, signal: `pathRule:${rule.pattern}`, matchedPath: np };
        }
      }
    }
  }

  // 2. Project location.rootPath / folder basename (strict segment match for short names)
  for (const np of normPaths) {
    const segments = np.split('/').filter(Boolean);
    const leaf = segments[segments.length - 1] || '';
    for (const proj of activeList) {
      const rootNorm = normalizePath(proj.rootPath);
      if (rootNorm && rootNorm.includes('/') && (np === rootNorm || np.startsWith(rootNorm + '/'))) {
        return { projectId: proj.id, signal: `projectRoot:${proj.rootPath}`, matchedPath: np };
      }
      const base = extractFolderName(rootNorm || proj.name).toLowerCase();
      if (!base) continue;
      // Short names (e.g. 'by', 'sb') require exact leaf folder match to prevent parent-path collisions
      if (base.length <= 3) {
        if (leaf === base) {
          return { projectId: proj.id, signal: `leafFolderExact:${base}`, matchedPath: np };
        }
      } else if (segments.includes(base)) {
        return { projectId: proj.id, signal: `pathSegment:${base}`, matchedPath: np };
      }
    }
  }

  return null;
}

const ROUTE_STOPWORDS = new Set([
  '本地', '项目', '文件', '脚本', '浏览器', '目录', '恢复', '入口', '版本', '配置', '插件',
  '模块', '状态', '页面', '功能', '问题', '方案', '记录', '报告', '检查', '测试', '系统',
  '服务', '接口', '数据', '部署', '环境', '工具', '说明', '文档', '流程', '清单', '结果',
  'phase', 'step', 'test', 'check', 'build', 'dev', 'lint', 'web', 'app', 'api', 'docs'
]);

function cleanProjectDescription(desc) {
  return String(desc || '')
    .replace(/^浏览器本地项目：.*$/gm, '')
    .replace(/^可用脚本：.*$/gm, '')
    .replace(/^运行线索：.*$/gm, '')
    .replace(/^重新同步时需在浏览器中重新选择此文件夹[。.]?$/gm, '')
    .trim();
}

function tokenizeDistinctive(text) {
  const tokens = String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9_\-\u4e00-\u9fa5]+/)
    .map(t => t.trim())
    .filter(t => {
      if (!t) return false;
      if (GENERIC_TAG_STOPWORDS.has(t)) return false;
      if (ROUTE_STOPWORDS.has(t)) return false;
      if (/^\d+$/.test(t)) return false;
      if (/[\u4e00-\u9fa5]/.test(t)) return t.length >= 2;
      return t.length >= 3;
    });
  return tokens;
}

/**
 * Cached project profile builder for Tier 2 matching.
 * Builds core summary, IDF-weighted tags/keywords, and optional centroid vector.
 */
class ProjectProfileCache {
  constructor({ embedder = null, ttlMs = 24 * 60 * 60 * 1000, minColdStartNotes = MIN_COLD_START_NOTES } = {}) {
    this.embedder = embedder;
    this.ttlMs = ttlMs;
    this.minColdStartNotes = minColdStartNotes;
    this.profiles = [];
    this.builtAt = 0;
    this.noteCountAtBuild = 0;
  }

  isStale(currentNoteCount) {
    if (!this.builtAt) return true;
    if (Date.now() - this.builtAt > this.ttlMs) return true;
    if (typeof currentNoteCount === 'number' && Math.abs(currentNoteCount - this.noteCountAtBuild) >= 5) return true;
    return false;
  }

  async build({ projects = [], notes = [], computeCentroids = false, config = DEFAULT_CONFIG } = {}) {
    const { activeList } = buildProjectIndex(projects);
    const notesByProject = new Map();
    for (const p of activeList) notesByProject.set(p.id, []);

    for (const n of notes) {
      if (!n) continue;
      if (n.merged_to || n.mergedTo || n.supersedes_id || n.supersedesId) continue;
      const pid = n.project_id || n.projectId;
      if (pid && notesByProject.has(pid)) {
        notesByProject.get(pid).push(n);
      }
    }

    const rawProfiles = [];
    const tagDocFreq = new Map();
    const kwDocFreq = new Map();

    for (const p of activeList) {
      const pNotes = notesByProject.get(p.id) || [];
      const tagCounts = new Map();
      const kwCounts = new Map();
      const bgExcerpts = [];
      const topTitles = [];

      const sorted = [...pNotes].sort((a, b) => {
        const pinDiff = (b.pin ? 1 : 0) - (a.pin ? 1 : 0);
        if (pinDiff !== 0) return pinDiff;
        const hitDiff = Number(b.hit_count || b.hitCount || 0) - Number(a.hit_count || a.hitCount || 0);
        if (hitDiff !== 0) return hitDiff;
        return String(b.updated_at || b.updatedAt || '').localeCompare(String(a.updated_at || a.updatedAt || ''));
      });

      for (const n of sorted) {
        if ((n.kind === '项目背景' || n.pin === 1 || n.pin === true) && bgExcerpts.length < 3) {
          const excerpt = String(n.core_excerpt || n.content || '').trim().slice(0, 600);
          if (excerpt) bgExcerpts.push(`[${n.title}] ${excerpt}`);
        }
        if (topTitles.length < 25 && n.title) topTitles.push(String(n.title));

        const tags = safeParseJson(n.tags_json, Array.isArray(n.tags) ? n.tags : []);
        if (Array.isArray(tags)) {
          for (const t of tags) {
            const clean = String(t || '').trim().toLowerCase();
            if (clean && clean.length >= 2 && !GENERIC_TAG_STOPWORDS.has(clean) && !clean.startsWith('batch:')) {
              tagCounts.set(clean, (tagCounts.get(clean) || 0) + 1);
            }
          }
        }
        for (const kw of tokenizeDistinctive(n.title)) {
          kwCounts.set(kw, (kwCounts.get(kw) || 0) + 1);
        }
      }

      const topTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(x => x[0]);
      const topKws = [...kwCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(x => x[0]);

      for (const t of topTags) tagDocFreq.set(t, (tagDocFreq.get(t) || 0) + 1);
      for (const k of topKws) kwDocFreq.set(k, (kwDocFreq.get(k) || 0) + 1);

      const cleanDesc = cleanProjectDescription(p.description);
      let coreSummary = bgExcerpts.join('\n').slice(0, 600);
      if (!coreSummary) {
        coreSummary = [
          cleanDesc,
          topTags.length ? `Tags: ${topTags.slice(0, 15).join(', ')}` : '',
          topTitles.length ? `Titles: ${topTitles.slice(0, 12).join(' | ')}` : ''
        ].filter(Boolean).join('\n').slice(0, 600);
      }

      const isPersonalVault = p.id === 'personal-vault';
      const isColdStart = pNotes.length < this.minColdStartNotes;
      // Exclude personal-vault from Tier 2 competition (it's the Tier 3 fallback)
      // and protect cold-start zero-note projects unless they have strong explicit description.
      const profileEligible = !isPersonalVault && !isColdStart;

      rawProfiles.push({
        id: p.id,
        name: p.name,
        normName: String(p.name || '').trim().toLowerCase(),
        description: cleanDesc,
        rootPath: p.rootPath || '',
        rootBasename: extractFolderName(p.rootPath || ''),
        noteCount: pNotes.length,
        isColdStart,
        profileEligible,
        coreSummary,
        topTags,
        topKws,
        tagCounts,
        kwCounts,
        centroidVector: null
      });
    }

    const N = Math.max(1, rawProfiles.filter(p => p.profileEligible).length);
    for (const prof of rawProfiles) {
      prof.tagWeights = new Map();
      for (const t of prof.topTags) {
        const df = tagDocFreq.get(t) || 1;
        const idf = Math.log(1 + N / df);
        prof.tagWeights.set(t, df === 1 ? Math.max(1.8, idf) : idf);
      }
      prof.kwWeights = new Map();
      for (const k of prof.topKws) {
        const df = kwDocFreq.get(k) || 1;
        const idf = Math.log(1 + N / df);
        prof.kwWeights.set(k, df === 1 ? Math.max(1.5, idf) : idf);
      }
    }

    if (computeCentroids && this.embedder && typeof this.embedder.embed === 'function') {
      const eligible = rawProfiles.filter(p => p.profileEligible && p.coreSummary);
      if (eligible.length) {
        try {
          const vectors = await this.embedder.embed(eligible.map(p => `${p.name}\n${p.coreSummary}`));
          if (Array.isArray(vectors) && vectors.length === eligible.length) {
            for (let i = 0; i < eligible.length; i++) {
              eligible[i].centroidVector = vectors[i];
            }
          }
        } catch (err) {
          console.warn(`[routing-engine] Centroid embedding failed, degrading to lexical Tier 2: ${err.message}`);
        }
      }
    }

    this.profiles = rawProfiles;
    this.builtAt = Date.now();
    this.noteCountAtBuild = notes.length;
    return this.profiles;
  }
}

class DailyQuotaTracker {
  constructor({ tier2JudgeCap = TIER2_DAILY_LLM_CAP, refineCap = REFINE_DAILY_CAP } = {}) {
    this.tier2JudgeCap = tier2JudgeCap;
    this.refineCap = refineCap;
    this.counts = new Map(); // key: `${dateKey}:${metric}` -> number
  }

  _dateKey(now = Date.now()) {
    const d = typeof now === 'number' ? new Date(now) : new Date(now);
    return d.toISOString().slice(0, 10);
  }

  getCount(metric, now = Date.now()) {
    return this.counts.get(`${this._dateKey(now)}:${metric}`) || 0;
  }

  canConsume(metric, cap, now = Date.now()) {
    return this.getCount(metric, now) < cap;
  }

  consume(metric, cap, now = Date.now()) {
    const key = `${this._dateKey(now)}:${metric}`;
    const current = this.counts.get(key) || 0;
    if (current >= cap) return { allowed: false, count: current, cap };
    this.counts.set(key, current + 1);
    return { allowed: true, count: current + 1, cap };
  }

  canUseTier2Judge(now = Date.now()) {
    return this.canConsume('tier2_llm_judge', this.tier2JudgeCap, now);
  }

  consumeTier2Judge(now = Date.now()) {
    return this.consume('tier2_llm_judge', this.tier2JudgeCap, now);
  }

  canRefineSession(now = Date.now()) {
    return this.canConsume('refine_session', this.refineCap, now);
  }

  consumeRefineSession(now = Date.now()) {
    return this.consume('refine_session', this.refineCap, now);
  }

  snapshot(now = Date.now()) {
    return {
      date: this._dateKey(now),
      tier2JudgeUsed: this.getCount('tier2_llm_judge', now),
      tier2JudgeCap: this.tier2JudgeCap,
      refineUsed: this.getCount('refine_session', now),
      refineCap: this.refineCap
    };
  }
}

function shouldRefineSession({
  prevContentHash = '',
  prevRawLength = 0,
  prevRefinedAt = null,
  newContentHash = '',
  newRawLength = 0,
  now = Date.now(),
  quotaTracker = null,
  minDeltaChars = REFINE_MIN_DELTA_CHARS,
  cooldownMs = REFINE_COOLDOWN_MS
} = {}) {
  if (prevContentHash && newContentHash && prevContentHash === newContentHash) {
    return { refine: false, reason: 'unchanged_hash' };
  }
  const delta = Math.max(0, Number(newRawLength || 0) - Number(prevRawLength || 0));
  const elapsedMs = prevRefinedAt ? (Number(now) - new Date(prevRefinedAt).getTime()) : Infinity;
  if (prevRefinedAt && delta < minDeltaChars && elapsedMs < cooldownMs) {
    return { refine: false, reason: 'below_delta_and_cooldown', delta, elapsedMs };
  }
  if (quotaTracker && !quotaTracker.canRefineSession(now)) {
    return { refine: false, reason: 'daily_quota_exceeded' };
  }
  return { refine: true, reason: 'eligible', delta, elapsedMs };
}

const AUTO_TRIGGER_BOILERPLATE_RE = /^基于服务端兜底触发的会话归档。查询关键词：/;
const GENERIC_PLACEHOLDER_TITLES = new Set(['会话归档草稿', '未命名归档', 'untitled', '测试', 'test']);
const GREETING_ONLY_RE = /^(?:你好|您好|在吗|hello|hi|hey|ok|好的|谢谢|thank you|thanks|测试|test)[!！.。?？\s]*$/i;
const TECHNICAL_SIGNAL_RE = /(?:```|\/[a-z0-9_.-]+\/|[a-z]:\\|决策|sop|根因|报错|error|exception|sql|api|deploy|fix|refactor|schema)/i;

function isLowValueInput(item = {}, { mode = 'session' } = {}) {
  const title = String(item.title || '').trim();
  const summary = String(item.summary || item.content || item.rawContent || '').trim();
  const source = String(item.source || '').trim().toLowerCase();

  if (mode === 'proposal') {
    // 1. Server-side search-query echo auto-trigger boilerplate
    if (source === 'auto-trigger' && AUTO_TRIGGER_BOILERPLATE_RE.test(summary)) {
      return { lowValue: true, reason: 'low_value_auto_trigger' };
    }
    // 2. Empty summary with generic placeholder title
    if (!summary && (!title || GENERIC_PLACEHOLDER_TITLES.has(title.toLowerCase()) || title.length < 6)) {
      return { lowValue: true, reason: 'low_value_placeholder' };
    }
    // 3. Detailed title with empty summary (agent-propose) MUST NOT be discarded
    if (!summary && title.length >= 6) {
      return { lowValue: false, reason: 'substantive_title_only_proposal' };
    }
    if (summary.length < 20 && title.length < 10) {
      return { lowValue: true, reason: 'too_short_proposal' };
    }
    return { lowValue: false, reason: 'ok' };
  }

  // Live bridge session mode
  const netText = summary.replace(/^#.*$/gm, '').replace(/\s+/g, ' ').trim();
  const turns = Number(item.rawMessageCount || item.messageCount || 0);
  if (!netText && !title) {
    return { lowValue: true, reason: 'empty_session' };
  }
  if (GREETING_ONLY_RE.test(netText)) {
    return { lowValue: true, reason: 'greeting_only' };
  }
  if (netText.length < 120) {
    return { lowValue: true, reason: 'below_min_chars_120' };
  }
  if (turns > 0 && turns < 2 && !TECHNICAL_SIGNAL_RE.test(netText)) {
    return { lowValue: true, reason: 'single_turn_without_signal' };
  }
  return { lowValue: false, reason: 'ok' };
}

function matchTitleRules(itemOrTitle, { projectMap, activeList, config, onlyOverrideConflicts = false, currentProjectId = '' } = {}) {
  const item = typeof itemOrTitle === 'string' ? { title: itemOrTitle } : (itemOrTitle || {});
  const cleanTitle = String(item.title || '').trim();
  const summaryHead = String(item.summary || item.content || '').slice(0, 600);
  if (!cleanTitle && !summaryHead) return null;

  if (!onlyOverrideConflicts && cleanTitle) {
    // 1. Explicit [projectId] or projectId: prefix
    const prefixMatch = cleanTitle.match(/^\[([a-zA-Z0-9_-]+)\]|^([a-zA-Z0-9_-]{3,40}):\s/);
    if (prefixMatch) {
      const token = (prefixMatch[1] || prefixMatch[2] || '').trim();
      const resolved = resolveViaAliasesAndProjects(token, { projectMap, activeList, config });
      if (resolved) {
        return { projectId: resolved.projectId, signal: `titlePrefix:${token}->${resolved.via}` };
      }
    }

    // 2. Explicit project ID in title
    const lowerTitle = cleanTitle.toLowerCase();
    for (const p of projectMap.values()) {
      if (p.id === 'personal-vault') continue;
      if (lowerTitle.includes(p.id.toLowerCase())) {
        const targetId = getMergedTarget(projectMap, p.id);
        return { projectId: targetId, signal: `titleProjectId:${p.id}` };
      }
    }
  }

  // 3. Configured titleKeywordRules (supports overrideConflicts + excludeProjectIds + matchSummary)
  for (const rule of config.titleKeywordRules || []) {
    if (!rule || !rule.pattern || !rule.projectId) continue;
    if (onlyOverrideConflicts && !rule.overrideConflicts) continue;
    const targetId = getMergedTarget(projectMap, rule.projectId);
    if (!projectMap.has(targetId)) continue;
    if (currentProjectId) {
      if (targetId === currentProjectId) continue;
      if (Array.isArray(rule.excludeProjectIds) && rule.excludeProjectIds.includes(currentProjectId)) continue;
    }
    try {
      const re = new RegExp(rule.pattern, 'i');
      const textToTest = rule.matchSummary ? `${cleanTitle}\n${summaryHead}` : cleanTitle;
      if (re.test(textToTest)) {
        return { projectId: targetId, signal: `titleKeywordRule:${rule.pattern}` };
      }
    } catch (_) {
      // ignore malformed regex rule
    }
  }

  return null;
}

function countStandaloneOccurrences(haystack, needle, allProfiles) {
  if (!needle || !haystack) return 0;
  const countSub = (str, sub) => {
    let count = 0;
    let pos = 0;
    while ((pos = str.indexOf(sub, pos)) !== -1) {
      count++;
      pos += sub.length;
    }
    return count;
  };
  const total = countSub(haystack, needle);
  if (total === 0) return 0;
  const consumed = allProfiles.reduce((sum, other) => {
    if (other.normName && other.normName.length > needle.length && other.normName.includes(needle)) {
      return sum + countSub(haystack, other.normName);
    }
    return sum;
  }, 0);
  return Math.max(0, total - consumed);
}

function scoreTier2Profiles(item, profiles, itemVector = null, embedder = null) {
  const title = String(item.title || '');
  const body = String(item.summary || item.content || '');
  const fullText = `${title}\n${body}`.toLowerCase();
  const titleLower = title.toLowerCase();

  let tags = [];
  if (Array.isArray(item.tags)) tags = item.tags;
  else if (Array.isArray(item.suggestedTags)) tags = item.suggestedTags;
  else if (typeof item.suggested_tags_json === 'string') tags = safeParseJson(item.suggested_tags_json, []);

  const eligible = profiles.filter(p => p.profileEligible);
  const candidates = eligible.map(prof => {
    let score = 0;
    let nonVectorScore = 0;
    let cosineSim = 0;
    const reasons = [];

    // Name match
    if (prof.normName && prof.normName.length > 3) {
      const titleHits = countStandaloneOccurrences(titleLower, prof.normName, eligible);
      const bodyHits = countStandaloneOccurrences(fullText, prof.normName, eligible);
      if (titleHits > 0) {
        score += 35;
        nonVectorScore += 35;
        reasons.push(`titleName:${prof.name}`);
      } else if (bodyHits > 0) {
        score += 26;
        nonVectorScore += 26;
        reasons.push(`bodyName:${prof.name}`);
      }
    } else if (prof.normName && prof.normName.length >= 2) {
      const shortRe = new RegExp(`(?:^|[^a-z0-9_])${prof.normName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9_])`, 'i');
      if (shortRe.test(titleLower) && !/(?:created|written|powered|reported|order|group)\s+by/i.test(titleLower)) {
        score += 12;
        nonVectorScore += 12;
        reasons.push(`shortTitleName:${prof.name}`);
      }
    }

    // Root folder basename
    const rootNorm = String(prof.rootBasename || '').toLowerCase();
    if (rootNorm && rootNorm.length >= 4 && rootNorm !== prof.normName && fullText.includes(rootNorm)) {
      score += 20;
      nonVectorScore += 20;
      reasons.push(`rootBasename:${prof.rootBasename}`);
    }

    // Description keywords
    if (prof.description && prof.description.length >= 4) {
      const descTokens = tokenizeDistinctive(prof.description);
      let descHits = 0;
      for (const dt of descTokens) {
        if (fullText.includes(dt)) descHits++;
      }
      if (descHits > 0) {
        const pts = Math.min(descHits * 4, 16);
        score += pts;
        nonVectorScore += pts;
        reasons.push(`descHits:${descHits}`);
      }
    }

    // Tag overlap (IDF weighted)
    let tagScore = 0;
    let tagHits = 0;
    for (const t of tags) {
      const clean = String(t || '').trim().toLowerCase();
      if (!clean || GENERIC_TAG_STOPWORDS.has(clean)) continue;
      if (prof.tagWeights && prof.tagWeights.has(clean)) {
        tagHits++;
        tagScore += Math.min(12, Math.round(5 + prof.tagWeights.get(clean) * 3));
      }
    }
    if (tagHits > 0) {
      const capped = Math.min(30, tagScore);
      score += capped;
      nonVectorScore += capped;
      reasons.push(`tagHits:${tagHits}`);
    }

    // Keyword overlap (IDF weighted)
    let kwScore = 0;
    let kwHits = 0;
    for (const [kw, w] of (prof.kwWeights || new Map()).entries()) {
      if (fullText.includes(kw)) {
        kwHits++;
        kwScore += Math.min(5, Math.max(2, Math.round(w * 1.8)));
        if (kwHits >= 6) break;
      }
    }
    if (kwHits > 0) {
      const capped = Math.min(20, kwScore);
      score += capped;
      nonVectorScore += capped;
      reasons.push(`kwHits:${kwHits}`);
    }

    // Centroid vector similarity
    if (itemVector && prof.centroidVector && embedder && typeof embedder.cosineSimilarity === 'function') {
      cosineSim = Math.max(0, embedder.cosineSimilarity(itemVector, prof.centroidVector));
      const vecPts = Math.round(cosineSim * 40);
      score += vecPts;
      if (vecPts > 0) reasons.push(`vec:${cosineSim.toFixed(3)}`);
    }

    return {
      projectId: prof.id,
      projectName: prof.name,
      score,
      nonVectorScore,
      cosineSim,
      reasons
    };
  });

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0] || null;
  const runnerUp = candidates[1] || null;
  const margin = best ? (best.score - (runnerUp ? runnerUp.score : 0)) : 0;
  return { best, runnerUp, margin, top3: candidates.slice(0, 3) };
}

/**
 * Three-tier deterministic + semantic + fallback project routing engine.
 */
async function routeItem(item = {}, context = {}) {
  const {
    projects = [],
    notes = [],
    config = loadRoutingConfig(),
    profileCache = null,
    embedder = null,
    llmJudge = null,
    quotaTracker = null,
    strictExplicitPersonalVault = false,
    useVector = false,
    now = Date.now()
  } = context;

  const { projectMap, activeList } = buildProjectIndex(projects);
  const fallbackId = projectMap.has('personal-vault') ? 'personal-vault' : (activeList[0]?.id || 'personal-vault');
  const sourceTool = String(item.sourceTool || item.source || '').trim();
  const sourceTag = sourceTool ? `source:${sourceTool}` : null;

  const makeResult = ({ projectId, tier, confidence, score = 100, margin = 100, reason, matchedSignal, tags = [], llmJudged = false, topCandidates = [] }) => {
    const finalId = getMergedTarget(projectMap, projectId) || fallbackId;
    const proj = projectMap.get(finalId);
    const outTags = new Set(tags);
    if (sourceTag) outTags.add(sourceTag);
    return {
      projectId: finalId,
      projectName: proj ? proj.name : finalId,
      tier,
      confidence,
      score,
      margin,
      reason,
      matchedSignal,
      llmJudged,
      routeTags: Array.from(outTags),
      topCandidates
    };
  };

  // ── Tier 1A: Workspace path / cwd / gitRepoRoot / folderName (physical path takes priority) ──
  const candidatePaths = [
    item.workspacePath,
    item.cwd,
    item.gitRepoRoot,
    item.folderName,
    ...(Array.isArray(item.workspaceUris) ? item.workspaceUris : [])
  ].filter(Boolean);
  const pathMatch = matchWorkspacePath(candidatePaths, { projectMap, activeList, config });
  if (pathMatch) {
    return makeResult({
      projectId: pathMatch.projectId,
      tier: 'tier1',
      confidence: 'high',
      reason: `Tier 1 workspace path matched (${pathMatch.signal})`,
      matchedSignal: pathMatch.signal,
      tags: ['auto-routed:tier1']
    });
  }

  // ── Tier 1B: Explicit project hint with strong domain conflict override ──
  const explicitHint = String(item.projectId || item.project_id || item.projectHint || '').trim();
  if (explicitHint && (strictExplicitPersonalVault || explicitHint.toLowerCase() !== 'personal-vault')) {
    const resolved = resolveViaAliasesAndProjects(explicitHint, { projectMap, activeList, config });
    if (resolved) {
      const conflictOverride = matchTitleRules(item, {
        projectMap,
        activeList,
        config,
        onlyOverrideConflicts: true,
        currentProjectId: resolved.projectId
      });
      if (conflictOverride) {
        return makeResult({
          projectId: conflictOverride.projectId,
          tier: 'tier1',
          confidence: 'high',
          reason: `Tier 1 strong domain override (${resolved.projectId} -> ${conflictOverride.projectId} via ${conflictOverride.signal})`,
          matchedSignal: `conflictOverride(${resolved.projectId}->${conflictOverride.projectId}:${conflictOverride.signal})`,
          tags: ['auto-routed:tier1', 'auto-routed:conflict-override']
        });
      }
      const isMerged = resolved.via.startsWith('merged_');
      return makeResult({
        projectId: resolved.projectId,
        tier: 'tier1',
        confidence: 'high',
        reason: `Tier 1 explicit project resolution: ${resolved.via}`,
        matchedSignal: resolved.via,
        tags: isMerged ? ['auto-routed:merged-passthrough'] : ['auto-routed:tier1']
      });
    }
  }

  // ── Tier 1C: Profile alias (e.g. Hermes profileName) ──
  const profileName = String(item.profileName || item.profile_name || '').trim().toLowerCase();
  if (profileName && config.profileAliases[profileName]) {
    const targetId = getMergedTarget(projectMap, config.profileAliases[profileName]);
    if (projectMap.has(targetId)) {
      return makeResult({
        projectId: targetId,
        tier: 'tier1',
        confidence: 'high',
        reason: `Tier 1 profile alias matched (${profileName} -> ${targetId})`,
        matchedSignal: `profileAlias:${profileName}`,
        tags: ['auto-routed:tier1']
      });
    }
  }

  // ── Tier 1D: Title prefix / project ID / titleKeywordRules ──
  const titleMatch = matchTitleRules(item, { projectMap, activeList, config });
  if (titleMatch) {
    return makeResult({
      projectId: titleMatch.projectId,
      tier: 'tier1',
      confidence: 'high',
      reason: `Tier 1 title signal matched (${titleMatch.signal})`,
      matchedSignal: titleMatch.signal,
      tags: ['auto-routed:tier1']
    });
  }

  // ── Tier 2: Cached project profile semantic & lexical scoring ──
  let cache = profileCache;
  if (!cache) {
    cache = new ProjectProfileCache({ embedder });
    await cache.build({ projects, notes, computeCentroids: useVector, config });
  } else if (cache.isStale(notes.length)) {
    await cache.build({ projects, notes, computeCentroids: useVector, config });
  }

  let itemVector = null;
  if (useVector && embedder && typeof embedder.embed === 'function') {
    const queryText = `${item.title || ''}\n${String(item.summary || item.content || '').slice(0, 1200)}`.trim();
    if (queryText) {
      try {
        const vecs = await embedder.embed([queryText]);
        if (Array.isArray(vecs) && vecs[0]) itemVector = vecs[0];
      } catch (_) {
        itemVector = null;
      }
    }
  }

  const { best, margin, top3 } = scoreTier2Profiles(item, cache.profiles, itemVector, embedder);

  if (best && best.score >= TIER2_DIRECT_SCORE && margin >= TIER2_DIRECT_MARGIN) {
    const vectorOk = !itemVector || best.cosineSim >= 0.45 || best.nonVectorScore >= 18;
    if (vectorOk) {
      return makeResult({
        projectId: best.projectId,
        tier: 'tier2',
        confidence: 'high',
        score: best.score,
        margin,
        reason: `Tier 2 profile match (score=${best.score}, margin=${margin}, signals=${best.reasons.join(',')})`,
        matchedSignal: best.reasons.join(','),
        tags: ['auto-routed:tier2'],
        topCandidates: top3
      });
    }
  }

  // Gray-zone optional LLM judge (30/day cap)
  const inGrayZone = best && best.score >= TIER2_GRAY_MIN_SCORE;
  if (inGrayZone && typeof llmJudge === 'function') {
    const allowed = !quotaTracker || quotaTracker.consumeTier2Judge(now).allowed;
    if (allowed) {
      try {
        const judgePayload = {
          title: String(item.title || '').slice(0, 200),
          excerpt: String(item.summary || item.content || '').slice(0, 800),
          candidates: top3.map(c => {
            const prof = cache.profiles.find(p => p.id === c.projectId);
            return {
              id: c.projectId,
              name: c.projectName,
              score: c.score,
              coreSummary: prof ? prof.coreSummary.slice(0, 300) : ''
            };
          })
        };
        const decision = await llmJudge(judgePayload);
        if (
          decision &&
          decision.projectId &&
          decision.projectId !== fallbackId &&
          Number(decision.confidence || 0) >= TIER2_LLM_CONFIDENCE &&
          top3.some(c => c.projectId === decision.projectId)
        ) {
          return makeResult({
            projectId: decision.projectId,
            tier: 'tier2',
            confidence: 'medium',
            score: best.score,
            margin,
            llmJudged: true,
            reason: `Tier 2 gray-zone LLM judge (${decision.reason || 'confirmed'}, conf=${decision.confidence})`,
            matchedSignal: `llm_judge:${decision.projectId}`,
            tags: ['auto-routed:tier2', 'auto-routed:llm-judged'],
            topCandidates: top3
          });
        }
      } catch (err) {
        console.warn(`[routing-engine] Tier 2 LLM judge error, falling back to Tier 3: ${err.message}`);
      }
    }
  }

  // ── Tier 3: Fallback to personal-vault (or preserve existing explicit personal-vault) ──
  const wasExplicitPersonal = explicitHint.toLowerCase() === 'personal-vault';
  return makeResult({
    projectId: fallbackId,
    tier: 'tier3',
    confidence: wasExplicitPersonal ? 'medium' : 'low',
    score: best ? best.score : 0,
    margin,
    reason: best
      ? `Tier 3 fallback -> ${fallbackId} (top=${best.projectId}, score=${best.score}, margin=${margin}${wasExplicitPersonal ? ', retained explicit personal-vault' : ''})`
      : `Tier 3 fallback -> ${fallbackId} (no Tier 1/2 signals)`,
    matchedSignal: wasExplicitPersonal ? 'explicit_personal_vault_retained' : 'fallback_personal_vault',
    tags: ['auto-routed:fallback', 'auto-routed:tier3'],
    topCandidates: top3
  });
}

function generateBatchId(prefix = 'bridge') {
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').slice(0, 15);
  const rand = crypto.randomBytes(2).toString('hex');
  return `${prefix}-${ts}-${rand}`;
}

/**
 * Application-layer batch rollback (uses store.deleteNote + store.writeAudit; never raw SQL drops).
 */
function rollbackBatch({ store, batchId, reason = 'manual_batch_rollback', tokenInfo = {} } = {}) {
  if (!store) throw new Error('store is required for rollbackBatch');
  if (!batchId || typeof batchId !== 'string') throw new Error('batchId is required for rollbackBatch');

  const batchTag = `batch:${batchId}`;
  const db = store.getDb();
  const candidates = db.prepare('SELECT id, project_id, title, tags_json FROM notes WHERE tags_json LIKE ?').all(`%${batchTag}%`);
  const deletedNoteIds = [];

  const tx = db.transaction(() => {
    for (const row of candidates) {
      const tags = safeParseJson(row.tags_json, []);
      if (!Array.isArray(tags) || !tags.includes(batchTag)) continue;
      store.deleteNote(row.id);
      deletedNoteIds.push(row.id);
    }
    store.writeAudit({
      tokenId: tokenInfo.id || null,
      tokenName: tokenInfo.name || 'routing-engine',
      action: 'batch_rollback',
      resourceId: batchId,
      detail: JSON.stringify({ batchId, reason, deletedCount: deletedNoteIds.length, deletedNoteIds })
    });
  });
  tx.immediate();
  return { batchId, deletedCount: deletedNoteIds.length, deletedNoteIds };
}

module.exports = {
  DEFAULT_ALIASES_PATH,
  TIER2_DIRECT_SCORE,
  TIER2_DIRECT_MARGIN,
  TIER2_GRAY_MIN_SCORE,
  TIER2_LLM_CONFIDENCE,
  TIER2_DAILY_LLM_CAP,
  REFINE_DAILY_CAP,
  REFINE_MIN_DELTA_CHARS,
  REFINE_COOLDOWN_MS,
  MIN_COLD_START_NOTES,
  loadRoutingConfig,
  normalizePath,
  extractFolderName,
  getMergedTarget,
  buildProjectIndex,
  ProjectProfileCache,
  DailyQuotaTracker,
  shouldRefineSession,
  isLowValueInput,
  scoreTier2Profiles,
  routeItem,
  generateBatchId,
  rollbackBatch
};
