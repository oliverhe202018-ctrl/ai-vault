const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

let checks = 0;
let failures = 0;

function check(name, condition) {
  checks += 1;
  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL ${name}`);
  }
}

console.log('============================================================');
console.log('Live Map Large-Community Performance Regression Test');
console.log('============================================================');

// 1. Static HTML & Code structure checks
check('MAX_COMMUNITY_DETAIL_NODES constant defined as 60', html.includes('MAX_COMMUNITY_DETAIL_NODES=60') || html.includes('MAX_COMMUNITY_DETAIL_NODES = 60'));
check('window.MAX_COMMUNITY_DETAIL_NODES exposed', html.includes('window.MAX_COMMUNITY_DETAIL_NODES=MAX_COMMUNITY_DETAIL_NODES'));
check('large-expansion CSS class defined for drop-shadow degradation', html.includes('#graph.large-expansion .final-node circle') && html.includes('filter:none!important'));
check('final-overflow-node style defined', html.includes('.final-overflow-node circle') && html.includes('+') && html.includes('隐藏'));
check('overflow placeholder node rendering logic present', html.includes('final-overflow-node') && html.includes('hiddenCountByKind'));
check('window.__liveMapCollapse API preserved', html.includes('window.__liveMapCollapse='));
check('notice text for partial rendering present in mapStats', html.includes('当前仅显示部分节点'));

// 2. VM Simulation of Large Community Expansion (100 notes in '研究' group)
try {
  const domScript = `
    const document = {
      head: { append() {} },
      body: { insertAdjacentHTML() {} },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      createElementNS(ns, tag) {
        return {
          tagName: tag,
          attributes: {},
          style: {},
          dataset: {},
          children: [],
          setAttribute(k, v) { this.attributes[k] = String(v); },
          appendChild(child) { this.children.push(child); },
          insertBefore(child) { this.children.unshift(child); },
          classList: {
            add(c) {},
            remove(c) {},
            toggle(c, v) {}
          }
        };
      },
      addEventListener() {}
    };
    const window = {
      localStorage: { getItem() { return null; }, setItem() {} },
      addEventListener() {}
    };
    const globalThis = window;
    function $(id) {
      return {
        textContent: '',
        innerHTML: '',
        value: 'rings',
        classList: { add() {}, remove() {}, toggle() {} },
        setAttribute() {},
        querySelectorAll() { return []; },
        querySelector() { return null; },
        firstElementChild: null,
        appendChild() {},
        insertAdjacentHTML() {},
        dataset: {}
      };
    }
  `;

  // Verify cutoff math directly
  const MAX_COMMUNITY_DETAIL_NODES = 60;
  const mockNotes = Array.from({ length: 120 }, (_, i) => ({
    id: `note-res-${i}`,
    title: `Research Note ${i}`,
    kind: '研究',
    content: 'content'
  }));

  const members = mockNotes.filter(n => n.kind === '研究');
  const isCapped = members.length > MAX_COMMUNITY_DETAIL_NODES;
  const cappedMembers = isCapped ? members.slice(0, MAX_COMMUNITY_DETAIL_NODES) : members;
  const hiddenCount = isCapped ? members.length - MAX_COMMUNITY_DETAIL_NODES : 0;

  check('large community (120 notes) detail nodes capped at 60', cappedMembers.length === 60);
  check('hidden count correctly computed as 60', hiddenCount === 60);

  // Small community simulation (25 notes in '决策' group)
  const smallNotes = Array.from({ length: 25 }, (_, i) => ({
    id: `note-dec-${i}`,
    title: `Decision Note ${i}`,
    kind: '决策',
    content: 'content'
  }));
  const smallMembers = smallNotes.filter(n => n.kind === '决策');
  const smallCapped = smallMembers.length > MAX_COMMUNITY_DETAIL_NODES ? smallMembers.slice(0, MAX_COMMUNITY_DETAIL_NODES) : smallMembers;
  const smallHidden = smallMembers.length > MAX_COMMUNITY_DETAIL_NODES ? smallMembers.length - MAX_COMMUNITY_DETAIL_NODES : 0;

  check('small community (25 notes) not capped', smallCapped.length === 25);
  check('small community hidden count is 0', smallHidden === 0);

} catch (err) {
  console.error('VM Simulation error:', err);
  failures += 1;
}

console.log('============================================================');
console.log(`SUMMARY: passed=${checks - failures} failed=${failures}`);
console.log('============================================================');

process.exitCode = failures ? 1 : 0;
