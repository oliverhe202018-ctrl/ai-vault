process.env.AI_VAULT_IDLE_PROPOSAL_COOLDOWN_MIN = '0';
process.env.AI_VAULT_DATA_DIR = require('node:path').join(__dirname, '..', '.tmp-fp-test');
require('node:fs').rmSync(process.env.AI_VAULT_DATA_DIR, { recursive: true, force: true });
require('node:fs').mkdirSync(process.env.AI_VAULT_DATA_DIR, { recursive: true });
const store = require('../store');

const QUERIES_A = ['MOC generate 手动触发 P1 决策', 'city lord amap 高德 逆地理编码', 'moc generate manual trigger sethash'];
let pass = 0, fail = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' | ' + detail : ''}`); ok ? pass++ : fail++; };

const r1 = store.createOrReuseArchiveProposal({ source: 'idle', projectId: 'personal-vault', status: 'pending', queries: QUERIES_A, title: 'MOC手动触发P1决策与第二脑治理计划', summary: '第一种措辞的摘要', kind: '决策' });
check('S1a 首次创建成功', r1.created === true);

const r2 = store.createOrReuseArchiveProposal({ source: 'idle', projectId: 'personal-vault', status: 'pending', queries: QUERIES_A, title: 'MOC 手动触发机制决策及实现方案（措辞变体）', summary: '完全不同的第二种措辞摘要', kind: '决策' });
check('S1b 相同queries+不同措辞被拦截', r2.created === false, `reused=${r2.reused} reason=${r2.reason || '-'}`);

const r3 = store.createOrReuseArchiveProposal({ source: 'idle', projectId: 'personal-vault', status: 'pending', queries: ['完全不同的一批查询词 xyz'], title: '另一个主题', summary: '另一主题摘要', kind: '知识' });
check('S2 不同queries正常放行', r3.created === true);

const r4 = store.createOrReuseArchiveProposal({ source: 'idle', projectId: 'personal-vault', status: 'pending', queries: QUERIES_A.slice().reverse().map(q => q.toUpperCase()), title: '顺序与大小写变体标题', summary: 'x' });
check('S3 顺序颠倒+大小写差异归一为同指纹', r4.created === false, `reused=${r4.reused} reason=${r4.reason || '-'}`);

const r5 = store.createOrReuseArchiveProposal({ source: 'idle', projectId: 'personal-vault', status: 'pending', queries: [], title: '空queries退回全量指纹A', summary: 'empty-q-variant-a' });
const r6 = store.createOrReuseArchiveProposal({ source: 'idle', projectId: 'personal-vault', status: 'pending', queries: [], title: '空queries退回全量指纹B不同标题', summary: 'empty-q-variant-b' });
check('S4 空queries退回全量指纹不误拦', r5.created === true && r6.created === true);

const r7 = store.createOrReuseArchiveProposal({ source: 'agent-propose', projectId: 'personal-vault', status: 'pending', queries: QUERIES_A, title: 'Agent提案走原指纹', summary: 'agent s1' });
const r8 = store.createOrReuseArchiveProposal({ source: 'agent-propose', projectId: 'personal-vault', status: 'pending', queries: QUERIES_A, title: 'Agent提案走原指纹(不同措辞)', summary: 'agent s2' });
check('S5 非idle源不受新指纹分支影响', r7.created === true && r8.created === true);

console.log(`\nresult: ${pass} pass / ${fail} fail (测试数据目录 ${process.env.AI_VAULT_DATA_DIR}，进程退出后可删)`);
process.exit(fail === 0 ? 0 : 1);
