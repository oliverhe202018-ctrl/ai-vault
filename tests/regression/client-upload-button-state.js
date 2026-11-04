const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Exercise the actual client-local progress renderer embedded in index.html. A successful
// progress event must update the feedback and the action button as one UI state transition.
const source = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
const states = source.match(/^    const clientUploadButtonStates=.*;$/m);
const setter = source.match(/^    const setClientUploadState=.*;$/m);
const match = source.match(/^    const showClientUploadProgress=.*;$/m);
assert.ok(states && setter && match, 'client upload state enum and progress renderer must be present');
const archive = { disabled: true, textContent: '准备上传…' };
const progressTarget = { innerHTML: '' };
const context = {
  archive,
  $: id => id === 'clientUploadProgress' ? progressTarget : null,
  esc: value => String(value)
};
vm.createContext(context);
vm.runInContext(`${states[0]}\n${setter[0]}\n${match[0].replace('const showClientUploadProgress=', 'this.showClientUploadProgress=')}`, context);

context.showClientUploadProgress({ phase: 'processing', done: 20, total: 1000, failures: [] });
assert.match(progressTarget.innerHTML, /20\/1000/);
assert.deepEqual({ disabled: archive.disabled, text: archive.textContent }, { disabled: true, text: '后台归档中…' });

context.showClientUploadProgress({ phase: 'success', total: 37, accepted: 37, imported: 37, projectName: 'wangsheng-monorepo' });
assert.match(progressTarget.innerHTML, /已成功归档 37 条记忆/);
assert.deepEqual({ disabled: archive.disabled, text: archive.textContent }, { disabled: true, text: '完成' }, 'success feedback and button must transition together');

archive.disabled = true;
archive.textContent = '正在上传…';
context.showClientUploadProgress({ phase: 'error', message: '网络中断' });
assert.match(progressTarget.innerHTML, /网络中断/);
assert.deepEqual({ disabled: archive.disabled, text: archive.textContent }, { disabled: false, text: '重试' }, 'error feedback must restore a retryable button in the same transition');
console.log('PASS client upload feedback and button share success/error state transitions');

// Run the production preview renderer to verify grouping and directory deselection.
const render = source.match(/^    const renderClient=.*;$/m);
assert.ok(render);
const elements = {};
const checkboxes = ['(根目录)', 'docs', 'src'].map(dir => ({ dataset: { clientDir: dir }, checked: true }));
const preview = { innerHTML: '', querySelectorAll: () => checkboxes };
const selectionContext = {
  client: { folderName: 'preview', hostLabel: 'device', files: ['README.md', 'docs/a.md', 'docs/b.md', 'src/c.js'].map(relativePath => ({ relativePath, extension: '.md', bytes: 1 })), inspected: 4, entries: 6, ignoredDirectories: 0 },
  reset() {}, scanButton: {}, pathLabel: {}, list: {}, preview, archive: {},
  clientArchiveHistory: require('../../public/client-archive-history'),
  filter: require('../../public/archive-filter'), config: {},
  $: id => elements[id] || (elements[id] = {}), esc: value => String(value),
  setClientUploadState(phase) { this.phase = phase; }, openClient() {}, toast() {}
};
vm.createContext(selectionContext);
vm.runInContext(render[0].replace('const renderClient=', 'this.renderClient='), selectionContext);
selectionContext.renderClient();
assert.match(preview.innerHTML, /docs · 2 个候选文件/);
assert.match(preview.innerHTML, /src · 1 个候选文件/);
assert.match(preview.innerHTML, /将归档 4 篇来源笔记/);
checkboxes.find(c => c.dataset.clientDir === 'docs').checked = false;
checkboxes[1].onchange();
assert.deepEqual(Array.from(selectionContext.client.excludedDirs), ['docs']);
for (const checkbox of checkboxes) checkbox.checked = false;
checkboxes[0].onchange();
assert.equal(selectionContext.archive.disabled, true, 'all unchecked directories disable archive');
console.log('PASS production directory preview groups counts and excludes unchecked directories');
