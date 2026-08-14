// [C4] buildGraph 结果指纹缓存。
// 指纹 = sha1(notes 的 id+updatedAt 序列 + links 全量序列)，写入任一笔记/边都会改变指纹，
// 缓存随数据变化自然失效，无需在写路径挂显式失效钩子。
// stats() 暴露 hits/misses 供回归验证"缓存确实命中"而非每次重算。

const crypto = require('crypto');

const MAX_ENTRIES = 16;
const entries = new Map(); // key → { fingerprint, value }，Map 保序用于 LRU 逐出
const counters = { hits: 0, misses: 0 };

function fingerprintOf(notes, links) {
  const hash = crypto.createHash('sha1');
  hash.update(String(notes.length));
  for (const note of notes) hash.update(`${note.id}=${note.updatedAt || ''};`);
  hash.update('#links#');
  hash.update(String(links.length));
  for (const link of links) {
    hash.update(`${link.source_id}>${link.target_id}:${link.type}:${link.rel_type || ''}:${link.similarity || ''};`);
  }
  return hash.digest('hex');
}

function get(key, fingerprint) {
  const entry = entries.get(key);
  if (entry && entry.fingerprint === fingerprint) {
    counters.hits += 1;
    // 触摸：移到末尾，维持 LRU 顺序
    entries.delete(key);
    entries.set(key, entry);
    return entry.value;
  }
  counters.misses += 1;
  return undefined;
}

function set(key, fingerprint, value) {
  if (entries.has(key)) entries.delete(key);
  entries.set(key, { fingerprint, value });
  while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
}

function stats() {
  return { ...counters, size: entries.size };
}

module.exports = { fingerprintOf, get, set, stats };
