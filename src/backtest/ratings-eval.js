#!/usr/bin/env node
// Backtest of the goal-based rating model (src/engine/ratings.js) against the
// current H2H/form model, on the same walk-forward samples.
//
//   node src/backtest/ratings-eval.js [--days 12] [--warmup 3] [--tune-frac 0.6]
//
// Ratings are replayed over every match in time order; matches with the same
// kickoff are predicted before any of them updates the ratings. Rating
// parameters, then the blend weight and sharpness, are tuned on the earlier
// slice; everything is scored on the later slice (holdout) and on its last day.

import { loadConfig } from '../config.js';
import { modelProbabilities, normalize, sharpen } from '../engine/probability.js';
import { RatingModel } from '../engine/ratings.js';
import { loadDataset } from './dataset.js';
import { buildSamples, weightedCounts } from './features.js';
import { evaluate } from './metrics.js';

const argv = process.argv.slice(2);
const arg = (name, d) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? Number(argv[i + 1]) : d;
};
const opts = { days: arg('days', 12), warmup: arg('warmup', 3), tuneFrac: arg('tune-frac', 0.6) };
const log = (m) => process.stderr.write(`${m}\n`);
const cfg = loadConfig();

const matches = await loadDataset({ days: opts.days, log: (m) => log(`[dataset] ${m}`) });
const samples = buildSamples(matches, { warmupMs: opts.warmup * 86_400_000, formMatches: 30 });
const cut = Math.floor(samples.length * opts.tuneFrac);
const tuneSet = samples.slice(0, cut);
const holdout = samples.slice(cut);
const lastDay = holdout.filter((s) => s.t >= holdout.at(-1).t - 86_400_000);
log(`[eval] ${matches.length} matches, ${samples.length} samples (tune ${tuneSet.length}, holdout ${holdout.length}, last 24h ${lastDay.length})`);

/** Replay ratings over all matches; returns id -> pre-match prediction. */
function replay(params) {
  const rm = new RatingModel(params);
  const out = new Map();
  for (let i = 0; i < matches.length; ) {
    let j = i;
    while (j < matches.length && matches[j].t === matches[i].t) j++;
    for (let k = i; k < j; k++) {
      const m = matches[k];
      out.set(m.id, rm.predict(m.h, m.a, m.lg, m.t).probs);
    }
    for (let k = i; k < j; k++) {
      const m = matches[k];
      rm.update(m.h, m.a, m.lg, m.t, m.hg, m.ag);
    }
    i = j;
  }
  return out;
}

const current = (s) =>
  modelProbabilities(
    {
      h2h: weightedCounts(s.h2h, s.t, cfg.model.h2hHalfLifeDays, s.h2hFlip),
      homeForm: weightedCounts(s.homeForm, s.t, cfg.model.formHalfLifeDays),
      awayForm: weightedCounts(s.awayForm, s.t, cfg.model.formHalfLifeDays),
      homeCareer: s.homeCareer,
      awayCareer: s.awayCareer,
    },
    cfg.model,
  ).probs;
for (const s of samples) s.cur = current(s);

// 1. Tune rating parameters (coarse grid, tune slice only).
let best = null;
let n = 0;
for (const lr of [0.0015, 0.003, 0.005, 0.008])
  for (const lrNew of [0.03, 0.06, 0.1])
    for (const decayDays of [60, 180, 0])
      for (const lrLeague of [0.0003, 0.001]) {
        const params = { lr, lrNew, decayDays, lrLeague, drawBoost: 1 };
        const pred = replay(params);
        // Draw boost is cheap to apply after the fact, so search it per replay.
        for (const drawBoost of [1, 1.1, 1.2, 1.3, 1.45]) {
          const f = (s) => {
            const p = pred.get(s.id);
            return normalize({ ...p, draw: p.draw * drawBoost });
          };
          const r = evaluate(tuneSet, f);
          if (!best || r.logLoss < best.r.logLoss) best = { params: { ...params, drawBoost }, r, pred };
        }
        if (++n % 12 === 0) log(`[tune] ${n} replays, best tune log loss ${best.r.logLoss.toFixed(4)}`);
      }
const ratingsPred = replay(best.params);
for (const s of samples) s.rat = ratingsPred.get(s.id);

// 1b. Short-term ("today's form") ratings: fast steps, fast decay. Tuned by how
// much they improve the blend with the long-term ratings.
let bestFast = null;
for (const lr of [0.05, 0.1, 0.2])
  for (const decayDays of [0.25, 0.5, 1, 2]) {
    const params = { ...best.params, lr, lrNew: 0, decayDays };
    const pred = replay(params);
    for (const w of [0.1, 0.2, 0.3, 0.4]) {
      const f = (s) => {
        const p = pred.get(s.id);
        return normalize({
          home: w * p.home + (1 - w) * s.rat.home,
          draw: w * p.draw + (1 - w) * s.rat.draw,
          away: w * p.away + (1 - w) * s.rat.away,
        });
      };
      const r = evaluate(tuneSet, f);
      if (!bestFast || r.logLoss < bestFast.r.logLoss) bestFast = { params, w, r, pred };
    }
  }
for (const s of samples) s.fast = bestFast.pred.get(s.id);

// 2. Tune blend weight and sharpness on the tune slice.
const blendWith = (w, wf, g) => (s) => {
  const wc = 1 - w - wf;
  return sharpen(
    normalize({
      home: w * s.rat.home + wf * s.fast.home + wc * s.cur.home,
      draw: w * s.rat.draw + wf * s.fast.draw + wc * s.cur.draw,
      away: w * s.rat.away + wf * s.fast.away + wc * s.cur.away,
    }),
    g,
  );
};
const r1 = (x) => Math.round(x * 10) / 10;
let bestBlend = null;
let bestTwo = null;
for (let w = 0; w <= 1.0001; w += 0.1)
  for (let wf = 0; w + wf <= 1.0001; wf += 0.1)
    for (const g of [0.9, 1, 1.1, 1.2]) {
      const r = evaluate(tuneSet, blendWith(w, wf, g));
      const c = { w: r1(w), wf: r1(wf), g, r };
      if (!bestBlend || r.logLoss < bestBlend.r.logLoss) bestBlend = c;
      if (wf < 0.05 && (!bestTwo || r.logLoss < bestTwo.r.logLoss)) bestTwo = c;
    }

// 3. Score on holdout and the last 24 hours.
const rate = { home: 0, draw: 0, away: 0 };
for (const s of tuneSet) rate[s.outcome]++;
for (const k in rate) rate[k] /= tuneSet.length;
const rows = [
  ['base rates', () => rate],
  ['current model', (s) => s.cur],
  ['goal ratings', (s) => s.rat],
  [`current + ratings (${bestTwo.w} ratings, γ=${bestTwo.g})`, blendWith(bestTwo.w, 0, bestTwo.g)],
  [`current + ratings + today (${bestBlend.w}/${bestBlend.wf}, γ=${bestBlend.g})`, blendWith(bestBlend.w, bestBlend.wf, bestBlend.g)],
];
const f = (x) => x.toFixed(4);
const pc = (x) => `${(x * 100).toFixed(1)}%`;
console.log(`\nrating params: ${JSON.stringify(best.params)}`);
console.log(`short-term ratings: ${JSON.stringify(bestFast.params)}`);
console.log(`blend: ratings ${bestBlend.w}, short-term ${bestBlend.wf}, current ${r1(1 - bestBlend.w - bestBlend.wf)}, sharpness ${bestBlend.g}\n`);
console.log(`| model | holdout log loss | holdout accuracy | last 24h log loss | last 24h accuracy |`);
console.log('|---|---:|---:|---:|---:|');
for (const [name, fn] of rows) {
  const a = evaluate(holdout, fn);
  const b = evaluate(lastDay, fn);
  console.log(`| ${name} | ${f(a.logLoss)} | ${pc(a.accuracy)} | ${f(b.logLoss)} | ${pc(b.accuracy)} |`);
}

// Pick-level view, like the board: hit rate of the top outcome by confidence tier.
console.log('\nholdout hit rate of the top pick by confidence:');
for (const [name, fn] of rows.slice(1)) {
  const tiers = { '<45%': [0, 0], '45-55%': [0, 0], '≥55%': [0, 0] };
  for (const s of holdout) {
    const p = fn(s);
    const top = ['home', 'draw', 'away'].reduce((x, k) => (p[k] > p[x] ? k : x), 'home');
    const t = p[top] >= 0.55 ? '≥55%' : p[top] >= 0.45 ? '45-55%' : '<45%';
    tiers[t][0]++;
    if (top === s.outcome) tiers[t][1]++;
  }
  console.log(`${name}: ${Object.entries(tiers).map(([k, [c, h]]) => `${k} ${c ? pc(h / c) : '-'} (n=${c})`).join(' · ')}`);
}
