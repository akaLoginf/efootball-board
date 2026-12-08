// Historical dataset for the backtest: every finished match of every finished
// tournament in a date range. Finished tournaments never change, so each one is
// fetched once and kept in .cache/backtest/tournaments.json.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { HttpClient, mapLimit } from '../lib/http.js';
import { ESB_BASE } from '../providers/esportsbattle.js';
import { isFinished, normalizeEsbMatch } from '../schema.js';

const isoNoMs = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** League (format) name of a tournament, without the date suffix. */
export const leagueOf = (t) =>
  String(t?.league?.token_international ?? t?.token_international ?? t?.name ?? '').replace(/\s*\d{4}-\d{2}-\d{2}$/, '') || 'unknown';

/**
 * Compact finished match. `lg` is the league (format), e.g. "Volta Premier League".
 * @typedef {{id:number, t:number, tid:number, lg:string, h:string, a:string, hg:number, ag:number}} HistMatch
 */

async function readCache(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[dataset] ignoring unreadable cache: ${e.message}`);
    return { tournaments: {} };
  }
}

async function writeCache(path, cache) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, JSON.stringify(cache));
  await rename(`${path}.tmp`, path);
}

/**
 * @param {Object} opts
 * @param {number} opts.days          How many days back from now.
 * @param {string} [opts.cachePath]
 * @param {boolean} [opts.incremental] List only tournaments that started since the newest cached
 *                                     one (minus a margin) instead of the whole window. For the
 *                                     live board, which calls this every few minutes.
 * @param {number} [opts.keepDays]     Drop cached tournaments older than this (default 30).
 * @param {Object} [opts.http]         HttpClient options (rate, concurrency, timeout).
 * @param {(msg:string)=>void} [opts.log]
 * @returns {Promise<HistMatch[]>} sorted by kickoff
 */
export async function loadDataset({
  days,
  cachePath = '.cache/backtest/tournaments.json',
  incremental = false,
  keepDays = 30,
  http: httpOpts = {},
  log = () => {},
}) {
  const http = new HttpClient({
    baseUrl: ESB_BASE,
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    },
    ratePerSec: 6,
    concurrency: 8,
    timeoutMs: 30_000,
    retries: 4,
    ...httpOpts,
  });
  const now = Date.now();
  const from = now - days * 86_400_000;
  const cache = await readCache(cachePath);
  cache.meta ??= {}; // id -> { lg, start } for tournaments seen in a listing

  // 1. List tournaments (20 per page, oldest first). Incremental mode starts
  //    12 h before the newest cached tournament: a tournament lasts 1-2 h, so
  //    anything older is already finished and cached.
  let listFrom = from;
  if (incremental) {
    const starts = Object.values(cache.meta).map((m) => m.start);
    const newest = starts.length ? Math.max(...starts) : 0;
    if (newest > from) listFrom = Math.max(from, newest - 12 * 3600_000);
  }
  const tournaments = [];
  const first = await http.getJson('/api/tournaments', { query: { page: 1, dateFrom: isoNoMs(listFrom) } });
  tournaments.push(...(first?.tournaments ?? []));
  const pages = first?.totalPages ?? 1;
  const rest = await mapLimit(
    Array.from({ length: Math.max(0, pages - 1) }, (_, i) => i + 2),
    4,
    (page) => http.getJson('/api/tournaments', { query: { page, dateFrom: isoNoMs(listFrom) } }),
  );
  for (const d of rest) tournaments.push(...(d?.tournaments ?? []));
  const listed = tournaments.filter((t) => t.status_id === 4);
  for (const t of listed) cache.meta[t.id] = { lg: leagueOf(t), start: Date.parse(t.start_date) || 0 };
  log(`${listed.length} finished tournaments in ${pages} pages`);

  // 2. Fetch matches for tournaments not cached yet.
  const missing = listed.filter((t) => !cache.tournaments[t.id]);
  let done = 0;
  let sinceSave = 0;
  await mapLimit(missing, 8, async (t) => {
    try {
      const raw = await http.getJson(`/api/tournaments/${t.id}/matches`);
      cache.tournaments[t.id] = (Array.isArray(raw) ? raw : [])
        .map(normalizeEsbMatch)
        .filter(isFinished)
        .map((m) => ({ id: m.id, t: Date.parse(m.startsAt), tid: t.id, h: m.home.nickname, a: m.away.nickname, hg: m.score.home, ag: m.score.away }));
    } catch (e) {
      log(`tournament ${t.id} skipped: ${e.message}`);
    }
    done++;
    if (++sinceSave >= 50) {
      sinceSave = 0;
      await writeCache(cachePath, cache);
    }
    if (done % 25 === 0 || done === missing.length) log(`fetched ${done}/${missing.length} tournaments`);
  });

  // 3. Prune old tournaments so the cache doesn't grow forever.
  const keepFrom = now - Math.max(keepDays, days) * 86_400_000;
  let pruned = 0;
  for (const id of Object.keys(cache.tournaments)) {
    const ms = cache.tournaments[id];
    const start = cache.meta[id]?.start ?? (ms.length ? Math.min(...ms.map((m) => m.t)) : 0);
    if (start < keepFrom) {
      delete cache.tournaments[id];
      delete cache.meta[id];
      pruned++;
    }
  }
  if (missing.length || pruned || listed.length) await writeCache(cachePath, cache);

  // 4. Flatten, de-duplicate, sort. Incremental mode takes the window's
  //    tournaments from the cache; a full listing uses what it listed.
  const ids = incremental
    ? Object.keys(cache.tournaments).filter((id) => cache.meta[id] && cache.meta[id].start >= from - 86_400_000)
    : listed.map((t) => String(t.id));
  const byId = new Map();
  for (const id of ids) {
    const lg = cache.meta[id]?.lg ?? 'unknown';
    for (const m of cache.tournaments[id] ?? []) byId.set(m.id, { ...m, lg });
  }
  return [...byId.values()].filter((m) => m.t >= from).sort((x, y) => x.t - y.t || x.id - y.id);
}
