// BetsAPI (b365api.com) provider: same interface as the ESportsBattle one.
//
// NOT TESTED: this was written from BetsAPI's public docs without a token.
// Check the response shapes against your plan before relying on it.
//
//   GET /v1/events/upcoming?sport_id=1&league_id=L&page=N&token=T
//       { success, pager:{page,per_page,total}, results:[{ id, time, league{id,name}, home{name}, away{name} }] }
//   GET /v1/event/history?event_id=E&qty=20&token=T
//       { results:{ h2h:[event...], home:[event...], away:[event...] } }   (qty max 20)
//   GET /v2/event/odds?event_id=E&source=bet365&odds_market=1&token=T
//       { results:{ odds:{ "1_1":[{ home_od, draw_od, away_od, add_time }] } } }   newest first
//
// Esoccer team names look like "Man City (Bjela) Esports"; the player is the
// part in parentheses. The token is sent as a query parameter, so this has to
// run server-side. HttpClient strips it from logs and error messages.

import { HttpClient } from '../lib/http.js';
import { sameNick } from '../schema.js';

const NAME_RE = /^(.*?)\s*\(([^)]+)\)/;

export function parseEsoccerName(name = '') {
  const m = NAME_RE.exec(name);
  return m ? { team: m[1].trim(), nickname: m[2].trim() } : { team: name, nickname: name };
}

function parseScore(ss) {
  const m = /^(\d+)-(\d+)$/.exec(ss ?? '');
  return m ? { home: Number(m[1]), away: Number(m[2]) } : null;
}

const STATUS = { 0: 'scheduled', 1: 'live', 2: 'live', 3: 'finished', 4: 'canceled', 5: 'canceled', 99: 'canceled' };

export function normalizeBetsapiEvent(e) {
  const home = parseEsoccerName(e.home?.name);
  const away = parseEsoccerName(e.away?.name);
  return {
    id: e.id,
    source: 'betsapi',
    startsAt: new Date(Number(e.time) * 1000).toISOString(),
    status: STATUS[e.time_status] ?? 'unknown',
    home: { ...home, entryId: e.home?.id ?? null },
    away: { ...away, entryId: e.away?.id ?? null },
    score: parseScore(e.ss),
    tournament: e.league ? { id: e.league.id, name: e.league.name } : null,
    location: null,
    console: null,
  };
}

const toResult = (m) => ({
  id: m.id,
  startsAt: m.startsAt,
  home: m.home.nickname,
  away: m.away.nickname,
  homeGoals: m.score.home,
  awayGoals: m.score.away,
});

export function createBetsapiProvider(cfg, { logger = console } = {}) {
  const b = cfg.betsapi;
  if (!b.token) throw new Error('BETSAPI_TOKEN is required for the betsapi provider/odds source');
  if (!b.leagueIds.length) logger.warn?.('[betsapi] BETSAPI_LEAGUE_IDS is empty: upcoming covers all soccer');

  const http = new HttpClient({
    baseUrl: b.baseUrl,
    headers: { Accept: 'application/json' },
    ratePerSec: b.ratePerSec,
    burst: 5,
    concurrency: 2,
    timeoutMs: cfg.http.timeoutMs,
    retries: cfg.http.retries,
    logger,
  });
  const q = (extra) => ({ token: b.token, ...extra });

  async function get(path, query, ttlMs) {
    const d = await http.getJson(path, { query: q(query), ttlMs });
    if (d?.success !== 1 && d?.success !== true) throw new Error(`BetsAPI ${path}: ${d?.error ?? 'unsuccessful'}`);
    return d;
  }

  async function getUpcoming({ horizonMin = 120, graceSec = 60 } = {}) {
    const leagues = b.leagueIds.length ? b.leagueIds : [undefined];
    const events = [];
    for (const league_id of leagues) {
      for (let page = 1; page <= 5; page++) {
        const d = await get('/v1/events/upcoming', { sport_id: 1, league_id, page }, 30_000);
        events.push(...(d.results ?? []));
        const p = d.pager;
        if (!p || page * p.per_page >= p.total) break;
      }
    }
    const now = Date.now();
    return events
      .map(normalizeBetsapiEvent)
      .filter((m) => {
        const t = Date.parse(m.startsAt);
        return t >= now - graceSec * 1000 && t <= now + horizonMin * 60_000;
      })
      .sort((x, y) => Date.parse(x.startsAt) - Date.parse(y.startsAt));
  }

  const history = (match) => get('/v1/event/history', { event_id: match.id, qty: 20 }, 10 * 60_000);
  const finished = (list) => (list ?? []).map(normalizeBetsapiEvent).filter((m) => m.score).map(toResult);

  return {
    name: 'betsapi',
    http,
    getUpcoming,
    async getH2H(match) {
      // BetsAPI returns the last 20 meetings at most.
      return { results: finished((await history(match)).results?.h2h), complete: true, totalPages: 1 };
    },
    async getForm(nickname, { match } = {}) {
      if (!match) return [];
      const r = (await history(match)).results ?? {};
      return finished(sameNick(match.home.nickname, nickname) ? r.home : r.away);
    },
    getCareer: async () => null,
    async getResult(match) {
      const d = await get('/v1/event/view', { event_id: match.id }, 60_000);
      const ev = d.results?.[0];
      if (!ev) return null;
      const m = normalizeBetsapiEvent(ev);
      return { status: m.status, score: m.score };
    },
    async getOdds(match) {
      const d = await get('/v2/event/odds', { event_id: match.id, source: b.bookmaker, odds_market: 1 }, 30_000);
      const latest = d.results?.odds?.['1_1']?.[0];
      if (!latest) return null;
      const odds = { home: Number(latest.home_od), draw: Number(latest.draw_od), away: Number(latest.away_od) };
      if (![odds.home, odds.draw, odds.away].every((o) => o > 1)) return null;
      return { ...odds, bookmaker: b.bookmaker, updatedAt: new Date(Number(latest.add_time) * 1000).toISOString() };
    },
    flush: async () => {},
  };
}
