import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PicksHistory, localDate } from '../src/lib/history.js';

const pick = (id, startsAt, result, extra = {}) => ({
  id,
  startsAt,
  home: { nickname: 'A', team: 'Roma', entryId: 1 },
  away: { nickname: 'B', team: 'Napoli', entryId: 2 },
  tournament: { id: 9, name: 'Serie A 2026-12-08' },
  location: 'Arena',
  pick: '1',
  probs: { home: 0.5, draw: 0.2, away: 0.3 },
  model: { home: 0.5, draw: 0.2, away: 0.3 },
  odds: null,
  h2h: { w: 1, d: 0, l: 1, n: 2 },
  result,
  score: result === 'won' ? { home: 2, away: 1 } : { home: 0, away: 1 },
  units: null,
  ...extra,
});

test('archives settled picks by local day, without duplicates, and keeps a daily index', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'history-'));
  try {
    const h = new PicksHistory(dir);
    const day1 = new Date(2026, 11, 7, 12, 0).toISOString();
    const day2a = new Date(2026, 11, 8, 9, 0).toISOString();
    const day2b = new Date(2026, 11, 8, 10, 0).toISOString();

    assert.equal(await h.archive([pick(1, day1, 'won'), pick(2, day2a, 'lost')]), 2);
    // Same picks again plus one new: only the new one counts.
    assert.equal(await h.archive([pick(1, day1, 'won'), pick(2, day2a, 'lost'), pick(3, day2b, 'won')]), 1);
    assert.equal(await h.archive([pick(3, day2b, 'won')]), 0);

    const days = await h.days();
    assert.deepEqual(days.map((d) => d.date), [localDate(day2a), localDate(day1)]);
    assert.equal(days[0].won, 1);
    assert.equal(days[0].lost, 1);
    assert.equal(days[0].n, 2);
    assert.equal(days[0].hitRate, 0.5);

    const file = JSON.parse(await readFile(join(dir, `${localDate(day2a)}.json`), 'utf8'));
    assert.deepEqual(file.picks.map((p) => p.id), [3, 2]); // newest first
    assert.equal(file.picks[0].home.entryId, undefined); // compacted
    assert.equal(file.picks[0].tournament.name, 'Serie A 2026-12-08');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('localDate uses the local calendar day', () => {
  assert.equal(localDate(new Date(2026, 0, 2, 23, 59).toISOString()), '2026-01-02');
  assert.equal(localDate(new Date(2026, 0, 3, 0, 1).toISOString()), '2026-01-03');
});

test('daySummary counts confident picks only and prices units at fair odds', async () => {
  const { daySummary } = await import('../src/lib/picks.js');
  const t = new Date(2026, 11, 8, 12).toISOString();
  const s = daySummary([
    pick(1, t, 'won', { probs: { home: 0.5, draw: 0.2, away: 0.3 } }), // fair 2.00: +1u
    pick(2, t, 'lost', { probs: { home: 0.6, draw: 0.2, away: 0.2 } }), // -1u
    pick(3, t, 'won', { probs: { home: 0.4, draw: 0.3, away: 0.3 } }), // lean: not counted
    pick(4, t, 'lost', { probs: { home: 0.42, draw: 0.3, away: 0.28 } }), // lean
  ]);
  assert.equal(s.won, 1);
  assert.equal(s.lost, 1);
  assert.equal(s.n, 2);
  assert.equal(s.fairUnits, 0);
  assert.equal(s.roi, 0);
  assert.deepEqual(s.lean, { won: 1, lost: 1 });
  assert.equal(s.total, 4);
  assert.equal(s.v, 2);
});

test('index entries from an older version are re-summarised', async () => {
  const { writeFile, mkdir } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'history-'));
  try {
    const t = new Date(2026, 11, 8, 12).toISOString();
    const t2 = new Date(2026, 11, 9, 12).toISOString();
    const d = localDate(t);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${d}.json`), JSON.stringify({ date: d, picks: [pick(1, t, 'won'), pick(2, t, 'won', { probs: { home: 0.4, draw: 0.3, away: 0.3 } })] }));
    await writeFile(join(dir, 'index.json'), JSON.stringify({ days: [{ date: d, n: 2, won: 2, lost: 0 }] }));
    const h = new PicksHistory(dir);
    await h.archive([pick(3, t2, 'lost')]); // touches another day only
    const old = (await h.days()).find((x) => x.date === d);
    assert.equal(old.v, 2);
    assert.equal(old.won, 1); // the lean win no longer counts
    assert.equal(old.lean.won, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
