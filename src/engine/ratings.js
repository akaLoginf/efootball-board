// Goal-based player ratings (online Poisson model).
//
// Each player has an attack and a defence rating (log scale, 0 = average).
// Each league (format, e.g. "Volta Premier League") has a base scoring rate
// and a home advantage. For home player H vs away player A in league L:
//
//     λ_home = exp(mu_L + home_L + att_H − def_A)
//     λ_away = exp(mu_L          + att_A − def_H)
//
// Goals are treated as independent Poisson, which gives P(1), P(X), P(2);
// `drawBoost` then scales the draw probability, because independent Poisson
// under-counts draws.
//
// After each match every rating takes one Fisher-scoring step toward the
// observed goals: rating += lr · (goals − λ) / λ. A player's step size starts
// at `lr + lrNew` and decays toward `lr` as they play, so newcomers settle fast
// and established ratings move steadily. Ratings also shrink toward 0 with a
// `decayDays` half-life of time since the player's last game, so the rating of
// a player who stopped playing doesn't stay extreme forever.
//
// Uses only final scores, so it learns from every match of every player, not
// just the two players' meetings with each other.

const MAX_GOALS = 30;

// Tuned by `npm run backtest:ratings` (12 days, 14.2k matches, 2026-12-08).
// Slow steps won: player strength is stable, and short-term form added nothing.
export const RATING_DEFAULTS = {
  lr: 0.005, // step size for established players
  lrNew: 0.06, // extra step size for a player's first games
  lrNewGames: 15, // how fast the extra step decays (games)
  lrLeague: 0.001, // step size for league scoring rate / home advantage
  decayDays: 90, // half-life of ratings toward 0 (0 = off)
  drawBoost: 1.1, // multiplier on P(draw), then renormalised
  maxRating: 1.5, // clamp, in log goals
};

const lc = (s) => String(s).toLowerCase();
const clamp = (x, m) => (x > m ? m : x < -m ? -m : x);

/** P(1), P(X), P(2) for independent Poisson goal counts. */
export function poisson1x2(lh, la, drawBoost = 1) {
  const ph = new Float64Array(MAX_GOALS + 1);
  const pa = new Float64Array(MAX_GOALS + 1);
  ph[0] = Math.exp(-lh);
  pa[0] = Math.exp(-la);
  for (let k = 1; k <= MAX_GOALS; k++) {
    ph[k] = (ph[k - 1] * lh) / k;
    pa[k] = (pa[k - 1] * la) / k;
  }
  let home = 0;
  let draw = 0;
  let cumA = 0; // P(away goals < k)
  for (let k = 0; k <= MAX_GOALS; k++) {
    home += ph[k] * cumA;
    draw += ph[k] * pa[k];
    cumA += pa[k];
  }
  const away = Math.max(0, 1 - home - draw);
  const d = draw * drawBoost;
  const s = home + d + away;
  return { home: home / s, draw: d / s, away: away / s };
}

export class RatingModel {
  constructor(params = {}, state = null) {
    this.p = { ...RATING_DEFAULTS, ...params };
    this.players = new Map(state?.players ?? []); // nick -> {att, def, n, t}
    this.leagues = new Map(state?.leagues ?? []); // league -> {mu, home, n}
    this.globalMu = state?.globalMu ?? Math.log(2.5);
  }

  toJSON() {
    return { players: [...this.players], leagues: [...this.leagues], globalMu: this.globalMu };
  }

  player(nick, t) {
    const k = lc(nick);
    let p = this.players.get(k);
    if (!p) this.players.set(k, (p = { att: 0, def: 0, n: 0, t }));
    return p;
  }

  league(name) {
    let l = this.leagues.get(name);
    if (!l) this.leagues.set(name, (l = { mu: this.globalMu, home: 0, n: 0 }));
    return l;
  }

  /** Ratings decayed to time t (does not mutate). */
  rated(nick, t) {
    const p = this.players.get(lc(nick));
    if (!p) return { att: 0, def: 0, n: 0 };
    const f = this.p.decayDays && t > p.t ? 0.5 ** ((t - p.t) / 86_400_000 / this.p.decayDays) : 1;
    return { att: p.att * f, def: p.def * f, n: p.n };
  }

  expected(home, away, league, t) {
    const l = this.leagues.get(league) ?? { mu: this.globalMu, home: 0 };
    const h = this.rated(home, t);
    const a = this.rated(away, t);
    return {
      lh: Math.exp(l.mu + l.home + h.att - a.def),
      la: Math.exp(l.mu + a.att - h.def),
      nHome: h.n,
      nAway: a.n,
    };
  }

  predict(home, away, league, t) {
    const e = this.expected(home, away, league, t);
    return { probs: poisson1x2(e.lh, e.la, this.p.drawBoost), ...e };
  }

  update(home, away, league, t, hg, ag) {
    const { lr, lrNew, lrNewGames, lrLeague, maxRating } = this.p;
    const { lh, la } = this.expected(home, away, league, t);
    const H = this.player(home, t);
    const A = this.player(away, t);
    for (const [p, nick] of [
      [H, home],
      [A, away],
    ]) {
      const r = this.rated(nick, t); // apply decay before stepping
      p.att = r.att;
      p.def = r.def;
      p.t = t;
    }
    const eh = (hg - lh) / lh; // relative errors (Fisher scoring on log λ)
    const ea = (ag - la) / la;
    const step = (p) => lr + lrNew / (1 + p.n / lrNewGames);
    const sH = step(H);
    const sA = step(A);
    H.att = clamp(H.att + sH * eh, maxRating);
    A.def = clamp(A.def - sA * eh, maxRating);
    A.att = clamp(A.att + sA * ea, maxRating);
    H.def = clamp(H.def - sH * ea, maxRating);
    H.n++;
    A.n++;
    const L = this.league(league);
    L.mu += lrLeague * (eh + ea) / 2;
    L.home += lrLeague * (eh - ea) / 2;
    L.n++;
  }
}
