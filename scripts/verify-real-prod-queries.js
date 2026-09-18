const http = require('http');
const store = require('../store');
const { server } = require('../server');

async function main() {
  await new Promise(r => server.listening ? r() : server.once('listening', r));
  const port = server.address().port;
  const token = store.getTokenPlaintext();

  async function apiGet(path) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: {
          'Authorization': 'Bearer ' + token
        }
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch(e) {
            resolve({ status: res.statusCode, raw: data });
          }
        });
      });
      req.on('error', reject);
      req.end();
    });
  }

  const queries = [
    {
      name: '真实场景1 (精准匹配·归档建议去重)',
      q: '归档建议去重规范与实施',
      intent: 'precise'
    },
    {
      name: '真实场景2 (精准匹配·服务保护限流)',
      q: '系统流量激增如何保护下游服务稳定',
      intent: 'precise'
    },
    {
      name: '真实场景3 (启发式宽泛·架构概览与决策)',
      q: '系统架构概览与核心决策规范',
      intent: 'broad'
    }
  ];

  for (const item of queries) {
    console.log(`[REAL_ALGO_CALL] 测试项: ${item.name}`);
    const apiPath = `/api/retrieve?q=${encodeURIComponent(item.q)}&intent=${item.intent}&project=personal-vault`;
    const res = await apiGet(apiPath);
    console.log(`[REAL_ALGO_CALL] HTTP: GET ${apiPath} -> HTTP ${res.status}`);
    const rd = res.body.retrievalDecision || {};
    console.log(`[REAL_ALGO_CALL] retrievalDecision.intent: ${rd.intent}`);
    console.log(`[REAL_ALGO_CALL] retrievalDecision.minK: ${rd.minK}`);
    console.log(`[REAL_ALGO_CALL] retrievalDecision.maxK: ${rd.maxK}`);
    console.log(`[REAL_ALGO_CALL] retrievalDecision.chosenK: ${rd.chosenK}`);
    console.log(`[REAL_ALGO_CALL] retrievalDecision.elbowAt: ${rd.elbowAt}`);
    console.log(`[REAL_ALGO_CALL] retrievalDecision.reason: ${rd.reason}`);
    console.log(`[REAL_ALGO_CALL] retrievalDecision.summary: ${rd.summary}`);
    console.log(`[REAL_ALGO_CALL] retrievalDecision.detail: ${rd.detail}`);
    const count = res.body.candidates ? res.body.candidates.length : 0;
    console.log(`[REAL_ALGO_CALL] 命中数量: ${count}`);
    if (res.body.citationTrace && res.body.citationTrace.length > 0) {
      const first = res.body.citationTrace[0];
      console.log(`[REAL_ALGO_CALL] 首条命中 noteId: ${first.noteId}`);
      console.log(`[REAL_ALGO_CALL] 首条标题: ${first.title}`);
      console.log(`[REAL_ALGO_CALL] 首条原始 hitReason: ${first.hitReason}`);
      console.log(`[REAL_ALGO_CALL] 首条转译 humanHitReason: ${first.humanHitReason}`);
      console.log(`[REAL_ALGO_CALL] 首条 trustBadge.summary: ${first.trustBadge ? first.trustBadge.summary : '无'}`);
    }
    console.log('----------------------------------------------------------------\n');
  }

  server.close(() => process.exit(0));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
