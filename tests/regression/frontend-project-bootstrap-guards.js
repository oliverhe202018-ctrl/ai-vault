/**
 * The project bootstrap must convert malformed note payloads into a controlled
 * project-data error, rather than leaking "Cannot read properties ... projects"
 * and falsely marking a reachable service as disconnected.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
const guardMatch = html.match(/function requireProjectPayload\(data\)\{[\s\S]*?\}\r?\n/);
assert(guardMatch, 'bootstrap must define a project-payload guard');
const requireProjectPayload = new Function(guardMatch[0] + '; return requireProjectPayload;')();

assert.throws(
  () => requireProjectPayload(null),
  /项目数据响应无效/,
  'malformed notes payload must be reported as controlled project data failure'
);
assert.match(html, /applyProjectState=function\(data,projectId\)\{return applyProjectStateUnchecked\(requireProjectPayload\(data\),projectId\)\}/, 'state application must invoke the payload guard');
assert.match(html, /项目数据加载失败：/, 'malformed payload must not be labelled as service disconnected');

console.log('✅ frontend project bootstrap guard regression passed');
