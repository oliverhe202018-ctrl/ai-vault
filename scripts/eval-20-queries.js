#!/usr/bin/env node

/**
 * 20 Real Queries Top-10 Evaluation Script
 * Runs against live /api/retrieve endpoint and saves top-10 candidate IDs
 */

const fs = require('fs');
const http = require('http');

const TOKEN_FILE = process.env.AI_VAULT_TOKEN_FILE || '/opt/ai-vault/data/.vault-token';
const PORT = process.env.PORT || 3000;
const OUTPUT_FILE = process.argv[2] || '/tmp/top10-eval.json';

const realQueries = [
  'SQLite WAL 模式与并发性能',
  '动态门禁与空间不足告警',
  '向量检索与余弦相似度计算',
  'systemd 看门狗启动超时机制',
  '内存泄漏与 RSS 驻留监控',
  'API 鉴权与 token 轮换安全',
  'Drop-in 配置与守护进程热重载',
  '数据库崩溃一致性恢复',
  '标题聚类与重复笔记折叠',
  '笔记新鲜度与低价值扫描',
  '离线嵌入推理与 ONNX 运行时',
  '跨盘文件迁移与原子更名',
  '守护进程日志脱敏正则过滤',
  '脑节点模拟盘交易策略管理',
  '知识库自动超链接构建',
  '归档队列积压提案审批流',
  '全量索引与增量更新同步',
  '项目隔离与访问控制策略',
  '冷启动优化与宏任务调度',
  '分块哈希校验与去重策略'
];

function fetchJson(url, token) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`
      }
    }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  const results = {};

  console.log(`Running evaluation across 20 queries against http://127.0.0.1:${PORT}...`);
  for (let i = 0; i < realQueries.length; i++) {
    const q = realQueries[i];
    const encoded = encodeURIComponent(q);
    const url = `http://127.0.0.1:${PORT}/api/retrieve?q=${encoded}&limit=10&mode=hybrid`;
    try {
      const resp = await fetchJson(url, token);
      const top10Ids = (resp.candidates || []).slice(0, 10).map(c => c.id);
      results[q] = top10Ids;
      console.log(`[${i+1}/20] "${q}": found ${top10Ids.length} candidates`);
    } catch (e) {
      console.error(`Error querying "${q}":`, e.message);
      results[q] = [];
    }
  }

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(results, null, 2));
  console.log(`Saved evaluation results to ${OUTPUT_FILE}`);
}

main().catch(console.error);
