// 只读统计：任务三构成分析 + 任务二规模量化
const store = require('../store');
const db = store.getDb();
const q = (s, p = []) => db.prepare(s).all(...p);
const ACTIVE = "COALESCE(merged_to,'')=''";
const out = {};

out.total = q('SELECT COUNT(*) c FROM notes')[0].c;
out.totalActive = q(`SELECT COUNT(*) c FROM notes WHERE ${ACTIVE}`)[0].c;
out.contentBytes = q(`SELECT SUM(length(content)) b FROM notes WHERE ${ACTIVE}`)[0].b;
out.byKind = q(`SELECT kind, COUNT(*) c FROM notes WHERE ${ACTIVE} GROUP BY kind ORDER BY c DESC`);
out.projects = q('SELECT id, name FROM projects LIMIT 10');
out.indexes = q("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'").map(r => r.name);

const R = `kind='研究' AND ${ACTIVE}`;
out.research = {
  total: q(`SELECT COUNT(*) c FROM notes WHERE ${R}`)[0].c,
  tier: q(`SELECT COALESCE(kind_tier,'(null)') t, COUNT(*) c FROM notes WHERE ${R} GROUP BY t`),
  source: q(`SELECT COALESCE(source,'(null)') s, COUNT(*) c FROM notes WHERE ${R} GROUP BY s ORDER BY c DESC LIMIT 15`),
  time: q(`SELECT CASE WHEN created_at>=datetime('now','-7 day') THEN '7d' WHEN created_at>=datetime('now','-30 day') THEN '30d' WHEN created_at>=datetime('now','-90 day') THEN '90d' ELSE 'older' END b, COUNT(*) c FROM notes WHERE ${R} GROUP BY b`),
  hits: q(`SELECT CASE WHEN COALESCE(hit_count,0)=0 THEN 'hit0' WHEN hit_count<=2 THEN 'hit1-2' WHEN hit_count<=9 THEN 'hit3-9' ELSE 'hit10+' END b, COUNT(*) c FROM notes WHERE ${R} GROUP BY b`),
  len: q(`SELECT CASE WHEN length(content)<200 THEN '<200' WHEN length(content)<1000 THEN '200-1k' WHEN length(content)<5000 THEN '1k-5k' ELSE '5k+' END b, COUNT(*) c, SUM(length(content)) bytes FROM notes WHERE ${R} GROUP BY b`),
  dailyTop: q(`SELECT date(created_at) d, COUNT(*) c FROM notes WHERE ${R} GROUP BY d ORDER BY c DESC LIMIT 10`),
  pin: q(`SELECT COALESCE(pin,0) p, COUNT(*) c FROM notes WHERE ${R} GROUP BY p`),
  mergedCount: q(`SELECT COUNT(*) c FROM notes WHERE kind='研究' AND COALESCE(merged_to,'')!=''`)[0].c,
  cols: q(`PRAGMA table_info(notes)`).map(c => c.name),
};

// 标题重复度粗筛：规范化标题分组
out.research.dupTitles = q(`
  SELECT LOWER(TRIM(title)) t, COUNT(*) c FROM notes WHERE ${R}
  GROUP BY t HAVING c > 1 ORDER BY c DESC LIMIT 10`);
out.research.dupTitleCount = q(`
  SELECT COUNT(*) c FROM (SELECT LOWER(TRIM(title)) t FROM notes WHERE ${R} GROUP BY t HAVING COUNT(*)>1)`)[0].c;

// 全部 notes 的按 project 分布
out.byProject = q(`SELECT project_id, COUNT(*) c FROM notes WHERE ${ACTIVE} GROUP BY project_id ORDER BY c DESC LIMIT 10`);

// archive_queue 状态
try { out.archiveQueue = q(`SELECT status, COUNT(*) c FROM archive_queue GROUP BY status`); } catch (e) { out.archiveQueue = e.message; }

console.log(JSON.stringify(out, null, 1));
