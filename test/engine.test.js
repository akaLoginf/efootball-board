import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { aggregateH2H, decayWeight, tally } from '../src/engine/h2h.js';
import { blend, devig, laplace, modelProbabilities, pickPrediction } from '../src/engine/probability.js';
import { parseEsoccerName } from '../src/providers/betsapi.js';
import { sameFixture } from '../src/providers/index.js';
import { normalizeEsbMatch } from '../src/schema.js';

const cfg = loadConfig({});
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const sum = (p) => p.home + p.draw + p.away;
const R = (id, home, away, hg, ag, startsAt = '2026-12-01T00:00:00Z') => ({ id, startsAt, home, away, homeGoals: hg, awayGoals: ag });

test('normalizeEsbMatch maps a real compare/matches item', () => {
  const raw = {
    id: 2419419,
    date: '2026-12-07T19:46:00Z',
    status_id: 3,
    tournament: { id: 264384, token: 'x', token_international: 'Premier League 2026-12-07', status_id: 3 },
    console: { id: 3, token: '3', token_international: '3' },
    participant1: { id: 957061, nickname: 'hit', score: 3, team: { id: 8, token: 'Тоттенхэм', token_international: 'Tottenham' } },
    participant2: { id: 957058, nickname: 'Maki', score: 2, team: { id: 7, token: 'Арсенал', token_international: 'Arsenal' } },
  };
  const m = normalizeEsbMatch(raw);
  assert.equal(m.status, 'finished');
  assert.deepEqual(m.score, { home: 3, away: 2 });
  assert.equal(m.home.team, 'Tottenham');
  assert.equal(m.away.nickname, 'Maki');
  assert.equal(normalizeEsbMatch({ ...raw, status_id: 1, participant1: { ...raw.participant1, score: null } }).score, null);
});

test('H2H is counted from the home player view in both orientations', () => {
  const results = [
    R(1, 'A', 'B', 2, 1), // A win
    R(2, 'B', 'A', 3, 0), // A loss
    R(3, 'b', 'a', 1, 1), // draw, case-insensitive
    R(4, 'A', 'C', 5, 0), // other opponent: ignored
    R(1, 'A', 'B', 2, 1), // duplicate id: ignored
  ];
  assert.deepEqual(aggregateH2H(results, 'A', 'B').raw, { w: 1, d: 1, l: 1, n: 3 });
  assert.deepEqual(aggregateH2H(results, 'B', 'A').raw, { w: 1, d: 1, l: 1, n: 3 });
  assert.deepEqual(tally(results, 'A').raw, { w: 2, d: 1, l: 1, n: 4 });
});

test('recency decay halves weight at the half-life', () => {
  const now = Date.parse('2026-12-07T00:00:00Z');
  close(decayWeight('2026-11-07T00:00:00Z', now, 30), 0.5);
  close(decayWeight('2026-11-07T00:00:00Z', now, 0), 1);
});

test('Laplace smoothing keeps small samples away from 0 and 1', () => {
  const p = laplace({ w: 2, d: 0, l: 0 }, { alpha: 1 });
  close(p.w, 3 / 5);
  close(p.d, 1 / 5);
  close(p.w + p.d + p.l, 1);
});

test('model probabilities sum to 1 and lean toward the stronger player', () => {
  const out = modelProbabilities(
    {
      h2h: { w: 30, d: 10, l: 17, n: 57 },
      homeForm: { w: 20, d: 5, l: 10, n: 35 },
      awayForm: { w: 12, d: 6, l: 18, n: 36 },
      homeCareer: { w: 1889, d: 1013, l: 1280, n: 4182 },
      awayCareer: { w: 2535, d: 928, l: 2175, n: 5638 },
    },
    cfg.model,
  );
  close(sum(out.probs), 1);
  assert.ok(out.probs.home > out.probs.away);
  assert.ok(out.components.h2hWeight > 0 && out.components.h2hWeight < cfg.model.h2hMaxWeight);
});

test('no history at all gives a symmetric result', () => {
  const out = modelProbabilities({}, cfg.model);
  close(out.probs.home, out.probs.away);
  close(sum(out.probs), 1);
});

test('devig methods remove the margin and keep the ordering', () => {
  const odds = { home: 1.8, draw: 4.0, away: 4.2 };
  for (const method of ['multiplicative', 'power', 'shin']) {
    const p = devig(odds, method);
    close(sum(p), 1, 1e-6);
    assert.ok(p.home > p.draw && p.draw > p.away, method);
    assert.ok(p.overround > 0);
  }
  // Multiplicative is exactly proportional.
  const m = devig(odds, 'multiplicative');
  close(m.home / m.away, 4.2 / 1.8);
  // Power and Shin take more margin off the longshot than proportional does.
  assert.ok(devig(odds, 'power').away < m.away);
  assert.ok(devig(odds, 'shin').away < m.away);
  assert.throws(() => devig({ home: 1, draw: 3, away: 3 }), RangeError);
});

test('blend and prediction', () => {
  const model = { home: 0.5, draw: 0.2, away: 0.3 };
  const market = { home: 0.4, draw: 0.25, away: 0.35 };
  const f = blend(model, market, 0.5);
  close(f.home, 0.45);
  assert.equal(pickPrediction(f).pick, '1');
  assert.equal(pickPrediction({ home: 0.3, draw: 0.4, away: 0.3 }).pick, 'X');
  const e = pickPrediction({ home: 0.3, draw: 0.2, away: 0.5 }, { model: { home: 0.45, draw: 0.2, away: 0.35 }, market: { home: 0.3, draw: 0.2, away: 0.5 }, mode: 'edge' });
  assert.equal(e.pick, '1');
  assert.equal(e.basis, 'edge');
});

test('BetsAPI esoccer names and cross-provider fixture matching', () => {
  assert.deepEqual(parseEsoccerName('Man City (Bjela) Esports'), { team: 'Man City', nickname: 'Bjela' });
  const a = { home: { nickname: 'Bjela' }, away: { nickname: 'Uchihax' }, startsAt: '2026-12-07T19:20:00Z' };
  assert.ok(sameFixture(a, { ...a, startsAt: '2026-12-07T19:25:00Z' }));
  assert.ok(!sameFixture(a, { ...a, home: a.away, away: a.home }));
  assert.ok(!sameFixture(a, { ...a, startsAt: '2026-12-07T20:20:00Z' }));
});
