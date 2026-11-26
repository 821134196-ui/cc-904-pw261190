# 批次分组聚合算子（字典编码批次 · 多策略解码 · 幂等合并）

面向“每个批次自带字典、批次间字典顺序可能完全不同”的分组聚合场景。
零第三方依赖，引擎代码同构（Node 与浏览器跑同一份 ESM）。

## 要解决的问题与对应保证

| 需求 | 实现方式 | 对应测试 |
| --- | --- | --- |
| 各批次字典顺序可能完全不同 | 组键以**文本内容**为准，批次内槽位号只在解码瞬间使用；`StringInterner` 给相同文本分配全局唯一 id | `跨批次：不同字典顺序下相同文本进入同一组` |
| 相同文本跨批次进入同一组 | 全局驻留表 `textToId` + 以内容为键的 `Map`，与批次/槽位无关 | 随机化属性测试（40 组随机批次序列） |
| NULL 组与空字符串保持区分 | `null` 是独立组键（SQL NULL，不进字典、不驻留）；`""` 是普通字典文本组。序列化时分别是 JSON `null` 与 `""` | `NULL 组与空字符串组保持区分` |
| 合并中间状态不重复算已提交批次 | 每批次按 `batchId` 登记、按 FNV-1a **内容指纹**校验；`merge` 只 fold 未登记批次，重复合并整个状态也零变化 | `合并中间状态…`、`重复提交同一批次幂等` |
| 批次字典很大但只用到少量值 | 提供 `rowwise` / `lazy` / `full` 三种解码策略，计数器如实记录代价 | `大字典少量取值…` |
| 快路径与逐行基准结果相同 | `runBenchmark` 同输入跑三策略并逐组比对；测试与界面都断言 `identical === true` | 随机化属性测试 |

## 三种解码策略

- **rowwise（逐行基准）**：每行读取槽位 → 查字典 → 查全局驻留表，无任何缓存。
  语义最直白的参考实现，槽位出现 N 次就做 N 次字典读取与 N 次全局查找。
- **lazy（按需转换，快路径）**：只转换行里真正出现的槽位，每个槽位在本批次内最多
  转换一次（`slotCache` 命中后连全局 Map 都不再查）。字典里大量从不被引用的填充槽位完全不付费。
- **full（整字典转换）**：先把整个字典每个槽位都预转换成全局 id，再做连续行扫描。
  字典巨大而用量稀疏时，填充槽位的转换全部白付；适合“字典小、命中率高”的相反场景。

实测（3 批 × 字典 50000 槽、每批只引用 6 个文本，`node scripts/demo.mjs`）：

```
策略                    中位ms    槽位读取     驻留查找
rowwise 逐行基准         40.2       5801        5801
lazy 按需转换            32.8         18          18
full 整字典转换          49.9     150000      150000
三策略逐组结果一致：是
```

## 目录结构

```
src/engine/
  util.js         确定性 PRNG、FNV-1a 内容哈希（Node/浏览器同构）
  interner.js     全局字符串驻留：文本 -> 稳定整数 id
  batch.js        批次校验、内容指纹、随机批次生成（支持大字典+少量取值）
  strategies.js   rowwise / lazy / full 三种解码策略，输出同构 delta 与代价计数器
  aggregator.js   聚合算子：幂等提交、冲突策略、状态合并/序列化、结果输出
  benchmark.js    同输入三策略基准 + 逐组一致性核对
src/server/
  server.js       零依赖 HTTP 服务：静态页面 + REST API
web/
  index.html      三栏界面：投递/结果核对/日志
  app.js          浏览器端直接跑同构引擎，也可切换为服务端 API
  styles.css
test/
  aggregator.test.js  node:test 单元 + 随机化属性测试（12 个用例）
scripts/
  demo.mjs        终端代价对比与语义演示
  api-smoke.mjs   REST 端到端冒烟（26 项检查）
```

## 运行

```bash
npm test                 # 单元测试（node:test，无需依赖）
npm start                # 界面与 API，默认 http://localhost:8080 （PORT 可覆盖）
node scripts/demo.mjs    # 终端演示
node scripts/api-smoke.mjs   # 服务起来后的 API 端到端核对
```

## 界面能做什么

1. 新建本地会话（浏览器内跑引擎）或勾选“经服务端 API 投递”走 Node 端同一引擎。
2. 生成/手工编辑字典批次：可指定巨大的字典槽位数与很少的实际取值，调节 NULL 比例、
   是否含空字符串、文本前缀（制造跨批次重叠）。
3. 一键重复提交（看幂等跳过）、同 id 改内容（看冲突拦截，支持 throw/ignore/replace）。
4. 导出/导入中间状态并合并，可连合两次验证“已提交批次不重复算”。
5. 分组结果表用徽章区分 `NULL` / `空字符串` / 普通文本；代价面板展示槽位读取、
   驻留命中/新建、NULL 行等计数器。
6. 基准面板同输入跑三策略，给出中位耗时与各项代价，并显式标注结果是否逐组一致。

## REST API

| 方法与路径 | 作用 |
| --- | --- |
| `POST /api/sessions` | 创建会话 `{strategy, onConflict?}` |
| `POST /api/sessions/:id/batches` | 提交批次 `{batch}`，返回回执（含 `skipped` 与计数器） |
| `GET  /api/sessions/:id/results` | 分组结果 + 计数器汇总 |
| `GET  /api/sessions/:id/state` | 可 JSON 序列化的中间状态 |
| `POST /api/sessions/:id/merge` | 合并外部状态 `{state}`，返回 `{applied, skipped, conflicts}` |
| `POST /api/generate-batch` | 随机批次生成 |
| `POST /api/benchmark` | 无状态三策略基准与一致性核对 |

批次格式：

```json
{
  "batchId": "A",
  "dictionary": ["apple", "banana", ""],
  "keys": [0, 1, null, 2],
  "measures": [10, null, 7, 3]
}
```

`keys` 中 `null` 表示 SQL NULL（与字典槽位 2 的空字符串 `""` 是两个不同的组）；
`measures` 可省略，SUM 忽略 NULL 度量，全 NULL 组的 SUM 输出 `null`。

## 语义细节

- **结果排序**：NULL 组在最前（`NULLS FIRST`），其余按字符串码点序，不依赖运行时 locale。
- **冲突策略**：同 `batchId` 不同内容指纹时，`throw`（默认，返回 409）/ `ignore`（保留旧值）/
  `replace`（先扣减旧批次贡献再提交新批次）。
- **合并结合律**：`merge` 以内容指纹去重，合并顺序、合并次数不影响最终结果。
- **指纹**：FNV-1a 覆盖字典、每行键值（NULL 与槽位 0 带不同前缀）与度量，任一行变化指纹即变。
