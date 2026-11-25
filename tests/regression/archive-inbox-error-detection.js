const assert = require('assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');

assert.doesNotMatch(
  html,
  /id="archiveInboxDialog"/,
  'retired archiveInboxDialog must be removed from public/index.html'
);
assert.match(
  html,
  /\/api\/sync\/bridge\/status/,
  'frontend must read /api/sync/bridge/status for 4-tool auto-bridge status'
);

console.log('✅ archive inbox retirement regression passed');
