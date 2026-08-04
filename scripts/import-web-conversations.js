#!/usr/bin/env node
// 方案 B：解析用户手工粘贴的网页 AI 对话，先生成预览，再按已填写 project_id 逐条导入。
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const SEPARATOR = '---CONVERSATION---';

function parseConversations(markdown) {
  return String(markdown || '').split(SEPARATOR).map((block, index) => {
    const lines = block.replace(/^\s+|\s+$/g, '').split(/\r?\n/);
    while (lines.length && !lines[0].trim()) lines.shift();
    if (!lines.length || !lines.join('').trim()) return null;
    const title = String(lines.shift() || '').trim();
    let sourceUrl = '';
    if (lines[0] && /^https?:\/\//i.test(lines[0].trim())) sourceUrl = lines.shift().trim();
    const content = lines.join('\n').trim();
    if (!title && !content) return null;
    return { index, title: title || `未命名对话 ${index + 1}`, source_url: sourceUrl, content };
  }).filter(Boolean).map((item, index) => ({ ...item, index: index + 1 }));
}

function buildPreview(records, sourceFile) {
  return {
    version: 1,
    separator: SEPARATOR,
    generated_at: new Date().toISOString(),
    source_file: sourceFile ? path.resolve(sourceFile) : '',
    records: records.map((record, index) => ({
      index: index + 1,
      title: record.title,
      source_url: record.source_url || '',
      content_length: record.content.length,
      project_id: '',
      content: record.content
    }))
  };
}

function requestJson(endpoint, payload, token) {
  const target = new URL(endpoint);
  const transport = target.protocol === 'https:' ? https : http;
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = transport.request(target, { method: 'POST', headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      ...(token ? { 'x-vault-token': token } : {})
    }}, response => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { raw += chunk; });
      response.on('end', () => {
        let parsed = {};
        try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = { error: raw.slice(0, 500) }; }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          const error = new Error(parsed.error || `HTTP ${response.statusCode}`);
          error.statusCode = response.statusCode;
          reject(error);
        } else resolve(parsed);
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function importPreview(preview, options = {}) {
  const endpoint = options.endpoint || 'http://127.0.0.1:3000/api/notes/import';
  const token = options.token || process.env.AI_VAULT_TOKEN || '';
  const results = [];
  for (const record of preview.records || []) {
    if (!String(record.project_id || '').trim()) {
      results.push({ index: record.index, title: record.title, success: false, error: 'project_id is required in preview' });
      continue;
    }
    try {
      const response = await requestJson(endpoint, {
        project_id: record.project_id,
        title: record.title,
        kind: record.kind || '知识',
        content: record.content,
        tags: record.source_url ? [`来源:${record.source_url}`] : []
      }, token);
      results.push({ index: record.index, title: record.title, success: true, noteId: response.note?.id || null });
    } catch (error) {
      results.push({ index: record.index, title: record.title, success: false, error: error.message });
    }
  }
  return { total: results.length, success: results.filter(item => item.success).length, failed: results.filter(item => !item.success).length, results };
}

function usage() {
  console.log('Usage:');
  console.log('  node scripts/import-web-conversations.js preview <input.md> [output.preview.json]');
  console.log('  node scripts/import-web-conversations.js import <filled.preview.json> [--server http://127.0.0.1:3000]');
  console.log('Import authentication uses AI_VAULT_TOKEN from the environment; the token is never printed.');
}

async function main(argv) {
  const [command, input, ...rest] = argv;
  if (!command || !input || !['preview', 'import'].includes(command)) return usage();
  if (command === 'preview') {
    const output = rest[0] || `${input}.preview.json`;
    const preview = buildPreview(parseConversations(fs.readFileSync(input, 'utf8')), input);
    fs.writeFileSync(output, JSON.stringify(preview, null, 2), 'utf8');
    console.log(`Preview written: ${path.resolve(output)} (${preview.records.length} records)`);
    return;
  }
  const preview = JSON.parse(fs.readFileSync(input, 'utf8'));
  const serverIndex = rest.indexOf('--server');
  const server = serverIndex >= 0 ? rest[serverIndex + 1] : 'http://127.0.0.1:3000';
  const report = await importPreview(preview, { endpoint: `${server.replace(/\/$/, '')}/api/notes/import` });
  console.log(`Import complete: ${report.success} succeeded, ${report.failed} failed, ${report.total} total`);
  report.results.filter(item => !item.success).forEach(item => console.log(`  FAILED #${item.index} ${item.title}: ${item.error}`));
  if (report.failed) process.exitCode = 1;
}

if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(`Import tool failed: ${error.message}`); process.exitCode = 1; });

module.exports = { SEPARATOR, parseConversations, buildPreview, importPreview };
