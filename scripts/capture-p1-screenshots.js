/**
 * scripts/capture-p1-screenshots.js
 * 
 * 自动化捕获 P1 验收所需的三张 UI 截图：
 * 1. p1-01-normal-detail.png: 笔记详情，展示状态条「当前有效版本 / 已取代历史笔记」与操作入口
 * 2. p1-02-supersede-confirm.png: 取代确认弹窗，展示旧笔记、新笔记选择、影响提示与确认动作
 * 3. p1-03-version-chain.png: 历史版本链弹窗，展示 A -> B -> C 完整演进链与状态标记
 * 
 * 严格运行在独立临时库上，严禁触碰生产库！
 */

const path = require('path');
const fs = require('fs');

const testDir = path.resolve(__dirname, '../artifacts/openknowledge-integration/p1-ui-demo');
fs.mkdirSync(testDir, { recursive: true });
const screenshotsDir = path.resolve(__dirname, '../artifacts/screenshots');
fs.mkdirSync(screenshotsDir, { recursive: true });

const testDbPath = path.join(testDir, 'vault.ui.db');
if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

process.env.AI_VAULT_DB = testDbPath;
process.env.PORT = '3293';
process.env.NODE_ENV = 'test';

const store = require('../store');
const db = store.getDb();
const now = new Date();
const nowIso = now.toISOString();

// 初始化演示数据
db.prepare(`
  INSERT OR IGNORE INTO projects (id, name, description, created_at)
  VALUES ('p1-demo', 'OpenKnowledge 升级验证项目', '用于验证 P1 取代动作与版本链 UI', ?)
`).run(nowIso);

const insertNote = db.prepare(`
  INSERT INTO notes (
    id, project_id, title, kind, category, content, tags_json, source,
    created_at, updated_at, valid_from, valid_until, supersedes_id,
    kind_tier, merged_to
  ) VALUES (
    @id, @project_id, @title, @kind, @category, @content, @tags_json, @source,
    @created_at, @updated_at, @valid_from, @valid_until, @supersedes_id,
    @kind_tier, @merged_to
  )
`);

insertNote.run({
  id: 'sop-deploy-v1',
  project_id: 'p1-demo',
  title: 'SOP：服务部署与交付流程 V1（物理机手动发布）',
  kind: 'SOP',
  category: '部署运维',
  content: '# 部署步骤 V1\n\n1. 登录跳板机手动拉包。\n2. 重启守护进程并验证。',
  tags_json: JSON.stringify(['SOP', '部署']),
  source: 'ai-vault',
  created_at: new Date(now.getTime() - 7200000).toISOString(),
  updated_at: new Date(now.getTime() - 7200000).toISOString(),
  valid_from: null,
  valid_until: null,
  supersedes_id: null,
  kind_tier: 'permanent',
  merged_to: null
});

insertNote.run({
  id: 'sop-deploy-v2',
  project_id: 'p1-demo',
  title: 'SOP：服务部署与交付流程 V2（Docker 容器化）',
  kind: 'SOP',
  category: '部署运维',
  content: '# 部署步骤 V2\n\n1. 自动化流水线构建 Docker 镜像。\n2. 蓝绿发布无缝热更新。',
  tags_json: JSON.stringify(['SOP', '部署', 'Docker']),
  source: 'ai-vault',
  created_at: new Date(now.getTime() - 3600000).toISOString(),
  updated_at: new Date(now.getTime() - 3600000).toISOString(),
  valid_from: null,
  valid_until: null,
  supersedes_id: null,
  kind_tier: 'permanent',
  merged_to: null
});

insertNote.run({
  id: 'sop-deploy-v3',
  project_id: 'p1-demo',
  title: 'SOP：服务部署与交付流程 V3（GitOps 云原生）',
  kind: 'SOP',
  category: '部署运维',
  content: '# 部署步骤 V3\n\n1. ArgoCD 监听仓库 GitOps 声明式配置。\n2. 金丝雀灰度发布与指标自动回滚。',
  tags_json: JSON.stringify(['SOP', '部署', 'GitOps']),
  source: 'ai-vault',
  created_at: nowIso,
  updated_at: nowIso,
  valid_from: null,
  valid_until: null,
  supersedes_id: null,
  kind_tier: 'permanent',
  merged_to: null
});

insertNote.run({
  id: 'arch-decision-mesh',
  project_id: 'p1-demo',
  title: '决策：微服务服务网格与统一网关治理选型',
  kind: '决策',
  category: '技术架构',
  content: '# 架构决策\n\n## 结论\n采用轻量治理内核，保留权威 SQLite 数据源。',
  tags_json: JSON.stringify(['架构', '治理']),
  source: 'ai-vault',
  created_at: nowIso,
  updated_at: nowIso,
  valid_from: null,
  valid_until: null,
  supersedes_id: null,
  kind_tier: 'permanent',
  merged_to: null
});

// 构建 A -> B -> C 取代关系
store.supersedeNote({
  oldId: 'sop-deploy-v1',
  newNoteId: 'sop-deploy-v2',
  reason: '架构由物理机部署升级至 Docker 容器化'
});
store.supersedeNote({
  oldId: 'sop-deploy-v2',
  newNoteId: 'sop-deploy-v3',
  reason: '容器化升级为云原生声明式 GitOps 规范'
});

const serverModule = require('../server');
const { chromium } = require('C:/Users/a2515/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');

async function capture() {
  const srv = serverModule.server;
  if (!srv.listening) {
    await new Promise(r => srv.listen(3293, '127.0.0.1', r));
  }
  console.log('[capture-p1] 测试服务器就绪，端口 3293');

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();

  const token = store.getTokenPlaintext();
  await page.addInitScript((tk) => {
    localStorage.setItem('vaultToken', tk);
  }, token);

  await page.goto('http://127.0.0.1:3293/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);

  // 切换到项目概览
  await page.click('button[data-view="overview"]');
  await page.waitForTimeout(600);

  // 1. 截图一：正常笔记详情，展示状态条与取代入口
  console.log('[capture-p1] 点击打开 sop-deploy-v3 笔记详情');
  await page.click('button[data-note="sop-deploy-v3"]');
  await page.waitForTimeout(700);

  const shot1Path = path.join(screenshotsDir, 'p1-01-normal-detail.png');
  await page.screenshot({ path: shot1Path, fullPage: false });
  console.log('[capture-p1] 截图 1 已保存:', shot1Path);

  // 2. 截图二：取代确认弹窗
  console.log('[capture-p1] 点击「标记为已取代」按钮');
  await page.click('#btnMarkSuperseded');
  await page.waitForTimeout(700);

  // 填充目标选择
  await page.evaluate(() => {
    const sel = document.getElementById('supersedeTargetSelect');
    if (sel && sel.options.length > 1) {
      sel.selectedIndex = 1;
      sel.dispatchEvent(new Event('change'));
    }
    const reasonInput = document.getElementById('supersedeReasonInput');
    if (reasonInput) reasonInput.value = '验证规范平滑过渡至下一版本';
  });
  await page.waitForTimeout(300);

  const shot2Path = path.join(screenshotsDir, 'p1-02-supersede-confirm.png');
  await page.screenshot({ path: shot2Path, fullPage: false });
  console.log('[capture-p1] 截图 2 已保存:', shot2Path);

  // 3. 截图三：历史版本链弹窗 (A -> B -> C)
  console.log('[capture-p1] 关闭取代弹窗，打开历史版本演进链弹窗');
  await page.click('#btnCancelSupersede');
  await page.waitForTimeout(400);

  await page.click('#btnViewChain');
  await page.waitForTimeout(800);

  const shot3Path = path.join(screenshotsDir, 'p1-03-version-chain.png');
  await page.screenshot({ path: shot3Path, fullPage: false });
  console.log('[capture-p1] 截图 3 已保存:', shot3Path);

  await browser.close();
  srv.close();
  console.log('[capture-p1] 所有截图捕获完毕，浏览器与服务已正常关闭。');
  process.exit(0);
}

capture().catch(err => {
  console.error('[capture-p1:error]', err);
  process.exit(1);
});
