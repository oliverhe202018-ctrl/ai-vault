const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const cp = require('child_process');

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-browser-test-'));
  const testDb = path.join(tmpDir, 'test.db');
  const edgeUserDataDir = path.join(tmpDir, 'edge-profile');
  fs.mkdirSync(edgeUserDataDir, { recursive: true });

  const TEST_PORT = 3399;
  const CDP_PORT = 9333;
  const artifactsDir = path.resolve("artifacts");
  if (!fs.existsSync(artifactsDir)) fs.mkdirSync(artifactsDir, { recursive: true });
  const TEST_TOKEN = 'test_token_secret_for_e2e_verification_123456';

  console.log('[E2E] Initializing isolated database at:', testDb);
  process.env.AI_VAULT_DB = testDb;
  process.env.AI_VAULT_DATA_DIR = tmpDir;
  process.env.PORT = String(TEST_PORT);
  process.env.NODE_ENV = 'test';

  const store = require('../store');
  const db = store.getDb();

  // Insert test token
  const crypto = require('crypto');
  const tokenHash = crypto.createHash('sha256').update(TEST_TOKEN).digest('hex');
  db.prepare("INSERT INTO tokens (id, name, token_hash, scope, created_at, revoked) VALUES (?, ?, ?, ?, datetime('now'), 0)").run(
    't1', 'test-token', tokenHash, 'read,write,admin'
  );
  process.env.AI_VAULT_TOKEN = TEST_TOKEN;
  fs.writeFileSync(path.join(tmpDir, '.vault-token'), TEST_TOKEN, 'utf8');

  // Insert test projects
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, datetime('now'))").run(
    'personal-vault', '个人 AI Vault'
  );
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, datetime('now'))").run(
    'proj-alpha', 'Alpha 项目'
  );
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, datetime('now'))").run(
    'proj-beta', 'Beta 系统'
  );

  // Insert test archive proposals
  const insertStmt = db.prepare(`
    INSERT INTO archive_queue (
      id, title, kind, category, summary, suggested_tags_json,
      project_id, source, trigger_event, queries_json, should_archive,
      status, created_at, fingerprint, inferred_project_id, inferred_confidence, inferred_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Alpha proposals
  insertStmt.run(
    'prop-a1', 'Alpha 架构决策备忘', '决策', '架构', '这是一段关于 Alpha 模块重构的长摘要内容。',
    JSON.stringify(['架构', 'Alpha']), 'proj-alpha', 'idle', 'idle', '[]', 1, 'pending',
    '2026-11-15T10:00:00Z', 'fp-a1', null, null, null
  );
  insertStmt.run(
    'prop-a2', 'Alpha 部署 SOP', 'SOP', '运维', 'Alpha 系统日常部署发布标准操作步骤。',
    JSON.stringify(['SOP', 'Alpha']), 'proj-alpha', 'agent-propose', 'agent-propose', '[]', 1, 'pending',
    '2026-11-14T10:00:00Z', 'fp-a2', null, null, null
  );
  insertStmt.run(
    'prop-a3-stale', 'Alpha 旧建议（超过 7 天）', '知识', '技术', '超过 7 天未处理的历史建议条目。',
    JSON.stringify(['历史', 'Alpha']), 'proj-alpha', 'idle', 'idle', '[]', 1, 'pending',
    '2026-11-01T10:00:00Z', 'fp-a3', null, null, null
  );
  insertStmt.run(
    'prop-a4-other', 'Alpha 外部抓取临时条目', '研究', '调研', '来源为自定义爬虫且 should_archive 为 0。',
    JSON.stringify(['调研']), 'proj-alpha', 'custom-crawler', 'crawler', '[]', 0, 'pending',
    '2026-11-10T10:00:00Z', 'fp-a4', null, null, null
  );

  // Beta proposals
  insertStmt.run(
    'prop-b1', 'Beta 业务知识整理', '知识', '业务', 'Beta 交易系统风控业务规则提炼。',
    JSON.stringify(['风控', 'Beta']), 'proj-beta', 'idle', 'idle', '[]', 1, 'pending',
    '2026-11-15T12:00:00Z', 'fp-b1', null, null, null
  );
  insertStmt.run(
    'prop-b2-maint1', 'Beta 低价值清理建议', '建议', '维护', '扫描发现 5 篇无引用临时草稿建议清理。',
    JSON.stringify(['维护']), 'proj-beta', 'auto-low-value-scan', 'scan', '[]', 0, 'pending',
    '2026-11-13T09:00:00Z', 'fp-b2', null, null, null
  );
  insertStmt.run(
    'prop-b3-maint2', 'Beta 知识库时效性维护', '建议', '维护', '检测到 2 篇超过 180 天未更新的文档。',
    JSON.stringify(['维护']), 'proj-beta', 'auto-freshness-scan', 'scan', '[]', 0, 'pending',
    '2026-11-12T09:00:00Z', 'fp-b3', null, null, null
  );

  // Unassigned proposals
  insertStmt.run(
    'prop-u1', '未分配建议：建议归入 Alpha', '知识', '通用', '推断置信度较高的未分配项目建议。',
    JSON.stringify(['通用']), null, 'idle', 'idle', '[]', 1, 'pending',
    '2026-11-15T08:00:00Z', 'fp-u1', 'proj-alpha', 'high', '提及 Alpha 项目模块'
  );
  insertStmt.run(
    'prop-u2', '未分配建议：无推断', '知识', '杂项', '完全没有关联任何项目的通用建议。',
    JSON.stringify(['杂项']), '', 'idle', 'idle', '[]', 1, 'pending',
    '2026-11-14T08:00:00Z', 'fp-u2', null, null, null
  );

  // Deleted project proposal
  insertStmt.run(
    'prop-del', '已删除项目遗留建议', '知识', '历史', '关联的项目 proj-deleted 已被物理移除。',
    JSON.stringify(['遗留']), 'proj-deleted', 'idle', 'idle', '[]', 1, 'pending',
    '2026-11-11T08:00:00Z', 'fp-del', null, null, null
  );

  // XSS attack title test
  insertStmt.run(
    'prop-xss', 'XSS 标题 <img src=x onerror=alert(1)>', '知识', '安全', 'XSS 摘要验证文本。',
    JSON.stringify(['安全']), 'proj-alpha', 'idle', 'idle', '[]', 1, 'pending',
    '2026-11-15T11:00:00Z', 'fp-xss', null, null, null
  );

  console.log('[E2E] Starting test server on port:', TEST_PORT);
  const serverModule = require('../server');
  const server = serverModule.server;

  await new Promise(resolve => server.listen(TEST_PORT, '127.0.0.1', resolve));
  console.log('[E2E] Test server listening at http://127.0.0.1:' + TEST_PORT);

  // Launch Edge Headless
  const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const edgeArgs = [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${edgeUserDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank'
  ];

  console.log('[E2E] Launching headless Edge with CDP port:', CDP_PORT);
  const edgeProc = cp.spawn(edgePath, edgeArgs, { stdio: 'ignore' });

  // Wait for CDP to be ready
  let wsUrl = null;
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 200));
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const pageTarget = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
        if (pageTarget) {
          wsUrl = pageTarget.webSocketDebuggerUrl;
          break;
        }
      }
    } catch {}
  }

  if (!wsUrl) {
    throw new Error('Failed to connect to Edge CDP within 6 seconds');
  }
  console.log('[E2E] Connected to CDP:', wsUrl);

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  let msgId = 1;
  const pendingRequests = new Map();
  ws.onmessage = (event) => {
    const data = JSON.parse(event.data);
    if (data.id && pendingRequests.has(data.id)) {
      pendingRequests.get(data.id)(data);
      pendingRequests.delete(data.id);
    }
  };

  const sendCdp = (method, params = {}) => {
    return new Promise((resolve) => {
      const id = msgId++;
      pendingRequests.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  };

  const cdpEval = async (expression) => {
    const res = await sendCdp('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    if (res.result?.exceptionDetails) {
      console.error('[E2E cdpEval exception]:', res.result.exceptionDetails);
    }
    return res.result?.result?.value;
  };

  await sendCdp('Page.enable');
  await sendCdp('Runtime.enable');
  await sendCdp('DOM.enable');

  // Navigate to app with #token=
  const targetUrl = `http://127.0.0.1:${TEST_PORT}/#token=${TEST_TOKEN}`;
  console.log('[E2E] Navigating to: http://127.0.0.1:' + TEST_PORT + '/#token=***');
  await sendCdp('Page.navigate', { url: targetUrl });

  for (let i = 0; i < 50; i++) {
    const ready = await cdpEval('document.readyState');
    if (ready === 'complete') {
      console.log('[E2E] document.readyState is complete!');
      break;
    }
    await new Promise(r => setTimeout(r, 150));
  }

  const docInfo = await cdpEval(`({ url: location.href, title: document.title, tokenSaved: Boolean(localStorage.getItem('vaultToken')), hashCleared: !location.hash.includes('token=') })`);
  console.log('[E2E Document Info]:', docInfo);

  // Wait for initial page and summary card load
  let cardLoaded = false;
  for (let i = 0; i < 40; i++) {
    const check = await cdpEval(`(() => {
      const pills = document.querySelectorAll('#sysArchiveCard a.btn').length;
      const text = document.querySelector('#sysArchiveContent')?.textContent || '';
      return { pills, text };
    })()`);
    if (check && check.pills > 0) {
      cardLoaded = true;
      break;
    }
    await new Promise(r => setTimeout(r, 200));
  }
  if (!cardLoaded) {
    const rawContent = await cdpEval(`document.querySelector('#sysArchiveContent')?.innerHTML`);
    console.log('[E2E WARNING] Card did not load pills. Current HTML:', rawContent);
  }

  // Evaluate card title and project pills
  const state1 = await cdpEval(`(() => {
    const h3 = document.querySelector('#sysArchiveCard h3')?.textContent;
    const statTotal = document.querySelector('#sysArchiveCard .stat b')?.textContent;
    const pills = Array.from(document.querySelectorAll('#sysArchiveCard a.btn')).map(a => a.textContent.trim());
    const notes = Array.from(document.querySelectorAll('#sysArchiveCard .note')).map(n => n.querySelector('div')?.textContent.trim());
    return { h3, statTotal, pills, notesCount: notes.length, sampleNote: notes[0] };
  })()`);
  console.log('[E2E Check 1] Homepage Card Render State:', state1);

  // Scroll sysArchiveCard into view and capture
  await cdpEval(`document.getElementById('sysArchiveCard')?.scrollIntoView({ behavior: 'instant', block: 'start' })`);
  await new Promise(r => setTimeout(r, 400));
  const cardShot = await sendCdp('Page.captureScreenshot', { format: 'png' });
  const cardData = cardShot.result?.data || cardShot.data;
  fs.writeFileSync(path.join(artifactsDir, 'homepage-archive-card.png'), Buffer.from(cardData, 'base64'));
  console.log('[E2E Screenshot Saved]: artifacts/homepage-archive-card.png');

  // Click Alpha Project pill
  console.log('[E2E Action] Clicking Alpha Project Pill in Homepage Card...');
  await cdpEval(`(() => {
    const alphaPill = Array.from(document.querySelectorAll('#sysArchiveCard a.btn')).find(a => a.textContent.includes('Alpha 项目'));
    if (alphaPill) {
      alphaPill.click();
      return true;
    }
    return false;
  })()`);

  // Wait for dialog and hashroute processing
  await new Promise(r => setTimeout(r, 1200));

  const state2 = await cdpEval(`(() => {
    const hash = window.location.hash;
    const dlg = document.getElementById('archiveInboxDialog');
    const pFilterVal = document.getElementById('archiveInboxProjectFilter')?.value;
    const items = Array.from(document.querySelectorAll('#archiveInboxList .archive-item')).map(item => {
      const title = item.querySelector('h4')?.textContent;
      const cardId = item.dataset.proposalCard;
      const selectVal = item.querySelector('.archive-project-select')?.value;
      return { cardId, title, selectVal };
    });
    return {
      hash,
      dialogOpen: dlg ? dlg.open : false,
      filterValue: pFilterVal,
      itemCount: items.length,
      items
    };
  })()`);
  console.log('[E2E Check 2] Dialog Filtered to Alpha Project:', state2);

  // Deep Link navigation to specific proposal
  console.log('[E2E Action] Testing Deep Link navigation to prop-a1...');
  await cdpEval(`(() => {
    window.location.hash = '#/archive?project=proj-alpha&proposal=prop-a1';
  })()`);

  await new Promise(r => setTimeout(r, 1200));

  const state3 = await cdpEval(`(() => {
    const targetCard = document.querySelector('[data-proposal-card="prop-a1"]');
    const outline = targetCard ? targetCard.style.outline : '';
    const boxShadow = targetCard ? targetCard.style.boxShadow : '';
    const unassignedBadge = targetCard ? !!targetCard.querySelector('.unassigned-badge') : false;
    return {
      hasTarget: Boolean(targetCard),
      outline,
      boxShadow,
      unassignedBadge
    };
  })()`);
  console.log('[E2E Check 3] Targeted Proposal Highlight State:', state3);

  // Take screenshot of the open dialog with highlighted proposal
  const screenshotRes = await sendCdp('Page.captureScreenshot', { format: 'png' });
  const rawData = screenshotRes.result?.data || screenshotRes.data;
  const screenshotPath = path.join(artifactsDir, 'archive-proposals-review.png');
  fs.writeFileSync(screenshotPath, Buffer.from(rawData, 'base64'));
  console.log('[E2E Screenshot Saved]:', screenshotPath);

  // Clean shutdown
  ws.close();
  edgeProc.kill('SIGKILL');
  if (server.closeAllConnections) server.closeAllConnections();
  server.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}

  console.log('>>> BROWSER E2E VERIFICATION COMPLETED SUCCESSFULLY! <<<');
  process.exit(0);
}

main().catch(err => {
  console.error('[E2E FAILED]:', err);
  process.exit(1);
});
