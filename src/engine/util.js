// 确定性随机数与 FNV-1a 哈希，浏览器与 Node 同构（无平台依赖）。

/**
 * 可种子化的确定性 PRNG（mulberry32），用于生成可复现的随机批次与随机化测试。
 * @param {number} seed 32 位整数种子
 * @returns {() => number} 每次返回 [0,1) 的伪随机数
 */
export function createRng(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * FNV-1a 32 位字符串哈希（非加密用途，仅做内容指纹与冲突检测）。
 * @param {string} str
 * @returns {number} 无符号 32 位整数
 */
export function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    // codePointAt 正确处理代理对；同一字符串永远得到同一码点序列
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * @param {number} h
 * @returns {string} 8 位小写十六进制
 */
export function hex32(h) {
  return (h >>> 0).toString(16).padStart(8, '0');
}
