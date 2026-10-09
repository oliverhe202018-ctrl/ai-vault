// [suggest-tags] 「编辑记忆」AI 生成标签回归测试
// 验证：1) 后端静态契约（路由/公共清洗函数/截断/maxTokens）2) 前端静态契约（按钮/禁用态/合并去重/降级提示）
//      3) 合并去重上限 12 语义 4) 动态端到端（临时 DB + stub 上游：无连接400/空内容400/格式正确/上游异常降级）
// 安全：密钥走内存 mock（在 server 绑定前覆盖 store.loadSecrets/saveSecrets），绝不读写真实 vault_secrets.json
// 运行方式：node tests/regression/test-suggest-tags.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const html = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
const serverJs = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');

let passed = 0, failed = 0;
function check(name, condition, detail = '') {
  if (condition) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

console.log('='.repeat(60));
console.log('suggest-tags（编辑记忆 AI 生成标签）回归测试');
console.log('='.repeat(60));

// === 1. 后端静态契约 ===
console.log('\n--- 1. 后端静态契约 ---');
check('存在 POST /api/model/suggest-tags 路由', serverJs.includes("pathname === '/api/model/suggest-tags' && method === 'POST'"));
check('存在公共清洗函数 parseModelJson', serverJs.includes('function parseModelJson'));
const parseCalls = (serverJs.match(/parseModelJson\(result\.content\)/g) || []).length;
check('parseModelJson 被 analyze-import 与 suggest-tags 复用（>=2 处）', parseCalls >= 2, `实际 ${parseCalls} 处`);
const analyzeBlock = serverJs.slice(serverJs.indexOf("pathname === '/api/model/analyze-import'"), serverJs.indexOf("pathname === '/api/model/suggest-tags'"));
check('analyze-import 块已改用公共清洗（无内联 cleaned）', analyzeBlock.includes('parseModelJson(result.content)') && !analyzeBlock.includes('const cleaned'));
check('空标题+空内容 400 文案', serverJs.includes('标题和内容不能同时为空'));
check('content 截断 4000 字符', serverJs.includes(".trim().slice(0, 4000)"));
check('maxTokens 降至 300', serverJs.includes('maxTokens: 300'));

// === 2. 前端静态契约 ===
console.log('\n--- 2. 前端静态契约 ---');
check('注入 AI 生成标签按钮（默认 disabled）', html.includes('id="suggestTagsBtn" disabled'));
check('包含 hint 元素 suggestTagsHint', html.includes('suggestTagsHint'));
check('编辑器作用域独立检查函数 checkEditorModelConnection', html.includes('async function checkEditorModelConnection'));
check('打开弹窗触发检查（包装 window.openEditor）', html.includes('window.openEditor=function(note){origOpenEditor(note);checkEditorModelConnection()}'));
check('未配置模型时提示文案', html.includes('请先在模型设置中配置AI连接'));
check('标题/内容为空时禁用提示文案', html.includes('请先填写标题或内容'));
check('调用 /api/model/suggest-tags', html.includes("'/api/model/suggest-tags'"));
check('失败降级 toast 文案', html.includes('AI 生成标签失败'));
const blockStart = html.indexOf('// [suggest-tags]');
const block = blockStart >= 0 ? html.slice(blockStart) : '';
check('suggest-tags 块存在', block.length > 200);
check('合并去重照搬 [...new Set( 模式', block.includes('[...new Set('));
check('合并上限 slice(0,12)', block.includes('slice(0,12)'));
check('不调用导入弹窗闭包内 checkModelConnection', !block.includes('checkModelConnection()'));

// === 3. 标签合并去重上限 12（与 index.html:321 导入弹窗相同的表达式语义）===
console.log('\n--- 3. 标签合并去重上限 12 ---');
function mergeTags(existingValue, newTags) { const existing = existingValue.trim(); return [...new Set([...(existing ? existing.split(',').map(t => t.trim()).filter(Boolean) : []), ...newTags])].slice(0, 12); }
const m1 = mergeTags('SQLite, 向量', ['向量', 'Phase3']);
check('已有2+新增2（重复1）→ 3 个且保序', m1.length === 3 && m1.join(',') === 'SQLite,向量,Phase3', m1.join(','));
const m2 = mergeTags('', Array.from({ length: 15 }, (_, i) => `标签${i + 1}`));
check('超过 12 个截断为 12', m2.length === 12, `实际 ${m2.length}`);
const m3 = mergeTags('A, , B', ['C']);
check('已有侧 trim+空项过滤', m3.join(',') === 'A,B,C', m3.join(','));

// === 4. 动态端到端（临时 DB + stub 上游，密钥内存 mock）===
console.log('\n--- 4. 动态端到端 ---');
const TMP_DB = path.join(os.tmpdir(), `vault-suggest-tags-${Date.now()}.db`);
process.env.AI_VAULT_DB = TMP_DB;
process.env.AI_VAULT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-suggest-tags-data-'));
process.env.AI_VAULT_CACHE_DIR = path.join(process.env.AI_VAULT_DATA_DIR, 'cache');
process.env.AI_VAULT_INSTANCE_ID_FILE = path.join(process.env.AI_VAULT_DATA_DIR, 'instance');
process.env.PORT = '3387';
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
// 关键隔离：在 require server（绑定 loadSecrets）之前覆盖密钥读写，绝不触碰真实 vault_secrets.json
store.loadSecrets = () => ({ apiKeys: { 'stub-conn': 'test-key' } });
store.saveSecrets = () => {}; // pool.save persists into this in-memory fixture only.
const adminToken = store.createToken('suggest-tags-test', 'admin').plaintext;

let stubMode = 'ok';
const stub = http.createServer((req, res) => {
  if (stubMode === 'http500') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'upstream boom' } })); }
  const content = stubMode === 'badjson' ? '这不是JSON' : '["向量检索","SQLite","Phase3","SQLite",""]';
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content } }] }));
});

async function postSuggest(body) {
  const r = await fetch('http://127.0.0.1:3387/api/model/suggest-tags', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-vault-token': adminToken }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

(async () => {
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
  const stubPort = stub.address().port;
  const app = require('../../server');
  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    try { const r = await fetch('http://127.0.0.1:3387/api/model-config', { headers: { 'x-vault-token': adminToken } }); ready = r.ok; } catch { await new Promise(r => setTimeout(r, 250)); }
  }
  check('server 就绪', ready);
  // 4.0 未配置连接时 activeConnectionId 为空（前端按钮禁用所依据的契约）
  const cfg = await (await fetch('http://127.0.0.1:3387/api/model-config', { headers: { 'x-vault-token': adminToken } })).json();
  check('未配置连接时 activeConnectionId 为空（按钮禁用依据）', !cfg.activeConnectionId, `实际: ${cfg.activeConnectionId}`);
  // 4.1 无模型连接 → 400
  const noConn = await postSuggest({ title: 't', content: 'c' });
  check('无模型连接返回 400', noConn.status === 400, `实际 ${noConn.status} ${JSON.stringify(noConn.body)}`);
  check('报错提示未配置连接', (noConn.body.error || '').includes('未配置启用中的大模型连接'), noConn.body.error);
  // 4.2 空标题+空内容 → 400（先于模型调用，无需连接）
  const empty = await postSuggest({ title: '', content: '' });
  check('空标题+空内容返回 400', empty.status === 400 && (empty.body.error || '').includes('标题和内容不能同时为空'), `实际 ${empty.status} ${empty.body.error}`);
  // 4.3 配置连接（直写临时 DB 的 model_settings，绕过密钥文件），stub 返回含重复标签 → 验证格式与服务端去重
  const data = store.loadData();
  data.modelSettings = { activeConnectionId: 'stub-conn', connections: [{ id: 'stub-conn', name: 'Stub', baseUrl: `http://127.0.0.1:${stubPort}/v1`, model: 'stub-model', enabled: true, updatedAt: new Date().toISOString() }] };
  // The pool was initialized by the earlier config read; update its authoritative rows.
  await require('../../model-pool').save(data.modelSettings);
  stubMode = 'ok';
  const ok = await postSuggest({ title: 'SQLite 向量检索方案', content: 'AI Vault 使用 sqlite-vec 做向量检索，Phase3 引入 chunk overlap。' });
  check('返回 200 且 success=true', ok.status === 200 && ok.body.success === true, `实际 ${ok.status} ${JSON.stringify(ok.body)}`);
  check('tags 为数组且服务端去重+过滤空（5→3）', Array.isArray(ok.body.tags) && ok.body.tags.length === 3 && ok.body.tags.includes('SQLite'), JSON.stringify(ok.body.tags));
  // 4.4 上游 500 → 400 降级
  stubMode = 'http500';
  const up500 = await postSuggest({ title: 't', content: 'c' });
  check('上游 500 返回 400（错误透传/兜底）', up500.status === 400 && /boom|模型请求失败/.test(up500.body.error || ''), `实际 ${up500.status} ${up500.body.error}`);
  // 4.5 上游返回非 JSON → 400 降级
  store.getDb().prepare('UPDATE chat_model_pool SET cooldown_until=NULL,last_error=NULL,last_error_at=NULL WHERE id=?').run('stub-conn');
  stubMode = 'badjson';
  const bad = await postSuggest({ title: 't', content: 'c' });
  check('非 JSON 返回 400（有效 JSON 校验）', bad.status === 400 && (bad.body.error || '').includes('模型返回的不是有效 JSON'), `实际 ${bad.status} ${bad.body.error}`);

  app.server.closeAllConnections();
  await new Promise(resolve => app.server.close(resolve));
  stub.closeAllConnections();
  await new Promise(resolve => stub.close(resolve));
  store.getDb().close();
  try { fs.unlinkSync(TMP_DB); } catch {}
  console.log('\n' + '='.repeat(60));
  console.log(`suggest-tags: ${passed} passed, ${failed} failed`);
  console.log('='.repeat(60));
  process.exit(failed > 0 ? 1 : 0);
})().catch(error => { console.error('测试执行异常:', error); try { stub.close(); } catch {} process.exit(1); });
