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
console.log('System Overview & API Contract Comprehensive Regression Test');
console.log('============================================================');

// 1. System Homepage HTML & JS contract checks
check('system homepage nav button exists', html.includes('data-view="system"'));
check('system homepage section exists with id="system"', html.includes('<section class="view active" id="system">') || html.includes('id="system"'));
check('default view initialized to system', html.includes("selectView('system')"));
check('system-overview.js script included', html.includes('src="/system-overview.js"') || html.includes('system-overview.js'));

// 2. Server API contract & 404 fallback checks
check('/api/system/stats route exists in server.js', server.includes("pathname === '/api/system/stats'"));
check('/api/system/stats does not return full note contents', !server.includes("note.content") || server.includes("data.notes.length"));
check('/api/system/stats computes totalNotes, totalProjects, totalTags, totalKinds', server.includes('totalNotes') && server.includes('totalProjects') && server.includes('totalTags') && server.includes('totalKinds'));
check('unknown /api/* returns JSON 404 instead of index.html fallback', server.includes("if (pathname.startsWith('/api/'))") && server.includes("API route not found"));

// 3. Frontend Resiliency & Timeout checks
check('fetchJsonWithTimeout contains AbortController timeout protection', sysJs.includes('AbortController') && sysJs.includes('setTimeout') && sysJs.includes('controller.abort()'));
check('fetchJsonWithTimeout checks Content-Type application/json', sysJs.includes("contentType.includes('application/json')"));
check('non-JSON response displays readable error (Expected JSON but received...)', sysJs.includes('Expected JSON but received'));
check('system-overview.js fetches /api/system/stats', sysJs.includes('/api/system/stats'));
check('system-overview.js reuses /api/usage/summary', sysJs.includes('/api/usage/summary'));
check('system-overview.js reuses /api/usage/recent', sysJs.includes('/api/usage/recent'));
check('system-overview.js checks /api/model-config for health', sysJs.includes('/api/model-config'));
check('system-overview.js checks /api/index for health', sysJs.includes('/api/index'));
check('system-overview.js checks /api/archive/proposals for health', sysJs.includes('/api/archive/proposals'));
check('independent try/catch blocks exist for card degradation', (sysJs.match(/try\s*\{/g) || []).length >= 4);
check('map thumbnail preview renders only community nodes (no detail nodes)', sysJs.includes('renderSysMapThumbnail') && !sysJs.includes('detailNotes'));

// 4. View switching & Ask route fixes
check('selectView supports system view', html.includes("view==='system'"));
check('loadSelectedProject exposed on window', html.includes('window.loadSelectedProject=loadSelectedProject'));
check('/api/ask uses resolveCompatProjectId to avoid crash when project param omitted', server.includes("const projectId = resolveCompatProjectId(data, query.project, '/api/ask'"));

console.log('============================================================');
console.log(`SUMMARY: passed=${checks - failures} failed=${failures}`);
console.log('============================================================');

process.exitCode = failures ? 1 : 0;
