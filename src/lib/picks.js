// Picks ledger: keeps each board pick as it stood just before kickoff, then
// settles it (WON / LOST / VOID) once the result is in. Persisted to disk so
// server restarts and separate CI runs share one history.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { mapLimit } from './http.js';

const PICK_KEY = { 1: 'home', X: 'draw', 2: 'away' };
const SETTLE_AFTER_MS = 12 * 60_000; // eFootball games last about 10-12 minutes
const GIVE_UP_MS = 4 * 3600_000; // no result 4h after kickoff: drop it
const KEEP_MS = 24 * 3600_000;

/** Won/lost/void counts, hit rate and flat-stake units over settled picks. */
export function summarize(settled) {
  const won = settled.filter((p) => p.result === 'won').length;
  const lost = settled.filter((p) => p.result === 'lost').length;
  const priced = settled.filter((p) => p.units != null && p.result !== 'void');
  return {
    won,
    lost,
    void: settled.filter((p) => p.result === 'void').length,
    hitRate: won + lost ? won / (won + lost) : null,
    units: priced.length ? Math.round(priced.reduce((s, p) => s + p.units, 0) * 100) / 100 : null,
    pricedCount: priced.length,
  };
}

// A pick counts in the record only at PICK tier or above (probability >= 45%).
// Below that (LEAN) the page shows it as "no pick". Keep in step with TIER_PICK in public/render.js.
export const CONFIDENT_MIN = 0.45;
const r2 = (x) => Math.round(x * 100) / 100;

/** Probability the model gave its own pick. */
export const pickProb = (p) => p.probs?.[PICK_KEY[p.pick]] ?? null;
export const isConfident = (p) => (pickProb(p) ?? 0) >= CONFIDENT_MIN;

/**
 * Record of one day for the results pages: confident picks only, plus units at
 * fair odds (flat 1u at 1 / probability). At fair odds a perfectly calibrated
 * model averages 0% ROI, so the sign says whether picks won more or less often
 * than the model claimed. Not bookmaker profit.
 */
export function daySummary(picks) {
  const conf = picks.filter(isConfident);
  const lean = picks.filter((p) => !isConfident(p));
  const decided = conf.filter((p) => p.result === 'won' || p.result === 'lost');
  const fairUnits = decided.reduce((a, p) => a + (p.result === 'won' ? 1 / pickProb(p) - 1 : -1), 0);
  const leanSum = summarize(lean);
  return {
    ...summarize(conf),
    n: conf.length,
    fairUnits: r2(fairUnits),
    roi: decided.length ? Math.round((fairUnits / decided.length) * 1e4) / 1e4 : null,
    lean: { won: leanSum.won, lost: leanSum.lost },
    total: picks.length,
    v: 2,
  };
}

export class PicksLedger {
  constructor(path) {
    this.path = path;
    this.picks = new Map(); // id -> entry
    this.loading = null;
  }

  load() {
    if (!this.path) return Promise.resolve();
    this.loading ??= readFile(this.path, 'utf8')
      .then((txt) => {
        for (const p of JSON.parse(txt).picks ?? []) this.picks.set(String(p.id), p);
      })
      .catch((e) => {
        if (e.code !== 'ENOENT') console.warn(`[picks] ignoring unreadable ledger: ${e.message}`);
      });
    return this.loading;
  }

  /** Store the latest pre-kickoff prediction for each scored row. */
  async record(rows, now = Date.now()) {
    await this.load();
    for (const r of rows) {
      if (!r.probs || !r.prediction || Date.parse(r.startsAt) <= now) continue;
      const prev = this.picks.get(String(r.id));
      if (prev?.result) continue;
      this.picks.set(String(r.id), {
        id: r.id,
        startsAt: r.startsAt,
        home: r.home,
        away: r.away,
        tournament: r.tournament ?? null,
        location: r.location ?? null,
        pick: r.prediction.pick,
        probs: r.probs,
        model: r.model,
        odds: r.odds ?? null,
        h2h: r.h2h,
        result: null, // 'won' | 'lost' | 'void'
        score: null,
        units: null,
      });
    }
  }

  /** Look up results for picks whose games should be over. */
  async settle(provider, now = Date.now()) {
    await this.load();
    if (!provider.getResult) return;
    const due = [...this.picks.values()].filter(
      (p) => !p.result && now - Date.parse(p.startsAt) >= SETTLE_AFTER_MS,
    );
    await mapLimit(due.slice(0, 60), 4, async (p) => {
      let res = null;
      try {
        res = await provider.getResult(p);
      } catch {
        return; // try again next cycle
      }
      if (res?.status === 'canceled') {
        Object.assign(p, { result: 'void', units: 0 });
      } else if (res?.status === 'finished' && res.score) {
        const actual = res.score.home > res.score.away ? 'home' : res.score.home < res.score.away ? 'away' : 'draw';
        const won = PICK_KEY[p.pick] === actual;
        const price = p.odds?.[PICK_KEY[p.pick]];
        Object.assign(p, {
          result: won ? 'won' : 'lost',
          score: res.score,
          // Units only with real bookmaker odds: flat 1u stake.
          units: price > 1 ? (won ? price - 1 : -1) : null,
        });
      } else if (now - Date.parse(p.startsAt) > GIVE_UP_MS) {
        this.picks.delete(String(p.id));
      }
    });
    for (const [id, p] of this.picks) if (now - Date.parse(p.startsAt) > KEEP_MS) this.picks.delete(id);
  }

  /** Settled picks, newest first, from the last `windowMs`. */
  recent(windowMs = 12 * 3600_000, now = Date.now()) {
    return [...this.picks.values()]
      .filter((p) => p.result && now - Date.parse(p.startsAt) <= windowMs)
      .sort((a, b) => Date.parse(b.startsAt) - Date.parse(a.startsAt));
  }

  summary(settled) {
    return summarize(settled);
  }

  /** Every settled pick still in the ledger (the last 24 h), for the history archive. */
  settledAll() {
    return [...this.picks.values()].filter((p) => p.result);
  }

  async save() {
    if (!this.path) return;
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(`${this.path}.tmp`, JSON.stringify({ savedAt: new Date().toISOString(), picks: [...this.picks.values()] }));
    await rename(`${this.path}.tmp`, this.path);
  }

  /** Board payload fields: settled list and the record over it. */
  snapshot(windowMs) {
    const settled = this.recent(windowMs).slice(0, 60);
    return { settled, record: this.summary(settled) };
  }
}
