// 零依赖 HTTP 服务：静态页面 + 无状态 REST API（引擎本身是同构 ESM，
// 浏览器可直接 import；服务端 API 同样跑同一份引擎代码，便于 curl 核对）。

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize } from 'node:path';

import { BatchGroupingAggregator, BatchConflictError } from '../engine/aggregator.js';
import { generateBatch } from '../engine/batch.js';
import { runBenchmark } from '../engine/benchmark.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, '..', '..', 'web');
const PORT = Number(process.env.PORT ?? 8080);

/** sessionId -> BatchGroupingAggregator */
const sessions = new Map();
let seq = 0;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': MIME['.json'] });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function getSession(id) {
  const agg = sessions.get(id);
  if (!agg) {
    const err = new Error(`会话 ${id} 不存在`);
    err.status = 404;
    throw err;
  }
  return agg;
}

function sessionView(id) {
  const agg = sessions.get(id);
  return {
    strategy: agg.strategy,
    committedBatches: [...agg.committed.keys()],
    counters: agg.counterTotals(),
    results: agg.results(),
  };
}

async function serveStatic(req, res, pathname) {
  // 浏览器直接 import 同构引擎：/engine/* -> src/engine/*
  const enginePrefix = '/engine/';
  const baseDir = pathname.startsWith(enginePrefix)
    ? join(__dirname, '..', 'engine')
    : PUBLIC_DIR;
  const rel = pathname.startsWith(enginePrefix) ? pathname.slice(enginePrefix.length - 1) : pathname;
  const path = rel === '/' ? '/index.html' : rel;
  const filePath = normalize(join(baseDir, path));
  if (!filePath.startsWith(baseDir)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  try {
    const data = await readFile(filePath);
    const ext = filePath.slice(filePath.lastIndexOf('.'));
    res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;

  if (!pathname.startsWith('/api/')) return serveStatic(req, res, pathname);

  try {
    if (req.method === 'POST' && pathname === '/api/generate-batch') {
      const body = await readBody(req);
      return sendJson(res, 200, generateBatch(body));
    }

    // 基准是无状态计算（自带全部批次），不依赖会话存在
    if (req.method === 'POST' && pathname === '/api/benchmark') {
      const body = await readBody(req);
      return sendJson(res, 200, runBenchmark(body.batches ?? [], { iterations: body.iterations ?? 3 }));
    }

    if (req.method === 'POST' && pathname === '/api/sessions') {
      const body = await readBody(req);
      const id = `s${(seq += 1)}-${Date.now().toString(36)}`;
      sessions.set(
        id,
        new BatchGroupingAggregator({ strategy: body.strategy ?? 'lazy', onConflict: body.onConflict ?? 'throw' }),
      );
      return sendJson(res, 201, { sessionId: id, ...sessionView(id) });
    }

    const m = pathname.match(/^\/api\/sessions\/([^/]+?)(?:\/(batches|merge|state|results|benchmark))?\/?$/);
    if (!m) return sendJson(res, 404, { error: '未知 API 路径' });
    const [, id, sub] = m;
    const agg = getSession(id);

    if (req.method === 'GET' && !sub) return sendJson(res, 200, sessionView(id));

    if (req.method === 'POST' && sub === 'batches') {
      const body = await readBody(req);
      const receipt = agg.addBatch(body.batch ?? body);
      return sendJson(res, 200, { receipt, ...sessionView(id) });
    }

    if (req.method === 'POST' && sub === 'merge') {
      const body = await readBody(req);
      const merge = agg.merge(body.state);
      return sendJson(res, 200, { merge, ...sessionView(id) });
    }

    if (req.method === 'GET' && sub === 'state') return sendJson(res, 200, agg.toState());
    if (req.method === 'GET' && sub === 'results') {
      return sendJson(res, 200, { results: agg.results(), counters: agg.counterTotals() });
    }
    if (req.method === 'POST' && sub === 'benchmark') {
      const body = await readBody(req);
      return sendJson(res, 200, runBenchmark(body.batches ?? [], { iterations: body.iterations ?? 3 }));
    }

    return sendJson(res, 404, { error: '未知 API 路径' });
  } catch (err) {
    const status = err.status ?? (err instanceof BatchConflictError ? 409 : 400);
    return sendJson(res, status, {
      error: err.message,
      code: err.code ?? null,
      ...(err.batchId
        ? { batchId: err.batchId, existingHash: err.existingHash, incomingHash: err.incomingHash }
        : {}),
    });
  }
}

const server = createServer(handler);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => {
    console.log(`批次分组聚合算子界面: http://localhost:${PORT}`);
  });
}

export { server, sessions };
