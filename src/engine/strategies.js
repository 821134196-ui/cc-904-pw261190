// 三种字典解码策略。它们消费同一个批次、写入同结构的增量（delta），
// 因此结果必须逐组完全一致；区别只在“字典槽位 -> 全局文本 id”的转换时机
// 与次数，代价由 counters 如实记录，供界面与基准测试对比。
//
// delta 结构：Map<groupKey, Acc>
//   groupKey: string（文本内容，含空串 ""）或 null（SQL NULL 组）
//   Acc: { count, sum, seenNonNull }
//
// counters 语义：
//   slotReads        读取 dictionary[slot] 的次数
//   internerLookups  调用 interner.intern 的次数（全局 Map 查找）
//   internMisses     实际新建全局文本 id 的次数（真正的新文本）
//   internHits       internerLookups - internMisses
//   groupUpdates     行级组累加次数（恒等于行数）
//   groupInserts     delta 中新建组的次数
//   nullRows         NULL 行数

/**
 * 把一行累加进 delta。
 * @param {Map<string|null, {count:number, sum:number, seenNonNull:boolean}>} delta
 * @param {string|null} groupKey
 * @param {number|null} measure
 */
function accumulate(delta, groupKey, measure) {
  let acc = delta.get(groupKey);
  let inserted = false;
  if (acc === undefined) {
    acc = { count: 0, sum: 0, seenNonNull: false };
    delta.set(groupKey, acc);
    inserted = true;
  }
  acc.count += 1;
  if (measure !== null && typeof measure === 'number') {
    acc.sum += measure;
    acc.seenNonNull = true;
  }
  return inserted;
}

function makeCounters(strategy, batch) {
  return {
    strategy,
    rows: batch.keys.length,
    dictionarySlots: batch.dictionary.length,
    distinctSlotsUsed: 0,
    slotReads: 0,
    internerLookups: 0,
    internMisses: 0,
    internHits: 0,
    groupUpdates: 0,
    groupInserts: 0,
    nullRows: 0,
  };
}

function intern(interner, text, counters) {
  const before = interner.size;
  const id = interner.intern(text);
  counters.internerLookups += 1;
  if (interner.size > before) counters.internMisses += 1;
  else counters.internHits += 1;
  return id;
}

/**
 * 策略一（逐行基准 / rowwise）：每行读到槽位才取字典文本、查全局驻留表。
 * 不做任何槽位缓存——同一槽位出现 N 次就做 N 次字典读取与 N 次全局查找。
 * 这是语义最直白的参考实现，另外两条快路径必须与它产出相同结果。
 */
export function processRowwise(batch, interner) {
  const counters = makeCounters('rowwise', batch);
  /** @type {Map<string|null, {count:number, sum:number, seenNonNull:boolean}>} */
  const delta = new Map();
  const used = new Set();
  const { dictionary, keys, measures } = batch;

  for (let i = 0; i < keys.length; i += 1) {
    const slot = keys[i];
    let groupKey;
    if (slot === null) {
      counters.nullRows += 1;
      groupKey = null; // NULL 组：独立于任何字典项，天然与 "" 区分
    } else {
      used.add(slot);
      counters.slotReads += 1;
      const text = dictionary[slot];
      intern(interner, text, counters); // 基准不缓存，逐行都查
      groupKey = text; // 以文本内容为组键，跨批次自动同组
    }
    if (accumulate(delta, groupKey, measures[i])) counters.groupInserts += 1;
    counters.groupUpdates += 1;
  }
  counters.distinctSlotsUsed = used.size;
  return { delta, counters };
}

/**
 * 策略二（按需转换 / lazy，快路径）：只转换行里真正出现过的槽位，
 * 每个槽位最多转换一次（slotCache 命中后连全局 Map 都不再查）；
 * 字典里大量“从不被引用”的填充槽位完全不付费。
 */
export function processLazy(batch, interner) {
  const counters = makeCounters('lazy', batch);
  const delta = new Map();
  const { dictionary, keys, measures } = batch;
  /** @type {Map<number, string>} 槽位号 -> 文本（本批次内缓存） */
  const slotCache = new Map();

  for (let i = 0; i < keys.length; i += 1) {
    const slot = keys[i];
    let groupKey;
    if (slot === null) {
      counters.nullRows += 1;
      groupKey = null;
    } else {
      let text = slotCache.get(slot);
      if (text === undefined) {
        counters.slotReads += 1;
        text = dictionary[slot];
        slotCache.set(slot, text);
        intern(interner, text, counters);
      }
      groupKey = text;
    }
    if (accumulate(delta, groupKey, measures[i])) counters.groupInserts += 1;
    counters.groupUpdates += 1;
  }
  counters.distinctSlotsUsed = slotCache.size;
  return { delta, counters };
}

/**
 * 策略三（整字典转换 / full）：先把整个字典的每个槽位都转换成全局 id，
 * 再用一次连续行扫描累加。字典巨大而只用少量值时，填充槽位的转换全部
 * 白付；但行扫描阶段不再触碰字典，顺序访问对缓存友好。
 */
export function processFullDictionary(batch, interner) {
  const counters = makeCounters('full', batch);
  const delta = new Map();
  const { dictionary, keys, measures } = batch;

  // 预转换整字典（含永不使用的填充项）：槽位 -> 全局文本 id
  const globalIds = new Array(dictionary.length);
  const used = new Set();
  for (let slot = 0; slot < dictionary.length; slot += 1) {
    counters.slotReads += 1;
    globalIds[slot] = intern(interner, dictionary[slot], counters);
  }
  for (let i = 0; i < keys.length; i += 1) {
    const slot = keys[i];
    let groupKey;
    if (slot === null) {
      counters.nullRows += 1;
      groupKey = null;
    } else {
      used.add(slot);
      // 行扫描只走预转换好的 id，再取回文本作为组键（与另两条路径同构）
      groupKey = interner.idToText[globalIds[slot]];
    }
    if (accumulate(delta, groupKey, measures[i])) counters.groupInserts += 1;
    counters.groupUpdates += 1;
  }
  counters.distinctSlotsUsed = used.size;
  return { delta, counters };
}

export const STRATEGIES = {
  rowwise: processRowwise,
  lazy: processLazy,
  full: processFullDictionary,
};
