// 同输入、三策略基准：快路径（lazy / full）必须与逐行基准（rowwise）
// 产生逐组相同的结果，同时给出墙上时间与转换代价的对比。

import { BatchGroupingAggregator } from './aggregator.js';

function now() {
  // 浏览器与 Node 18+ 均有 performance.now()
  return globalThis.performance.now();
}

function normalize(rows) {
  return rows.map((r) => `${r.groupKey === null ? '\0NULL' : r.groupKey}|${r.count}|${r.sum ?? ''}`);
}

/**
 * 对同一批输入分别跑三种策略并交叉核对。
 * @param {Array<object>} batches 原始批次数组（同一实例不会被复用，避免驻留表互相污染）
 * @param {object} [opts]
 * @param {number} [opts.iterations=3] 每策略重复次数，取中位数
 * @returns {{identical:boolean, strategies:object, winner:object, checkedAt:string}}
 */
export function runBenchmark(batches, opts = {}) {
  const iterations = Math.max(1, opts.iterations ?? 3);
  const out = {};
  const baselineRows = [];

  for (const strategy of ['rowwise', 'lazy', 'full']) {
    const times = [];
    let last;
    for (let it = 0; it < iterations; it += 1) {
      const agg = new BatchGroupingAggregator({ strategy });
      const t0 = now();
      for (const b of batches) agg.addBatch(structuredClone(b));
      const t1 = now();
      times.push(t1 - t0);
      last = agg;
    }
    times.sort((a, b) => a - b);
    const rows = last.results();
    out[strategy] = {
      medianMs: Number(times[Math.floor(times.length / 2)].toFixed(4)),
      timesMs: times.map((t) => Number(t.toFixed(4))),
      counters: last.counterTotals(),
      groups: rows,
    };
    if (strategy === 'rowwise') baselineRows.push(...normalize(rows));
  }

  const identical =
    normalize(out.lazy.groups).join('\n') === baselineRows.join('\n') &&
    normalize(out.full.groups).join('\n') === baselineRows.join('\n');

  const winner = ['rowwise', 'lazy', 'full']
    .map((s) => ({ strategy: s, medianMs: out[s].medianMs }))
    .sort((a, b) => a.medianMs - b.medianMs)[0];

  return { identical, strategies: out, winner, checkedAt: new Date().toISOString() };
}
