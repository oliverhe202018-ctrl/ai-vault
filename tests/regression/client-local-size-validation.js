const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const archiveFilter = require('../../public/archive-filter.js');

// Exercise the production normaliser directly without starting SQLite-backed server.js.
// Regression: a legacy/browser payload may describe UTF-8 Chinese text with string.length
// instead of byte length. The content is valid, so one metadata mismatch must not abort
// the complete client-local archive request.
const source = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');
const match = source.match(/function normaliseClientLocalFiles\(rawFiles\) \{[\s\S]*?\n\}/);
assert.ok(match, 'production client-local normaliser must be available for this regression');
const context = {
  Buffer,
  archiveFilter,
  ARCHIVE_FILTER_CONFIG: archiveFilter.publicConfig(),
  ARCHIVE_MAX_SCANNED_FILES: 1200,
  isArchivableScannedFile: file => archiveFilter.isArchivableFile(file, archiveFilter.publicConfig())
};
vm.createContext(context);
vm.runInContext(`${match[0]}\nthis.normaliseClientLocalFiles = normaliseClientLocalFiles;`, context);

const chineseMarkdown = '# 语音自学报告\n\n这是包含中文内容的 Markdown 文档。\n';
const files = [
  // Simulates a stale client that submitted UTF-16 string.length, not UTF-8 byte length.
  { relativePath: 'docs/voice_vocu_self_learning_report.md', content: chineseMarkdown, bytes: chineseMarkdown.length, extension: '.md' },
  { relativePath: 'web/README.md', content: '# Still archived\n', bytes: Buffer.byteLength('# Still archived\n'), extension: '.md' }
];

assert.doesNotThrow(() => context.normaliseClientLocalFiles(files), 'a size metadata mismatch must not reject the full request');
const normalised = context.normaliseClientLocalFiles(files);
assert.deepEqual(normalised.map(file => file.relativePath), ['docs/voice_vocu_self_learning_report.md', 'web/README.md']);
assert.equal(normalised[0].bytes, Buffer.byteLength(chineseMarkdown, 'utf8'), 'production limits must use UTF-8 bytes, not string.length');
console.log('PASS client-local normaliser accepts Chinese content despite stale byte metadata and keeps later files');
