// Zero-dependency server: rebuilds the board in the background and serves
// GET /api/board plus the static dashboard in ./public.

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './src/config.js';
import { PicksHistory } from './src/lib/history.js';
import { PicksLedger } from './src/lib/picks.js';
import { buildBoard } from './src/pipeline.js';
import { createOddsSource, createProvider } from './src/providers/index.js';

const cfg = loadConfig();
const provider = createProvider(cfg);
const oddsSource = createOddsSource(cfg, provider);
const ledger = new PicksLedger(cfg.picksPath);
const history = new PicksHistory(cfg.historyDir);
const PUBLIC = resolve(fileURLToPath(new URL('./public', import.meta.url)));
const HISTORY = resolve(cfg.historyDir);

const state = {
  generatedAt: null,
  buildMs: null,
  building: false,
  progress: { done: 0, total: 0 },
  lastError: null,
  order: [],
  rows: new Map(),
  settled: [],
  record: null,
  history: [],
};

const pendingRow = (m) => ({
  id: m.id,
  startsAt: m.startsAt,
  home: m.home,
  away: m.away,
  tournament: m.tournament,
  location: m.location,
  probs: null,
  prediction: null,
  h2h: null,
  pending: true,
});

async function refresh() {
  if (state.building) return;
  state.building = true;
  try {
    const res = await buildBoard({
      provider,
      oddsSource,
      cfg,
      onProgress: (done, total) => (state.progress = { done, total }),
      onRow: (row, fixtures) => {
        if (row) return void state.rows.set(row.id, row);
        // New fixture list: drop rows that kicked off, add new fixtures as pending.
        const ids = new Set(fixtures.map((f) => f.id));
        for (const id of state.rows.keys()) if (!ids.has(id)) state.rows.delete(id);
        for (const f of fixtures) if (!state.rows.has(f.id)) state.rows.set(f.id, pendingRow(f));
        state.order = fixtures.map((f) => f.id);
      },
    });
    // A failed row keeps its last good values. Rows that never scored show the error.
    for (const r of res.rows) if (r.error && state.rows.get(r.id)?.pending) state.rows.set(r.id, r);
    state.generatedAt = res.generatedAt;
    state.buildMs = res.buildMs;
    state.lastError = null;
    await ledger.record(res.rows);
    await ledger.settle(provider);
    await ledger.save().catch((e) => console.warn(`[picks] save failed: ${e.message}`));
    Object.assign(state, ledger.snapshot(cfg.settledWindowHours * 3600_000));
    await history.archive(ledger.settledAll()).catch((e) => console.warn(`[history] archive failed: ${e.message}`));
    state.history = await history.days(cfg.historyDays);
    console.log(`[board] ${res.rows.length} rows in ${res.buildMs}ms`, provider.http?.stats ?? '');
  } catch (e) {
    state.lastError = e.message;
    console.error('[board] refresh failed:', e.message);
  } finally {
    state.building = false;
    setTimeout(refresh, cfg.refreshSec * 1000).unref?.();
  }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

function sendJson(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function serveStatic(req, res, pathname) {
  // /history/* comes from the results archive, everything else from public/.
  const isHistory = pathname.startsWith('/history/');
  const root = isHistory ? HISTORY : PUBLIC;
  const rel = isHistory ? pathname.slice('/history'.length) : pathname === '/' ? '/index.html' : pathname;
  let file;
  try {
    file = resolve(join(root, decodeURIComponent(rel)));
  } catch {
    return sendJson(res, 400, { error: 'bad path' });
  }
  if (file !== root && !file.startsWith(root + sep)) return sendJson(res, 403, { error: 'forbidden' });
  try {
    const s = await stat(file);
    if (!s.isFile()) throw new Error('not a file');
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Content-Length': s.size });
    createReadStream(file).pipe(res);
  } catch {
    sendJson(res, 404, { error: 'not found' });
  }
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
  if (pathname === '/api/board') {
    return sendJson(res, 200, {
      generatedAt: state.generatedAt,
      buildMs: state.buildMs,
      building: state.building,
      progress: state.progress,
      lastError: state.lastError,
      provider: provider.name,
      oddsSource: oddsSource?.name ?? 'none',
      refreshSec: cfg.refreshSec,
      rows: state.order.map((id) => state.rows.get(id)).filter(Boolean),
      settled: state.settled,
      record: state.record,
      history: state.history,
    });
  }
  if (pathname === '/api/health') return sendJson(res, 200, { ok: true, http: provider.http?.stats ?? null });
  return serveStatic(req, res, pathname);
});

server.listen(cfg.port, () => {
  console.log(`eFootball board on http://localhost:${cfg.port}  (provider=${cfg.provider}, odds=${cfg.oddsSource})`);
  refresh();
});

const shutdown = async () => {
  await provider.flush?.().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
