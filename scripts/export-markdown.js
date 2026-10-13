/**
 * scripts/export-markdown.js
 * 
 * AI Vault 正式知识受控单向 Markdown 投影导出器
 * 
 * 核心治理规则：
 * 1. 仅导出 kind_tier = 'permanent' 且 ID 合法非空、未过期、未被取代、非会话流水的笔记
 * 2. 单向受控导出，严禁写回生产库
 * 3. UTF-8 无 BOM，稳定排序，重复导出内容未变时不改文件 mtime
 * 4. 严禁导出敏感表、会话原文、密钥、token、向量 BLOB、审计明细
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const EXPORTER_VERSION = '1.0.0';
const FILTER_RULES_VERSION = '1.0.0';

/**
 * 校验笔记是否符合 Markdown 投影导出条件
 * @param {object} note 笔记对象
 * @param {string} nowIso 当前对比基准时间 (ISO8601)
 * @returns {boolean}
 */
function isEligibleForExport(note, nowIso = new Date().toISOString()) {
  if (!note || typeof note !== 'object') return false;

  // 1. kind_tier 必须是 permanent
  const tier = note.kind_tier || note.kindTier;
  if (tier !== 'permanent') return false;

  // 2. 有非空合法 ID
  const id = note.id;
  if (!id || typeof id !== 'string' || id.trim().length === 0) return false;

  // 3. 未过期（沿用 64a0012 后的有效性逻辑：valid_until 为空或大于当前时间）
  const until = note.valid_until || note.validUntil;
  if (until && until <= nowIso) return false;

  // 4. 未被取代（supersedes_id 为空）
  const supersedesId = note.supersedes_id || note.supersedesId;
  if (supersedesId && String(supersedesId).trim().length > 0) return false;

  // 归并目标检查（若已作为源笔记归并到其他笔记，不导出）
  const mergedTo = note.merged_to || note.mergedTo;
  if (mergedTo && String(mergedTo).trim().length > 0) return false;

  // 5. 不属于会话流水（ID 前缀 session- 或标题前缀 会话 · ）
  const cleanId = id.trim().toLowerCase();
  if (cleanId.startsWith('session-')) return false;

  const title = String(note.title || '');
  if (title.startsWith('会话 · ')) return false;

  return true;
}

/**
 * 安全文件名 Slug 生成器
 * @param {string} title 
 * @returns {string}
 */
function createSafeSlug(title) {
  if (!title || typeof title !== 'string') return 'untitled';
  let slug = title
    // 去除非法路径字符及控制符：\ / : * ? " < > |
    .replace(/[\x00-\x1f\\/:*?"<>|]+/g, '-')
    // 空格转中划线
    .replace(/\s+/g, '-')
    // 连续中划线合并
    .replace(/-+/g, '-')
    // 去除首尾点号和中划线
    .replace(/^[.-]+|[.-]+$/g, '')
    .trim();

  if (!slug) slug = 'untitled';
  if (slug.length > 80) slug = slug.slice(0, 80).replace(/-+$/, '');
  return slug;
}

/**
 * 安全 YAML 字符串转义
 */
function escapeYamlString(val) {
  if (val == null) return '""';
  const str = String(val);
  if (/[:#\[\]{},&*?|<>=!%@`'"\n\r\t\\]/.test(str) || str.trim() !== str || !str) {
    return JSON.stringify(str);
  }
  return str;
}

/**
 * 生成 Frontmatter
 */
function generateFrontmatter(note) {
  let tags = [];
  try {
    const rawTags = note.tags || note.tags_json;
    if (Array.isArray(rawTags)) {
      tags = rawTags;
    } else if (typeof rawTags === 'string' && rawTags.trim()) {
      tags = JSON.parse(rawTags);
      if (!Array.isArray(tags)) tags = [];
    }
  } catch {
    tags = [];
  }

  const lines = [
    '---',
    `id: ${escapeYamlString(note.id)}`,
    `title: ${escapeYamlString(note.title || '无标题')}`,
    `kind: ${escapeYamlString(note.kind || '知识')}`,
    `kind_tier: ${escapeYamlString(note.kind_tier || note.kindTier || 'permanent')}`,
    `project_id: ${escapeYamlString(note.project_id || note.projectId || 'personal-vault')}`,
    `category: ${escapeYamlString(note.category || '未分类')}`,
    `tags: ${JSON.stringify(tags)}`,
    `created_at: ${escapeYamlString(note.created_at || note.createdAt || '')}`,
    `updated_at: ${escapeYamlString(note.updated_at || note.updatedAt || '')}`,
    'source: ai-vault',
    'export_schema: 1',
    '---'
  ];

  return lines.join('\n');
}

/**
 * 写文件（若内容未改变则跳过写入，保留文件 mtime）
 */
function writeFileIfChanged(filePath, contentStr) {
  const newBuf = Buffer.from(contentStr, 'utf8');
  if (fs.existsSync(filePath)) {
    const oldBuf = fs.readFileSync(filePath);
    if (oldBuf.equals(newBuf)) {
      return false; // 未变化
    }
  }
  fs.writeFileSync(filePath, newBuf);
  return true; // 已写入
}

/**
 * 执行受控 Markdown 投影导出
 */
function exportMarkdown(options = {}) {
  const root = path.resolve(__dirname, '..');
  const dbFile = options.dbFile || process.env.AI_VAULT_DB || path.join(root, 'vault.db');
  const outDir = options.outDir
    ? path.resolve(options.outDir)
    : path.join(root, 'artifacts', 'markdown-export');
  const projectId = options.projectId ? String(options.projectId).trim() : null;
  const dryRun = Boolean(options.dryRun);
  const logger = options.logger || console;

  if (!fs.existsSync(dbFile)) {
    throw new Error(`Database file not found: ${dbFile}`);
  }

  // 严格以只读模式连接，杜绝任何对 DB 写入
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });

  const nowIso = new Date().toISOString();
  let sql = `
    SELECT id, project_id, title, kind, category, content, tags_json, source,
           created_at, updated_at, valid_from, valid_until, supersedes_id,
           kind_tier, merged_to
    FROM notes
    WHERE (kind_tier = 'permanent')
      AND id IS NOT NULL AND trim(id) != ''
      AND (valid_until IS NULL OR valid_until > ?)
      AND (supersedes_id IS NULL OR supersedes_id = '')
      AND (merged_to IS NULL OR merged_to = '')
      AND id NOT LIKE 'session-%'
      AND title NOT LIKE '会话 · %'
  `;
  const params = [nowIso];
  if (projectId) {
    sql += ' AND project_id = ?';
    params.push(projectId);
  }
  sql += ' ORDER BY id ASC';

  const rows = db.prepare(sql).all(...params);
  db.close();

  // 双重二次过滤保证无遗漏
  const eligibleNotes = rows.filter(r => isEligibleForExport(r, nowIso));

  if (dryRun) {
    logger.log(`[export-markdown:dry-run] Found ${eligibleNotes.length} eligible notes to export.`);
    return {
      dryRun: true,
      eligibleCount: eligibleNotes.length,
      outDir,
      notes: eligibleNotes.map(n => ({
        id: n.id,
        title: n.title,
        filename: `${n.id}--${createSafeSlug(n.title)}.md`
      }))
    };
  }

  fs.mkdirSync(outDir, { recursive: true });

  // 检查已有 manifest.json
  const manifestPath = path.join(outDir, 'manifest.json');
  let existingManifest = null;
  if (fs.existsSync(manifestPath)) {
    try {
      existingManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      existingManifest = null;
    }
  }

  let writtenNotesCount = 0;
  let unchangedNotesCount = 0;
  const manifestNotes = [];

  for (const note of eligibleNotes) {
    const slug = createSafeSlug(note.title);
    const filename = `${note.id}--${slug}.md`;
    const filePath = path.join(outDir, filename);

    const frontmatter = generateFrontmatter(note);
    const rawContent = note.content || '';
    const fullMarkdown = `${frontmatter}\n${rawContent}`;

    const contentSha256 = crypto.createHash('sha256').update(rawContent, 'utf8').digest('hex');

    const changed = writeFileIfChanged(filePath, fullMarkdown);
    if (changed) {
      writtenNotesCount++;
    } else {
      unchangedNotesCount++;
    }

    manifestNotes.push({
      note_id: note.id,
      relative_path: filename,
      content_sha256: contentSha256,
      updated_at: note.updated_at || ''
    });
  }

  // 稳定按 note_id 排序 manifest 条目
  manifestNotes.sort((a, b) => a.note_id.localeCompare(b.note_id));

  // 判断笔记集合是否有任何变更
  let manifestTimestamp = nowIso;
  if (existingManifest && Array.isArray(existingManifest.notes)) {
    const prevNotes = existingManifest.notes;
    const isSameSet = prevNotes.length === manifestNotes.length &&
      prevNotes.every((item, idx) => {
        const m = manifestNotes[idx];
        return m &&
          item.note_id === m.note_id &&
          item.relative_path === m.relative_path &&
          item.content_sha256 === m.content_sha256 &&
          item.updated_at === m.updated_at;
      });

    if (isSameSet && existingManifest.exported_at) {
      // 保持之前的导出时间戳，确保幂等一致性
      manifestTimestamp = existingManifest.exported_at;
    }
  }

  const manifestData = {
    exported_at: manifestTimestamp,
    exporter_version: EXPORTER_VERSION,
    filter_rules_version: FILTER_RULES_VERSION,
    scope: {
      kind_tier: 'permanent',
      project_id: projectId || 'all'
    },
    notes_count: manifestNotes.length,
    notes: manifestNotes
  };

  const manifestChanged = writeFileIfChanged(manifestPath, JSON.stringify(manifestData, null, 2) + '\n');

  // 生成 README.md
  const readmePath = path.join(outDir, 'README.md');
  const readmeContent = `# AI Vault Markdown Projection (Read-Only)

> **受控投影免责声明 / Governance Notice:**
> 本目录为 AI Vault 正式知识（kind_tier = 'permanent'）的只读 Markdown 投影。
> 
> 1. **权威来源**：SQLite 权威数据库仍是系统的唯一权威数据源。
> 2. **单向同步**：本目录专为 Markdown 阅读、跨工具浏览及 Git diff 审查提供便利；任何在此目录中的直接修改**不会**自动回写至 AI Vault。
> 3. **知识变更治理**：如需对正式知识进行更新、修订或取代，必须通过 AI Vault 专用接口或编辑提案流程进行，严禁直接篡改底库。
`;
  writeFileIfChanged(readmePath, readmeContent);

  logger.log(`[export-markdown] Export complete: ${manifestNotes.length} notes (new/updated: ${writtenNotesCount}, unchanged: ${unchangedNotesCount}). Output: ${outDir}`);

  return {
    success: true,
    outDir,
    totalNotes: manifestNotes.length,
    writtenNotesCount,
    unchangedNotesCount,
    manifestChanged,
    manifest: manifestData
  };
}

// CLI 执行入口
if (require.main === module) {
  const args = process.argv.slice(2);
  let outDir = null;
  let projectId = null;
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out' && args[i + 1]) {
      outDir = args[++i];
    } else if (args[i] === '--project' && args[i + 1]) {
      projectId = args[++i];
    } else if (args[i] === '--dry-run') {
      dryRun = true;
    }
  }

  try {
    const res = exportMarkdown({
      outDir: outDir || path.join(__dirname, '..', 'artifacts', 'markdown-export'),
      projectId,
      dryRun
    });
    if (res.dryRun) {
      console.log(`[dry-run] Matched ${res.eligibleCount} notes.`);
    } else {
      console.log(`Exported ${res.totalNotes} notes to ${res.outDir}`);
    }
  } catch (err) {
    console.error('[export-markdown:error]', err.message);
    process.exit(1);
  }
}

module.exports = {
  EXPORTER_VERSION,
  FILTER_RULES_VERSION,
  isEligibleForExport,
  createSafeSlug,
  escapeYamlString,
  generateFrontmatter,
  exportMarkdown
};
