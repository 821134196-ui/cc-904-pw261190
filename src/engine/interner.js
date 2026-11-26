// 跨批次字符串驻留（dictionary interning）。
//
// 各批次自带字典，且字典之间的顺序可能完全不同；不同批次里的同一文本
// 必须落到同一组。因此聚合状态以文本内容为键（Map 按值比较字符串），
// 而不是以批次内的字典槽位号为键。本模块把“文本 -> 稳定整数 id”的
// 映射集中管理，调试与序列化时可以看到全局 id。

export class StringInterner {
  constructor() {
    /** @type {Map<string, number>} 文本 -> 全局 id */
    this.textToId = new Map();
    /** @type {Array<string>} 全局 id -> 文本（id 即下标） */
    this.idToText = [];
  }

  /**
   * 驻留一个字符串，返回它在全局的稳定 id。同一文本在任意批次中
   * 调用都得到相同 id。
   * @param {string} text
   * @returns {number}
   */
  intern(text) {
    let id = this.textToId.get(text);
    if (id === undefined) {
      id = this.idToText.length;
      this.idToText.push(text);
      this.textToId.set(text, id);
    }
    return id;
  }

  /**
   * 只读查询；未驻留过返回 undefined。
   * @param {string} text
   * @returns {number | undefined}
   */
  lookup(text) {
    return this.textToId.get(text);
  }

  get size() {
    return this.idToText.length;
  }
}
