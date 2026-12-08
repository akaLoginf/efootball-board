// Scoring rules for 1X2 forecasts. Lower is better for all except accuracy.
//
//   log loss  -ln p(actual)                    rewards confident correct calls, punishes confident misses hard
//   Brier     sum_k (p_k - y_k)^2              squared error over the three outcomes
//   RPS       ranked probability score         treats 1 < X < 2 as ordered: calling a home win
//                                              when it was a draw is less wrong than calling an away win
//   accuracy  argmax == actual

const OUT = ['home', 'draw', 'away'];
const EPS = 1e-12;

export function scoreOne(p, outcome) {
  const y = { home: 0, draw: 0, away: 0, [outcome]: 1 };
  const brier = OUT.reduce((s, k) => s + (p[k] - y[k]) ** 2, 0);
  const c1 = p.home - y.home;
  const c2 = p.home + p.draw - (y.home + y.draw);
  const best = OUT.reduce((b, k) => (p[k] > p[b] ? k : b), 'home');
  return {
    logLoss: -Math.log(Math.max(p[outcome], EPS)),
    brier,
    rps: (c1 * c1 + c2 * c2) / 2,
    hit: best === outcome ? 1 : 0,
  };
}

/**
 * Score `predict(sample) -> Probs` over samples.
 * @returns {{n:number, logLoss:number, brier:number, rps:number, accuracy:number,
 *            meanPred:Object, actual:Object, calibration:Object[]}}
 */
export function evaluate(samples, predict, { bins = 10 } = {}) {
  const tot = { logLoss: 0, brier: 0, rps: 0, hit: 0 };
  const meanPred = { home: 0, draw: 0, away: 0 };
  const actual = { home: 0, draw: 0, away: 0 };
  const cal = Array.from({ length: bins }, (_, i) => ({ lo: i / bins, hi: (i + 1) / bins, n: 0, pred: 0, hits: 0 }));
  for (const s of samples) {
    const p = predict(s);
    const r = scoreOne(p, s.outcome);
    tot.logLoss += r.logLoss;
    tot.brier += r.brier;
    tot.rps += r.rps;
    tot.hit += r.hit;
    actual[s.outcome]++;
    for (const k of OUT) {
      meanPred[k] += p[k];
      const b = cal[Math.min(bins - 1, Math.floor(p[k] * bins))];
      b.n++;
      b.pred += p[k];
      if (s.outcome === k) b.hits++;
    }
  }
  const n = samples.length || 1;
  for (const k of OUT) {
    meanPred[k] /= n;
    actual[k] /= n;
  }
  return {
    n: samples.length,
    logLoss: tot.logLoss / n,
    brier: tot.brier / n,
    rps: tot.rps / n,
    accuracy: tot.hit / n,
    meanPred,
    actual,
    calibration: cal
      .filter((b) => b.n > 0)
      .map((b) => ({ lo: b.lo, hi: b.hi, n: b.n, predicted: b.pred / b.n, observed: b.hits / b.n })),
  };
}

/** Expected calibration error: bin-size-weighted |predicted - observed|. */
export const ece = (calibration) => {
  const n = calibration.reduce((s, b) => s + b.n, 0) || 1;
  return calibration.reduce((s, b) => s + (b.n / n) * Math.abs(b.predicted - b.observed), 0);
};
