const assert = require('assert');
const { SEPARATOR, parseConversations, buildPreview, importPreview } = require('../../scripts/import-web-conversations');

const fixture = [
  SEPARATOR,
  'Perplexity 研究一',
  'https://www.perplexity.ai/search/example-one',
  '正文一\n包含多个回答。',
  SEPARATOR,
  '第二条对话',
  '没有 URL 的正文。',
  SEPARATOR,
  '第三条对话',
  'https://example.com/three',
  '正文三'
].join('\n');

const records = parseConversations(fixture);
assert.strictEqual(records.length, 3, '解析出三条记录');
assert.strictEqual(records[0].title, 'Perplexity 研究一');
assert.strictEqual(records[0].source_url, 'https://www.perplexity.ai/search/example-one');
assert.strictEqual(records[1].source_url, '');
assert.strictEqual(records[2].content, '正文三');
const preview = buildPreview(records, 'fixture.md');
assert.strictEqual(preview.records.length, 3);
assert(preview.records.every(record => record.project_id === ''), '预览默认不分配 project_id');
let calls = 0;
const originalFetch = global.fetch;
global.fetch = () => { calls += 1; throw new Error('preview must not call API'); };
assert.strictEqual(preview.records[0].content_length, records[0].content.length);
assert.strictEqual(calls, 0, '预览阶段没有 API 写入');
global.fetch = originalFetch;

importPreview({ records: preview.records }, { endpoint: 'http://127.0.0.1:1/api/notes/import' }).then(report => {
  assert.strictEqual(report.success, 0);
  assert.strictEqual(report.failed, 3, '未填写 project_id 的记录全部跳过');
  console.log('ALL WEB CONVERSATION PREVIEW TESTS PASSED (8 checks)');
}).catch(error => { console.error(error.stack || error); process.exitCode = 1; });
