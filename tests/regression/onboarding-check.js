const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-onboarding-'));
const dbFile = path.join(root, 'fixture.db');
process.env.AI_VAULT_DB = dbFile;

const store = require('../../store');
const onboarding = require('../../onboarding');
let failures = 0;
let checks = 0;

function check(label, condition) {
  checks += 1;
  if (condition) console.log(`PASS ${label}`);
  else {
    failures += 1;
    console.error(`FAIL ${label}`);
  }
}

function run() {
  const projectsRoot = path.join(root, 'projects');
  fs.mkdirSync(path.join(projectsRoot, 'complete-project', '.trae', 'rules'), { recursive: true });
  fs.writeFileSync(
    path.join(projectsRoot, 'complete-project', '.trae', 'rules', 'project_rules.md'),
    `# Rules\n\n${onboarding.RULE_HEADING}\n\n- retrieve_evidence before work.\n`,
    'utf8'
  );
  const projects = [
    { id: 'new-project', name: 'new-project', description: '', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'complete-project', name: 'complete-project', description: '', createdAt: '2026-01-01T00:00:01.000Z' }
  ];
  store.saveData({
    projects,
    notes: [{
      id: 'complete-core',
      projectId: 'complete-project',
      title: '[项目背景-核心] complete-project 项目架构与决策全景',
      kind: '项目背景',
      category: '项目 Onboarding',
      content: '# complete-project\n\n## 当前状态\nfixture',
      tags: ['Onboarding', '核心'],
      pin: true,
      createdAt: '2026-01-01T00:00:02.000Z',
      updatedAt: '2026-01-01T00:00:02.000Z'
    }],
    categories: ['项目 Onboarding']
  });

  const data = store.loadData();
  const missing = onboarding.runProjectOnboardingCheck({
    project: projects[0],
    notes: data.notes,
    projectsRoot,
    vaultRoot: root,
    now: new Date('2026-01-02T00:00:00.000Z'),
    createProposalIfAbsent: proposal => store.createArchiveProposalIfAbsent(proposal)
  });
  const missingProposals = store.loadArchiveProposals('new-project');
  check('missing project reports both onboarding items', missing.status.missingItems.length === 2);
  check('missing project creates a pending proposal', missing.created && missingProposals.length === 1 && missingProposals[0].status === 'pending');
  check('proposal contains rule draft and background outline', missingProposals[0].summary.includes(onboarding.RULE_HEADING) && missingProposals[0].summary.includes('需要先扫描项目目录生成背景'));
  check('missing check does not write a rules file', !fs.existsSync(path.join(projectsRoot, 'new-project', '.trae', 'rules', 'project_rules.md')));
  check('repeated missing check is fingerprint-deduplicated', onboarding.runProjectOnboardingCheck({
    project: projects[0], notes: data.notes, projectsRoot, vaultRoot: root,
    createProposalIfAbsent: proposal => store.createArchiveProposalIfAbsent(proposal)
  }).duplicate && store.loadArchiveProposals('new-project').length === 1);

  const complete = onboarding.runProjectOnboardingCheck({
    project: projects[1],
    notes: data.notes,
    projectsRoot,
    vaultRoot: root,
    createProposalIfAbsent: () => { throw new Error('complete project must not write a proposal'); }
  });
  check('complete project has both onboarding items', complete.status.complete && complete.status.rules.complete && complete.status.coreBackground.complete);
  check('complete project creates no proposal', complete.proposal === null && store.loadArchiveProposals('complete-project').length === 0);
  check('pin field survives SQLite round trip', store.loadData().notes.find(note => note.id === 'complete-core')?.pin === true);
}

try { run(); } catch (error) { failures += 1; console.error(error.stack || error); }
finally {
  for (const file of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) { try { fs.rmSync(file, { force: true }); } catch {} }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log(`\n${failures ? `${failures} TEST(S) FAILED` : `ALL ONBOARDING CHECK TESTS PASSED (${checks} checks)`}`);
process.exitCode = failures ? 1 : 0;
