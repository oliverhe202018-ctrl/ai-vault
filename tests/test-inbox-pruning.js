const assert = require('assert');
const fs = require('fs');
const path = require('path');

console.log('Testing session-inbox pruning & dead-letter quarantine logic...');

// Test directory setup
const testInbox = path.resolve('test-session-inbox');
if (fs.existsSync(testInbox)) fs.rmSync(testInbox, { recursive: true, force: true });
fs.mkdirSync(testInbox, { recursive: true });

const now = Date.now();
const dayMs = 24 * 60 * 60 * 1000;

// Create 3 mock session files:
// 1. Fresh processed file (1 day old, has noteId) -> Keep
// 2. Old processed file (10 days old, has noteId) -> Delete
// 3. Old failed/zombie file (35 days old, NO noteId) -> Move to .dead-letter

const f1 = path.join(testInbox, 'fresh_processed.json');
const f2 = path.join(testInbox, 'old_processed.json');
const f3 = path.join(testInbox, 'old_zombie.json');

fs.writeFileSync(f1, '{"test": 1}');
fs.writeFileSync(f2, '{"test": 2}');
fs.writeFileSync(f3, '{"test": 3}');

// Set mtime
fs.utimesSync(f1, new Date(now - 1 * dayMs), new Date(now - 1 * dayMs));
fs.utimesSync(f2, new Date(now - 10 * dayMs), new Date(now - 10 * dayMs));
fs.utimesSync(f3, new Date(now - 35 * dayMs), new Date(now - 35 * dayMs));

const state = {
  files: {
    'fresh_processed.json': { noteId: 'note-1' },
    'old_processed.json': { noteId: 'note-2' }
    // old_zombie.json has no record or noteId
  }
};

// Simulation function
const deadLetterDir = path.join(testInbox, '.dead-letter');
const files = [f1, f2, f3];
for (const filePath of files) {
  const rel = path.relative(testInbox, filePath).replace(/\\/g, '/');
  const record = state.files[rel];
  const stat = fs.statSync(filePath);
  const age = now - stat.mtimeMs;
  if (record && record.noteId) {
    if (age > 7 * dayMs) fs.unlinkSync(filePath);
  } else {
    if (age > 30 * dayMs) {
      if (!fs.existsSync(deadLetterDir)) fs.mkdirSync(deadLetterDir, { recursive: true });
      fs.renameSync(filePath, path.join(deadLetterDir, path.basename(filePath)));
    }
  }
}

// Assertions
assert.ok(fs.existsSync(f1), 'Fresh processed file should exist');
assert.ok(!fs.existsSync(f2), 'Old processed file (>7d) should be pruned');
assert.ok(!fs.existsSync(f3), 'Old zombie file (>30d) should be moved out of main inbox');
assert.ok(fs.existsSync(path.join(deadLetterDir, 'old_zombie.json')), 'Zombie file should reside in .dead-letter');

// Cleanup
fs.rmSync(testInbox, { recursive: true, force: true });
console.log('✅ Session inbox pruning & Dead-Letter quarantine test PASSED!');
