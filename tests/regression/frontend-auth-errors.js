const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.resolve(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
const start = html.indexOf('async function apiJson(');
const end = html.indexOf('\nload=async function()', start);

if (start < 0 || end < 0) throw new Error('apiJson wrapper was not found');

const context = {
  fetch: async () => ({
    ok: false,
    status: 401,
    async json() { return { error: 'Unauthorized' }; }
  })
};
vm.createContext(context);
vm.runInContext(`${html.slice(start, end)};this.apiJson=apiJson`, context);

(async () => {
  let caught;
  try {
    await context.apiJson('/api/projects');
  } catch (error) {
    caught = error;
  }
  if (!caught) throw new Error('401 response did not reject');
  if (caught.status !== 401) throw new Error(`expected status 401, got ${caught.status}`);
  if (!/API Token/.test(caught.message)) throw new Error(`missing token guidance: ${caught.message}`);
  if (!/catch\(error\).*API Token/s.test(html.slice(end, html.indexOf('\nfunction render()', end)))) {
    throw new Error('load() does not catch and render authentication failures');
  }
  if (!html.includes("askButton.textContent='查询中…'")) {
    throw new Error('Vault query does not expose loading feedback');
  }
  console.log('PASS frontend 401 responses are handled without unsafe payload access');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
