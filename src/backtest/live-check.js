#!/usr/bin/env node
// Live vs backtest check: do the probabilities the live board published match
// what the backtest pipeline predicts for the same matches?
//
//   node src/backtest/live-check.js [--days 12] [ledger.json ...]
//
// Reads settled picks from one or more picks ledgers (default: config picksPath),
// rebuilds walk-forward samples from the backtest dataset, and scores both the
// live probabilities and the backtest model's on exactly the same matches.

import { readFileSync } from 'node:fs';
import { loadConfig } from '../config.js';
import { modelProbabilities, normalize } from '../engine/probability.js';
import { RatingModel } from '../engine/ratings.js';
import { loadDataset } from './dataset.js';
import { buildSamples, weightedCounts } from './features.js';
import { evaluate } from './metrics.js';

const argv = process.argv.slice(2);
const di = argv.indexOf('--days');
const days = di >= 0 ? Number(argv[di + 1]) : 12;
const files = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--days');
const cfg = loadConfig();
const log = (m) => process.stderr.write(`${m}\n`);

const picks = new Map();
for (const f of files.length ? files : [cfg.picksPath]) {
  const raw = JSON.parse(readFileSync(f, 'utf8'));
  for (const p of raw.picks ?? Object.values(raw)) {
    if (p?.score && (p.result === 'won' || p.result === 'lost')) picks.set(String(p.id), p);
  }
}
log(`${picks.size} settled live picks`);

const matches = await loadDataset({ days, log: (m) => log(`[dataset] ${m}`) });
const samples = buildSamples(matches, { warmupMs: 0, formMatches: 30 });
const byId = new Map(samples.map((s) => [String(s.id), s]));

const predict = (model) => (s) =>
  modelProbabilities(
    {
      h2h: weightedCounts(s.h2h, s.t, model.h2hHalfLifeDays, s.h2hFlip),
      homeForm: weightedCounts(s.homeForm, s.t, model.formHalfLifeDays),
      awayForm: weightedCounts(s.awayForm, s.t, model.formHalfLifeDays),
      homeCareer: s.homeCareer,
      awayCareer: s.awayCareer,
    },
    model,
  ).probs;

// Goal ratings, replayed walk-forward (same-kickoff batches predicted before updating).
const rm = new RatingModel(cfg.ratings.params);
const ratingPred = new Map();
for (let i = 0; i < matches.length; ) {
  let j = i;
  while (j < matches.length && matches[j].t === matches[i].t) j++;
  for (let k = i; k < j; k++) ratingPred.set(String(matches[k].id), rm.predict(matches[k].h, matches[k].a, matches[k].lg, matches[k].t).probs);
  for (let k = i; k < j; k++) rm.update(matches[k].h, matches[k].a, matches[k].lg, matches[k].t, matches[k].hg, matches[k].ag);
  i = j;
}
const w = cfg.ratings.weight;
const withRatings = (base) => (s) => {
  const r = ratingPred.get(String(s.id));
  const b = base(s);
  return normalize({ home: w * r.home + (1 - w) * b.home, draw: w * r.draw + (1 - w) * b.draw, away: w * r.away + (1 - w) * b.away });
};

const both = [];
for (const [id, p] of picks) {
  const s = byId.get(id);
  if (s) both.push({ ...s, live: p.probs, liveH2h: p.h2h });
}
log(`${both.length} of ${picks.size} found in the backtest dataset`);

const f = (x) => x.toFixed(3);
const pc = (x) => `${(x * 100).toFixed(1)}%`;
const rows = [
  ['live board (as published)', (s) => s.live],
  ['backtest model, same config', predict(cfg.model)],
  ['backtest model, form only', predict({ ...cfg.model, h2hMaxWeight: 0 })],
  [`new: ${w} goal ratings + ${Math.round((1 - w) * 10) / 10} H2H/form`, withRatings(predict(cfg.model))],
  ['uniform 1/3', () => ({ home: 1 / 3, draw: 1 / 3, away: 1 / 3 })],
];
console.log(`\n${both.length} matches, ${new Date(Math.min(...both.map((s) => s.t))).toISOString()} → ${new Date(Math.max(...both.map((s) => s.t))).toISOString()}`);
console.log('model | log loss | accuracy');
for (const [name, fn] of rows) {
  const r = evaluate(both, fn);
  console.log(`${name} | ${f(r.logLoss)} | ${pc(r.accuracy)}`);
}

// Where do they disagree, and why?
let diff = 0;
let h2hLive = 0;
let h2hBt = 0;
const bt = predict(cfg.model);
const gaps = both.map((s) => {
  const b = bt(s);
  const d = Math.max(...['home', 'draw', 'away'].map((k) => Math.abs(b[k] - s.live[k])));
  diff += d;
  h2hLive += s.liveH2h?.n ?? 0;
  h2hBt += s.h2h.length;
  return { s, b, d };
});
console.log(`\nmean max |live - backtest| = ${pc(diff / both.length)}`);
console.log(`mean H2H meetings used: live ${(h2hLive / both.length).toFixed(0)}, backtest window ${(h2hBt / both.length).toFixed(0)}`);
console.log('\nlargest gaps:');
for (const { s, b, d } of gaps.sort((x, y) => y.d - x.d).slice(0, 8)) {
  const fmt = (p) => `${pc(p.home)}/${pc(p.draw)}/${pc(p.away)}`;
  console.log(
    `${s.home} v ${s.away}  live ${fmt(s.live)} (H2H n=${s.liveH2h?.n})  backtest ${fmt(b)} (H2H n=${s.h2h.length})  actual ${s.outcome}  gap ${pc(d)}`,
  );
}
