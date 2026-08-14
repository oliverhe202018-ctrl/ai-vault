/**
 * A valid proposal may document an API error such as "Proposal not found".
 * Rendering that text must never be mistaken for a failed queue response.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');

assert.doesNotMatch(
  html,
  /\/<!doctype\|<html\|not found\/i\.test\(list\.textContent\|\|''\)/,
  'queue availability must not be inferred from rendered proposal text'
);
assert.match(
  html,
  /function archiveInboxErrorMessage\(error\)/,
  'queue transport errors must be classified from the request error itself'
);

console.log('✅ archive inbox error detection regression passed');
