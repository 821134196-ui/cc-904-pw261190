// 界面逻辑。引擎是同构 ESM：本地模式直接在浏览器里跑同一份代码；
// 勾选“经服务端 API 投递”后，新建的会话改为通过 /api/* 由 Node 端执行。

import { BatchGroupingAggregator } from '/engine/aggregator.js';
import { generateBatch } from '/engine/batch.js';
import { runBenchmark } from '/engine/benchmark.js';

const $ = (id) => document.getElementById(id);

/** id -> { label, strategy, agg?, serverId?, rawBatches: object[] } */
const sessions = new Map();
let activeId = null;
let lastBatch = null;
let apiAvailable = false;

// ---------- 日志 ----------
function log(level, msg) {
  const box = $('log');
  const e = document.createElement('div');
  e.className = `log-entry ${level}`;
  e.innerHTML = `<span class="t">${new Date().toLocaleTimeString()}</span> ${escapeHtml(msg)}`;
  box.prepend(e);
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    headers: { 'content-type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(data.error ?? `HTTP ${res.status}`);
    err.code = data.code;
    throw err;
  }
  return data;
}

// ---------- 会话管理 ----------
async function newSession() {
  const strategy = $('strategy-select').value;
  const onConflict = $('conflict-select').value;
  const useServer = $('server-mode').checked && apiAvailable;
  const id = `ui-${sessions.size + 1}-${Math.random().toString(36).slice(2, 7)}`;
  const rec = { label: id, strategy, onConflict, rawBatches: [], server: useServer };

  if (useServer) {
    const view = await api('/api/sessions', { method: 'POST', body: { strategy, onConflict } });
    rec.serverId = view.sessionId;
    log('info', `新建服务端会话 ${rec.serverId}（策略 ${strategy}）`);
  } else {
    rec.agg = new BatchGroupingAggregator({ strategy, onConflict });
    log('info', `新建本地会话 ${id}（策略 ${strategy}）`);
  }
  sessions.set(id, rec);
  activeId = id;
  render();
}

function active() {
  return sessions.get(activeId);
}

// ---------- 批次生成与提交 ----------
function formBatchOpts(batchId) {
  return {
    batchId,
    rows: Number($('in-rows').value),
    usedValues: Math.max(1, Number($('in-used').value)),
    dictionarySize: Math.max(1, Number($('in-dict-size').value)),
    nullRatio: Number($('in-null-ratio').value),
    emptyStringRatio: $('in-empty').checked ? 0.5 : 0,
    seed: Number($('in-seed').value),
    measures: $('in-measures').checked,
    prefix: $('in-prefix').value,
  };
}

function previewBatch(batch) {
  const usedSlots = new Set(batch.keys.filter((k) => k !== null));
  const nullRows = batch.keys.filter((k) => k === null).length;
  const textOfSlot = [...usedSlots].map((s) => `槽 ${s} → ${batch.dictionary[s] === '' ? '""' : JSON.stringify(batch.dictionary[s])}`);
  $('batch-json').value = JSON.stringify(batch, null, 2);
  $('batch-preview').classList.remove('muted');
  $('batch-preview').textContent =
    `batchId=${batch.batchId}  行数=${batch.keys.length}  字典槽位=${batch.dictionary.length}  ` +
    `实际用到=${usedSlots.size}  NULL 行=${nullRows}\n被引用槽位:\n${textOfSlot.join('\n')}`;
}

function doGenerate() {
  const batchId = $('in-batch-id').value.trim() || `b${Date.now() % 1e5}`;
  lastBatch = generateBatch(formBatchOpts(batchId));
  previewBatch(lastBatch);
  log('info', `生成批次 ${batchId}：字典 ${lastBatch.dictionary.length} 槽，行 ${lastBatch.keys.length}`);
}

async function submitBatch(batch, note = '') {
  const rec = active();
  if (!rec) throw new Error('请先新建会话');
  if (rec.server) {
    const view = await api(`/api/sessions/${rec.serverId}/batches`, { method: 'POST', body: { batch } });
    log(view.receipt.skipped ? 'warn' : 'ok',
      `[API] 提交 ${batch.batchId}${note}：${view.receipt.skipped ? '幂等跳过，未重复计算' : `已提交 ${view.receipt.rows} 行，指纹 ${view.receipt.hash}`}`);
  } else {
    const receipt = rec.agg.addBatch(batch);
    log(receipt.skipped ? 'warn' : 'ok',
      `提交 ${batch.batchId}${note}：${receipt.skipped ? '幂等跳过，未重复计算' : `已提交 ${receipt.rows} 行，指纹 ${receipt.hash}`}`);
  }
  if (!note) rec.rawBatches.push(structuredClone(batch));
  render();
}

function mutateSameId(batch) {
  // 相同 batchId、改动一行内容 -> 内容指纹必然不同
  const b = structuredClone(batch);
  const i = Math.floor(b.keys.length / 2) || 0;
  b.keys[i] = b.keys[i] === null ? 0 : (b.keys[i] + 1) % b.dictionary.length;
  return b;
}

// ---------- 状态合并 ----------
async function exportState() {
  const rec = active();
  if (!rec) return;
  let state;
  if (rec.server) state = await api(`/api/sessions/${rec.serverId}/state`);
  else state = rec.agg.toState();
  $('state-json').value = JSON.stringify(state);
  log('info', `导出会话 ${rec.label} 的中间状态：${state.committed.length} 个已提交批次`);
}

async function mergeState(twice = false) {
  const rec = active();
  if (!rec) return;
  const state = JSON.parse($('state-json').value);
  const run = async () => {
    if (rec.server) {
      return api(`/api/sessions/${rec.serverId}/merge`, { method: 'POST', body: { state } });
    }
    return { merge: rec.agg.merge(state) };
  };
  const r1 = await run();
  log(r1.merge.applied === 0 && r1.merge.skipped > 0 ? 'warn' : 'ok',
    `合并状态：新应用 ${r1.merge.applied} 批，已提交跳过 ${r1.merge.skipped} 批${r1.merge.conflicts.length ? `，冲突 ${r1.merge.conflicts.length}` : ''}`);
  if (twice) {
    const r2 = await run();
    log(r2.merge.applied === 0 ? 'ok' : 'err',
      `再次合并同一状态：应用 ${r2.merge.applied}、跳过 ${r2.merge.skipped}（期望全跳过，结果不变）`);
  }
  render();
}

// ---------- 基准 ----------
async function benchmark() {
  const rec = active();
  if (!rec || rec.rawBatches.length === 0) {
    log('err', '当前会话还没有批次，先投递至少一个批次');
    return;
  }
  const iterations = Number($('bench-iters').value);
  let report;
  if (rec.server) {
    report = await api('/api/benchmark', {
      method: 'POST',
      body: { batches: rec.rawBatches, iterations },
    });
  } else {
    report = runBenchmark(rec.rawBatches, { iterations });
  }
  const verdict = $('bench-verdict');
  verdict.className = `verdict ${report.identical ? 'ok' : 'bad'}`;
  verdict.textContent = report.identical
    ? `✔ 三策略逐组结果完全一致 · 最快：${report.winner.strategy}（${report.winner.medianMs} ms）`
    : '✘ 结果不一致！';
  log(report.identical ? 'ok' : 'err',
    `基准核对：${report.identical ? '一致' : '不一致'}；rowwise=${report.strategies.rowwise.medianMs}ms ` +
    `lazy=${report.strategies.lazy.medianMs}ms full=${report.strategies.full.medianMs}ms`);
  renderBench(report);
}

function renderBench(report) {
  const tbody = $('bench-table').querySelector('tbody');
  tbody.innerHTML = '';
  const names = { rowwise: 'rowwise 逐行基准', lazy: 'lazy 按需转换', full: 'full 整字典转换' };
  for (const s of ['rowwise', 'lazy', 'full']) {
    const c = report.strategies[s].counters;
    const tr = document.createElement('tr');
    if (report.winner.strategy === s) tr.className = 'winner';
    tr.innerHTML = `
      <td>${names[s]}${report.winner.strategy === s ? ' 🏆' : ''}</td>
      <td class="num">${report.strategies[s].medianMs}</td>
      <td class="num">${c.slotReads}</td>
      <td class="num">${c.internerLookups}</td>
      <td class="num">${c.internHits} / ${c.internMisses}</td>
      <td class="num">${c.nullRows}</td>
      <td class="num">${c.groupInserts}</td>`;
    tbody.appendChild(tr);
  }
}

// ---------- 渲染 ----------
function render() {
  // 会话 chips
  const box = $('sessions');
  box.innerHTML = '';
  for (const [id, rec] of sessions) {
    const chip = document.createElement('div');
    chip.className = `session-chip${id === activeId ? ' active' : ''}`;
    const n = rec.server ? rec.serverId : rec.label;
    chip.innerHTML = `<span>${rec.server ? '☁️' : '🖥️'} <b>${escapeHtml(n)}</b> · ${rec.strategy}</span>
      <span class="meta">${rec.rawBatches.length} 批</span>`;
    chip.onclick = () => { activeId = id; render(); };
    box.appendChild(chip);
  }

  const rec = active();
  if (!rec) {
    $('counters').innerHTML = '';
    $('groups-table').querySelector('tbody').innerHTML = '';
    return;
  }
  // 结果（本地直接取；服务端视图已在每次调用返回，这里补一次 GET 保证切换会话时同步）
  refreshView(rec).catch((e) => log('err', `刷新视图失败：${e.message}`));
}

async function refreshView(rec) {
  let view;
  if (rec.server) {
    view = await api(`/api/sessions/${rec.serverId}`);
  } else {
    view = { counters: rec.agg.counterTotals(), results: rec.agg.results(), committedBatches: [...rec.agg.committed.keys()] };
  }
  renderCounters(view.counters);
  renderGroups(view.results);
}

function renderCounters(c) {
  const items = [
    ['已提交批次', c.batches], ['总行数', c.rows], ['全局文本数', c.internedTexts],
    ['字典槽位读取', c.slotReads], ['驻留查找', c.internerLookups], ['命中 / 新建', `${c.internHits} / ${c.internMisses}`],
    ['用到的槽位', c.distinctSlotsUsed], ['组更新', c.groupUpdates], ['NULL 行', c.nullRows],
  ];
  $('counters').innerHTML = items.map(([k, v]) => `<div class="stat"><div class="v">${v}</div><div class="k">${k}</div></div>`).join('');
}

function renderGroups(rows) {
  const tbody = $('groups-table').querySelector('tbody');
  tbody.innerHTML = '';
  rows.forEach((r, i) => {
    const isNull = r.groupKey === null;
    const isEmpty = !isNull && r.groupKey === '';
    const badge = isNull
      ? '<span class="badge null">NULL</span>'
      : isEmpty
        ? '<span class="badge empty">空字符串</span>'
        : '<span class="badge text">文本</span>';
    const key = isNull ? '∅' : isEmpty ? '""' : `<span class="key-text">${escapeHtml(r.groupKey)}</span>`;
    const tr = document.createElement('tr');
    tr.innerHTML = `<td class="num">${i + 1}</td><td>${key}</td><td>${badge}</td>
      <td class="num">${r.count}</td><td class="num">${r.sum === null ? 'NULL' : r.sum}</td>`;
    tbody.appendChild(tr);
  });
}

// ---------- 示例 ----------
function fillSample() {
  const sample = {
    batchId: 'demo-A',
    dictionary: ['apple', 'banana', 'cherry', ''],
    keys: [0, 1, 0, 3, null, 2, null, 1],
    measures: [10, 20, null, 5, 7, 9, null, 1],
  };
  $('batch-json').value = JSON.stringify(sample, null, 2);
  log('info', '已填入示例：注意 NULL（keys 里的 null）与空字符串（槽 3）同时存在');
}

// ---------- 事件绑定 ----------
$('new-session-btn').onclick = () => newSession().catch((e) => log('err', e.message));
$('gen-btn').onclick = () => { try { doGenerate(); } catch (e) { log('err', e.message); } };
$('submit-btn').onclick = async () => {
  try {
    const batch = JSON.parse($('batch-json').value);
    await submitBatch(batch);
  } catch (e) { log('err', e.message); }
};
$('submit-dup-btn').onclick = async () => {
  try {
    const batch = JSON.parse($('batch-json').value);
    await submitBatch(structuredClone(batch), '（重复提交）');
  } catch (e) { log('err', e.message); }
};
$('conflict-btn').onclick = async () => {
  try {
    const batch = JSON.parse($('batch-json').value);
    const evil = mutateSameId(batch);
    previewBatch(evil);
    await submitBatch(evil, '（同 id 改内容）');
  } catch (e) { log('err', `冲突被拦截：${e.message}${e.code ? ` [${e.code}]` : ''}`); render(); }
};
$('apply-json-btn').onclick = () => {
  try { lastBatch = JSON.parse($('batch-json').value); log('ok', '已应用手工编辑的批次 JSON'); }
  catch (e) { log('err', `JSON 解析失败：${e.message}`); }
};
$('sample-btn').onclick = fillSample;
$('export-btn').onclick = () => exportState().catch((e) => log('err', e.message));
$('merge-btn').onclick = () => mergeState(false).catch((e) => log('err', e.message));
$('merge-twice-btn').onclick = () => mergeState(true).catch((e) => log('err', e.message));
$('bench-btn').onclick = () => benchmark().catch((e) => log('err', e.message));
$('clear-log-btn').onclick = () => { $('log').innerHTML = ''; };

// ---------- 启动 ----------
(async function boot() {
  try {
    const res = await fetch('/api/sessions/__probe__');
    // 404 表示服务在线、路由正常（无此会话）；网络失败才是离线
    apiAvailable = res.ok || res.status === 404;
  } catch {
    apiAvailable = false;
  }
  const st = $('api-status');
  st.className = `api-status ${apiAvailable ? 'ok' : 'off'}`;
  st.textContent = apiAvailable
    ? '服务端 API 在线：可勾选“经服务端 API 投递”走 Node 端同一引擎'
    : '离线模式：全部在浏览器内用同构引擎计算';
  log('info', '界面就绪。先“新建会话”，再生成/投递字典批次。');
  newSession().catch((e) => log('err', e.message));
})();
