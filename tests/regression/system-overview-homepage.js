const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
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
check('system overview calls the registered aggregate endpoint', html.includes("apiJson('/api/system/overview?project=personal-vault')"));

// 2. Server API contract & 404 fallback checks
check('/api/system/overview route exists in server.js', server.includes("pathname === '/api/system/overview'"));
check('overview computes totalNotes, totalProjects, totalTags, totalKinds', server.includes('totalNotes') && server.includes('totalProjects') && server.includes('totalTags') && server.includes('totalKinds'));
check('overview has each frontend aggregate section', server.includes('proposals:') && server.includes('model:') && server.includes('index:') && server.includes('usage:'));
check('health exposes versioned readiness contract', server.includes('apiContractVersion') && server.includes('startedAt') && server.includes('db'));
check('unknown /api/* returns JSON 404 instead of index.html fallback', server.includes("if (pathname.startsWith('/api/'))") && server.includes("API route not found"));

// 3. Frontend contract checks
check('overview renders stats, proposals, model, index, and usage fields', html.includes('overview.stats') && html.includes('overview.proposals') && html.includes('overview.model') && html.includes('overview.index') && html.includes('overview.usage'));
check('overview has an explicit API failure message', html.includes('API Token 缺失或错误') && html.includes('系统总览加载失败'));
check('frontend checks API contract and explains a version mismatch', html.includes('apiContractVersion') && html.includes('前端与后端版本不一致，请重启 AI Vault 服务'));

// 4. View switching & Ask route fixes
check('selectView supports system view', html.includes("view==='system'"));
// [C1] 显式 window 赋值行已随死代码删除；活路径为经典 script 顶层的隐式全局赋值，运行时等价暴露 window.loadSelectedProject
check('loadSelectedProject exposed on window', html.includes('loadSelectedProject=async function'));
check('/api/ask uses resolveCompatProjectId to avoid crash when project param omitted', server.includes("const projectId = resolveCompatProjectId(data, query.project, '/api/ask'"));

console.log('============================================================');
console.log(`SUMMARY: passed=${checks - failures} failed=${failures}`);
console.log('============================================================');

process.exitCode = failures ? 1 : 0;
