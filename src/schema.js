// Provider-neutral data schema. Every provider (ESportsBattle, BetsAPI, ...)
// normalises its raw payloads into these shapes, so the engine and UI never
// see source-specific JSON.

/**
 * @typedef {'scheduled'|'live'|'finished'|'canceled'|'unknown'} MatchStatus
 *
 * @typedef {Object} Side
 * @property {string} nickname   Player nickname: the stable key for H2H and form.
 * @property {string} team       Club the player is using in this match.
 * @property {number|null} entryId  Per-tournament participant id (ESportsBattle).
 *                                  NOT stable across tournaments; never key on it.
 *
 * @typedef {Object} Match
 * @property {number|string} id
 * @property {string} source          'esportsbattle' | 'betsapi'
 * @property {string} startsAt        ISO-8601 UTC kickoff.
 * @property {MatchStatus} status
 * @property {Side} home              participant1, shown first (the "1" in 1X2).
 * @property {Side} away              participant2 (the "2" in 1X2).
 * @property {{home:number, away:number}|null} score
 * @property {{id:number|string, name:string}|null} tournament
 * @property {string|null} location   Arena (Wembley, Anfield, ...).
 * @property {string|null} console
 *
 * Compact, storage-friendly finished result used by the engine.
 * @typedef {Object} Result
 * @property {number|string} id
 * @property {string} startsAt
 * @property {string} home       Home nickname.
 * @property {string} away       Away nickname.
 * @property {number} homeGoals
 * @property {number} awayGoals
 *
 * Win/draw/loss counts from one player's point of view.
 * @typedef {{w:number, d:number, l:number, n:number}} WDL
 *
 * 1X2 probabilities. Always sums to 1.
 * @typedef {{home:number, draw:number, away:number}} Probs
 *
 * Decimal 1X2 odds.
 * @typedef {{home:number, draw:number, away:number, bookmaker?:string, updatedAt?:string}} Odds
 *
 * One table row, as served by GET /api/board.
 * @typedef {Object} BoardRow
 * @property {number|string} id
 * @property {string} startsAt
 * @property {Side} home
 * @property {Side} away
 * @property {{id:number|string, name:string}|null} tournament
 * @property {string|null} location
 * @property {Probs|null} probs        Final probabilities shown in P(1)/P(X)/P(2).
 * @property {Probs|null} model        Historical/form model alone.
 * @property {Probs|null} market       De-vigged bookmaker probabilities, if odds exist.
 * @property {Odds|null} odds
 * @property {{pick:'1'|'X'|'2', basis:'max'|'edge', edge:Probs|null}|null} prediction
 * @property {WDL} h2h                 All-time record, home player's point of view.
 * @property {Object} detail           Model internals for tooltips and debugging.
 * @property {string} [error]
 */

/** ESportsBattle /api/statuses "match" dictionary. */
export const ESB_MATCH_STATUS = {
  1: 'scheduled', // Planned
  2: 'live', // Started
  3: 'finished', // Finished
  4: 'canceled', // Canceled
  5: 'live', // Ready to finish (played, awaiting confirmation)
  7: 'canceled', // Deleted
};

const side = (p) => ({
  nickname: p?.nickname ?? '?',
  team: p?.team?.token_international ?? p?.team?.token ?? '',
  entryId: p?.id ?? null,
});

/** @returns {Match} */
export function normalizeEsbMatch(raw) {
  const hs = raw?.participant1?.score;
  const as = raw?.participant2?.score;
  return {
    id: raw.id,
    source: 'esportsbattle',
    startsAt: raw.date,
    status: ESB_MATCH_STATUS[raw.status_id] ?? 'unknown',
    home: side(raw.participant1),
    away: side(raw.participant2),
    score: Number.isFinite(hs) && Number.isFinite(as) ? { home: hs, away: as } : null,
    tournament: raw.tournament
      ? { id: raw.tournament.id, name: raw.tournament.token_international ?? raw.tournament.token }
      : null,
    location: raw.location?.token_international ?? null,
    console: raw.console?.token_international ?? null,
  };
}

/** @param {Match} m @returns {Result} */
export function toResult(m) {
  return {
    id: m.id,
    startsAt: m.startsAt,
    home: m.home.nickname,
    away: m.away.nickname,
    homeGoals: m.score.home,
    awayGoals: m.score.away,
  };
}

export const isFinished = (m) => m.status === 'finished' && m.score != null;

export const sameNick = (a, b) =>
  String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
