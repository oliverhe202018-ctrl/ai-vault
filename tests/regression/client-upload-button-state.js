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

context.showClientUploadProgress({ phase: 'success', total: 37, accepted: 37, imported: 37, projectName: 'wangsheng-monorepo' });
assert.match(progressTarget.innerHTML, /已成功归档 37 条记忆/);
assert.deepEqual({ disabled: archive.disabled, text: archive.textContent }, { disabled: true, text: '完成' }, 'success feedback and button must transition together');

archive.disabled = true;
archive.textContent = '正在上传…';
context.showClientUploadProgress({ phase: 'error', message: '网络中断' });
assert.match(progressTarget.innerHTML, /网络中断/);
assert.deepEqual({ disabled: archive.disabled, text: archive.textContent }, { disabled: false, text: '重试' }, 'error feedback must restore a retryable button in the same transition');
console.log('PASS client upload feedback and button share success/error state transitions');
