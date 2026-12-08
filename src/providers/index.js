// Provider and odds-source factories. Swap sources with env vars:
//   PROVIDER=esportsbattle|betsapi          fixtures, H2H, form
//   ODDS_SOURCE=none|file|betsapi           optional 1X2 odds
//
// Provider interface:
//   getUpcoming(opts) -> Match[]
//   getH2H(match, opts) -> { results: Result[], complete: boolean }
//   getForm(nickname, { match }) -> Result[]
//   getCareer(nickname) -> WDL | null
//   getOdds(match) -> Odds | null
//   getResult(match) -> { status, score } | null   used to settle picks
//   flush() -> persist caches

import { readFile, stat } from 'node:fs/promises';
import { sameNick } from '../schema.js';
import { createBetsapiProvider } from './betsapi.js';
import { createEsportsBattleProvider } from './esportsbattle.js';

export function createProvider(cfg, deps) {
  switch (cfg.provider) {
    case 'esportsbattle':
      return createEsportsBattleProvider(cfg, deps);
    case 'betsapi':
      return createBetsapiProvider(cfg, deps);
    default:
      throw new Error(`unknown PROVIDER "${cfg.provider}"`);
  }
}

const WINDOW_MS = 15 * 60_000;

/** True when two fixtures are the same game: same nicknames in the same order, kickoff within 15 min. */
export function sameFixture(a, b) {
  return (
    sameNick(a.home.nickname, b.home.nickname) &&
    sameNick(a.away.nickname, b.away.nickname) &&
    Math.abs(Date.parse(a.startsAt) - Date.parse(b.startsAt)) <= WINDOW_MS
  );
}

/**
 * Odds file (default data/odds.json): an array of
 *   { "matchId"?: 2419429, "home": "hit", "away": "Maki", "startsAt"?: ISO,
 *     "odds": { "home": 2.10, "draw": 4.33, "away": 2.75 }, "bookmaker"?: "..." }
 * Re-read whenever the file's mtime changes.
 */
function createFileOddsSource(path, logger) {
  let mtime = 0;
  let rows = [];
  async function load() {
    try {
      const s = await stat(path);
      if (s.mtimeMs !== mtime) {
        rows = JSON.parse(await readFile(path, 'utf8'));
        mtime = s.mtimeMs;
      }
    } catch (e) {
      if (e.code !== 'ENOENT') logger.warn?.(`[odds:file] ${e.message}`);
      rows = [];
    }
    return rows;
  }
  return {
    name: 'file',
    async getOdds(match) {
      const r = (await load()).find((o) =>
        o.matchId != null
          ? String(o.matchId) === String(match.id)
          : sameNick(o.home, match.home.nickname) &&
            sameNick(o.away, match.away.nickname) &&
            (!o.startsAt || Math.abs(Date.parse(o.startsAt) - Date.parse(match.startsAt)) <= WINDOW_MS),
      );
      return r?.odds ? { ...r.odds, bookmaker: r.bookmaker ?? 'file' } : null;
    },
  };
}

/** Attach odds from BetsAPI to fixtures of another provider, matched by nickname pair and kickoff. */
function createBetsapiOddsSource(cfg, deps) {
  const api = createBetsapiProvider(cfg, deps);
  return {
    name: 'betsapi',
    async getOdds(match) {
      if (match.source === 'betsapi') return api.getOdds(match);
      const events = await api.getUpcoming({ horizonMin: cfg.upcoming.horizonMin + 30, graceSec: 600 });
      const ev = events.find((e) => sameFixture(e, match));
      return ev ? api.getOdds(ev) : null;
    },
  };
}

export function createOddsSource(cfg, provider, deps = {}) {
  switch (cfg.oddsSource) {
    case 'none':
      return null;
    case 'file':
      return createFileOddsSource(cfg.oddsFile, deps.logger ?? console);
    case 'betsapi':
      return cfg.provider === 'betsapi' ? { name: 'betsapi', getOdds: provider.getOdds } : createBetsapiOddsSource(cfg, deps);
    default:
      throw new Error(`unknown ODDS_SOURCE "${cfg.oddsSource}"`);
  }
}
