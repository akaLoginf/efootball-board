import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PicksLedger } from '../src/lib/picks.js';

const row = (id, startsAt, pick, odds = null) => ({
  id,
  startsAt,
  home: { nickname: 'A', team: 'X' },
  away: { nickname: 'B', team: 'Y' },
  probs: { home: 0.5, draw: 0.2, away: 0.3 },
  model: { home: 0.5, draw: 0.2, away: 0.3 },
  prediction: { pick },
  odds,
  h2h: { w: 1, d: 0, l: 0, n: 1 },
});

test('ledger records pre-kickoff picks and settles them', async () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  const before = '2026-12-08T12:10:00Z';
  const l = new PicksLedger(null);
  await l.record([row(1, before, '1', { home: 2.2, draw: 4, away: 3 }), row(2, before, '2'), row(3, before, '1'), row(4, '2026-12-08T11:00:00Z', '1')], now);
  assert.equal(l.picks.size, 3); // row 4 had already kicked off

  const results = {
    1: { status: 'finished', score: { home: 2, away: 1 } }, // pick 1 won
    2: { status: 'finished', score: { home: 1, away: 1 } }, // pick 2 lost
    3: { status: 'canceled', score: null },
  };
  const later = Date.parse('2026-12-08T12:30:00Z');
  await l.settle({ getResult: async (p) => results[p.id] }, later);

  const s = l.recent(12 * 3600_000, later);
  const by = Object.fromEntries(s.map((p) => [p.id, p]));
  assert.equal(by[1].result, 'won');
  assert.ok(Math.abs(by[1].units - 1.2) < 1e-9); // priced pick: +1.2u at 2.20
  assert.equal(by[2].result, 'lost');
  assert.equal(by[2].units, null); // no odds: no units
  assert.equal(by[3].result, 'void');
  const sum = l.summary(s);
  assert.deepEqual([sum.won, sum.lost, sum.void], [1, 1, 1]);
  assert.equal(sum.hitRate, 0.5);

  // A later rescore cannot overwrite a settled pick.
  await l.record([{ ...row(1, '2026-12-08T13:00:00Z', '2') }], later);
  assert.equal(l.picks.get('1').result, 'won');
});

test('settle waits until the game should be over', async () => {
  const l = new PicksLedger(null);
  const now = Date.parse('2026-12-08T12:00:00Z');
  await l.record([row(1, '2026-12-08T12:05:00Z', '1')], now);
  let calls = 0;
  await l.settle({ getResult: async () => (calls++, null) }, Date.parse('2026-12-08T12:10:00Z'));
  assert.equal(calls, 0);
});
