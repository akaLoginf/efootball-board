// Walk-forward snapshots: for each match, exactly what was known before kickoff.
//
// Matches are replayed in time order. Before a match is added to the history,
// its sample records the home/away players' prior results, their prior H2H
// and their prior totals. Matches with the same kickoff are snapshotted as a
// batch before any of them is recorded, so simultaneous games cannot leak into
// each other.

/** Outcome codes from a given player's point of view. */
const W = 1;
const D = 0;
const L = -1;

const lc = (s) => String(s).toLowerCase();
const pairKey = (a, b) => (lc(a) < lc(b) ? [lc(a), lc(b)] : [lc(b), lc(a)]);

/**
 * @typedef {{t:number, o:number}} Ev   kickoff ms and outcome (1 win, 0 draw, -1 loss)
 * @typedef {Object} Sample
 * @property {number} id
 * @property {number} t
 * @property {string} home
 * @property {string} away
 * @property {'home'|'draw'|'away'} outcome
 * @property {Ev[]} h2h          prior meetings, outcome from the pair's first (sorted) player
 * @property {boolean} h2hFlip   true when home is the pair's second player (negate o)
 * @property {Ev[]} homeForm     home player's last N results
 * @property {Ev[]} awayForm
 * @property {{w:number,d:number,l:number,n:number}} homeCareer   all prior results in the dataset
 * @property {{w:number,d:number,l:number,n:number}} awayCareer
 */

/**
 * @param {import('./dataset.js').HistMatch[]} matches  sorted by kickoff
 * @param {{warmupMs:number, formMatches:number}} opts
 * @returns {Sample[]}
 */
export function buildSamples(matches, { warmupMs, formMatches }) {
  const players = new Map(); // nick -> { events: Ev[], career: {w,d,l,n} }
  const pairs = new Map(); // "a|b" -> Ev[] from a's view
  const player = (nick) => {
    const k = lc(nick);
    let p = players.get(k);
    if (!p) players.set(k, (p = { events: [], career: { w: 0, d: 0, l: 0, n: 0 } }));
    return p;
  };
  const start = (matches[0]?.t ?? 0) + warmupMs;
  const samples = [];

  for (let i = 0; i < matches.length; ) {
    let j = i;
    while (j < matches.length && matches[j].t === matches[i].t) j++;
    const batch = matches.slice(i, j);

    for (const m of batch) {
      if (m.t < start) continue;
      const [a, b] = pairKey(m.h, m.a);
      const hp = player(m.h);
      const ap = player(m.a);
      samples.push({
        id: m.id,
        t: m.t,
        home: m.h,
        away: m.a,
        outcome: m.hg > m.ag ? 'home' : m.hg < m.ag ? 'away' : 'draw',
        h2h: (pairs.get(`${a}|${b}`) ?? []).slice(),
        h2hFlip: lc(m.h) !== a,
        homeForm: hp.events.slice(-formMatches),
        awayForm: ap.events.slice(-formMatches),
        homeCareer: { ...hp.career },
        awayCareer: { ...ap.career },
      });
    }

    for (const m of batch) {
      const oh = m.hg > m.ag ? W : m.hg < m.ag ? L : D;
      const record = (nick, o) => {
        const p = player(nick);
        p.events.push({ t: m.t, o });
        if (p.events.length > formMatches * 4) p.events.splice(0, p.events.length - formMatches * 2);
        p.career[o === W ? 'w' : o === L ? 'l' : 'd']++;
        p.career.n++;
      };
      record(m.h, oh);
      record(m.a, -oh);
      const [a, b] = pairKey(m.h, m.a);
      const key = `${a}|${b}`;
      if (!pairs.has(key)) pairs.set(key, []);
      pairs.get(key).push({ t: m.t, o: lc(m.h) === a ? oh : -oh });
    }
    i = j;
  }
  return samples;
}

/** Recency-weighted W/D/L counts of an event list, as of `now`. */
export function weightedCounts(events, now, halfLifeDays, flip = false) {
  const c = { w: 0, d: 0, l: 0, n: 0 };
  for (const e of events) {
    const wt = halfLifeDays ? 0.5 ** ((now - e.t) / 86_400_000 / halfLifeDays) : 1;
    const o = flip ? -e.o : e.o;
    if (o === W) c.w += wt;
    else if (o === L) c.l += wt;
    else c.d += wt;
    c.n += wt;
  }
  return c;
}
