// Historical dataset for the backtest: every finished match of every finished
// tournament in a date range. Finished tournaments never change, so each one is
// fetched once and kept in .cache/backtest/tournaments.json.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { HttpClient, mapLimit } from '../lib/http.js';
import { ESB_BASE } from '../providers/esportsbattle.js';
import { isFinished, normalizeEsbMatch } from '../schema.js';

const isoNoMs = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * Compact finished match.
 * @typedef {{id:number, t:number, tid:number, h:string, a:string, hg:number, ag:number}} HistMatch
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
 * @param {number} opts.days         How many days back from now.
 * @param {string} [opts.cachePath]
 * @param {Object} [opts.http]       HttpClient options (rate, concurrency, timeout).
 * @param {(msg:string)=>void} [opts.log]
 * @returns {Promise<HistMatch[]>} sorted by kickoff
 */
export async function loadDataset({ days, cachePath = '.cache/backtest/tournaments.json', http: httpOpts = {}, log = () => {} }) {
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
  const from = Date.now() - days * 86_400_000;
  const cache = await readCache(cachePath);

  // 1. List tournaments starting since `from` (20 per page, oldest first).
  const tournaments = [];
  const first = await http.getJson('/api/tournaments', { query: { page: 1, dateFrom: isoNoMs(from) } });
  tournaments.push(...(first?.tournaments ?? []));
  const pages = first?.totalPages ?? 1;
  const rest = await mapLimit(
    Array.from({ length: Math.max(0, pages - 1) }, (_, i) => i + 2),
    4,
    (page) => http.getJson('/api/tournaments', { query: { page, dateFrom: isoNoMs(from) } }),
  );
  for (const d of rest) tournaments.push(...(d?.tournaments ?? []));
  const finished = tournaments.filter((t) => t.status_id === 4);
  log(`${finished.length} finished tournaments in ${pages} pages`);

  // 2. Fetch matches for tournaments not cached yet.
  const missing = finished.filter((t) => !cache.tournaments[t.id]);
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
  if (missing.length) await writeCache(cachePath, cache);

  // 3. Flatten, de-duplicate, sort.
  const byId = new Map();
  for (const t of finished) for (const m of cache.tournaments[t.id] ?? []) byId.set(m.id, m);
  return [...byId.values()].filter((m) => m.t >= from).sort((x, y) => x.t - y.t || x.id - y.id);
}
