// W-D-L tallies from one player's point of view, raw and recency-weighted.

import { sameNick } from '../schema.js';

/** 'w' | 'd' | 'l' for `nickname` in `result`, or null if they did not play. */
export function outcomeFor(result, nickname) {
  let gf;
  let ga;
  if (sameNick(result.home, nickname)) [gf, ga] = [result.homeGoals, result.awayGoals];
  else if (sameNick(result.away, nickname)) [gf, ga] = [result.awayGoals, result.homeGoals];
  else return null;
  return gf > ga ? 'w' : gf < ga ? 'l' : 'd';
}

/** Exponential decay: a result halfLifeDays old counts half. 0 disables. */
export function decayWeight(startsAt, now, halfLifeDays) {
  if (!halfLifeDays) return 1;
  const ageDays = Math.max(0, (now - Date.parse(startsAt)) / 86_400_000);
  return 0.5 ** (ageDays / halfLifeDays);
}

const empty = () => ({ w: 0, d: 0, l: 0, n: 0 });

/**
 * Tally results for `nickname`, optionally only against `opponent`.
 * @returns {{raw: import('../schema.js').WDL, weighted: import('../schema.js').WDL}}
 */
export function tally(results, nickname, { opponent, halfLifeDays = 0, now = Date.now() } = {}) {
  const raw = empty();
  const weighted = empty();
  const seen = new Set();
  for (const r of results) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    if (opponent && !(sameNick(r.home, opponent) || sameNick(r.away, opponent))) continue;
    const o = outcomeFor(r, nickname);
    if (!o) continue;
    const wt = decayWeight(r.startsAt, now, halfLifeDays);
    raw[o]++;
    raw.n++;
    weighted[o] += wt;
    weighted.n += wt;
  }
  return { raw, weighted };
}

/** H2H record from the home player's point of view (the W in W-D-L is a home win). */
export const aggregateH2H = (results, homeNick, awayNick, opts) =>
  tally(results, homeNick, { ...opts, opponent: awayNick });
