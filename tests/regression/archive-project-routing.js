/**
 * Regression Test: Project Resolution & Archive Proposal Retirement
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-routing-reg-'));
process.env.AI_VAULT_DB = path.join(tmpDir, 'fixture.db');
const store = require('../../store');
const { resolveProjectId } = require('../../server');
const { routeItem } = require('../../routing-engine');

console.log('=== Running Archive Project Routing Regression Tests ===');

const data = {
  projects: [
    { id: 'personal-vault', name: '个人 AI Vault' },
    { id: 'project-1785849495736', name: 'ai-trader' },
    { id: 'workspace-321dcc912ad1', name: 'eth-ol' }
  ],
  notes: []
};

(async () => {
  // 1. Test resolveProjectId with 'ai-trader' resolves to 'project-1785849495736'
  const resolvedTrader = resolveProjectId(data, 'ai-trader');
  assert.strictEqual(resolvedTrader, 'project-1785849495736', 'ai-trader should resolve to project-1785849495736');

  // 2. Test project resolution without project or with unresolvable project does NOT default to personal-vault
  let threwOnEmpty = false;
  try { resolveProjectId(data, ''); } catch (e) {
    threwOnEmpty = true;
    assert(e.message.includes('project_id is required'), 'Empty project must throw required error');
  }
  assert(threwOnEmpty, 'Empty project must throw error instead of falling back to personal-vault');

  let threwOnUnknown = false;
  try { resolveProjectId(data, 'non-existent-proj'); } catch (e) {
    threwOnUnknown = true;
    assert(e.message.includes('无法匹配到项目'), 'Error should describe missing project');
  }
  assert(threwOnUnknown, 'Unknown project must throw error instead of silently falling back to personal-vault');

  // 3. Test three-tier routing fallback for unattributed item goes to personal-vault
  const routedFallback = await routeItem({ title: '随手记', summary: '无明显项目特征的随手记录' }, { projects: data.projects, notes: [] });
  assert.strictEqual(routedFallback.projectId, 'personal-vault');
  assert.strictEqual(routedFallback.tier, 'tier3');

  // 4. Test Tier 1 path routing for eth-ol
  const routedEth = await routeItem({ title: '部署校验', workspacePath: 'D:\\project\\eth-ol' }, { projects: data.projects, notes: [] });
  assert.strictEqual(routedEth.projectId, 'workspace-321dcc912ad1');
  assert.strictEqual(routedEth.tier, 'tier1');

  // 5. store.getDb keeps archive_queue table intact without dropping
  const db = store.getDb();
  assert(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='archive_queue'").get());
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}

  console.log('\nAll Project Routing Regression Tests Passed!\n');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
