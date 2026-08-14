const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
let failures = 0;
let checks = 0;

function check(name, condition) {
  checks += 1;
  if (condition) console.log(`PASS ${name}`);
  else {
    failures += 1;
    console.error(`FAIL ${name}`);
  }
}

const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(match => match[1]);
scripts.forEach((source, index) => {
  try {
    new vm.Script(source, { filename: `inline-${index + 1}.js` });
    check(`inline script ${index + 1} parses`, true);
  } catch (error) {
    console.error(error.message);
    check(`inline script ${index + 1} parses`, false);
  }
});

const finalRenderer = html.slice(html.indexOf('const mapFinalStyle'), html.indexOf('</script><script>', html.indexOf('const mapFinalStyle')));
check('final renderer has no scene-level animateTransform', !finalRenderer.includes('<animateTransform'));
check('render entry is unified', html.includes('renderMap=window.__liveMapRender;finalRenderMap=window.__liveMapRender'));
check('base navigation binds before project extension scripts', html.indexOf("document.querySelectorAll('.nav button').forEach") < html.indexOf('function applyProjectState('));
check('base script does not access late project state helper', !scripts[1].includes('initialApplyProjectState=applyProjectState'));
check('collapse API is present', html.includes('window.__liveMapCollapse='));
check('collapsed mode uses aggregate nodes', html.includes('final-community-node') && html.includes('final-aggregate-edge'));
check('suggested edges default to hidden', html.includes("let showSuggestedEdges=localStorage.getItem('livemap-show-suggested')==='1'"));
check('rel_type similar style exists', html.includes('data-rel-type="similar"'));
check('rel_type supersedes style exists', html.includes('data-rel-type="supersedes"'));
check('rel_type contradicts style exists', html.includes('data-rel-type="contradicts"'));
check('rel_type part-of style exists', html.includes('data-rel-type="part-of"'));
check('graph meta exposes visibleLinks', /meta:\s*\{[^}]*visibleLinks:\s*explicit\s*\+\s*semantic/.test(server));
check('graph meta exposes hiddenLinks', /meta:\s*\{[^}]*hiddenLinks:\s*suggested/.test(server));
// [C4] 调用点改为 buildGraphCached 包装（内部以同一 options 调 buildGraph），断言同步改指活代码路径
check('Task 9 /api/notes excludes suggested by default', /buildGraphCached\(notes,\s*\{\s*includeSuggested:\s*query\.includeSuggested\s*===\s*'1'\s*\}/.test(server));
check('no D3 dependency', !Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }).some(name => /^d3(?:-|$)/.test(name)));

async function checkApi() {
  const baseUrl = process.env.LIVEMAP_URL;
  if (!baseUrl) return;
  const started = performance.now();
  const headers = process.env.AI_VAULT_TOKEN ? { 'x-vault-token': process.env.AI_VAULT_TOKEN } : {};
  const response = await fetch(`${baseUrl.replace(/\/$/, '')}/api/notes?project=personal-vault`, { headers });
  const payload = await response.json();
  const elapsed = performance.now() - started;
  check('formal /api/notes responds successfully', response.ok && payload && payload.graph);
  check('formal /api/notes stays below 3000ms', elapsed < 3000);
  console.log(`INFO /api/notes ${elapsed.toFixed(1)}ms`);
}

checkApi().catch(error => {
  failures += 1;
  console.error(`FAIL formal /api/notes: ${error.message}`);
}).finally(() => {
  console.log(`SUMMARY passed=${checks - failures} failed=${failures}`);
  process.exitCode = failures ? 1 : 0;
});
