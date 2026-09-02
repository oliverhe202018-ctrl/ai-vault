const assert = require('assert');
const { scanLocalSessions } = require('../bin/ai-vault-bridge');

console.log('Testing bridge-agent module...');
assert.strictEqual(typeof scanLocalSessions, 'function', 'scanLocalSessions should be exported');

const items = scanLocalSessions(['codex']);
console.log(`Scanned ${items.length} codex sessions locally.`);

console.log('✅ Bridge Agent unit tests passed!');
