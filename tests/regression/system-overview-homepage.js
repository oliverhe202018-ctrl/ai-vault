const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const sysJs = fs.readFileSync(path.join(ROOT, 'public', 'system-overview.js'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

let checks = 0;
let failures = 0;

function check(name, condition) {
  checks += 1;
  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL ${name}`);
  }
}

console.log('============================================================');
console.log('System Overview Homepage Regression Test');
console.log('============================================================');

// 1. HTML structure and navigation checks
check('system homepage nav button exists', html.includes('data-view="system"'));
check('system homepage section exists with id="system"', html.includes('<section class="view active" id="system">') || html.includes('id="system"'));
check('default view initialized to system', html.includes("selectView('system')"));
check('system-overview.js script included', html.includes('src="/system-overview.js"') || html.includes('system-overview.js'));

// 2. Server API route checks
check('/api/system/stats route exists in server.js', server.includes("pathname === '/api/system/stats'"));
check('/api/system/stats does not return full note contents', !server.includes("note.content") || server.includes("data.notes.length"));
check('/api/system/stats computes totalNotes, totalProjects, totalTags, totalKinds', server.includes('totalNotes') && server.includes('totalProjects') && server.includes('totalTags') && server.includes('totalKinds'));

// 3. Frontend JS checks
check('system-overview.js fetches /api/system/stats', sysJs.includes('/api/system/stats'));
check('system-overview.js reuses /api/usage/summary', sysJs.includes('/api/usage/summary'));
check('system-overview.js reuses /api/usage/recent', sysJs.includes('/api/usage/recent'));
check('system-overview.js checks /api/model-config for health', sysJs.includes('/api/model-config'));
check('system-overview.js checks /api/index for health', sysJs.includes('/api/index'));
check('system-overview.js checks /api/archive/proposals for health', sysJs.includes('/api/archive/proposals'));
check('independent try/catch blocks exist for card degradation', (sysJs.match(/try\s*\{/g) || []).length >= 4);
check('map thumbnail preview renders only community nodes (no detail nodes)', sysJs.includes('renderSysMapThumbnail') && !sysJs.includes('detailNotes'));

// 4. View switching checks
check('selectView supports system view', html.includes("view==='system'"));
check('loadSelectedProject exposed on window', html.includes('window.loadSelectedProject=loadSelectedProject'));

console.log('============================================================');
console.log(`SUMMARY: passed=${checks - failures} failed=${failures}`);
console.log('============================================================');

process.exitCode = failures ? 1 : 0;
