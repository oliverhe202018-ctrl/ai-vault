// [P3-T4] scripts/vault-sync.js — Git-based 跨设备同步（CLI 独立入口）
// 等价于 POST /api/sync/git，但可在无 HTTP 服务时直接对 SQLite + vault-export 操作。
//
// 用法：
//   node scripts/vault-sync.js                    # 默认 pull --rebase + push
//   node scripts/vault-sync.js --no-push          # 只 commit + pull，不 push
//   node scripts/vault-sync.js --import-only      # 只从 vault-export 导回 SQLite
//   node scripts/vault-sync.js --remote-url <url> # 首次配置远程仓库
//   node scripts/vault-sync.js --dry-run           # 只打印计划不执行 git
//
// 流程：
//   1. 从 SQLite 导出 vault-export/*.md（每笔记一个 .md，frontmatter 含 id/kind/tags/links）
//   2. git add -A → git commit
//   3. git pull --rebase origin <branch>
//   4. 冲突文件改名为 .conflict.md 交人工合并
//   5. 从 vault-export 导回 SQLite（按 frontmatter id 更新/新增）
//   6. git push origin <branch>
//
// 注意：索引与向量不入库，目标设备重建（避免大文件污染同步仓库）。
//       密钥（vault_secrets.json）绝不进入导出目录。

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const store = require('../store');
const ROOT = path.resolve(__dirname, '..');
const EXPORT_DIR = path.join(store.DATA_DIR, 'vault-export');

function parseArgs() {
  const args = { noPush: false, importOnly: false, dryRun: false, remoteUrl: '', branch: '' };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--no-push') args.noPush = true;
    else if (argv[i] === '--import-only') args.importOnly = true;
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--remote-url') args.remoteUrl = argv[++i] || '';
    else if (argv[i] === '--branch') args.branch = argv[++i] || '';
  }
  return args;
}

function git(args, opts = {}) {
  const cmd = `git ${args}`;
  if (opts.dryRun) { console.log(`[dry-run] ${cmd}`); return ''; }
  try {
    return execSync(cmd, { cwd: EXPORT_DIR, encoding: 'utf8', timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    throw new Error(`git 命令失败：${cmd}\n${e.stderr || e.message}`);
  }
}

function frontmatterEscape(value) {
  return String(value || '').replace(/"/g, '\\"').replace(/\n/g, ' ');
}

function tagsString(note) {
  return Array.isArray(note.tags) ? note.tags.join(',') : '';
}

// [P3-T4] 导出 SQLite notes → vault-export/*.md
function exportNotes() {
  if (!fs.existsSync(EXPORT_DIR)) {
    fs.mkdirSync(EXPORT_DIR, { recursive: true });
  }
  const data = store.loadData();
  const existingFiles = new Set(fs.readdirSync(EXPORT_DIR).filter(f => f.endsWith('.md')));
  const written = new Set();
  data.notes.forEach(note => {
    const links = (String(note.content || '').matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g) || []);
    const linkList = [...new Set([...links].map(m => m[1].trim()))];
    const fm = [
      '---',
      `id: ${note.id}`,
      `title: ${JSON.stringify(note.title || '')}`,
      `kind: ${note.kind || '知识'}`,
      `category: ${note.category || ''}`,
      `project: ${note.projectId || 'personal-vault'}`,
      `tags: ${tagsString(note)}`,
      `links: ${linkList.join(',')}`,
      `updated: ${note.updatedAt || ''}`,
      `created: ${note.createdAt || ''}`,
      '---',
      ''
    ].join('\n');
    const safeName = String(note.title || note.id).replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
    const fileName = `${safeName}__${note.id}.md`;
    fs.writeFileSync(path.join(EXPORT_DIR, fileName), fm + (note.content || ''), 'utf8');
    written.add(fileName);
  });
  // 删除已不存在的导出文件
  existingFiles.forEach(f => {
    if (!written.has(f)) {
      try { fs.unlinkSync(path.join(EXPORT_DIR, f)); } catch {}
    }
  });
  console.log(`[sync] 导出 ${written.size} 篇笔记到 vault-export/`);
  return { exported: written.size };
}

// [P3-T4] 解析 Markdown frontmatter
function parseFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) return null;
  const fmRaw = match[1];
  const body = match[2];
  const fm = {};
  fmRaw.split('\n').forEach(line => {
    const m = line.match(/^([\w-]+):\s*(.*)$/);
    if (!m) return;
    const key = m[1];
    let value = m[2];
    // 去除 JSON 字符串的引号
    if (value.startsWith('"') && value.endsWith('"')) {
      try { value = JSON.parse(value); } catch {}
    }
    fm[key] = value;
  });
  return { fm, body };
}

// [P3-T4] 从 vault-export 导回 SQLite（按 id upsert）
function importNotes() {
  if (!fs.existsSync(EXPORT_DIR)) {
    console.warn('[sync] vault-export/ 不存在，跳过 import');
    return { imported: 0, conflicts: [] };
  }
  const files = fs.readdirSync(EXPORT_DIR).filter(f => f.endsWith('.md') && !f.endsWith('.conflict.md'));
  const conflicts = [];
  let imported = 0;
  const now = new Date().toISOString();
  files.forEach(file => {
    const content = fs.readFileSync(path.join(EXPORT_DIR, file), 'utf8');
    const parsed = parseFrontmatter(content);
    if (!parsed) return;
    const { fm, body } = parsed;
    if (!fm.id) return;
    const existing = store.getNote(fm.id);
    const note = {
      id: fm.id,
      projectId: fm.project || 'personal-vault',
      title: fm.title || file,
      kind: fm.kind || '知识',
      category: fm.category || '未分类',
      content: body,
      tags: String(fm.tags || '').split(',').map(t => t.trim()).filter(Boolean),
      createdAt: fm.created || existing?.createdAt || now,
      updatedAt: fm.updated || now
    };
    store.saveNote(note);
    imported++;
  });
  // 处理冲突文件：列出但不自动合并
  fs.readdirSync(EXPORT_DIR).filter(f => f.endsWith('.conflict.md')).forEach(f => conflicts.push(f));
  console.log(`[sync] 从 vault-export 导入 ${imported} 篇笔记（冲突文件 ${conflicts.length} 个）`);
  return { imported, conflicts };
}

// [P3-T4] 检测并处理冲突：把 AA/UU 状态的文件改名为 .conflict.md
function handleConflicts(dryRun) {
  const conflicts = [];
  try {
    const status = git('status --porcelain', { dryRun });
    if (!status) return conflicts;
    status.split('\n').forEach(line => {
      if (!line) return;
      const code = line.slice(0, 2);
      const file = line.slice(3);
      if (code.includes('U') || code.includes('A')) {
        // 冲突文件改名为 .conflict.md（保留双方内容）
        if (file && file.endsWith('.md')) {
          const src = path.join(EXPORT_DIR, file);
          const dst = path.join(EXPORT_DIR, file.replace(/\.md$/, '.conflict.md'));
          if (fs.existsSync(src) && !dryRun) {
            try { fs.renameSync(src, dst); conflicts.push(file); } catch {}
          } else if (dryRun) {
            conflicts.push(file);
          }
        }
      }
    });
  } catch (e) {
    console.warn('[sync] 冲突检测失败：', e.message);
  }
  return conflicts;
}

async function main() {
  const args = parseArgs();
  const cfg = store.getSyncConfig();
  if (args.remoteUrl) {
    store.saveSyncConfig({ ...cfg, remoteUrl: args.remoteUrl, branch: args.branch || cfg.branch || 'main' });
    console.log(`[sync] 已保存远程配置：${args.remoteUrl} (branch: ${args.branch || cfg.branch || 'main'})`);
  }
  const config = store.getSyncConfig();
  if (!config.remoteUrl && !args.importOnly && !args.dryRun) {
    console.error('[sync] 错误：sync_config.remote_url 未配置。请使用 --remote-url <url> 首次配置。');
    process.exit(1);
  }
  const branch = config.branch || 'main';

  console.log(`[sync] 模式：${args.dryRun ? 'DRY-RUN' : args.importOnly ? 'IMPORT-ONLY' : 'FULL'}`);
  console.log(`[sync] 远程仓库：${config.remoteUrl || '(未配置)'}`);
  console.log(`[sync] 分支：${branch}`);

  // 1. 导出
  if (!args.importOnly) {
    exportNotes();
  }

  if (args.importOnly) {
    const result = importNotes();
    store.saveSyncState({ lastRunAt: new Date().toISOString(), lastResult: { importOnly: true, ...result } });
    return;
  }

  // 2. git init + 配置
  git('init', { dryRun: args.dryRun });
  if (config.authorName) git(`config user.name "${config.authorName}"`, { dryRun: args.dryRun });
  if (config.authorEmail) git(`config user.email "${config.authorEmail}"`, { dryRun: args.dryRun });
  if (config.remoteUrl) {
    try { git(`remote add origin ${config.remoteUrl}`, { dryRun: args.dryRun }); }
    catch { git(`remote set-url origin ${config.remoteUrl}`, { dryRun: args.dryRun }); }
  }

  // 3. add + commit
  git('add -A', { dryRun: args.dryRun });
  try { git(`commit -m "vault sync ${new Date().toISOString()}"`, { dryRun: args.dryRun }); }
  catch (e) { console.log('[sync] commit 跳过（可能无可提交变更）'); }

  // 4. pull --rebase
  try {
    git(`pull --rebase origin ${branch}`, { dryRun: args.dryRun });
  } catch (e) {
    console.warn('[sync] pull --rebase 失败，检测冲突...');
  }

  // 5. 处理冲突
  const conflicts = handleConflicts(args.dryRun);
  if (conflicts.length) {
    console.warn(`[sync] 发现 ${conflicts.length} 个冲突文件，已改名为 .conflict.md 交人工合并：`);
    conflicts.forEach(f => console.warn(`  - ${f}`));
  }

  // 6. 导回 SQLite
  const importResult = importNotes();

  // 7. push
  let pushResult = { success: true };
  if (!args.noPush && config.remoteUrl) {
    try {
      git(`push origin ${branch}`, { dryRun: args.dryRun });
      console.log('[sync] push 完成');
    } catch (e) {
      pushResult = { success: false, error: e.message };
      console.error('[sync] push 失败：', e.message);
    }
  }

  // 8. 更新 sync_state + 审计
  const summary = {
    exported: importResult.imported,
    conflicts: conflicts,
    pushed: !args.noPush && pushResult.success,
    pushError: pushResult.error
  };
  store.saveSyncState({ lastRunAt: new Date().toISOString(), lastResult: summary });
  store.writeAudit({
    action: 'sync_git_cli',
    detail: JSON.stringify(summary)
  });
  console.log('[sync] 同步完成：', JSON.stringify(summary, null, 2));
}

main().catch(e => {
  console.error('[sync] 致命错误：', e.message);
  process.exit(1);
});
