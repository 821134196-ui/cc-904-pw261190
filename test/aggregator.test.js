import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BatchGroupingAggregator, BatchConflictError } from '../src/engine/aggregator.js';
import { generateBatch, hashBatch } from '../src/engine/batch.js';
import { runBenchmark } from '../src/engine/benchmark.js';
import { createRng } from '../src/engine/util.js';

/** 把结果转成 map 便于断言，键 null -> '__NULL__'，空串保持 ''。 */
function resultMap(rows) {
  const m = new Map();
  for (const r of rows) m.set(r.groupKey === null ? '__NULL__' : r.groupKey, r);
  return m;
}

test('跨批次：不同字典顺序下相同文本进入同一组', () => {
  // 批次 A：apple 在槽 0，banana 在槽 1
  const a = { batchId: 'A', dictionary: ['apple', 'banana'], keys: [0, 1, 0] };
  // 批次 B：同一文本但槽位完全反过来
  const b = { batchId: 'B', dictionary: ['banana', 'apple'], keys: [1, 0, 1, 0] };

  for (const strategy of ['rowwise', 'lazy', 'full']) {
    const agg = new BatchGroupingAggregator({ strategy });
    agg.addBatch(a);
    agg.addBatch(b);
    const m = resultMap(agg.results());
    assert.equal(m.get('apple').count, 2 + 2, `${strategy}: apple 应聚合两批次共 4 行`);
    assert.equal(m.get('banana').count, 1 + 2, `${strategy}: banana 应共 3 行`);
    assert.equal(agg.results().length, 2);
  }
});

test('NULL 组与空字符串组保持区分', () => {
  const batch = {
    batchId: 'x',
    dictionary: ['', ''], // 空串是合法字典项（重复项也归一到同一文本组）
    keys: [null, 0, 1, null, 0],
  };
  const agg = new BatchGroupingAggregator();
  agg.addBatch(batch);
  const m = resultMap(agg.results());
  assert.ok(m.has('__NULL__'), '必须存在独立的 NULL 组');
  assert.ok(m.has(''), '必须存在独立的空字符串组');
  assert.equal(m.get('__NULL__').count, 2);
  assert.equal(m.get('').count, 3);
  // 序列化后区分仍然保留
  const restored = BatchGroupingAggregator.fromState(agg.toState());
  const m2 = resultMap(restored.results());
  assert.equal(m2.get('__NULL__').count, 2);
  assert.equal(m2.get('').count, 3);
});

test('重复提交同一批次幂等，不重复计算', () => {
  const batch = { batchId: 'b1', dictionary: ['a', 'b'], keys: [0, 1, null] };
  const agg = new BatchGroupingAggregator();
  const r1 = agg.addBatch(batch);
  const r2 = agg.addBatch(batch);
  const r3 = agg.addBatch({ ...batch }); // 结构相同的另一个对象
  assert.equal(r1.skipped, false);
  assert.equal(r2.skipped, true);
  assert.equal(r3.skipped, true);
  const m = resultMap(agg.results());
  assert.equal(m.get('a').count, 1);
  assert.equal(m.get('b').count, 1);
  assert.equal(m.get('__NULL__').count, 1);
  assert.equal(agg.committed.size, 1);
});

test('同 batchId 内容不同：throw / ignore / replace 三种策略', () => {
  const b1 = { batchId: 'b', dictionary: ['a'], keys: [0, 0] };
  const b2 = { batchId: 'b', dictionary: ['z'], keys: [0] };

  const throwing = new BatchGroupingAggregator({ onConflict: 'throw' });
  throwing.addBatch(b1);
  assert.throws(() => throwing.addBatch(b2), BatchConflictError);

  const ignoring = new BatchGroupingAggregator({ onConflict: 'ignore' });
  ignoring.addBatch(b1);
  const r = ignoring.addBatch(b2);
  assert.equal(r.skipped, true);
  assert.equal(resultMap(ignoring.results()).get('a').count, 2);

  const replacing = new BatchGroupingAggregator({ onConflict: 'replace' });
  replacing.addBatch(b1);
  replacing.addBatch(b2);
  const m = resultMap(replacing.results());
  assert.equal(m.has('a'), false);
  assert.equal(m.get('z').count, 1);
});

test('合并中间状态：已提交批次不重复算，且与合并顺序无关', () => {
  const shared = { batchId: 's1', dictionary: ['shared'], keys: [0, 0] };
  const leftOnly = { batchId: 'l1', dictionary: ['left', 'shared'], keys: [1, 0, null] };
  const rightOnly = { batchId: 'r1', dictionary: ['shared', 'right'], keys: [0, 1, 1, null] };

  const left = new BatchGroupingAggregator();
  left.addBatch(shared);
  left.addBatch(leftOnly);
  const right = new BatchGroupingAggregator();
  right.addBatch(shared); // 两边都提交了同一批次
  right.addBatch(rightOnly);

  // 顺序 1：left.merge(right)
  const m1 = new BatchGroupingAggregator();
  m1.merge(left);
  const rep1 = m1.merge(right);
  assert.equal(rep1.applied, 1, 'rightOnly 是新批次');
  assert.equal(rep1.skipped, 1, 'shared 已提交，必须跳过');

  // 顺序 2：right.merge(left)
  const m2 = new BatchGroupingAggregator();
  m2.merge(right);
  m2.merge(left);

  // 再把 right 合并一次（重复合并整个状态），结果必须不变
  const before = JSON.stringify(m1.results());
  const rep2 = m1.merge(right);
  assert.equal(rep2.applied, 0);
  assert.equal(rep2.skipped, 2);
  assert.equal(JSON.stringify(m1.results()), before, '重复合并必须幂等');

  const g1 = resultMap(m1.results());
  const g2 = resultMap(m2.results());
  assert.deepEqual([...g1.keys()].sort(), [...g2.keys()].sort());
  for (const k of g1.keys()) assert.equal(g1.get(k).count, g2.get(k).count, `组 ${k} 与顺序无关`);

  // 手工核对总数：s1 两行 shared + l1 一行 + r1 一行 = 4；NULL 1+1
  assert.equal(g1.get('shared').count, 4);
  assert.equal(g1.get('left').count, 1);
  assert.equal(g1.get('right').count, 2);
  assert.equal(g1.get('__NULL__').count, 2);
  assert.equal(m1.interner.size, 3); // shared, left, right（NULL 不驻留）
});

test('序列化往返：toState/fromState 结果与代价一致', () => {
  const agg = new BatchGroupingAggregator({ strategy: 'lazy' });
  agg.addBatch(generateBatch({ batchId: 'g1', rows: 200, usedValues: 5, seed: 7 }));
  agg.addBatch(generateBatch({ batchId: 'g2', rows: 150, usedValues: 4, seed: 8, prefix: 'p-' }));
  const state = agg.toState();
  const restored = BatchGroupingAggregator.fromState(state);
  assert.deepEqual(restored.results(), agg.results());
  assert.deepEqual(restored.counterTotals(), agg.counterTotals());
  // 恢复后仍能继续幂等提交
  const r = restored.addBatch(agg.committed.get('g1') ? {
    ...generateBatch({ batchId: 'g1', rows: 200, usedValues: 5, seed: 7 }),
  } : null);
  assert.equal(r.skipped, true);
});

test('随机化属性测试：三策略在任意批次序列上结果逐组相同', () => {
  const rng = createRng(20261126);
  for (let trial = 0; trial < 40; trial += 1) {
    const batches = [];
    const nBatches = 1 + Math.floor(rng() * 4);
    for (let i = 0; i < nBatches; i += 1) {
      batches.push(
        generateBatch({
          batchId: `t${trial}-b${i}`,
          rows: Math.floor(rng() * 500),
          usedValues: 1 + Math.floor(rng() * 10),
          dictionarySize: 1 + Math.floor(rng() * 300),
          nullRatio: rng() * 0.4,
          emptyStringRatio: 0.5,
          seed: Math.floor(rng() * 1e9),
          measures: rng() > 0.5,
          prefix: rng() > 0.5 ? 'shared-' : `t${trial}-`,
        }),
      );
    }
    const report = runBenchmark(batches, { iterations: 1 });
    assert.ok(report.identical, `trial ${trial}: 三策略结果不一致`);
  }
});

test('大字典少量取值：full 为整字典付费，lazy/rowwise 只为用到的槽位付费', () => {
  const batch = generateBatch({
    batchId: 'big',
    rows: 50,
    usedValues: 3,
    dictionarySize: 10000,
    nullRatio: 0.1,
    seed: 42,
  });
  const report = runBenchmark([batch], { iterations: 1 });
  assert.ok(report.identical);

  const full = report.strategies.full.counters;
  const lazy = report.strategies.lazy.counters;
  const rowwise = report.strategies.rowwise.counters;

  assert.equal(full.slotReads, 10000, 'full 必须读完整个字典');
  assert.equal(lazy.slotReads, lazy.distinctSlotsUsed, 'lazy 每个用到的槽位只读一次');
  assert.ok(lazy.slotReads <= 4, 'lazy 只转换实际出现的 ≤3 个文本槽位');
  assert.ok(rowwise.slotReads >= lazy.slotReads, 'rowwise 无缓存，读取次数不低于 lazy');
  assert.equal(full.groupUpdates, rowwise.groupUpdates, '组更新次数只与行数有关，三策略相同');
  assert.equal(lazy.nullRows, rowwise.nullRows);
});

test('度量聚合：SUM 忽略 NULL 度量；全 NULL 时返回 null', () => {
  const batch = {
    batchId: 'm',
    dictionary: ['x', 'y'],
    keys: [0, 0, 0, 1, 1],
    measures: [10, null, 5, null, null],
  };
  const agg = new BatchGroupingAggregator();
  agg.addBatch(batch);
  const m = resultMap(agg.results());
  assert.equal(m.get('x').count, 3);
  assert.equal(m.get('x').sum, 15);
  assert.equal(m.get('y').count, 2);
  assert.equal(m.get('y').sum, null, 'y 组只有 NULL 度量，SUM 必须为 null');
});

test('内容指纹随任意一行变化；同内容同指纹（与对象身份无关）', () => {
  const b1 = { batchId: 'h', dictionary: ['a'], keys: [0, 0] };
  const b1Copy = { batchId: 'h', dictionary: ['a'], keys: [0, 0] };
  const b2 = { batchId: 'h', dictionary: ['a'], keys: [0, null] };
  const b3 = { batchId: 'h', dictionary: ['b'], keys: [0, 0] };
  assert.equal(hashBatch(b1), hashBatch(b1Copy));
  assert.notEqual(hashBatch(b1), hashBatch(b2));
  assert.notEqual(hashBatch(b1), hashBatch(b3));
});

test('非法输入被拒绝', () => {
  const agg = new BatchGroupingAggregator();
  assert.throws(() => agg.addBatch({ batchId: '', dictionary: [], keys: [] }), /batchId/);
  assert.throws(() => agg.addBatch({ batchId: 'z', dictionary: ['a'], keys: [5] }), /越界/);
  assert.throws(() => agg.addBatch({ batchId: 'z', dictionary: ['a'], keys: [0], measures: [1, 2] }), /长度/);
  assert.throws(() => new BatchGroupingAggregator({ strategy: 'nope' }), /未知策略/);
});

test('空批次与空行序列合法，结果为空', () => {
  const agg = new BatchGroupingAggregator();
  agg.addBatch({ batchId: 'empty', dictionary: [], keys: [] });
  assert.deepEqual(agg.results(), []);
  assert.equal(agg.committed.size, 1);
});
