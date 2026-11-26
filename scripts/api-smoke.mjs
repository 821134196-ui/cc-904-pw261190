// 端到端 API 冒烟测试：用全局 fetch 跑通全部 REST 路径与核心语义。
// 用法：node scripts/api-smoke.mjs [baseUrl]

const BASE = process.argv[2] ?? 'http://localhost:8080';

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  ✔ ${name}`);
  else {
    failures += 1;
    console.error(`  ✘ ${name} ${detail}`);
  }
}

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
async function get(path) {
  const res = await fetch(`${BASE}${path}`);
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

console.log(`API 冒烟测试 @ ${BASE}\n`);

// 静态资源
const index = await fetch(`${BASE}/`);
check('GET / 返回 HTML', index.status === 200 && (await index.text()).includes('批次分组聚合'));
const eng = await fetch(`${BASE}/engine/aggregator.js`);
check('GET /engine/aggregator.js 可被浏览器 import', eng.status === 200);

// 两个会话
const s1 = (await post('/api/sessions', { strategy: 'lazy' })).data;
const s2 = (await post('/api/sessions', { strategy: 'lazy' })).data;
check('创建两个会话', !!s1.sessionId && !!s2.sessionId);

// 跨批次不同字典顺序
const A = { batchId: 'A', dictionary: ['apple', 'banana'], keys: [0, 1, 0, null], measures: [1, null, 2, 9] };
const B = { batchId: 'B', dictionary: ['banana', 'apple', ''], keys: [1, 0, 1, 2, 2, null], measures: [5, 6, 7, 8, null, null] };
await post(`/api/sessions/${s1.sessionId}/batches`, { batch: A });
await post(`/api/sessions/${s1.sessionId}/batches`, { batch: B });

let r = await get(`/api/sessions/${s1.sessionId}/results`);
const byKey = Object.fromEntries(r.data.results.map((x) => [String(x.groupKey), x]));
check('apple 跨批次同组 = 4 行', byKey.apple.count === 4);
check('banana 跨批次同组 = 2 行', byKey.banana.count === 2);
check('NULL 组独立存在且 count=2', byKey.null.count === 2);
check('空字符串组独立存在且 count=2', byKey[''].count === 2);
check('SUM 忽略 NULL 度量（apple=15）', byKey.apple.sum === 15);
check('NULL 组 SUM=9', byKey.null.sum === 9);
check('空串组 SUM=8', byKey[''].sum === 8);

// 幂等
const dup = await post(`/api/sessions/${s1.sessionId}/batches`, { batch: A });
check('重复提交同批次 skipped=true', dup.data.receipt.skipped === true);
r = await get(`/api/sessions/${s1.sessionId}/results`);
check('幂等后 apple 仍是 4 行', Object.fromEntries(r.data.results.map((x) => [String(x.groupKey), x])).apple.count === 4);

// 冲突 409
const evil = { batchId: 'A', dictionary: ['apple'], keys: [0, 0, 0] };
const conflict = await post(`/api/sessions/${s1.sessionId}/batches`, { batch: evil });
check('同 id 改内容返回 409 BATCH_CONFLICT', conflict.status === 409 && conflict.data.code === 'BATCH_CONFLICT');

// 状态合并
const shared = { batchId: 's1', dictionary: ['shared'], keys: [0, 0] };
const leftOnly = { batchId: 'l1', dictionary: ['left', 'shared'], keys: [0, 1, null] };
const rightOnly = { batchId: 'r1', dictionary: ['shared', 'right'], keys: [0, 1, 1, null] };
await post(`/api/sessions/${s1.sessionId}/batches`, { batch: shared });
await post(`/api/sessions/${s1.sessionId}/batches`, { batch: leftOnly });
await post(`/api/sessions/${s2.sessionId}/batches`, { batch: shared });
await post(`/api/sessions/${s2.sessionId}/batches`, { batch: rightOnly });

const state2 = (await get(`/api/sessions/${s2.sessionId}/state`)).data;
check('导出状态 version=1 且含 committed', state2.version === 1 && state2.committed.length === 2);

const m1 = await post(`/api/sessions/${s1.sessionId}/merge`, { state: state2 });
check('首次合并：1 新应用 + 1 跳过', m1.data.merge.applied === 1 && m1.data.merge.skipped === 1);
const before = (await get(`/api/sessions/${s1.sessionId}/results`)).data.results;
const m2 = await post(`/api/sessions/${s1.sessionId}/merge`, { state: state2 });
check('再次合并：0 应用、2 跳过', m2.data.merge.applied === 0 && m2.data.merge.skipped === 2);
const after = (await get(`/api/sessions/${s1.sessionId}/results`)).data.results;
check('重复合并后结果完全不变', JSON.stringify(before) === JSON.stringify(after));
const merged = Object.fromEntries(after.map((x) => [String(x.groupKey), x]));
check('shared 共 4 行（2+s1左1+s2右1）', merged.shared.count === 4);
check('NULL 组精确 = 4（A/B 各 1 + l1 1 + r1 1）', merged.null.count === 4);

// 无状态基准：大字典少量取值
const gen = await post('/api/generate-batch', {
  batchId: 'big', rows: 100, usedValues: 5, dictionarySize: 20000, nullRatio: 0.1, seed: 99, measures: true,
});
check('生成批次：字典 20000 槽、行 100', gen.data.dictionary.length === 20000 && gen.data.keys.length === 100);
const bench = await post('/api/benchmark', { batches: [gen.data], iterations: 3 });
check('基准三策略结果逐组一致', bench.data.identical === true);
check('full 读取整字典 20000 槽', bench.data.strategies.full.counters.slotReads === 20000);
check('lazy 只读用到的 ≤5 槽', bench.data.strategies.lazy.counters.slotReads <= 5);
check('rowwise 读取次数 = 非 NULL 行数（无缓存）',
  bench.data.strategies.rowwise.counters.slotReads ===
    100 - bench.data.strategies.rowwise.counters.nullRows);
check('三策略组更新次数相同（=行数）',
  new Set(['rowwise', 'lazy', 'full'].map((s) => bench.data.strategies[s].counters.groupUpdates)).size === 1);

// 非法输入
const bad = await post(`/api/sessions/${s1.sessionId}/batches`, {
  batch: { batchId: 'bad', dictionary: ['x'], keys: [9] },
});
check('越界槽位被 400 拒绝', bad.status === 400);

console.log(`\n${failures === 0 ? '全部通过 ✅' : `失败 ${failures} 项 ❌`}`);
process.exit(failures === 0 ? 0 : 1);
