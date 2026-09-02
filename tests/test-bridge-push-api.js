const assert = require('assert');
const store = require('../store');

console.log('Testing Bridge Push API & Auth logic...');

// 1. Test token creation & validation
const created = store.createToken('test-bridge-token', 'write');
console.log('Created test token:', created.name, 'id:', created.id);

// 2. Validate token verification
const verified = store.findTokenByValue(created.plaintext);
assert.ok(verified, 'findTokenByValue should return token record for valid plaintext token');
assert.strictEqual(verified.id, created.id);
assert.strictEqual(verified.scope, 'write');

const badVerified = store.findTokenByValue('invalid-token-string-12345');
assert.strictEqual(badVerified, null, 'findTokenByValue should return null for invalid token');

// 3. Test token revocation
store.revokeToken(created.id);
const revokedVerified = store.findTokenByValue(created.plaintext);
assert.strictEqual(revokedVerified, null, 'findTokenByValue should return null after token is revoked');

console.log('✅ Bridge Push Auth & Token verification tests PASSED!');
