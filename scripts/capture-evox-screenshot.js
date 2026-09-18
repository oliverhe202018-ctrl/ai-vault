process.env.PORT = '3100';
const path = require('path');
const fs = require('fs');
const { chromium } = require('C:/Users/a2515/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const serverModule = require('../server');
const store = require('../store');

async function main() {
  const srv = serverModule.server;
  if (!srv.listening) {
    await new Promise(r => srv.listen(3100, '127.0.0.1', r));
  }
  const port = srv.address().port;
  console.log('Server ready on port', port);

  const token = store.getTokenPlaintext();

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();

  await page.addInitScript((tk) => {
    localStorage.setItem('vaultToken', tk);
  }, token);

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);

  // Switch to Project Overview tab
  await page.click('button[data-view="overview"]');
  await page.waitForTimeout(800);

  console.log('Executing in-page retrieval via /api/retrieve...');
  await page.evaluate(async () => {
    const r = await apiJson('/api/retrieve?q=' + encodeURIComponent('系统架构概览与核心决策规范') + '&intent=broad&project=' + encodeURIComponent(state.project.id));
    if (r) {
      state.lastRetrieval = r;
      renderEvoxExperience(r);
    }
  });

  await page.waitForTimeout(1000);

  // Expand decision details
  const decisionDetails = await page.$('#evoxExperienceList .evox-decision-card details');
  if (decisionDetails) {
    await decisionDetails.evaluate(el => el.open = true);
  }

  // Expand first citation details
  const firstItemDetails = await page.$('#evoxExperienceList .archive-item details');
  if (firstItemDetails) {
    await firstItemDetails.evaluate(el => el.open = true);
  }

  await page.waitForTimeout(500);

  const panelPath = path.resolve(__dirname, '../docs/screenshots/evox-experience-panel.png');
  const fullPath = path.resolve(__dirname, '../docs/screenshots/evox-full-dashboard.png');

  await page.locator('.card:has(#evoxExperienceList)').screenshot({ path: panelPath });
  console.log('Saved panel screenshot to', panelPath);

  await page.screenshot({ path: fullPath, fullPage: false });
  console.log('Saved dashboard screenshot to', fullPath);

  await browser.close();
  srv.close();
  console.log('Capture completed successfully.');
  process.exit(0);
}

main().catch(err => {
  console.error('Failed capturing screenshot:', err);
  process.exit(1);
});
