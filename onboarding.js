const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RULE_HEADING = '## 0. AI Vault 强制调用规则';
const CORE_BACKGROUND_PREFIX = '[项目背景-核心]';

function configuredProjectPaths(raw = process.env.AI_VAULT_PROJECT_PATHS) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function resolveProjectDirectory(project, options = {}) {
  const projectsRoot = path.resolve(options.projectsRoot || path.dirname(__dirname));
  const vaultRoot = path.resolve(options.vaultRoot || __dirname);
  const pathMap = options.projectPaths || configuredProjectPaths();
  const configured = pathMap[project.id]
    || project.settings?.projectRoot
    || project.settings?.importRoot
    || project.settings?.sourceRoot
    || project.projectRoot
    || project.importRoot
    || project.sourceRoot;
  if (configured) return path.resolve(String(configured));
  if (project.id === 'personal-vault') return vaultRoot;
  return path.resolve(projectsRoot, String(project.name || project.id));
}

function buildRuleDraft(project) {
  return `${RULE_HEADING}（最高优先级，先于一切编码动作）

> 目标：确保 Agent 在处理项目任务前主动检索 AI Vault，并在收尾时保存可复用结论。
> 本项目在 AI Vault 中的 project_id：\`${project.id}\`（${project.name}）。

### 0.1 任务开始前的强制步骤
- 每次开始新任务、排查问题或修改代码前，必须先调用 \`get_context_pack\`、\`retrieve_evidence\` 或 \`search_vault\`，并显式传入 \`project_id="${project.id}"\`。
- 检索结果足以覆盖任务时，优先复用 Vault 证据，只对相关文件做局部确认。
- 当 \`found=false\` 或 \`confidence < 0.35\` 时，明确说明 Vault 资料不足；允许扫描项目建立背景，但不得编造结论。

### 0.2 任务结束前的强制步骤
- 任务产生决策、SOP、项目背景、研究发现或通用知识时，必须使用 \`save_memory\` 并显式传入 \`project_id="${project.id}"\`。
- 任务结束前调用 \`get_archive_queue\` 检查待整理内容。
- 新的架构状态或关键约束应合并更新到 \`${CORE_BACKGROUND_PREFIX} ${project.name} 项目架构与决策全景\`，保持核心背景为当前最新状态。

### 0.3 检索置信度决策规则
- 明确覆盖当前任务：直接使用并引用 Vault 证据。
- 部分相关：以 Vault 为基础，仅补查缺失部分。
- 无结果或低置信度：先扫描建立理解，再归档新的核心背景。`;
}

function relevantProjectNotes(notes, projectId) {
  const keywords = /项目|背景|架构|设计|README|技术栈|决策|约束|入口|部署/i;
  return notes
    .filter(note => (note.projectId || 'personal-vault') === projectId)
    .filter(note => !String(note.title || '').startsWith(CORE_BACKGROUND_PREFIX))
    .map(note => ({
      note,
      score: (keywords.test(String(note.title || '')) ? 3 : 0)
        + (['项目背景', '决策', 'SOP'].includes(note.kind) ? 2 : 0)
        + (keywords.test(String(note.content || '').slice(0, 2000)) ? 1 : 0)
    }))
    .sort((left, right) => right.score - left.score
      || String(right.note.updatedAt || right.note.createdAt || '').localeCompare(String(left.note.updatedAt || left.note.createdAt || '')))
    .slice(0, 6)
    .map(item => item.note);
}

function buildBackgroundDraft(project, notes) {
  const related = relevantProjectNotes(notes, project.id);
  const evidence = related.length
    ? related.map(note => {
      const excerpt = String(note.content || '').replace(/\s+/g, ' ').trim().slice(0, 220);
      return `- [[${note.title}]]（${note.kind || '知识'}）${excerpt ? `：${excerpt}` : ''}`;
    }).join('\n')
    : '- 需要先扫描项目目录生成背景（Vault 中没有可用于汇总的项目笔记）。';
  return `# ${CORE_BACKGROUND_PREFIX} ${project.name} 项目架构与决策全景

> project_id: \`${project.id}\`
> 状态：待用户确认后，由 Agent 扫描项目并补全；确认前不写入 Vault。

## 已有 Vault 资料汇总
${evidence}

## 项目目标与范围
- 目标：待从 README、配置和现有笔记中核实。
- 范围：待确认主要模块、用户场景和非目标。

## 技术栈与关键入口
- 运行时、依赖与启动命令：待扫描项目目录。
- 核心入口、数据流和外部集成：待扫描后补全。

## 架构约束与关键决策
- 汇总现有决策、不可破坏约束、安全边界和数据完整性要求。

## 当前状态、风险与下一步
- 记录当前可运行状态、已知问题、验证方式和下一步计划。

## 更新规则
- 每次出现新的架构决策、关键约束或状态变化时更新本笔记，而不是只新增零散快照。`;
}

function inspectProjectOnboarding({ project, notes, projectsRoot, vaultRoot, projectPaths, fsImpl = fs }) {
  const projectDirectory = resolveProjectDirectory(project, { projectsRoot, vaultRoot, projectPaths });
  const rulesPath = path.join(projectDirectory, '.trae', 'rules', 'project_rules.md');
  let rulesExists = false;
  let rulesHasRequiredBlock = false;
  let rulesError = null;
  try {
    rulesExists = fsImpl.existsSync(rulesPath);
    if (rulesExists) rulesHasRequiredBlock = fsImpl.readFileSync(rulesPath, 'utf8').includes(RULE_HEADING);
  } catch (error) {
    rulesError = error.message;
  }
  const coreNote = notes.find(note =>
    (note.projectId || 'personal-vault') === project.id
    && note.pin === true
    && String(note.title || '').startsWith(CORE_BACKGROUND_PREFIX));
  const missingItems = [];
  if (!rulesExists) missingItems.push('规则文件缺失');
  else if (!rulesHasRequiredBlock) missingItems.push(`规则文件缺少“${RULE_HEADING}”块`);
  if (!coreNote) missingItems.push('已 pin 的核心背景笔记缺失');
  return {
    projectId: project.id,
    projectName: project.name,
    projectDirectory,
    projectDirectoryExists: fsImpl.existsSync(projectDirectory),
    rules: { path: rulesPath, exists: rulesExists, hasRequiredBlock: rulesHasRequiredBlock, error: rulesError, complete: rulesExists && rulesHasRequiredBlock },
    coreBackground: { complete: Boolean(coreNote), noteId: coreNote?.id || null, title: coreNote?.title || null },
    missingItems,
    complete: missingItems.length === 0
  };
}

function buildOnboardingProposal(project, notes, status, now = new Date()) {
  const ruleDraft = buildRuleDraft(project);
  const backgroundDraft = buildBackgroundDraft(project, notes);
  const fingerprint = `onboarding:${crypto.createHash('sha256').update(JSON.stringify({
    projectId: project.id,
    missingItems: status.missingItems,
    rulesPath: status.rules.path
  })).digest('hex')}`;
  const summary = `# ${project.name} Onboarding 检查待确认提案

## 检测结果
${status.missingItems.map(item => `- [ ] ${item}`).join('\n')}
- 项目目录：\`${status.projectDirectory}\`${status.projectDirectoryExists ? '' : '（当前不可访问）'}
- 规则文件：\`${status.rules.path}\`

## 建议的规则文件内容草稿
\`\`\`markdown
${ruleDraft}
\`\`\`

## 建议的核心背景笔记大纲
\`\`\`markdown
${backgroundDraft}
\`\`\`

## 确认边界
本检查只生成待确认提案，不会自动创建规则文件，也不会自动写入或 pin Vault 背景笔记。`;
  return {
    id: `prop-onboarding-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    title: `[Onboarding待确认] ${project.name} 两件套补全`,
    kind: 'SOP',
    category: '项目 Onboarding',
    summary,
    suggestedTags: ['Onboarding', '待确认', `项目:${project.name}`],
    projectId: project.id,
    source: 'onboarding-check',
    triggerEvent: 'manual-onboarding-check',
    queries: ['项目背景 架构 技术栈 入口 约束 当前状态'],
    shouldArchive: true,
    status: 'pending',
    createdAt: now.toISOString(),
    fingerprint
  };
}

function runProjectOnboardingCheck(options) {
  const status = inspectProjectOnboarding(options);
  if (status.complete) return { status, proposal: null, created: false };
  const proposal = buildOnboardingProposal(options.project, options.notes, status, options.now);
  const result = options.createProposalIfAbsent(proposal);
  if (result && result.retired) {
    return { status, proposal: null, created: false, duplicate: false, retired: true };
  }
  return { status, proposal: result.proposal || proposal, created: Boolean(result.created), duplicate: result.reason === 'duplicate' };
}

module.exports = {
  RULE_HEADING,
  CORE_BACKGROUND_PREFIX,
  resolveProjectDirectory,
  buildRuleDraft,
  buildBackgroundDraft,
  inspectProjectOnboarding,
  buildOnboardingProposal,
  runProjectOnboardingCheck
};
