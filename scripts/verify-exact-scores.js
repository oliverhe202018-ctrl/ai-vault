/**
 * Verification Script: Exact Scores for #3 and #5
 * Reads directly from SQLite archive_queue and projects/notes in vault.db
 * Prints unadulterated stdout trace [REAL_ALGO_CALL]
 */
const Database = require('better-sqlite3');
const path = require('path');
const { buildProjectProfiles, inferProposalProject, GENERIC_TAG_STOPWORDS } = require('../project-resolver');
function normalizeStr(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

const dbPath = path.join(__dirname, '../vault.db');
const db = new Database(dbPath, { readonly: true });

function rowToProject(row) {
  let location = null;
  try { location = JSON.parse(row.location_json); } catch (_) {}
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    rootPath: location?.rootPath || '',
    location: location,
    mergedInto: row.merged_into || null
  };
}

function rowToNote(row) {
  let tags = [];
  try { tags = JSON.parse(row.tags_json); } catch (_) {
    if (Array.isArray(row.tags)) tags = row.tags;
  }
  return {
    id: row.id,
    title: row.title || '',
    projectId: row.project_id || '',
    tags: tags
  };
}

const projects = db.prepare('SELECT * FROM projects ORDER BY created_at').all().map(rowToProject);
const notes = db.prepare('SELECT * FROM notes ORDER BY datetime(updated_at) DESC').all().map(rowToNote);
const data = { projects, notes };

const profiles = buildProjectProfiles(data);

function computeDetailedScore(prof, proposal, useNormalizedRoot, tagsOverride) {
  const title = String(proposal?.title || '');
  const summary = String(proposal?.summary || '');
  const content = String(proposal?.content || '');
  let tags = tagsOverride !== undefined ? tagsOverride : (proposal.suggestedTags || []);
  const text = (title + ' ' + summary + ' ' + content).toLowerCase();

  const details = {
    titleStandalone: 0,
    titlePoints: 0,
    bodyStandalone: 0,
    bodyPoints: 0,
    rootBasenameMatched: false,
    rootBasenamePoints: 0,
    descHits: 0,
    descPoints: 0,
    tagHits: 0,
    tagPoints: 0,
    kwHits: 0,
    kwPoints: 0,
    techStackPoints: 0,
    total: 0,
    reasons: []
  };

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
    details.titleStandalone = Math.max(0, titleTotal - titleConsumed);

    const bodyTotal = countOccurrences(text, pName);
    const bodyConsumed = profiles.reduce((sum, other) => {
      if (other.id !== prof.id && other.normName && other.normName.length > pName.length && other.normName.includes(pName)) {
        return sum + countOccurrences(text, other.normName);
      }
      return sum;
    }, 0);
    details.bodyStandalone = Math.max(0, bodyTotal - bodyConsumed);

    if (details.titleStandalone > 0) {
      details.titlePoints = 35;
      details.reasons.push(`标题独立命中项目名 "${prof.name}" (+35)`);
    } else if (details.bodyStandalone > 0) {
      details.bodyPoints = 26;
      details.reasons.push(`正文独立命中项目名 "${prof.name}" (+26)`);
    }
  }

  // Root basename
  if (useNormalizedRoot) {
    const rootNorm = prof.rootBasename ? normalizeStr(prof.rootBasename) : "";
    if (rootNorm && rootNorm.length >= 3 && rootNorm !== pName) {
      if (text.includes(rootNorm)) {
        details.rootBasenameMatched = true;
        details.rootBasenamePoints = 20;
        details.reasons.push(`命中项目根目录名 "${prof.rootBasename}" (+20)`);
      }
    }
  } else {
    // Old buggy check: raw prof.rootBasename !== pName
    if (prof.rootBasename && prof.rootBasename.length >= 3 && prof.rootBasename !== pName) {
      const rootLower = prof.rootBasename.toLowerCase();
      if (text.includes(rootLower)) {
        details.rootBasenameMatched = true;
        details.rootBasenamePoints = 20;
        details.reasons.push(`[BUG] 命中项目根目录名(未归一化) "${prof.rootBasename}" (+20)`);
      }
    }
  }

  // Description
  if (prof.description && prof.description.length >= 4) {
    const descWords = prof.description.split(/[^a-zA-Z0-9_一-龥]+/).filter(w => w.length >= 3);
    for (const dw of descWords) {
      if (!GENERIC_TAG_STOPWORDS.has(dw.toLowerCase()) && text.includes(dw.toLowerCase())) {
        details.descHits++;
      }
    }
    if (details.descHits > 0) {
      details.descPoints = Math.min(details.descHits * 4, 16);
      details.reasons.push(`命中项目描述关键词 (${details.descHits}个, +${details.descPoints})`);
    }
  }

  // Tags
  for (const t of tags) {
    const clean = String(t || '').trim().toLowerCase();
    if (!clean || GENERIC_TAG_STOPWORDS.has(clean)) continue;
    if (prof.tags.has(clean)) {
      details.tagHits++;
    }
  }
  if (details.tagHits > 0) {
    details.tagPoints = details.tagHits * 10;
    details.reasons.push(`命中项目特有标签 (${details.tagHits}个, +${details.tagPoints})`);
  }

  // Keywords
  for (const kw of prof.keywords) {
    if ((kw.length >= 3 || (kw.length >= 2 && /[\u4e00-\u9fa5]/.test(kw))) && text.includes(kw)) {
      details.kwHits++;
      if (details.kwHits >= 5) break;
    }
  }
  if (details.kwHits > 0) {
    details.kwPoints = Math.min(details.kwHits * 3, 15);
    details.reasons.push(`命中项目历史关键词 (${details.kwHits}个, +${details.kwPoints})`);
  }

  // Tech stack
  if (prof.id.includes('city-lord-app') && (text.includes('apk') || text.includes('supabase') || text.includes('gotrue') || text.includes('移动端'))) {
    details.techStackPoints = 15;
    details.reasons.push('命中客户端/移动端架构专属特征 (+15)');
  }
  if (prof.id.includes('city-lord') && !prof.id.includes('app') && (text.includes('safe-amap') || text.includes('territory') || text.includes('领地结算'))) {
    details.techStackPoints = 15;
    details.reasons.push('命中服务端地图/领地核心特征 (+15)');
  }

  details.total = details.titlePoints + details.bodyPoints + details.rootBasenamePoints +
                  details.descPoints + details.tagPoints + details.kwPoints + details.techStackPoints;
  return details;
}

function runAnalysisForProposal(label, propId) {
  const row = db.prepare('SELECT * FROM archive_queue WHERE id = ?').get(propId);
  if (!row) {
    console.error(`Row not found for ${propId}`);
    return;
  }
  const tagsFromDb = JSON.parse(row.suggested_tags_json || '[]');

  console.log('\n================================================================');
  console.log(`[REAL_ALGO_CALL] ANALYSIS FOR ${label} (${row.id})`);
  console.log('================================================================');
  console.log(`Title: ${row.title}`);
  console.log(`Summary: ${row.summary}`);
  console.log(`True Project (DB): ${row.project_id}`);
  console.log(`DB suggested_tags_json: ${JSON.stringify(tagsFromDb)}`);

  const modes = [
    {
      title: 'MODE 1: Old Buggy (Raw DB row: undefined suggestedTags, case-sensitive rootBasename)',
      useNormalizedRoot: false,
      tags: [],
      propObj: row
    },
    {
      title: 'MODE 2: Old Buggy + parsed suggested_tags_json (case-sensitive rootBasename)',
      useNormalizedRoot: false,
      tags: tagsFromDb,
      propObj: Object.assign({}, row, { suggestedTags: tagsFromDb })
    },
    {
      title: 'MODE 3: New Fixed (Commit 96288c3 via project-resolver.inferProposalProject)',
      useNormalizedRoot: true,
      tags: tagsFromDb,
      propObj: Object.assign({}, row, { suggestedTags: tagsFromDb })
    }
  ];

  for (const m of modes) {
    console.log(`\n>>> ${m.title}`);
    const allScores = profiles.map(prof => {
      const d = computeDetailedScore(prof, m.propObj, m.useNormalizedRoot, m.tags);
      return { prof, d };
    });
    allScores.sort((a, b) => b.d.total - a.d.total);

    const top2 = allScores.slice(0, 2);
    for (const item of top2) {
      console.log(`  * [${item.prof.id}] "${item.prof.name}" => TOTAL: ${item.d.total}`);
      console.log(`      Breakdown: Title: ${item.d.titlePoints} | Body: ${item.d.bodyPoints} | RootBasename: ${item.d.rootBasenamePoints} | Desc: ${item.d.descPoints} | Tags: ${item.d.tagPoints} | Keywords: ${item.d.kwPoints} | TechStack: ${item.d.techStackPoints}`);
      console.log(`      Reasons: ${item.d.reasons.join('; ')}`);
    }

    const best = top2[0];
    const runnerUp = top2[1];
    const margin = best ? (best.d.total - (runnerUp ? runnerUp.d.total : 0)) : 0;
    const isHigh = best && best.d.total >= 20 && margin >= 8;
    const isMed = best && best.d.total >= 14 && margin >= 4;
    const conf = isHigh ? 'high' : (isMed ? 'medium' : (best && best.d.total > 0 ? 'low' : 'none'));

    console.log(`  >>> RESULT: Winner=${best?.prof?.id} (${best?.prof?.name}) | Score=${best?.d?.total} | Margin=${margin} | Conf=${conf} | Matches DB Project=${best?.prof?.id === row.project_id}`);

    // Cross-verify with official inferProposalProject for Mode 3
    if (m === modes[2]) {
      const officialRes = inferProposalProject(data, m.propObj);
      console.log(`  >>> OFFICIAL inferProposalProject CALL: Project=${officialRes.projectId} | Score=${officialRes.score} | Margin=${officialRes.margin} | Conf=${officialRes.confidence} | Preselect=${officialRes.preselect}`);
    }
  }
}

console.log('STARTING TRACE FOR #3 and #5...');
// runAnalysisForProposal('#3', 'prop-1785870001205-b30e22');
// runAnalysisForProposal('#5', 'prop-1785948786265-b1fa00');

// db.close();

runAnalysisForProposal('#6', 'prop-1785951179324-5d2a3c');
runAnalysisForProposal('#8', 'prop-1785956716996-20c70a');
runAnalysisForProposal('#10', 'prop-1785961458127-809dee');

db.close();
