// 终端演示：大字典 + 少量取值场景下，三种解码策略的代价对比。
// 用法：node scripts/demo.mjs

import { BatchGroupingAggregator } from '../src/engine/aggregator.js';
import { generateBatch } from '../src/engine/batch.js';
import { runBenchmark } from '../src/engine/benchmark.js';

// 三个批次：各自字典顺序完全不同（随机种子不同），文本部分重叠；
// 每个字典 5 万槽，但行里只用到 6 个值。
const batches = [
  generateBatch({ batchId: 'shard-1', rows: 2000, usedValues: 6, dictionarySize: 50000, nullRatio: 0.1, seed: 11, measures: true, prefix: 'shared-' }),
  generateBatch({ batchId: 'shard-2', rows: 3000, usedValues: 6, dictionarySize: 50000, nullRatio: 0.15, seed: 22, measures: true, prefix: 'shared-' }),
  generateBatch({ batchId: 'shard-3', rows: 1500, usedValues: 6, dictionarySize: 50000, nullRatio: 0.05, seed: 33, measures: true, prefix: 'shared-' }),
];

console.log('输入：3 个批次，每批字典 50000 槽、行内只引用 6 个文本，字典顺序互不相同\n');

const report = runBenchmark(batches, { iterations: 5 });
const label = { rowwise: 'rowwise 逐行基准（无缓存）', lazy: 'lazy 按需转换（快路径）', full: 'full 整字典转换' };

console.log('策略'.padEnd(30), '中位ms'.padStart(9), '槽位读取'.padStart(10), '驻留查找'.padStart(10), '命中/新建'.padStart(12), 'NULL行'.padStart(7));
for (const s of ['rowwise', 'lazy', 'full']) {
  const c = report.strategies[s].counters;
  console.log(
    label[s].padEnd(30),
    String(report.strategies[s].medianMs).padStart(9),
    String(c.slotReads).padStart(10),
    String(c.internerLookups).padStart(10),
    `${c.internHits}/${c.internMisses}`.padStart(12),
    String(c.nullRows).padStart(7),
  );
}

console.log(`\n三策略逐组结果一致：${report.identical ? '是 ✅' : '否 ❌'}；最快：${report.winner.strategy}`);
console.log(`全局驻留文本数：${report.strategies.lazy.counters.internedTexts}（跨批次同文本只建一个 id）`);

// 语义演示：NULL 与空串
const demo = new BatchGroupingAggregator({ strategy: 'lazy' });
demo.addBatch({ batchId: 'd', dictionary: ['', 'a'], keys: [null, 0, 0, 1, null], measures: [1, 2, 3, 4, 5] });
console.log('\nNULL vs 空字符串区分：');
for (const r of demo.results()) {
  console.log(`  groupKey=${r.groupKey === null ? 'NULL' : JSON.stringify(r.groupKey)}  count=${r.count}  sum=${r.sum}`);
}

// 合并幂等演示
const left = new BatchGroupingAggregator();
const right = new BatchGroupingAggregator();
left.addBatch(batches[0]);
right.addBatch(batches[0]); // 同一批次两边都有
right.addBatch(batches[1]);
const before = JSON.stringify(left.results());
const m1 = left.merge(right.toState());
const afterFirst = JSON.stringify(left.results());
const m2 = left.merge(right.toState());
const afterSecond = JSON.stringify(left.results());
console.log('\n状态合并：', JSON.stringify(m1), '；再次合并：', JSON.stringify(m2));
console.log('首次合并纳入了新批次：', m1.applied === 1 && before !== afterFirst ? '✅' : '❌');
console.log('重复合并零变化、不重复计算：', m2.applied === 0 && afterFirst === afterSecond ? '✅' : '❌');
