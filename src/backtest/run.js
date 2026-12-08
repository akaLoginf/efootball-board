#!/usr/bin/env node
// Walk-forward backtest of the historical/form model.
//
//   node src/backtest/run.js [--days 10] [--warmup 3] [--tune-frac 0.6]
//                            [--form-matches 30] [--no-tune] [--out reports]
//
// 1. Download every finished match in the last --days days (cached on disk).
// 2. Replay them in time order. The first --warmup days only build history.
//    Each later match becomes a sample holding just the data known before kickoff.
// 3. Split samples by time: the first --tune-frac tunes weights (grid search on
//    log loss), the rest is a holdout that tuning never sees.
// 4. Score the current defaults, the tuned config and baselines on the holdout.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from '../config.js';
import { modelProbabilities } from '../engine/probability.js';
import { loadDataset } from './dataset.js';
import { buildSamples, weightedCounts } from './features.js';
import { ece, evaluate } from './metrics.js';

// ------------------------------------------------------------------ args --
const argv = process.argv.slice(2);
const arg = (name, d) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? Number(argv[i + 1]) || argv[i + 1] : d;
};
const opts = {
  days: arg('days', 10),
  warmup: arg('warmup', 3),
  tuneFrac: arg('tune-frac', 0.6),
  formMatches: arg('form-matches', 30), // live form ≈ last 4 tournaments ≈ 25-32 matches
  tune: !argv.includes('--no-tune'),
  out: arg('out', 'reports'),
};
const log = (m) => process.stderr.write(`${m}\n`);

// ------------------------------------------------------------- predictor --
// Weighted counts depend only on the half-life, so cache them per sample.
function counts(s, field, hl) {
  const key = `_${field}${hl}`;
  if (!s[key]) {
    s[key] =
      field === 'h2h'
        ? weightedCounts(s.h2h, s.t, hl, s.h2hFlip)
        : weightedCounts(field === 'hf' ? s.homeForm : s.awayForm, s.t, hl);
  }
  return s[key];
}

const predictor = (model) => (s) =>
  modelProbabilities(
    {
      h2h: counts(s, 'h2h', model.h2hHalfLifeDays),
      homeForm: counts(s, 'hf', model.formHalfLifeDays),
      awayForm: counts(s, 'af', model.formHalfLifeDays),
      homeCareer: s.homeCareer,
      awayCareer: s.awayCareer,
    },
    model,
  ).probs;

// Half-lives barely matter inside a 10-day window, so they get a coarse grid.
function* grid() {
  for (const laplaceAlpha of [0.5, 1, 2])
    for (const h2hMaxWeight of [0.2, 0.4, 0.6, 0.8])
      for (const h2hHalfSaturation of [15, 30, 60, 120])
        for (const formPriorStrength of [12, 25, 50, 100])
          for (const h2hHalfLifeDays of [0, 10])
            for (const formHalfLifeDays of [3, 10])
              for (const sharpness of [1, 1.2, 1.4, 1.6, 1.8, 2])
                yield { laplaceAlpha, h2hMaxWeight, h2hHalfSaturation, formPriorStrength, h2hHalfLifeDays, formHalfLifeDays, sharpness };
}

// ---------------------------------------------------------------- report --
const f3 = (x) => x.toFixed(4);
const pc = (x) => `${(x * 100).toFixed(1)}%`;

function table(rows) {
  const head = '| model | log loss | Brier | RPS | accuracy | ECE | mean P(1)/P(X)/P(2) |';
  const sep = '|---|---:|---:|---:|---:|---:|---|';
  const lines = rows.map(
    ([name, r]) =>
      `| ${name} | ${f3(r.logLoss)} | ${f3(r.brier)} | ${f3(r.rps)} | ${pc(r.accuracy)} | ${pc(ece(r.calibration))} | ${pc(r.meanPred.home)} / ${pc(r.meanPred.draw)} / ${pc(r.meanPred.away)} |`,
  );
  return [head, sep, ...lines].join('\n');
}

function calTable(r) {
  return [
    '| predicted bin | n | mean predicted | observed |',
    '|---|---:|---:|---:|',
    ...r.calibration.map((b) => `| ${pc(b.lo)}–${pc(b.hi)} | ${b.n} | ${pc(b.predicted)} | ${pc(b.observed)} |`),
  ].join('\n');
}

const ENV = {
  laplaceAlpha: 'LAPLACE_ALPHA',
  h2hMaxWeight: 'H2H_MAX_WEIGHT',
  h2hHalfSaturation: 'H2H_HALF_SATURATION',
  formPriorStrength: 'FORM_PRIOR_STRENGTH',
  h2hHalfLifeDays: 'H2H_HALF_LIFE_DAYS',
  formHalfLifeDays: 'FORM_HALF_LIFE_DAYS',
  sharpness: 'SHARPNESS',
};

// ------------------------------------------------------------------ main --
async function main() {
  const cfg = loadConfig();
  const t0 = Date.now();
  const matches = await loadDataset({ days: opts.days, log: (m) => log(`[dataset] ${m}`) });
  if (matches.length < 500) throw new Error(`only ${matches.length} matches: increase --days`);

  const samples = buildSamples(matches, { warmupMs: opts.warmup * 86_400_000, formMatches: opts.formMatches });
  const cut = Math.floor(samples.length * opts.tuneFrac);
  const tuneSet = samples.slice(0, cut);
  const holdout = samples.slice(cut);
  log(`[backtest] ${matches.length} matches -> ${samples.length} samples (tune ${tuneSet.length}, holdout ${holdout.length})`);

  // Baselines.
  const rate = { home: 0, draw: 0, away: 0 };
  for (const s of tuneSet) rate[s.outcome]++;
  for (const k in rate) rate[k] /= tuneSet.length;
  const current = { ...cfg.model };
  const baselines = [
    ['uniform 1/3', () => ({ home: 1 / 3, draw: 1 / 3, away: 1 / 3 })],
    ['base rates (tune set)', () => rate],
    ['form only', predictor({ ...current, h2hMaxWeight: 0 })],
    ['H2H only (Laplace)', predictor({ ...current, h2hMaxWeight: 1, h2hHalfSaturation: 0 })],
    ['current defaults', predictor(current)],
  ];

  // Tune.
  let best = null;
  if (opts.tune) {
    let i = 0;
    for (const g of grid()) {
      const model = { ...current, ...g };
      const r = evaluate(tuneSet, predictor(model));
      if (!best || r.logLoss < best.r.logLoss) best = { model, r };
      if (++i % 500 === 0) log(`[tune] ${i} configs, best log loss ${f3(best.r.logLoss)}`);
    }
  }

  const results = baselines.map(([name, p]) => [name, evaluate(holdout, p)]);
  if (best) results.push(['**tuned**', evaluate(holdout, predictor(best.model))]);
  const final = results.at(-1)[1];

  // Small-sample view: does H2H help when players rarely met?
  const bySample = (pred, filter) => evaluate(holdout.filter(filter), pred).logLoss;
  const sparse = (s) => s.h2h.length < 5;
  const rich = (s) => s.h2h.length >= 20;
  const segRows = results.slice(2).map(([name]) => {
    const p = name === '**tuned**' ? predictor(best.model) : baselines.find((b) => b[0] === name)[1];
    return `| ${name} | ${f3(bySample(p, sparse))} | ${f3(bySample(p, rich))} |`;
  });

  const first = new Date(matches[0].t).toISOString().slice(0, 16).replace('T', ' ');
  const last = new Date(matches.at(-1).t).toISOString().slice(0, 16).replace('T', ' ');
  const hold0 = new Date(holdout[0].t).toISOString().slice(0, 16).replace('T', ' ');
  const md = [
    '# Backtest report',
    '',
    `Generated ${new Date().toISOString()} in ${Math.round((Date.now() - t0) / 1000)}s.`,
    '',
    `- Data: ${matches.length} finished ESportsBattle matches, ${first} → ${last} UTC (${opts.days} days).`,
    `- Walk-forward: first ${opts.warmup} days build history only; each later match is predicted from data before its kickoff.`,
    `- Tune set: ${tuneSet.length} matches. Holdout: ${holdout.length} matches from ${hold0} UTC (never used for tuning).`,
    `- Outcome rates in holdout: 1 ${pc(final.actual.home)} · X ${pc(final.actual.draw)} · 2 ${pc(final.actual.away)}.`,
    '',
    '## Holdout scores',
    '',
    'Lower is better for log loss, Brier, RPS and ECE (calibration error).',
    '',
    table(results),
    '',
    '## By H2H sample size (holdout log loss)',
    '',
    `| model | < 5 prior meetings (${holdout.filter(sparse).length}) | ≥ 20 prior meetings (${holdout.filter(rich).length}) |`,
    '|---|---:|---:|',
    ...segRows,
    '',
    `## Calibration: ${best ? 'tuned' : 'current defaults'} model, holdout`,
    '',
    'All three outcomes pooled. Well calibrated means observed ≈ mean predicted in every bin.',
    '',
    calTable(final),
    '',
  ];
  if (best) {
    md.push(
      '## Tuned parameters',
      '',
      `Grid search over ${[...grid()].length} configs, minimizing tune-set log loss (${f3(best.r.logLoss)}).`,
      '',
      '| parameter | env var | current | tuned |',
      '|---|---|---:|---:|',
      ...Object.keys(ENV).map((k) => `| ${k} | \`${ENV[k]}\` | ${current[k]} | ${best.model[k]} |`),
      '',
      '```',
      Object.keys(ENV).map((k) => `${ENV[k]}=${best.model[k]}`).join(' '),
      '```',
      '',
    );
  }
  md.push(
    '## Caveats',
    '',
    `- H2H and "career" here only see the ${opts.days}-day window. Live they use the full history, so H2H samples live are larger than in this test.`,
    '- Form uses each player\'s last ' + opts.formMatches + ' results; live it uses their last 4 tournaments (about 25–32 results).',
    '- Odds blending is not tested: there are no historical odds in this data.',
    '',
  );

  await mkdir(opts.out, { recursive: true });
  const report = md.join('\n');
  await writeFile(join(opts.out, 'backtest.md'), report);
  await writeFile(
    join(opts.out, 'backtest.json'),
    JSON.stringify({ opts, matches: matches.length, tune: tuneSet.length, holdout: holdout.length, results: Object.fromEntries(results), tuned: best?.model ?? null }, null, 2),
  );
  console.log(report);
  log(`[backtest] wrote ${join(opts.out, 'backtest.md')} and backtest.json`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
