// 批次分组聚合算子。
//
// 语义约定：
//   - 组键是文本内容本身（string）或 null（SQL NULL 组）。空字符串 "" 是
//     普通文本组，与 NULL 组永远不同。
//   - 同一文本无论来自哪个批次、占据该批次字典的哪个槽位，都进入同一组。
//   - 批次以 batchId 标识、以内容指纹校验：重复提交相同批次是幂等 no-op；
//     同一 batchId 内容不同则按 onConflict 策略处理。
//   - 状态合并只 fold 尚未提交的批次，已提交批次绝不重复计算。

import { validateBatch, hashBatch } from './batch.js';
import { StringInterner } from './interner.js';
import { STRATEGIES } from './strategies.js';

export class BatchConflictError extends Error {
  constructor(message, batchId, existingHash, incomingHash) {
    super(message);
    this.name = 'BatchConflictError';
    this.code = 'BATCH_CONFLICT';
    this.batchId = batchId;
    this.existingHash = existingHash;
    this.incomingHash = incomingHash;
  }
}

/** @typedef {{count:number, sum:number, seenNonNull:boolean}} Acc */

function emptyAcc() {
  return { count: 0, sum: 0, seenNonNull: false };
}

function addInto(target, source) {
  for (const [key, acc] of source) {
    let dst = target.get(key);
    if (dst === undefined) {
      dst = emptyAcc();
      target.set(key, dst);
    }
    dst.count += acc.count;
    dst.sum += acc.sum;
    dst.seenNonNull = dst.seenNonNull || acc.seenNonNull;
  }
}

function subtractFrom(target, source) {
  for (const [key, acc] of source) {
    const dst = target.get(key);
    if (dst === undefined) continue;
    dst.count -= acc.count;
    dst.sum -= acc.sum;
    if (dst.count <= 0) target.delete(key);
  }
}

export class BatchGroupingAggregator {
  /**
   * @param {object} [opts]
   * @param {'rowwise'|'lazy'|'full'} [opts.strategy='lazy']
   * @param {'throw'|'ignore'|'replace'} [opts.onConflict='throw']
   */
  constructor(opts = {}) {
    const strategy = opts.strategy ?? 'lazy';
    if (!STRATEGIES[strategy]) {
      throw new RangeError(`未知策略 ${strategy}，可选：${Object.keys(STRATEGIES).join(', ')}`);
    }
    this.strategy = strategy;
    this.onConflict = opts.onConflict ?? 'throw';
    this.interner = new StringInterner();
    /** @type {Map<string|null, Acc>} 全局分组结果 */
    this.groups = new Map();
    /** @type {Map<string, {hash:string, rowCount:number, counters:object, localGroups:Map<string|null, Acc>, receivedAt:string}>} */
    this.committed = new Map();
  }

  /**
   * 投递并提交一个字典编码批次。
   * - 相同 batchId + 相同内容指纹：幂等跳过，不重复累计。
   * - 相同 batchId + 不同内容：按 onConflict 处理。
   * @param {object} rawBatch
   * @returns {{batchId:string, hash:string, rows:number, skipped:boolean, counters?:object}}
   */
  addBatch(rawBatch) {
    const batch = validateBatch(rawBatch);
    const hash = hashBatch(batch);
    const existing = this.committed.get(batch.batchId);
    if (existing) {
      if (existing.hash === hash) {
        // 幂等：同一批次重复提交，状态不变
        return { batchId: batch.batchId, hash, rows: existing.rowCount, skipped: true };
      }
      if (this.onConflict === 'ignore') {
        return { batchId: batch.batchId, hash, rows: existing.rowCount, skipped: true };
      }
      if (this.onConflict === 'replace') {
        subtractFrom(this.groups, existing.localGroups);
        this.committed.delete(batch.batchId);
        // 落到下方正常提交流程
      } else {
        throw new BatchConflictError(
          `批次 ${batch.batchId} 已提交且内容不同（已有 ${existing.hash}，新来 ${hash}）`,
          batch.batchId,
          existing.hash,
          hash,
        );
      }
    }

    const { delta, counters } = STRATEGIES[this.strategy](batch, this.interner);
    addInto(this.groups, delta);
    this.committed.set(batch.batchId, {
      hash,
      rowCount: batch.keys.length,
      counters,
      localGroups: delta,
      receivedAt: new Date().toISOString(),
    });
    return { batchId: batch.batchId, hash, rows: batch.keys.length, skipped: false, counters };
  }

  /**
   * 合并另一个聚合器（或其序列化状态）的中间状态。
   * 只 fold 本实例尚未提交的批次；已提交批次不会被重复计算，
   * 因此与合并顺序、合并次数无关（满足结合律/幂等性）。
   * @param {BatchGroupingAggregator|object} other
   * @returns {{applied:number, skipped:number, conflicts:Array}}
   */
  merge(other) {
    const state = other instanceof BatchGroupingAggregator ? other.toState() : other;
    if (state?.version !== 1) throw new TypeError('无法识别的状态格式（version 应为 1）');

    let applied = 0;
    let skipped = 0;
    const conflicts = [];

    // 先恢复对方的驻留文本，保证全局 id 空间一致
    for (const text of state.internerSnapshot ?? []) this.interner.intern(text);

    for (const entry of state.committed) {
      const mine = this.committed.get(entry.batchId);
      if (mine) {
        if (mine.hash === entry.hash) {
          skipped += 1; // 已提交的相同批次：绝不重复算
          continue;
        }
        conflicts.push({ batchId: entry.batchId, existingHash: mine.hash, incomingHash: entry.hash });
        if (this.onConflict === 'ignore') {
          skipped += 1;
          continue;
        }
        if (this.onConflict === 'replace') {
          subtractFrom(this.groups, mine.localGroups);
          this.committed.delete(entry.batchId);
        } else {
          throw new BatchConflictError(
            `合并冲突：批次 ${entry.batchId} 内容不同（已有 ${mine.hash}，新来 ${entry.hash}）`,
            entry.batchId,
            mine.hash,
            entry.hash,
          );
        }
      }
      const localGroups = decodeKeyedGroups(entry.localGroups);
      addInto(this.groups, localGroups);
      this.committed.set(entry.batchId, {
        hash: entry.hash,
        rowCount: entry.rowCount,
        counters: entry.counters,
        localGroups,
        receivedAt: entry.receivedAt,
      });
      applied += 1;
    }
    return { applied, skipped, conflicts };
  }

  /**
   * 最终结果，按组键排序输出。NULL 组排最前（对应 SQL ASC NULLS FIRST），
   * 其余按字符串码点序（确定性，不依赖运行时 locale）。
   */
  results() {
    const rows = [];
    for (const [key, acc] of this.groups) {
      rows.push({
        groupKey: key, // null = NULL 组；"" = 空字符串组，二者各自独立
        count: acc.count,
        sum: acc.seenNonNull ? acc.sum : null,
      });
    }
    rows.sort((a, b) => {
      if (a.groupKey === null) return -1;
      if (b.groupKey === null) return 1;
      return a.groupKey < b.groupKey ? -1 : a.groupKey > b.groupKey ? 1 : 0;
    });
    return rows;
  }

  /** 全部已提交批次的计数器汇总（界面代价对比用）。 */
  counterTotals() {
    const totals = {
      batches: this.committed.size,
      rows: 0,
      dictionarySlots: 0,
      distinctSlotsUsed: 0,
      slotReads: 0,
      internerLookups: 0,
      internMisses: 0,
      internHits: 0,
      groupUpdates: 0,
      groupInserts: 0,
      nullRows: 0,
    };
    for (const e of this.committed.values()) {
      totals.rows += e.rowCount;
      for (const k of Object.keys(totals)) {
        if (k === 'batches' || k === 'rows') continue;
        if (typeof e.counters[k] === 'number') totals[k] += e.counters[k];
      }
    }
    totals.internedTexts = this.interner.size;
    return totals;
  }

  /** 可 JSON 序列化的中间状态（Map 转数组；null 键直接用 JSON null 表示）。 */
  toState() {
    const encode = (m) =>
      [...m.entries()].map(([key, acc]) => ({
        key, // null 序列化为 null；空字符串序列化为 ""，天然区分
        count: acc.count,
        sum: acc.sum,
        seenNonNull: acc.seenNonNull,
      }));
    return {
      version: 1,
      strategy: this.strategy,
      internerSnapshot: [...this.interner.idToText],
      groups: encode(this.groups),
      committed: [...this.committed.entries()].map(([batchId, e]) => ({
        batchId,
        hash: e.hash,
        rowCount: e.rowCount,
        counters: e.counters,
        localGroups: encode(e.localGroups),
        receivedAt: e.receivedAt,
      })),
    };
  }

  static fromState(state, opts = {}) {
    if (state?.version !== 1) throw new TypeError('无法识别的状态格式（version 应为 1）');
    const agg = new BatchGroupingAggregator({ strategy: state.strategy, ...opts });
    for (const text of state.internerSnapshot ?? []) agg.interner.intern(text);
    agg.groups = decodeKeyedGroups(state.groups);
    agg.committed = new Map(
      state.committed.map((e) => [
        e.batchId,
        {
          hash: e.hash,
          rowCount: e.rowCount,
          counters: e.counters,
          localGroups: decodeKeyedGroups(e.localGroups),
          receivedAt: e.receivedAt,
        },
      ]),
    );
    return agg;
  }
}

/** 把序列化的组数组还原为 Map（null 键还原为 NULL 组）。 */
function decodeKeyedGroups(entries) {
  /** @type {Map<string|null, Acc>} */
  const m = new Map();
  for (const e of entries) {
    m.set(e.key, { count: e.count, sum: e.sum, seenNonNull: e.seenNonNull });
  }
  return m;
}
