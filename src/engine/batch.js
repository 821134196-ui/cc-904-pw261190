// 字典编码批次的数据模型：校验、内容指纹、随机生成。
//
// 批次结构：
// {
//   batchId: string,              // 批次标识（合并时按此去重）
//   dictionary: string[],         // 批次本地字典，槽位号 = 数组下标；
//                                 // 空串 "" 是合法字典项，与 NULL 无关
//   keys: (number|null)[],        // 每行的分组键：字典槽位号，或 null（SQL NULL）
//   measures: (number|null)[]     // 可选：每行的度量值（SUM 用），null 为 NULL 度量
// }

import { createRng, fnv1a32, hex32 } from './util.js';

/**
 * 校验一个批次对象，规范化后返回浅拷贝（measures 缺省补 null）。
 * @param {any} batch
 * @returns {{batchId: string, dictionary: string[], keys: Array<number|null>, measures: Array<number|null>}}
 */
export function validateBatch(batch) {
  if (batch === null || typeof batch !== 'object') {
    throw new TypeError('批次必须是对象');
  }
  const { batchId, dictionary, keys } = batch;
  if (typeof batchId !== 'string' || batchId.length === 0) {
    throw new TypeError('batchId 必须是非空字符串');
  }
  if (!Array.isArray(dictionary) || dictionary.some((d) => typeof d !== 'string')) {
    throw new TypeError(`批次 ${batchId} 的 dictionary 必须是字符串数组（空串也是合法项）`);
  }
  if (!Array.isArray(keys)) {
    throw new TypeError(`批次 ${batchId} 的 keys 必须是数组`);
  }
  const n = keys.length;
  for (let i = 0; i < n; i += 1) {
    const k = keys[i];
    if (k !== null && (!Number.isInteger(k) || k < 0 || k >= dictionary.length)) {
      throw new RangeError(
        `批次 ${batchId} 第 ${i} 行的键 ${String(k)} 越界（字典长度 ${dictionary.length}）；null 表示 NULL`,
      );
    }
  }
  let measures = batch.measures;
  if (measures === undefined) {
    measures = new Array(n).fill(null);
  } else if (!Array.isArray(measures) || measures.length !== n) {
    throw new TypeError(`批次 ${batchId} 的 measures 长度必须与 keys 一致（${n}）`);
  } else {
    for (let i = 0; i < n; i += 1) {
      const m = measures[i];
      if (m !== null && typeof m !== 'number') {
        throw new TypeError(`批次 ${batchId} 第 ${i} 行的度量必须是 number 或 null`);
      }
    }
  }
  return { batchId, dictionary: [...dictionary], keys: [...keys], measures: [...measures] };
}

/**
 * 计算批次内容指纹。指纹只依赖内容，不依赖字典顺序之外的偶然因素：
 * 字典按槽位序列、键按行序列、度量按行序列全部参与，因此两个内容
// 相同的批次（同字典、同键、同度量）指纹相同，任何一行变化指纹都变。
 * @param {{batchId: string, dictionary: string[], keys: Array<number|null>, measures: Array<number|null>}} batch
 * @returns {string} 形如 "fnv1a-xxxxxxxx" 的十六进制指纹
 */
export function hashBatch(batch) {
  const b = validateBatch(batch);
  let h = fnv1a32(b.batchId);
  const mix = (s) => {
    h = Math.imul(h ^ fnv1a32(s), 0x01000193);
  };
  mix(`dict:${b.dictionary.length}`);
  for (const d of b.dictionary) mix(d);
  mix(`rows:${b.keys.length}`);
  for (let i = 0; i < b.keys.length; i += 1) {
    // null 与 0 必须区分：前缀 N / K
    mix(b.keys[i] === null ? 'N' : `K${b.keys[i]}`);
  }
  for (let i = 0; i < b.measures.length; i += 1) {
    const m = b.measures[i];
    mix(m === null ? 'N' : `M${m}`);
  }
  return `fnv1a-${hex32(h >>> 0)}`;
}

/**
 * 生成随机字典编码批次，用于压测与界面演示。
 *
 * 关键场景：dictionarySize 可以很大（例如 100000 个槽位），但行里
 * 实际只引用 usedValues 个值，用来对比“整字典转换”与“按需转换”。
 *
 * @param {object} opts
 * @param {string} opts.batchId
 * @param {number} [opts.rows=1000]            行数
 * @param {number} [opts.usedValues=8]         实际出现的不同非 NULL 文本数
 * @param {number} [opts.dictionarySize]       字典总槽位数（缺省 = usedValues + 大量填充）
 * @param {number} [opts.nullRatio=0.1]        NULL 行比例（0..1）
 * @param {number} [opts.emptyStringRatio=0.1] 已选文本里空串 "" 的比例（验证 NULL ≠ 空串）
 * @param {number} [opts.seed=1]               随机种子（同种子可复现）
 * @param {boolean} [opts.measures=false]      是否生成度量列
 * @param {string} [opts.prefix]               文本前缀（让多批次文本部分重叠）
 * @param {(rng:()=>number)=>string} [opts.wordFn] 自定义词生成
 */
export function generateBatch(opts) {
  const {
    batchId,
    rows = 1000,
    usedValues = 8,
    nullRatio = 0.1,
    emptyStringRatio = 0.1,
    seed = 1,
    measures = false,
    prefix = '',
  } = opts;
  if (!Number.isInteger(rows) || rows < 0) throw new RangeError('rows 必须是非负整数');
  if (usedValues < 1) throw new RangeError('usedValues 至少为 1');
  const rng = createRng(seed);

  // 1) 实际会被引用的文本（同一批次内唯一）
  const used = [];
  const wordFn = opts.wordFn ?? ((r) => Math.floor(r() * 1e9).toString(36));
  for (let i = 0; i < usedValues; ) {
    let w;
    if (i === 0 && emptyStringRatio > 0) {
      w = ''; // 第一个槽位固定放一个空串，保证空串场景稳定出现
    } else {
      w = prefix + wordFn(rng);
    }
    if (!used.includes(w)) {
      used.push(w);
      i += 1;
    }
  }

  // 2) 构建大字典：真实值放在随机槽位上，其余填“只存在于字典、从不被引用”的填充项
  const targetSize = Math.max(opts.dictionarySize ?? usedValues * 1000, usedValues);
  const dictionary = new Array(targetSize);
  const usedSlots = new Set();
  // 洗牌选槽位
  const slotOrder = [...dictionary.keys()];
  for (let i = slotOrder.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [slotOrder[i], slotOrder[j]] = [slotOrder[j], slotOrder[i]];
  }
  used.forEach((text, idx) => {
    const slot = slotOrder[idx];
    dictionary[slot] = text;
    usedSlots.add(slot);
  });
  let filler = 0;
  for (let i = 0; i < targetSize; i += 1) {
    if (!usedSlots.has(i)) {
      // 填充项保证不与真实文本重复
      let w;
      do {
        w = `${prefix}__filler_${filler}`;
        filler += 1;
      } while (used.includes(w));
      dictionary[i] = w;
    }
  }

  // 3) 生成行：NULL / 空串 / 普通文本都要出现
  const keys = new Array(rows);
  const measuresOut = measures ? new Array(rows) : undefined;
  const textSlots = [...usedSlots];
  for (let i = 0; i < rows; i += 1) {
    if (rng() < nullRatio) {
      keys[i] = null;
    } else {
      keys[i] = textSlots[Math.floor(rng() * textSlots.length)];
    }
    if (measures) {
      measuresOut[i] = rng() < 0.05 ? null : Math.floor(rng() * 100);
    }
  }
  return measuresOut
    ? { batchId, dictionary, keys, measures: measuresOut }
    : { batchId, dictionary, keys };
}
