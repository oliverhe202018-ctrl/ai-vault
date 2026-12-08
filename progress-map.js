// Progress Map engine: timezone-aware daily bucketing, LLM prompt/parse, and single-document rendering.
// This module is deliberately free of server.js imports so it can be unit-tested against a temp SQLite DB.
const crypto = require('crypto');

const DEFAULT_TIMEZONE = 'Asia/Shanghai';
const MAX_RANGE_DAYS = 365;
const DEFAULT_DAYS = 14;
const DEFAULT_MAX_INPUT_CHARS = 24000;
const DEFAULT_MAX_SUMMARY_CHARS = 600;
const DEFAULT_TIMEOUT_MS = 60000;

const PLAN_STATUSES = ['planned', 'in_progress', 'partial', 'blocked', 'done'];
const STATUS_LABELS = {
  planned: '待启动',
  in_progress: '进行中',
  partial: '部分完成',
  blocked: '阻塞',
  done: '已完成'
};

function pad2(value) {
  return String(value).padStart(2, '0');
}

function resolveTimezone(value) {
  const candidate = String(value || '').trim() || DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

function isValidDate(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const [year, month, day] = text.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function assertDate(value, label = 'date') {
  if (!isValidDate(value)) {
    const error = new Error(`${label} must be a valid YYYY-MM-DD date`);
    error.statusCode = 400;
    throw error;
  }
  return String(value);
}

function getZonedParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = formatter.formatToParts(date);
  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second)
  };
}

// Convert a wall-clock time in timeZone to UTC milliseconds. Two/three passes handle DST transitions.
function zonedTimeToUtc(year, month, day, hour, minute, second, timeZone) {
  const target = Date.UTC(year, month - 1, day, hour, minute, second);
  let utc = target;
  for (let i = 0; i < 3; i += 1) {
    const parts = getZonedParts(new Date(utc), timeZone);
    const wallAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const offset = wallAsUtc - utc;
    const next = target - offset;
    if (next === utc) break;
    utc = next;
  }
  return utc;
}

function parseTimestamp(value, timeZone = DEFAULT_TIMEZONE) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  const text = String(value == null ? '' : value).trim();
  if (!text) return null;
  // ISO 8601 with T (Z or explicit offset).
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? ms : null;
  }
  // Legacy wall-clock format: interpret in the configured business timezone, not the host timezone.
  const space = text.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  if (space) {
    const [, y, mo, d, h, mi, s] = space;
    const year = Number(y);
    const month = Number(mo);
    const day = Number(d);
    const hour = Number(h);
    const minute = Number(mi);
    const second = Number(s);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
    return zonedTimeToUtc(year, month, day, hour, minute, second, timeZone);
  }
  // Epoch milliseconds (13 digits) or epoch seconds (10 digits).
  if (/^\d{13}$/.test(text)) return Number(text);
  if (/^\d{10}$/.test(text)) return Number(text) * 1000;
  // Last resort: let Date.parse handle other ISO-like values.
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

function localDateOf(value, timeZone = DEFAULT_TIMEZONE) {
  const ms = parseTimestamp(value, timeZone);
  if (ms === null) return null;
  const parts = getZonedParts(new Date(ms), timeZone);
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

function addDays(date, days) {
  assertDate(date);
  const [year, month, day] = date.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + Number(days || 0)));
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`;
}

function diffDays(from, to) {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000);
}

function dateList(from, to) {
  const list = [];
  let cursor = from;
  const total = diffDays(from, to);
  for (let i = 0; i <= total; i += 1) {
    list.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return list;
}

function todayInTimeZone(timeZone = DEFAULT_TIMEZONE) {
  const parts = getZonedParts(new Date(), timeZone);
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

function localClock(now, timeZone = DEFAULT_TIMEZONE) {
  const parts = getZonedParts(now instanceof Date ? now : new Date(now), timeZone);
  return {
    date: `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second
  };
}

function dayBounds(date, timeZone = DEFAULT_TIMEZONE) {
  assertDate(date);
  const next = addDays(date, 1);
  const startMs = zonedTimeToUtc(Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10)), 0, 0, 0, timeZone);
  const endMs = zonedTimeToUtc(Number(next.slice(0, 4)), Number(next.slice(5, 7)), Number(next.slice(8, 10)), 0, 0, 0, timeZone);
  return {
    startMs,
    endMs,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    startDate: date,
    endDate: next,
    startSpace: `${date} 00:00:00`,
    endSpace: `${next} 00:00:00`
  };
}

function rangeBounds(from, to, timeZone = DEFAULT_TIMEZONE) {
  assertDate(from, 'from');
  assertDate(to, 'to');
  if (from > to) {
    const error = new Error('from must be <= to');
    error.statusCode = 400;
    throw error;
  }
  const start = dayBounds(from, timeZone);
  const end = dayBounds(to, timeZone);
  return {
    startMs: start.startMs,
    endMs: end.endMs,
    startIso: start.startIso,
    endIso: end.endIso,
    startDate: from,
    endDate: addDays(to, 1),
    startSpace: `${from} 00:00:00`,
    endSpace: `${addDays(to, 1)} 00:00:00`
  };
}

function resolveRange({ from, to, days, cursor, timeZone = DEFAULT_TIMEZONE } = {}) {
  const requestedDays = Math.max(1, Math.min(MAX_RANGE_DAYS, Number(days) || DEFAULT_DAYS));
  let start;
  let end;
  if (cursor) {
    assertDate(cursor, 'cursor');
    end = addDays(cursor, -1);
    start = addDays(end, -(requestedDays - 1));
  } else if (from && to) {
    assertDate(from, 'from');
    assertDate(to, 'to');
    if (from > to) {
      const error = new Error('from must be <= to');
      error.statusCode = 400;
      throw error;
    }
    start = from;
    end = to;
  } else if (from) {
    assertDate(from, 'from');
    start = from;
    end = addDays(from, requestedDays - 1);
  } else if (to) {
    assertDate(to, 'to');
    end = to;
    start = addDays(to, -(requestedDays - 1));
  } else {
    end = todayInTimeZone(timeZone);
    start = addDays(end, -(requestedDays - 1));
  }
  const total = diffDays(start, end) + 1;
  if (total > MAX_RANGE_DAYS) {
    const error = new Error(`date range exceeds ${MAX_RANGE_DAYS} days`);
    error.statusCode = 400;
    throw error;
  }
  return { from: start, to: end, days: total, list: dateList(start, end) };
}

function isGeneratedNote(note) {
  if (!note) return true;
  if (note.autoGenerated) return true;
  const source = String(note.source || '');
  return /^(project-digest-generated|progress-map-|moc-generated)/.test(source);
}

function isActiveNote(note) {
  if (!note || !note.id) return false;
  if (note.mergedTo || note.supersedesId) return false;
  if (isGeneratedNote(note)) return false;
  return true;
}

function collectNotesForDate(notes, date, timeZone = DEFAULT_TIMEZONE) {
  const byId = new Map();
  for (const note of notes || []) {
    if (!isActiveNote(note)) continue;
    const created = localDateOf(note.createdAt, timeZone);
    const updated = localDateOf(note.updatedAt, timeZone);
    if (created === date) {
      byId.set(note.id, { ...note, eventType: 'new' });
    } else if (updated === date && !byId.has(note.id)) {
      byId.set(note.id, { ...note, eventType: 'updated' });
    }
  }
  const kindRank = { '决策': 0, 'SOP': 1, '项目背景': 2, '研究': 3, '知识': 4 };
  return [...byId.values()].sort((left, right) => {
    const rank = (kindRank[left.kind] == null ? 9 : kindRank[left.kind]) - (kindRank[right.kind] == null ? 9 : kindRank[right.kind]);
    if (rank !== 0) return rank;
    return String(right.updatedAt || '').localeCompare(String(left.updatedAt || ''));
  });
}

function fingerprintNotes(notes) {
  const material = (notes || [])
    .map(note => `${note.id}:${note.updatedAt || ''}:${note.hash || ''}`)
    .sort()
    .join('\n');
  return crypto.createHash('sha256').update(material).digest('hex');
}

function truncateText(value, maxChars) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function buildDailyMessages({ project, date, notes, maxInputChars = DEFAULT_MAX_INPUT_CHARS, maxSummaryChars = DEFAULT_MAX_SUMMARY_CHARS }) {
  const system = [
    '你是 AI Vault 的项目推进记录员。',
    '只根据用户提供的当日笔记写摘要，绝不编造未出现的事实。',
    `输出严格 JSON：{"summary":"...","usedNoteIds":["..."]}。`,
    `summary 必须 1-3 句、不超过 ${maxSummaryChars} 字符，固定包含三部分：结论、阻塞、下一步；没有阻塞或下一步时写“无”。`,
    'usedNoteIds 只能从候选 note id 中选择，不能编造 id。'
  ].join('\n');
  const candidates = notes.slice(0, 60);
  const candidateIds = candidates.map(note => note.id);
  let remaining = Math.max(2000, Number(maxInputChars) || DEFAULT_MAX_INPUT_CHARS);
  const blocks = [];
  for (const note of candidates) {
    if (remaining <= 0) break;
    const header = [
      `## [${note.id}] ${truncateText(note.title, 120)}`,
      `类型：${note.kind || '知识'}${(note.tags || []).length ? ` | 标签：${(note.tags || []).slice(0, 8).join('、')}` : ''}`,
      `更新时间：${note.updatedAt || note.createdAt || '未知'}`,
      `事件：${note.eventType === 'new' ? '当日新增' : '当日更新'}`
    ].join('\n');
    const room = Math.max(0, remaining - header.length - 20);
    const excerpt = truncateText(note.content, Math.min(800, room));
    const block = `${header}\n内容：\n${excerpt}`;
    blocks.push(block);
    remaining -= block.length + 8;
  }
  const user = [
    `项目：${project.name || project.id} (${project.id})`,
    project.description ? `项目说明：${truncateText(project.description, 500)}` : '',
    `日期：${date}`,
    `候选 note id（只能从这里选择）：${candidateIds.join(', ')}`,
    '',
    blocks.join('\n\n---\n\n')
  ].filter(Boolean).join('\n');
  return { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], candidateIds };
}

function normalizeSummary(raw, maxChars = DEFAULT_MAX_SUMMARY_CHARS) {
  let text = String(raw == null ? '' : raw).trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  text = text.replace(/^\s*#{1,6}\s*/gm, '');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1)}…`;
  return text;
}

function parseModelSummary(content, candidateIds, maxChars = DEFAULT_MAX_SUMMARY_CHARS) {
  const cleaned = String(content == null ? '' : content).trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  let parsed = null;
  try { parsed = JSON.parse(cleaned); } catch { parsed = null; }
  const rawSummary = parsed && typeof parsed.summary === 'string' ? parsed.summary : cleaned;
  const summary = normalizeSummary(rawSummary, maxChars);
  if (!summary) {
    const error = new Error('model returned an empty daily summary');
    error.code = 'EMPTY_SUMMARY';
    throw error;
  }
  const allowed = new Set(candidateIds || []);
  const requested = parsed && Array.isArray(parsed.usedNoteIds) ? parsed.usedNoteIds : [];
  let usedNoteIds = requested.map(String).filter(id => allowed.has(id));
  if (!usedNoteIds.length) usedNoteIds = (candidateIds || []).slice(0, 12);
  return { summary, usedNoteIds };
}

function buildPlanSuggestions({ summary, planItems, evidenceNoteIds = [] }) {
  const text = String(summary || '');
  if (!text.trim()) return [];
  // The required summary format always contains the word "阻塞"; strip explicit "阻塞：无" before matching.
  const blockerText = text.replace(/阻塞\s*[:：]\s*无/g, '').replace(/无阻塞/g, '');
  const rules = [
    { status: 'blocked', pattern: /(阻塞|卡住|等待|失败|未通过|依赖|待审批|待配额)/ },
    { status: 'partial', pattern: /(部分完成|主体完成|剩余|还差|待补齐)/ },
    { status: 'done', pattern: /(完成|已上线|已解决|已修复|已通过|收尾)/ },
    { status: 'in_progress', pattern: /(开始|启动|进入|推进|进行中)/ }
  ];
  const suggestions = [];
  for (const item of planItems || []) {
    if (!item || item.status === 'done') continue;
    for (const rule of rules) {
      if (rule.status === 'blocked' && !blockerText.trim()) continue;
      if (rule.status === 'done' && /(部分完成|未完成|尚未完成|还没完成|未通过)/.test(text)) continue;
      const sourceText = rule.status === 'blocked' ? blockerText : text;
      if (!rule.pattern.test(sourceText)) continue;
      if (item.status === rule.status) break;
      const matched = sourceText.match(rule.pattern);
      suggestions.push({
        planItemId: item.id,
        suggestedStatus: rule.status,
        reason: `当日摘要提到「${matched ? matched[0] : rule.status}」，建议从 ${STATUS_LABELS[item.status] || item.status} 调整为 ${STATUS_LABELS[rule.status]}。`,
        evidenceNoteIds: Array.isArray(evidenceNoteIds) ? evidenceNoteIds.slice(0, 12) : []
      });
      break;
    }
    if (suggestions.length >= 5) break;
  }
  return suggestions;
}

async function generateDailyProgress({
  store,
  callModel,
  project,
  date,
  timeZone = DEFAULT_TIMEZONE,
  force = false,
  usageSource = 'progress_map_daily',
  maxInputChars = DEFAULT_MAX_INPUT_CHARS,
  maxSummaryChars = DEFAULT_MAX_SUMMARY_CHARS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  planItems = []
} = {}) {
  if (!store || !callModel || !project || !project.id) {
    throw new Error('generateDailyProgress requires store, callModel and project');
  }
  assertDate(date);
  const bounds = dayBounds(date, timeZone);
  const rawNotes = store.listNotesForProjectInRange(project.id, bounds);
  const notes = collectNotesForDate(rawNotes, date, timeZone);
  if (!notes.length) {
    return { status: 'empty', projectId: project.id, date, sourceCount: 0 };
  }
  const existing = store.getDailyProgress(project.id, date);
  if (existing && existing.isLocked) {
    return { status: 'locked', projectId: project.id, date, sourceCount: notes.length, item: existing };
  }
  const fingerprint = fingerprintNotes(notes);
  if (!force && existing && existing.sourceFingerprint === fingerprint) {
    return { status: 'unchanged', projectId: project.id, date, sourceCount: notes.length, item: existing };
  }
  const { messages, candidateIds } = buildDailyMessages({ project, date, notes, maxInputChars, maxSummaryChars });
  try {
    const result = await callModel(messages, {
      source: usageSource,
      projectId: project.id,
      json: true,
      // Give reasoning/thinking models headroom so thoughts do not exhaust output tokens before JSON content.
      maxTokens: 2400,
      temperature: 0.1,
      timeoutMs
    });
    const parsed = parseModelSummary(result && result.content, candidateIds, maxSummaryChars);
    const saved = store.upsertAutoDailyProgress({
      projectId: project.id,
      date,
      autoSummary: parsed.summary,
      sourceNoteIds: parsed.usedNoteIds,
      sourceFingerprint: fingerprint,
      sourceCount: notes.length,
      status: 'ok',
      model: result && result.connection ? result.connection.model : null
    });
    if (!saved.changes) {
      return { status: 'locked', projectId: project.id, date, sourceCount: notes.length, item: saved.item };
    }
    const pending = store.listPlanSuggestions({ projectId: project.id, status: 'pending' });
    const createdSuggestions = [];
    for (const suggestion of buildPlanSuggestions({ summary: parsed.summary, planItems, evidenceNoteIds: parsed.usedNoteIds })) {
      const duplicate = pending.some(item => item.planItemId === suggestion.planItemId && item.suggestedStatus === suggestion.suggestedStatus);
      if (duplicate) continue;
      createdSuggestions.push(store.createPlanSuggestion({ projectId: project.id, ...suggestion }));
    }
    return {
      status: 'generated',
      projectId: project.id,
      date,
      sourceCount: notes.length,
      summary: parsed.summary,
      usedNoteIds: parsed.usedNoteIds,
      suggestions: createdSuggestions,
      item: saved.item
    };
  } catch (error) {
    store.saveDailyProgressError({ projectId: project.id, date, error: error.message });
    return { status: 'error', projectId: project.id, date, sourceCount: notes.length, error: error.message };
  }
}

function estimateBackfill({ projects = [], notesByProject = {}, from, to, timeZone = DEFAULT_TIMEZONE } = {}) {
  assertDate(from, 'from');
  assertDate(to, 'to');
  const details = [];
  let projectDays = 0;
  for (const project of projects) {
    const dates = new Set();
    for (const note of notesByProject[project.id] || []) {
      if (!isActiveNote(note)) continue;
      const created = localDateOf(note.createdAt, timeZone);
      const updated = localDateOf(note.updatedAt, timeZone);
      if (created && created >= from && created <= to) dates.add(created);
      if (updated && updated >= from && updated <= to) dates.add(updated);
    }
    projectDays += dates.size;
    details.push({ projectId: project.id, activeDays: dates.size });
  }
  return {
    projectDays,
    calls: projectDays,
    inputTokens: projectDays * 1500,
    outputTokens: projectDays * 180,
    projects: details
  };
}

function formatDateTime(value, timeZone) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).format(new Date(value));
  } catch {
    return String(value || '');
  }
}

function weekdayLabel(date) {
  const [year, month, day] = date.split('-').map(Number);
  const labels = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return labels[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
}

function escapeTable(value) {
  return String(value == null ? '' : value).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

function statusLabel(status) {
  return STATUS_LABELS[status] || status || '未知';
}

function renderProgressMapMarkdown(model) {
  const lines = [];
  lines.push('# PROGRESS_MAP', '');
  lines.push(`> 生成时间：${formatDateTime(model.generatedAt, model.timezone)} (${model.timezone})`);
  lines.push(`> 统计范围：${model.range.from} ~ ${model.range.to}（${model.range.days} 天）`);
  lines.push('> 口径：按归档活动日统计；人工编辑过的日摘要已锁定，不会被自动覆盖。', '');
  lines.push('## 全局总览', '');
  lines.push('| 项目 | 最近活动 | 计划完成 | 进行中 | 阻塞 | 最近 7 日推进 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  const recentCutoff = addDays(model.range.to, -6);
  for (const project of model.projects) {
    const recent = project.days.find(day => day.summary && day.date >= recentCutoff) || null;
    const recentText = recent ? truncateText(recent.summary, 90) : '—';
    lines.push(`| ${escapeTable(project.name || project.id)} (\`${project.id}\`) | ${project.lastActivityDate || '—'} | ${project.plan.done}/${project.plan.total} (${project.plan.completionPct}%) | ${project.plan.byStatus.in_progress || 0} | ${project.plan.byStatus.blocked || 0} | ${escapeTable(recentText)} |`);
  }
  if (!model.projects.length) lines.push('| （暂无活跃项目） | — | — | — | — | — |');
  for (const project of model.projects) {
    lines.push('', `## ${project.name || project.id} (\`${project.id}\`)`, '');
    lines.push('### 后续推进计划', '');
    if (!project.planItems.length) {
      lines.push('（暂无计划项）');
    } else {
      lines.push('| 状态 | 优先级 | 事项 | 当前进展 | 还差什么 |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const item of project.planItems) {
        const suggestion = item.suggestions && item.suggestions.length
          ? `（建议：${statusLabel(item.suggestions[0].suggestedStatus)}）`
          : '';
        lines.push(`| ${statusLabel(item.status)}${suggestion} | P${item.priority} | ${escapeTable(item.title)} | ${escapeTable(item.progressNote || '—')} | ${escapeTable(item.remainingGaps || '—')} |`);
      }
    }
    lines.push('', '### 每日推进记录', '');
    const days = project.days.filter(day => day.summary || day.isLocked);
    if (!days.length) {
      lines.push('（统计范围内无归档活动）');
    } else {
      for (const day of days) {
        lines.push(`#### ${day.date}（${weekdayLabel(day.date)}）`, '');
        lines.push(day.summary || '（无新增）', '');
        lines.push(`- 依据：${day.sourceCount || 0} 条笔记${day.sourceNoteIds && day.sourceNoteIds.length ? `（${day.sourceNoteIds.slice(0, 8).join('、')}）` : ''}`);
        lines.push(`- 状态：${day.isLocked ? '人工编辑（已锁定）' : '自动生成'}`);
        lines.push('');
      }
    }
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

function buildProgressMapModel({
  projects = [],
  dailyRows = [],
  planItems = [],
  suggestions = [],
  range,
  timeZone = DEFAULT_TIMEZONE,
  includeEmpty = false
} = {}) {
  const projectModels = projects.map(project => {
    const projectPlans = planItems
      .filter(item => item.projectId === project.id)
      .sort((left, right) => (left.sortOrder - right.sortOrder) || String(left.createdAt || '').localeCompare(String(right.createdAt || '')));
    const projectSuggestions = suggestions.filter(item => item.projectId === project.id && !item.appliedAt && !item.dismissedAt);
    const plans = projectPlans.map(item => ({
      ...item,
      suggestions: projectSuggestions.filter(suggestion => suggestion.planItemId === item.id)
    }));
    let days = dailyRows
      .filter(row => row.projectId === project.id && row.date >= range.from && row.date <= range.to)
      .map(row => ({
        date: row.date,
        summary: row.editedSummary || row.autoSummary || '',
        isLocked: Boolean(row.isLocked),
        status: row.status,
        sourceCount: row.sourceCount,
        sourceNoteIds: row.sourceNoteIds || [],
        updatedAt: row.updatedAt
      }))
      .sort((left, right) => right.date.localeCompare(left.date));
    if (includeEmpty) {
      const existing = new Set(days.map(day => day.date));
      for (const date of range.list) {
        if (!existing.has(date)) {
          days.push({ date, summary: '', isLocked: false, status: 'empty', sourceCount: 0, sourceNoteIds: [], updatedAt: null });
        }
      }
      days.sort((left, right) => right.date.localeCompare(left.date));
    }
    const byStatus = { planned: 0, in_progress: 0, partial: 0, blocked: 0, done: 0 };
    for (const item of plans) {
      if (byStatus[item.status] !== undefined) byStatus[item.status] += 1;
    }
    const total = plans.length;
    const completionPct = total ? Math.round((byStatus.done / total) * 100) : 0;
    return {
      id: project.id,
      name: project.name || project.id,
      color: project.color || '#55b8ff',
      description: project.description || '',
      lastActivityDate: days.find(day => day.summary)?.date || null,
      plan: { total, done: byStatus.done, byStatus, completionPct },
      planItems: plans,
      days
    };
  });
  const totals = {
    projects: projectModels.length,
    activeDays: projectModels.reduce((sum, project) => sum + project.days.filter(day => day.summary).length, 0),
    planItems: projectModels.reduce((sum, project) => sum + project.plan.total, 0),
    blocked: projectModels.reduce((sum, project) => sum + project.plan.byStatus.blocked, 0),
    done: projectModels.reduce((sum, project) => sum + project.plan.byStatus.done, 0)
  };
  const model = {
    generatedAt: new Date().toISOString(),
    timezone: timeZone,
    range,
    totals,
    projects: projectModels
  };
  model.markdown = renderProgressMapMarkdown(model);
  return model;
}

module.exports = {
  DEFAULT_TIMEZONE,
  MAX_RANGE_DAYS,
  DEFAULT_DAYS,
  PLAN_STATUSES,
  STATUS_LABELS,
  resolveTimezone,
  isValidDate,
  parseTimestamp,
  localDateOf,
  addDays,
  diffDays,
  dateList,
  todayInTimeZone,
  localClock,
  dayBounds,
  rangeBounds,
  resolveRange,
  isGeneratedNote,
  isActiveNote,
  collectNotesForDate,
  fingerprintNotes,
  buildDailyMessages,
  normalizeSummary,
  parseModelSummary,
  buildPlanSuggestions,
  generateDailyProgress,
  estimateBackfill,
  renderProgressMapMarkdown,
  buildProgressMapModel,
  statusLabel,
  weekdayLabel
};
