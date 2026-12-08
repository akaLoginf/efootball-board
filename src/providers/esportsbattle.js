// Direct ESportsBattle JSON provider (football.esportsbattle.com).
// Endpoints were taken from the site's own front-end bundle:
//
//   GET /api/tournaments/nearest-matches                  next ~15 fixtures, all arenas
//   GET /api/tournaments?page=N&dateFrom=<ISO>            tournaments starting at/after dateFrom (20 per page)
//   GET /api/tournaments/:id/matches                      every match of a tournament, with scores
//   GET /api/tournaments/:id/results                      standings (W/D/L/GF/GA/PTS)
//   GET /api/participants/:nickname                       career totals (totalWin/totalDraw/totalLose)
//   GET /api/participants/:nickname/tournaments?page=N    player's tournaments, newest first (10 per page)
//   GET /api/participants/:a/compare/:b                   both players' career totals
//   GET /api/participants/:a/compare/:b/matches?page=N    H2H meetings, newest first (10 per page)
//   GET /api/participants/search?nickname=X               nickname search
//   GET /api/statuses                                     status dictionaries
//
// Every match object has participant1/participant2 with nickname, team and
// score. participantN.id is a per-tournament entry id, so all player keys use
// the nickname.

import { HttpClient } from '../lib/http.js';
import { JsonFileStore } from '../lib/file-store.js';
import { H2HStore } from '../lib/h2h-store.js';
import { isFinished, normalizeEsbMatch, sameNick, toResult } from '../schema.js';

export const ESB_BASE = 'https://football.esportsbattle.com';
const enc = encodeURIComponent;
const isoNoMs = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const TOURNAMENT_ACTIVE = new Set([2, 3, 8]); // public, started, ready to publish

// Fields from `b` win unless they are null/undefined.
const merge = (a, b) => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) if (v != null) out[k] = v;
  return out;
};

export function createEsportsBattleProvider(cfg, { logger = console } = {}) {
  const http = new HttpClient({
    baseUrl: ESB_BASE,
    headers: {
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      Referer: `${ESB_BASE}/en/`,
      // A plain browser-style UA. Unusual UAs are more likely to get a Cloudflare challenge.
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    },
    ...cfg.http,
    logger,
  });
  const store = new H2HStore(cfg.h2h.storePath);
  const finishedStore = new JsonFileStore(cfg.tournamentCachePath, { maxEntries: 3000 });
  const syncing = new Map();

  async function listTournaments(dateFrom) {
    const out = [];
    let page = 1;
    let total = 1;
    do {
      const d = await http.getJson('/api/tournaments', { query: { page, dateFrom }, ttlMs: 30_000 });
      total = d?.totalPages ?? 0;
      out.push(...(d?.tournaments ?? []));
      page++;
    } while (page <= total && page <= 10);
    return out;
  }

  async function tournamentMatches(id, { finished = false, ttlMs = 30_000 } = {}) {
    if (finished) {
      // A finished tournament never changes: keep it on disk across runs.
      await finishedStore.load();
      const hit = finishedStore.get(id);
      if (hit) return hit;
    }
    const raw = await http.getJson(`/api/tournaments/${id}/matches`, { ttlMs });
    const matches = (Array.isArray(raw) ? raw : []).map(normalizeEsbMatch);
    if (finished) finishedStore.set(id, matches);
    return matches;
  }

  /** Scheduled matches kicking off in [now - grace, now + horizon], sorted by kickoff. */
  async function getUpcoming({ lookbackMin = 240, horizonMin = 120, graceSec = 60 } = {}) {
    const now = Date.now();
    const [nearest, tournaments] = await Promise.all([
      http.getJson('/api/tournaments/nearest-matches', { ttlMs: 20_000 }),
      listTournaments(isoNoMs(now - lookbackMin * 60_000)),
    ]);
    const active = tournaments.filter((t) => TOURNAMENT_ACTIVE.has(t.status_id));
    const lists = await Promise.all(
      active.map((t) =>
        tournamentMatches(t.id).catch((e) => {
          logger.warn?.(`[esb] tournament ${t.id} matches failed: ${e.message}`);
          return [];
        }),
      ),
    );

    const byId = new Map();
    for (const m of [...lists.flat(), ...(nearest ?? []).map(normalizeEsbMatch)]) {
      byId.set(m.id, byId.has(m.id) ? merge(byId.get(m.id), m) : m);
    }
    const from = now - graceSec * 1000;
    const to = now + horizonMin * 60_000;
    return [...byId.values()]
      .filter((m) => m.status === 'scheduled')
      .filter((m) => {
        const t = Date.parse(m.startsAt);
        return t >= from && t <= to;
      })
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt) || String(a.console).localeCompare(String(b.console)));
  }

  /**
   * Finished meetings between the two players (either orientation), newest first.
   *
   * History is loaded progressively: each call fetches at most `pagesPerSync`
   * pages. It reads from page 1 while pages hold new results, then jumps
   * past the depth already stored. New meetings push older ones to later
   * pages, so the jump can overlap pages already read but never skips one.
   * Results are de-duplicated by id. Once the whole history is stored, a
   * refresh costs one request.
   *
   * @returns {Promise<{results: import('../schema.js').Result[], complete: boolean, totalPages: number}>}
   */
  async function getH2H(match, { maxPages = cfg.h2h.maxPages, pagesPerSync = cfg.h2h.pagesPerSync } = {}) {
    const a = match.home.nickname;
    const b = match.away.nickname;
    const key = H2HStore.key(a, b);
    if (!syncing.has(key)) {
      syncing.set(
        key,
        (async () => {
          await store.load();
          const entry = store.entry(a, b);
          const limit = () => Math.min(entry.totalPages ?? Infinity, maxPages);
          let page = 1;
          let budget = pagesPerSync;
          while (budget-- > 0 && page <= limit()) {
            const d = await http.getJson(`/api/participants/${enc(a)}/compare/${enc(b)}/matches`, {
              query: { page },
              ttlMs: 15_000,
            });
            entry.totalPages = d?.totalPages ?? 0;
            let fresh = 0;
            for (const raw of d?.matches ?? []) {
              const m = normalizeEsbMatch(raw);
              if (!isFinished(m) || entry.byId.has(m.id)) continue;
              entry.byId.set(m.id, toResult(m));
              fresh++;
            }
            entry.depth = Math.max(entry.depth, page);
            store.dirty = true;
            if (fresh > 0) page++;
            else if (entry.depth >= limit()) break; // nothing new and nothing left to deepen
            else page = entry.depth + 1;
          }
          if (entry.totalPages === 0 || (entry.totalPages && entry.depth >= entry.totalPages)) entry.complete = true;
          store.scheduleSave();
          return {
            results: [...entry.byId.values()],
            complete: entry.complete || entry.depth >= maxPages,
            totalPages: entry.totalPages ?? 0,
          };
        })().finally(() => syncing.delete(key)),
      );
    }
    return syncing.get(key);
  }

  /** Finished results from the player's most recent tournaments, newest first. */
  async function getForm(nickname, { tournaments = cfg.form.tournaments, maxMatches = cfg.form.maxMatches } = {}) {
    // The newest entries are often tournaments that are published but not yet
    // played (status 2), so page back until enough started/finished ones are found.
    // Form moves slowly: a few minutes of staleness saves many slow requests per refresh.
    const recent = [];
    for (let page = 1, total = 1; page <= Math.min(total, 3) && recent.length < tournaments; page++) {
      const d = await http.getJson(`/api/participants/${enc(nickname)}/tournaments`, {
        query: { page },
        ttlMs: 10 * 60_000,
      });
      total = d?.totalPages ?? 0;
      recent.push(...(d?.tournaments ?? []).filter((t) => t.status_id === 3 || t.status_id === 4));
    }
    recent.length = Math.min(recent.length, tournaments);
    const lists = await Promise.all(
      recent.map((t) => tournamentMatches(t.id, { finished: t.status_id === 4, ttlMs: 5 * 60_000 })),
    );
    return lists
      .flat()
      .filter((m) => isFinished(m) && (sameNick(m.home.nickname, nickname) || sameNick(m.away.nickname, nickname)))
      .map(toResult)
      .sort((x, y) => Date.parse(y.startsAt) - Date.parse(x.startsAt))
      .slice(0, maxMatches);
  }

  /** Career W/D/L totals, or null. */
  async function getCareer(nickname) {
    const p = await http.getJson(`/api/participants/${enc(nickname)}`, { ttlMs: 3600_000 });
    if (!p || !Number.isFinite(p.totalWin)) return null;
    const w = p.totalWin;
    const d = p.totalDraw ?? 0;
    const l = p.totalLose ?? 0;
    return { w, d, l, n: w + d + l };
  }

  /** Final status and score of one match, from the pair's most recent meetings. */
  async function getResult(match) {
    const d = await http.getJson(
      `/api/participants/${enc(match.home.nickname)}/compare/${enc(match.away.nickname)}/matches`,
      { query: { page: 1 }, ttlMs: 60_000 },
    );
    const raw = (d?.matches ?? []).find((m) => String(m.id) === String(match.id));
    if (!raw) return null;
    const m = normalizeEsbMatch(raw);
    return { status: m.status, score: m.score };
  }

  return {
    name: 'esportsbattle',
    http,
    getUpcoming,
    getH2H,
    getForm,
    getCareer,
    getResult,
    getOdds: async () => null, // ESportsBattle publishes no odds
    flush: () => Promise.all([store.save(), finishedStore.save()]),
  };
}
