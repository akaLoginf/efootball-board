// 1X2 probability engine.
//
// Historical model for home A vs away B:
//
//   1. Player rates. Each player's recent W/D/L (recency-weighted) is shrunk
//      toward their career rate with `formPriorStrength` pseudo-matches:
//          rate_i = (recent_i + s * career_i) / (n_recent + s)
//
//   2. Form estimate. Combine A's rates with B's mirrored rates:
//          P1 = (A.w + B.l)/2   PX = (A.d + B.d)/2   P2 = (B.w + A.l)/2
//      (sums to 1 because each player's rates do)
//
//   3. H2H estimate. Laplace (add-alpha) smoothing of the recency-weighted
//      H2H record, so 2-0-0 reads as 60/20/20 rather than 100/0/0:
//          P_o = (count_o + alpha) / (n + 3*alpha)
//
//   4. Blend. H2H weight grows with effective sample size and saturates:
//          w = maxWeight * n_eff / (n_eff + halfSaturation)
//          model = w * H2H + (1 - w) * form
//
// With decimal odds the market is de-vigged and mixed in:
//          final = marketWeight * market + (1 - marketWeight) * model

export const UNIFORM = { w: 1 / 3, d: 1 / 3, l: 1 / 3 };

const toProbs = (r) => ({ home: r.w, draw: r.d, away: r.l });
const mix = (a, b, wA) => ({
  home: wA * a.home + (1 - wA) * b.home,
  draw: wA * a.draw + (1 - wA) * b.draw,
  away: wA * a.away + (1 - wA) * b.away,
});
export const normalize = (p) => {
  const s = p.home + p.draw + p.away;
  return { home: p.home / s, draw: p.draw / s, away: p.away / s };
};

/** Additive (Laplace) smoothing: alpha pseudo-counts per outcome, spread by `prior`. */
export function laplace(c, { alpha = 1, prior = UNIFORM } = {}) {
  const n = c.w + c.d + c.l;
  const k = 3 * alpha;
  return {
    w: (c.w + k * prior.w) / (n + k),
    d: (c.d + k * prior.d) / (n + k),
    l: (c.l + k * prior.l) / (n + k),
  };
}

/** Dirichlet shrinkage of counts toward prior rates with `strength` pseudo-observations. */
export function shrink(c, prior, strength) {
  const n = c.w + c.d + c.l;
  if (n + strength === 0) return { ...prior };
  return {
    w: (c.w + strength * prior.w) / (n + strength),
    d: (c.d + strength * prior.d) / (n + strength),
    l: (c.l + strength * prior.l) / (n + strength),
  };
}

/** P(1), P(X), P(2) from both players' W/D/L rates. */
export function formProbabilities(homeRates, awayRates) {
  return normalize({
    home: (homeRates.w + awayRates.l) / 2,
    draw: (homeRates.d + awayRates.d) / 2,
    away: (awayRates.w + homeRates.l) / 2,
  });
}

const zero = { w: 0, d: 0, l: 0, n: 0 };

/**
 * @param {Object} input
 * @param {import('../schema.js').WDL} input.h2h        Weighted H2H counts (home's view).
 * @param {import('../schema.js').WDL} [input.homeForm] Weighted recent counts.
 * @param {import('../schema.js').WDL} [input.awayForm]
 * @param {import('../schema.js').WDL|null} [input.homeCareer]
 * @param {import('../schema.js').WDL|null} [input.awayCareer]
 * @param {Object} cfg  config.model
 */
export function modelProbabilities(
  { h2h = zero, homeForm = zero, awayForm = zero, homeCareer = null, awayCareer = null },
  cfg,
) {
  const careerH = homeCareer?.n ? laplace(homeCareer, { alpha: 1 }) : UNIFORM;
  const careerA = awayCareer?.n ? laplace(awayCareer, { alpha: 1 }) : UNIFORM;
  const rateH = shrink(homeForm, careerH, cfg.formPriorStrength);
  const rateA = shrink(awayForm, careerA, cfg.formPriorStrength);
  const form = formProbabilities(rateH, rateA);

  const h2hP = toProbs(laplace(h2h, { alpha: cfg.laplaceAlpha }));
  const nEff = h2h.w + h2h.d + h2h.l;
  const h2hWeight = nEff > 0 ? (cfg.h2hMaxWeight * nEff) / (nEff + cfg.h2hHalfSaturation) : 0;

  return {
    probs: sharpen(normalize(mix(h2hP, form, h2hWeight)), cfg.sharpness ?? 1),
    components: { form, h2h: h2hP, h2hWeight, rates: { home: rateH, away: rateA } },
  };
}

/**
 * Power calibration: p_k^gamma, renormalised. gamma > 1 spreads the
 * probabilities apart, gamma < 1 pulls them together. The backtest showed the
 * blend is under-confident: averaging and shrinkage compress it toward the middle.
 */
export function sharpen(p, gamma) {
  if (gamma === 1) return p;
  return normalize({ home: p.home ** gamma, draw: p.draw ** gamma, away: p.away ** gamma });
}

// ---------------------------------------------------------------- de-vig --

const assertOdds = (o) => {
  for (const k of ['home', 'draw', 'away']) {
    if (!(Number(o?.[k]) > 1)) throw new RangeError(`invalid decimal odds for ${k}: ${o?.[k]}`);
  }
};

/** Raw 1/odds and the bookmaker margin (overround). */
export function implied(odds) {
  assertOdds(odds);
  const q = { home: 1 / odds.home, draw: 1 / odds.draw, away: 1 / odds.away };
  return { q, overround: q.home + q.draw + q.away - 1 };
}

function bisect(f, lo, hi, iters = 100) {
  for (let i = 0; i < iters; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) > 0) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Remove the bookmaker margin.
 *   multiplicative  q_i / sum(q)                        (proportional)
 *   power           q_i^k with k so the sum is 1        (shades longshots more)
 *   shin            Shin (1993) insider-trading model   (also corrects favourite-longshot bias)
 * @returns {import('../schema.js').Probs & {overround:number, method:string}}
 */
export function devig(odds, method = 'power') {
  const { q, overround } = implied(odds);
  const keys = ['home', 'draw', 'away'];
  const sum = q.home + q.draw + q.away;
  let p;
  if (method === 'multiplicative' || overround <= 0) {
    p = normalize(q);
  } else if (method === 'power') {
    const k = bisect((k) => keys.reduce((s, o) => s + q[o] ** k, 0) - 1, 1, 50);
    p = normalize(Object.fromEntries(keys.map((o) => [o, q[o] ** k])));
  } else if (method === 'shin') {
    const shinP = (z, qi) => (Math.sqrt(z * z + (4 * (1 - z) * qi * qi) / sum) - z) / (2 * (1 - z));
    const z = bisect((z) => keys.reduce((s, o) => s + shinP(z, q[o]), 0) - 1, 0, 0.5);
    p = normalize(Object.fromEntries(keys.map((o) => [o, shinP(z, q[o])])));
  } else {
    throw new Error(`unknown devig method "${method}"`);
  }
  return { ...p, overround, method };
}

export const blend = (model, market, marketWeight) => normalize(mix(market, model, marketWeight));

// ------------------------------------------------------------- predict --

const PICK = { home: '1', draw: 'X', away: '2' };
const argmax = (p) => ['home', 'draw', 'away'].reduce((best, k) => (p[k] > p[best] ? k : best), 'home');

/**
 * 'max'  : badge = most likely outcome of the final probabilities.
 * 'edge' : with a market, badge = outcome where the model most exceeds the
 *          de-vigged market (if above minEdge); otherwise falls back to 'max'.
 */
export function pickPrediction(final, { model = null, market = null, mode = 'max', minEdge = 0.02 } = {}) {
  const edge =
    model && market
      ? { home: model.home - market.home, draw: model.draw - market.draw, away: model.away - market.away }
      : null;
  if (mode === 'edge' && edge) {
    const k = argmax(edge);
    if (edge[k] >= minEdge) return { pick: PICK[k], basis: 'edge', edge };
  }
  return { pick: PICK[argmax(final)], basis: 'max', edge };
}
