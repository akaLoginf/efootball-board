import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSamples, weightedCounts } from '../src/backtest/features.js';
import { ece, evaluate, scoreOne } from '../src/backtest/metrics.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const M = (id, t, h, a, hg, ag) => ({ id, t, tid: 1, h, a, hg, ag });

test('samples only see results from before kickoff', () => {
  const ms = [
    M(1, 0, 'A', 'B', 2, 0),
    M(2, 10, 'B', 'A', 1, 1),
    M(3, 20, 'A', 'B', 0, 1), // simultaneous with 4
    M(4, 20, 'A', 'C', 3, 0),
    M(5, 30, 'B', 'A', 0, 0),
  ];
  const s = buildSamples(ms, { warmupMs: 0, formMatches: 10 });
  assert.equal(s.length, 5);
  assert.equal(s[0].h2h.length, 0);
  assert.equal(s[0].homeForm.length, 0);
  // Match 3 sees matches 1-2 but not match 4, which kicks off at the same time.
  assert.equal(s[2].h2h.length, 2);
  assert.equal(s[2].homeForm.length, 2);
  assert.equal(s[3].homeForm.length, 2);
  assert.deepEqual(s[2].homeCareer, { w: 1, d: 1, l: 0, n: 2 });
  // Match 5 has B at home. From B's view the prior H2H is L, D, W.
  const c = weightedCounts(s[4].h2h, s[4].t, 0, s[4].h2hFlip);
  assert.deepEqual(c, { w: 1, d: 1, l: 1, n: 3 });
  const a = weightedCounts(s[2].h2h, s[2].t, 0, s[2].h2hFlip); // A at home: W, D
  assert.deepEqual(a, { w: 1, d: 1, l: 0, n: 2 });
  assert.equal(s[2].outcome, 'away');
});

test('warmup matches build history but are not scored', () => {
  const ms = [M(1, 0, 'A', 'B', 1, 0), M(2, 5 * 86_400_000, 'A', 'B', 1, 0)];
  const s = buildSamples(ms, { warmupMs: 86_400_000, formMatches: 10 });
  assert.equal(s.length, 1);
  assert.equal(s[0].h2h.length, 1);
});

test('scoring rules', () => {
  const p = { home: 0.5, draw: 0.3, away: 0.2 };
  const r = scoreOne(p, 'home');
  close(r.logLoss, -Math.log(0.5));
  close(r.brier, 0.25 + 0.09 + 0.04);
  close(r.rps, (0.5 ** 2 + 0.2 ** 2) / 2);
  assert.equal(r.hit, 1);
  // RPS: an away win is worse than a draw for a home-leaning forecast.
  assert.ok(scoreOne(p, 'away').rps > scoreOne(p, 'draw').rps);
});

test('evaluate and calibration', () => {
  const samples = [{ outcome: 'home' }, { outcome: 'home' }, { outcome: 'away' }, { outcome: 'draw' }];
  const r = evaluate(samples, () => ({ home: 0.5, draw: 0.25, away: 0.25 }));
  assert.equal(r.n, 4);
  close(r.accuracy, 0.5);
  close(r.actual.home, 0.5);
  // Perfectly calibrated: 50% bin hits 2/4, 25% bin hits 2/8.
  close(ece(r.calibration), 0);
});
