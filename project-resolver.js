const path = require('path');

function normalized(value) {
  return String(value || '').trim().toLowerCase();
}

function projectSourceRoot(project) {
  return project?.sourceRoot || project?.location?.rootPath || project?.settings?.projectRoot || '';
}

function sourceRootBasename(sourceRoot) {
  const value = String(sourceRoot || '').replace(/[\\/]+$/, '');
  if (!value) return '';
  // Browser-local legacy roots use browser:<host-id>:<folder>.  They have no
  // filesystem separator but still carry a usable folder identity.
  if (value.startsWith('browser:')) return value.slice(value.lastIndexOf(':') + 1);
  return path.basename(value);
}

function activeProjects(data) {
  return (data?.projects || []).filter(project => !project?.mergedInto);
}

/**
 * Resolve a caller supplied project hint without deciding whether a missing
 * project may be created.  Callers must handle null and ambiguous explicitly.
 */
function resolveProject(data, hint, options = {}) {
  const projects = options.projects || activeProjects(data);
  if (!String(hint || '').trim()) {
    return options.allowImplicitPersonalVault
      ? projects.find(project => project.id === 'personal-vault') || null
      : null;
  }
  const value = normalized(hint);
  let match = projects.find(project => normalized(project.id) === value);
  if (match) return match;
  match = projects.find(project => normalized(project.name) === value);
  if (match) return match;
  match = projects.find(project => normalized(sourceRootBasename(projectSourceRoot(project))) === value);
  if (match) return match;

  const candidates = projects.filter(project => {
    const name = normalized(project.name);
    return name && (name.includes(value) || value.includes(name));
  });
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) return { ambiguous: true, candidates };
  return null;
}

function potentialDuplicateProjectPairs(data) {
  const projects = activeProjects(data);
  const pairs = [];
  for (let left = 0; left < projects.length; left++) {
    const leftName = normalized(projects[left].name);
    if (!leftName) continue;
    for (let right = left + 1; right < projects.length; right++) {
      const rightName = normalized(projects[right].name);
      if (rightName && (leftName.includes(rightName) || rightName.includes(leftName))) {
        pairs.push([projects[left], projects[right]]);
      }
    }
  }
  return pairs;
}

module.exports = { activeProjects, potentialDuplicateProjectPairs, projectSourceRoot, resolveProject, sourceRootBasename };

// =========================================================================
// [Task 2] 多信号归档草稿项目自动识别引擎 (Multi-Signal Project Inference)
// =========================================================================

const GENERIC_TAG_STOPWORDS = new Set([
  '自动归档', 'sop', '决策', '架构', '知识', '研究', '前端', '后端', '修复',
  '人工复核', '兜底触发', 'bug', '优化', '重构', '需求', '踩坑', '随手记',
  '待办', '总结', '规范', '测试', '运维', '部署', '开发', '纪要'
]);

function buildProjectProfiles(data) {
  const projects = data?.projects || [];
  const notes = data?.notes || [];

  const profiles = new Map();
  for (const p of projects) {
    if (!p || p.merged_into || p.mergedInto) continue;
    profiles.set(p.id, {
      id: p.id,
      name: p.name,
      normName: normalized(p.name),
      description: p.description || '',
      rootPath: p.location?.rootPath || '',
      rootBasename: p.location?.rootPath ? p.location.rootPath.split(/[\\/]/).filter(Boolean).pop() : '',
      tags: new Set(),
      keywords: new Set()
    });
  }

  for (const note of notes) {
    if (!note || !note.projectId || !profiles.has(note.projectId)) continue;
    const prof = profiles.get(note.projectId);
    const nTags = Array.isArray(note.tags) ? note.tags : [];
    for (const t of nTags) {
      const clean = String(t || '').trim().toLowerCase();
      if (clean && !GENERIC_TAG_STOPWORDS.has(clean) && clean.length >= 2) {
        prof.tags.add(clean);
      }
    }
    // Extract title distinctive keywords (>= 3 chars)
    const titleWords = String(note.title || '').split(/[^a-zA-Z0-9_一-龥]+/).filter(w => w.length >= 3 || (w.length >= 2 && /[\u4e00-\u9fa5]/.test(w)));
    for (const w of titleWords) {
      if (!GENERIC_TAG_STOPWORDS.has(w.toLowerCase())) {
        prof.keywords.add(w.toLowerCase());
      }
    }
  }

  return Array.from(profiles.values());
}

function inferProposalProject(data, proposal, options = {}) {
  const highThreshold = options.highThreshold || 20;
  const highMargin = options.highMargin || 8;
  const medThreshold = options.medThreshold || 14;
  const medMargin = options.medMargin || 4;

  const title = String(proposal?.title || '');
  const summary = String(proposal?.summary || '');
  const content = String(proposal?.content || '');
  let tags = [];
  if (Array.isArray(proposal?.suggestedTags)) {
    tags = proposal.suggestedTags;
  } else if (typeof proposal?.suggested_tags_json === "string") {
    try { tags = JSON.parse(proposal.suggested_tags_json || "[]"); } catch (_) { tags = []; }
  } else if (Array.isArray(proposal?.tags)) {
    tags = proposal.tags;
  }
  const text = (title + ' ' + summary + ' ' + content).toLowerCase();

  const profiles = buildProjectProfiles(data);
  if (!profiles.length) {
    return { projectId: null, projectName: null, confidence: 'none', score: 0, margin: 0, reason: '没有可用项目', preselect: false };
  }

  // 1. 显式 Project ID 检测（最高优先级）
  for (const prof of profiles) {
    if (text.includes(prof.id.toLowerCase())) {
      return {
        projectId: prof.id,
        projectName: prof.name,
        confidence: 'high',
        score: 100,
        margin: 100,
        reason: `文本直接包含项目ID: ${prof.id}`,
        preselect: true
      };
    }
  }

  // 2. 多维度信号打分
  const scores = profiles.map(prof => {
    let score = 0;
    const reasons = [];

    // 2.1 项目名与目录名匹配（结合标题权重与独立出现频次，精细化解决父子项目交叉提及）
    const pName = prof.normName;
    if (pName && pName.length > 3) {
      const countOccurrences = (str, sub) => {
        if (!sub || !str) return 0;
        let count = 0, pos = 0;
        while ((pos = str.indexOf(sub, pos)) !== -1) { count++; pos += sub.length; }
        return count;
      };

      const titleTotal = countOccurrences(title.toLowerCase(), pName);
      const titleConsumed = profiles.reduce((sum, other) => {
        if (other.id !== prof.id && other.normName && other.normName.length > pName.length && other.normName.includes(pName)) {
          return sum + countOccurrences(title.toLowerCase(), other.normName);
        }
        return sum;
      }, 0);
      const titleStandalone = Math.max(0, titleTotal - titleConsumed);

      const bodyTotal = countOccurrences(text, pName);
      const bodyConsumed = profiles.reduce((sum, other) => {
        if (other.id !== prof.id && other.normName && other.normName.length > pName.length && other.normName.includes(pName)) {
          return sum + countOccurrences(text, other.normName);
        }
        return sum;
      }, 0);
      const bodyStandalone = Math.max(0, bodyTotal - bodyConsumed);

      if (titleStandalone > 0) {
        score += 35; // 标题独立命中项目名，赋予最高决定性权重
        reasons.push(`标题独立命中项目名 "${prof.name}"`);
      } else if (bodyStandalone > 0) {
        score += 26; // 正文独立命中项目名
        reasons.push(`正文独立命中项目名 "${prof.name}" (${bodyStandalone}次)`);
      }
    } else if (pName && pName.length <= 3) {
      // 短名称（如 by）：必须使用严格词边界，且前导不得是常用英文介词
      const shortRe = new RegExp(`\\b${pName}\\b`, 'i');
      if (shortRe.test(text) && !/(?:created|written|powered|reported|order|group)\s+by/i.test(text)) {
        // 短词需要额外的标签或路径佐证才给分
        score += 10;
        reasons.push(`独立词命中短项目名 "${prof.name}"`);
      }
    }

    // 根路径名匹配（必须与已匹配的项目名称作归一化区分，杜绝大小写差异导致的同一项目名称二次加分）
    const rootNorm = prof.rootBasename ? normalized(prof.rootBasename) : "";
    if (rootNorm && rootNorm.length >= 3 && rootNorm !== pName) {
      if (text.includes(rootNorm)) {
        score += 20;
        reasons.push(`命中项目根目录名 "${prof.rootBasename}"`);
      }
    }

    // 2.2 描述关键词
    if (prof.description && prof.description.length >= 4) {
      const descWords = prof.description.split(/[^a-zA-Z0-9_一-龥]+/).filter(w => w.length >= 3);
      let descHits = 0;
      for (const dw of descWords) {
        if (!GENERIC_TAG_STOPWORDS.has(dw.toLowerCase()) && text.includes(dw.toLowerCase())) {
          descHits++;
        }
      }
      if (descHits > 0) {
        const bonus = Math.min(descHits * 4, 16);
        score += bonus;
        reasons.push(`命中项目描述关键词 (${descHits}个)`);
      }
    }

    // 2.3 标签空间（Tag Universe）重合度（过滤全局停用词）
    let tagHits = 0;
    for (const t of tags) {
      const clean = String(t || '').trim().toLowerCase();
      if (!clean || GENERIC_TAG_STOPWORDS.has(clean)) continue;
      if (prof.tags.has(clean)) {
        tagHits++;
      }
    }
    if (tagHits > 0) {
      const tagScore = tagHits * 10;
      score += tagScore;
      reasons.push(`命中 ${tagHits} 个项目特有标签`);
    }

    // 2.4 笔记关键词重合度
    let kwHits = 0;
    for (const kw of prof.keywords) {
      if ((kw.length >= 3 || (kw.length >= 2 && /[\u4e00-\u9fa5]/.test(kw))) && text.includes(kw)) {
        kwHits++;
        if (kwHits >= 5) break;
      }
    }
    if (kwHits > 0) {
      const kwScore = Math.min(kwHits * 3, 15);
      score += kwScore;
      reasons.push(`命中项目历史笔记关键词 (${kwHits}个)`);
    }

    // 2.5 路径与技术栈强特征
    if (prof.id.includes('city-lord-app') && (text.includes('apk') || text.includes('supabase') || text.includes('gotrue') || text.includes('移动端'))) {
      score += 15;
      reasons.push('命中客户端/移动端架构专属特征');
    }
    if (prof.id.includes('city-lord') && !prof.id.includes('app') && (text.includes('safe-amap') || text.includes('territory') || text.includes('领地结算'))) {
      score += 15;
      reasons.push('命中服务端地图/领地核心特征');
    }

    return {
      prof,
      score,
      reason: reasons.join('；') || '无显著特征匹配'
    };
  });

  scores.sort((a, b) => b.score - a.score);
  const best = scores[0];
  const runnerUp = scores[1];
  const margin = best ? (best.score - (runnerUp ? runnerUp.score : 0)) : 0;

  // 置信度门禁分档
  let confidence = 'none';
  let preselect = false;

  if (best && best.score >= highThreshold && margin >= highMargin) {
    confidence = 'high';
    preselect = true; // 允许预选，前端附带"置信度较高，请核对后确认"提示
  } else if (best && best.score >= medThreshold && margin >= medMargin) {
    confidence = 'medium';
    preselect = false; // 严禁自动预选，仅作为弱建议提示供用户参考
  } else if (best && best.score > 0) {
    confidence = 'low';
    preselect = false;
  }

  return {
    projectId: confidence !== 'none' ? best.prof.id : null,
    projectName: confidence !== 'none' ? best.prof.name : null,
    confidence,
    score: best ? best.score : 0,
    margin,
    reason: best ? best.reason : '无法识别项目',
    preselect
  };
}

module.exports.buildProjectProfiles = buildProjectProfiles;
module.exports.inferProposalProject = inferProposalProject;
module.exports.GENERIC_TAG_STOPWORDS = GENERIC_TAG_STOPWORDS;
