// [任务 C] Live Map 验收 fixture：独立临时 DB + 4 种 rel_type 边 + 有效时间窗笔记，端口 3499
// 用法：node test-livemap-fixture.js（保持运行；打印 FIXTURE_READY 与 token）
const fs = require('fs');
const path = require('path');
const os = require('os');

const TMP_DB = path.join(os.tmpdir(), `vault-test-livemap-${Date.now()}.db`);
process.env.AI_VAULT_DB = TMP_DB;
process.env.PORT = '3499';
process.env.ARCHIVE_TRIGGER_ENABLED = 'false'; // 验收期间不产生干扰数据

const store = require('../../store');
const now = Date.now();
const iso = t => new Date(t).toISOString();
const mk = (id, title, extra = {}) => ({ id, title, kind: '知识', category: 'fixture', projectId: 'personal-vault', tags: ['fixture'], content: extra.content || `# ${title}`, createdAt: iso(now - 86400000), updatedAt: iso(extra.updatedAt || now - 3600000), validFrom: extra.validFrom || null, validUntil: extra.validUntil || null });

const notes = [
  mk('lm-a', 'FixtureAlpha', { content: '显式链接到 [[FixtureBeta]]', updatedAt: now - 8 * 86400000 }),
  mk('lm-b', 'FixtureBeta', { updatedAt: now - 7 * 86400000 }),
  mk('lm-c', 'FixtureCharlie', { content: '# FixtureCharlie\n链接到 [[FixtureDelta]]', updatedAt: now - 6 * 86400000 }),
  mk('lm-d', 'FixtureDelta', { updatedAt: now - 5 * 86400000 }),
  mk('lm-e', 'FixtureEcho', { content: '# FixtureEcho\n链接到 [[FixtureFoxtrot]]', updatedAt: now - 4 * 86400000 }),
  mk('lm-f', 'FixtureFoxtrot', { updatedAt: now - 3 * 86400000 }),
  mk('lm-g', 'FixtureGolf', { content: '# FixtureGolf\n链接到 [[FixtureHotel]]', updatedAt: now - 2 * 86400000 }),
  mk('lm-h', 'FixtureHotel', { updatedAt: now - 1 * 86400000 }),
  mk('lm-expired', 'FixtureExpired', { validUntil: iso(now - 1000), updatedAt: now - 12 * 3600000 }),   // 已过期：时间轴应隐藏
  mk('lm-future', 'FixtureFuture', { validFrom: iso(now + 86400000), updatedAt: now - 6 * 3600000 })   // 未生效：时间轴应隐藏
];
store.saveData({ projects: [{ id: 'personal-vault', name: 'LiveMap Fixture' }], categories: ['fixture'], notes });
const token = store.createToken('livemap-fixture', 'admin').plaintext;

require('../../server');
// 启动后 server 会多次触发向量/autoLinks 重建（clearLinks('semantic') 会覆盖 semantic 边）。
// fixture 四种 rel_type 边统一用 type='explicit' 写入：explicit 边不会被 semantic 清理覆盖，
// 前端 CSS 以 data-rel-type 着色，与 type 无关，验收目标不受影响。
setTimeout(() => {
  store.saveLink('lm-a', 'lm-b', 'explicit', 15, null, 'supersedes');
  store.saveLink('lm-c', 'lm-d', 'explicit', 8, 0.99, 'contradicts');
  store.saveLink('lm-e', 'lm-f', 'explicit', 8, 0.99, 'part-of');
  store.saveLink('lm-g', 'lm-h', 'explicit', 8, 0.99, 'similar');
  console.log('FIXTURE_LINKS_READY');
}, 4000);
setTimeout(() => {
  console.log('FIXTURE_READY');
  console.log('FIXTURE_TOKEN=' + token);
  console.log('FIXTURE_URL=http://127.0.0.1:3499');
}, 4000);
process.on('exit', () => { for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) { try { fs.unlinkSync(f); } catch { /* ignore */ } } });
