// Static/dynamic contract checks for all repository-owned Phase A callers.
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');
let failures = 0;
function assert(condition, label) {
  if (condition) console.log(`  PASS ${label}`);
  else {
    failures += 1;
    console.error(`  FAIL ${label}`);
  }
}
function read(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

const html = read('public/index.html');
// [C1] 活代码路径：首屏 load 用 apiJson('/api/projects') + apiJson('/api/notes?summary=1&project=')，
// 项目切换用 vaultJson('/api/notes?summary=1&project=')；旧的全量 fetch 死代码已删除，断言改为匹配活路径。
assert(/apiJson\('\/api\/projects'\)/.test(html), 'frontend loads projects before notes');
assert(/(apiJson|vaultJson)\('\/api\/notes\?summary=1&project='/.test(html), 'frontend notes requests include project');
assert(/\/api\/sync\/bridge\/status/.test(html), 'frontend loads bridge ingest status');
assert(!/fetch\('\/api\/notes'\)/.test(html), 'frontend has no unscoped fetch GET /api/notes');
assert(!/vaultJson\('\/api\/notes'\)/.test(html), 'frontend has no unscoped vaultJson GET /api/notes');

const agents = read('AGENTS.md');
for (const tool of ['search_vault', 'retrieve_evidence', 'get_context_pack', 'save_memory']) {
  assert(agents.includes(tool), `AGENTS documents ${tool}`);
}
assert(!agents.includes('propose_archive'), 'AGENTS removes retired propose_archive reference');
assert(/必须显式传入 `project_id/.test(agents), 'AGENTS mandates explicit snake_case project_id');
assert(/单用户、多项目之间的正确性隔离/.test(agents), 'AGENTS records single-user isolation scope');
assert(/不提供企业级多用户安全隔离/.test(agents), 'AGENTS records future multi-user security boundary');

const hermes = require('../../integrations/hermes_bridge');
const requests = [];
const tools = hermes.buildTools({
  request: async (method, requestPath, options = {}) => {
    requests.push({ method, requestPath, options });
    if (requestPath === '/api/retrieve') return { found: false, confidence: 0, excerpts: [] };
    if (requestPath === '/api/notes') return { note: { id: 'h-note', projectId: 'hermes-project' } };
    if (requestPath === '/api/notes/issues') return { notes: [] };
    return {};
  }
});

(async () => {
  await tools.vault_search({ query: 'q', project_id: 'hermes-project' });
  await tools.vault_context({ task: 't', project_id: 'hermes-project' });
  await tools.vault_save({ title: 't', kind: '知识', content: 'c', project_id: 'hermes-project' });
  await tools.vault_queue({ project_id: 'hermes-project' });
  assert(requests.filter(item => item.requestPath === '/api/retrieve')
    .every(item => item.options.query.project === 'hermes-project'),
  'Hermes retrieval calls explicitly pass project');
  assert(requests.find(item => item.requestPath === '/api/notes').options.body.projectId === 'hermes-project',
    'Hermes write explicitly passes projectId');
  assert(requests.find(item => item.requestPath === '/api/notes/issues').options.query.project === 'hermes-project',
    'Hermes archive queue explicitly passes project');
  let rejectedMissingProject = false;
  try {
    await tools.vault_search({ query: 'q' });
  } catch (error) {
    rejectedMissingProject = /requires an explicit project_id/.test(error.message);
  }
  assert(rejectedMissingProject, 'Hermes caller refuses to omit project_id');

  const discord = read('discord-bot.js');
  assert((discord.match(/setName\('project'\).*setRequired\(true\)/g) || []).length >= 3,
    'Discord search/save/queue commands require explicit project');
  assert(/body:\s*\{\s*projectId,/s.test(discord), 'Discord save sends projectId');

  if (failures) throw new Error(`${failures} known-caller assertions failed`);
  console.log('PASS known project caller contracts');
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
