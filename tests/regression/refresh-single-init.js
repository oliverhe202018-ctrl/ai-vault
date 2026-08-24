const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
const server = fs.readFileSync(path.join(__dirname, '..', '..', 'server.js'), 'utf8');
const store = fs.readFileSync(path.join(__dirname, '..', '..', 'store.js'), 'utf8');
const checks = [
  ['base application load waits for full script installation', /DOMContentLoaded',\(\)=>load\(\),\{once:true\}/.test(html)],
  ['duplicate selected-project startup load removed', !html.includes('loadSelectedProject(state.projectId);')],
  ['project switching remains available', html.includes("$('projectPicker').onchange=event=>loadSelectedProject(event.target.value)")],
  ['initial refresh uses metadata-only notes', /api\/notes\?summary=1&project=/.test(html)],
  ['initial refresh populates the project picker', /api\/notes\?summary=1&project=[\s\S]*applyProjectState\(state\.data,state\.project\.id\)/.test(html)],
  ['omitted note content is fetched before editing', /contentOmitted[\s\S]*api\/notes\/'\+encodeURIComponent\(note\.id\)/.test(html)],
  ['server supports metadata-only note responses', /pathname === '\/api\/notes'[\s\S]*query\.summary === '1'[\s\S]*getNotesSummary/.test(server) && /function getNotesSummary\([\s\S]*contentOmitted/.test(store)],
  ['graph responses are cached by note revision', /function buildGraphCached\([\s\S]*graphCache\.fingerprintOf[\s\S]*graphCache\.set/.test(server)],
  ['hidden Live Map rendering is deferred', /renderBeforeLazyMap[\s\S]*data-view="brain"[\s\S]*requestAnimationFrame/.test(html)],
  ['large vector stores defer eager startup loading', /setTimeout\(\(\) => \{ initializeVectorStore\(\)/.test(server)],
  ['parallel refresh APIs share one short-lived DB snapshot', /requestBurstDataCache[\s\S]*Date\.now\(\) - requestBurstDataCacheAt < 500/.test(server)],
  ['startup inbox avoids quadratic suggested-edge generation', /archiveSuggestions\(notes, buildGraphCached\(notes, \{ includeSuggested: false \}, `inbox:/.test(server)]
];

let failures = 0;
for (const [name, pass] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'}: ${name}`);
  if (!pass) failures++;
}
if (failures) process.exit(1);
