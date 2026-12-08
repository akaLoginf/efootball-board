import assert from 'node:assert/strict';
import { test } from 'node:test';
import { leagueOf } from '../src/backtest/dataset.js';
import { RatingModel, poisson1x2 } from '../src/engine/ratings.js';

const sum = (p) => p.home + p.draw + p.away;

test('poisson1x2 sums to 1 and is symmetric', () => {
  const p = poisson1x2(2.5, 2.5);
  assert.ok(Math.abs(sum(p) - 1) < 1e-9);
  assert.ok(Math.abs(p.home - p.away) < 1e-9);
  const q = poisson1x2(3, 1.5);
  assert.ok(q.home > q.away);
  assert.ok(Math.abs(sum(q) - 1) < 1e-9);
});

test('drawBoost raises the draw share', () => {
  const a = poisson1x2(2, 2, 1);
  const b = poisson1x2(2, 2, 1.3);
  assert.ok(b.draw > a.draw);
  assert.ok(Math.abs(sum(b) - 1) < 1e-9);
});

test('ratings learn that a player who keeps winning is stronger', () => {
  const rm = new RatingModel({ lr: 0.05, lrNew: 0.2, decayDays: 0 });
  const t0 = Date.UTC(2026, 11, 1);
  for (let i = 0; i < 40; i++) {
    rm.update('Strong', 'Weak', 'Serie A', t0 + i * 60_000, 4, 1);
    rm.update('Weak', 'Strong', 'Serie A', t0 + i * 60_000 + 30_000, 1, 4);
  }
  const p = rm.predict('Strong', 'Weak', 'Serie A', t0 + 41 * 60_000);
  assert.ok(p.probs.home > 0.6, `expected Strong favoured, got ${JSON.stringify(p.probs)}`);
  assert.ok(p.lh > p.la);
  // Unknown players fall back to the league average: an even match.
  const u = rm.predict('Nobody', 'Anybody', 'Serie A', t0);
  assert.ok(Math.abs(u.probs.home - u.probs.away) < 0.05);
});

test('ratings decay toward average over time', () => {
  const rm = new RatingModel({ lr: 0.1, lrNew: 0, decayDays: 10 });
  const t0 = Date.UTC(2026, 11, 1);
  for (let i = 0; i < 20; i++) rm.update('A', 'B', 'L', t0 + i * 60_000, 5, 0);
  const now = rm.rated('A', t0 + 20 * 60_000).att;
  const later = rm.rated('A', t0 + 10 * 86_400_000).att;
  assert.ok(now > 0 && later > 0 && later < now * 0.6);
});

test('leagueOf strips the date suffix', () => {
  assert.equal(leagueOf({ name: 'Champions League AFC 2026-12-08' }), 'Champions League AFC');
  assert.equal(leagueOf({ league: { token_international: 'Volta Premier League' }, token_international: 'x 2026-12-07' }), 'Volta Premier League');
  assert.equal(leagueOf({}), 'unknown');
});
