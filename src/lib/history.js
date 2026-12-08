// Permanent results history. The picks ledger only keeps 24 hours; every
// settled pick is also archived here, one file per day:
//
//   <dir>/index.json        { days: [{ date, won, lost, void, hitRate, units, pricedCount, n }] }, newest first
//   <dir>/YYYY-MM-DD.json   { date, picks: [...] }, newest first
//
// Days are calendar days in the publishing device's time zone. The static
// build copies the folder to site/history/, so the page can read it directly.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { daySummary } from './picks.js';

/** YYYY-MM-DD in the local time zone. */
export const localDate = (iso) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const sideOf = (s) => (s ? { nickname: s.nickname, team: s.team } : null);

/** Just the fields the results pages show. */
export function compactPick(p) {
  return {
    id: p.id,
    startsAt: p.startsAt,
    home: sideOf(p.home),
    away: sideOf(p.away),
    tournament: p.tournament?.name ? { name: p.tournament.name } : null,
    pick: p.pick,
    probs: p.probs,
    odds: p.odds ?? null,
    h2h: p.h2h ?? null,
    result: p.result,
    score: p.score ?? null,
    units: p.units ?? null,
  };
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[history] ignoring unreadable ${path}: ${e.message}`);
    return fallback;
  }
}

async function writeJson(path, data) {
  await writeFile(`${path}.tmp`, JSON.stringify(data));
  await rename(`${path}.tmp`, path);
}

export class PicksHistory {
  constructor(dir) {
    this.dir = dir;
  }

  /**
   * Add settled picks to their day files. A pick already archived is updated
   * in place (e.g. a late correction), never duplicated.
   * @returns {Promise<number>} picks added or changed
   */
  async archive(settled) {
    if (!this.dir || !settled.length) return 0;
    await mkdir(this.dir, { recursive: true });
    const byDay = new Map();
    for (const p of settled) {
      const d = localDate(p.startsAt);
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(compactPick(p));
    }
    const index = await readJson(join(this.dir, 'index.json'), { days: [] });
    const days = new Map(index.days.map((d) => [d.date, d]));
    let changed = 0;
    let indexDirty = false;
    for (const [date, picks] of byDay) {
      const path = join(this.dir, `${date}.json`);
      const file = await readJson(path, { date, picks: [] });
      const ids = new Map(file.picks.map((p, i) => [String(p.id), i]));
      let dirty = false;
      for (const p of picks) {
        const i = ids.get(String(p.id));
        if (i === undefined) {
          ids.set(String(p.id), file.picks.push(p) - 1);
          dirty = true;
          changed++;
        } else if (JSON.stringify(file.picks[i]) !== JSON.stringify(p)) {
          file.picks[i] = p;
          dirty = true;
          changed++;
        }
      }
      if (!dirty && days.get(date)?.v === 2) continue;
      file.picks.sort((a, b) => Date.parse(b.startsAt) - Date.parse(a.startsAt));
      if (dirty) await writeJson(path, file);
      days.set(date, { date, ...daySummary(file.picks) });
      indexDirty = true;
    }
    // Days not touched by this batch but summarised by an older version: redo them.
    for (const [date, d] of days) {
      if (d.v === 2) continue;
      const file = await readJson(join(this.dir, `${date}.json`), null);
      if (file) days.set(date, { date, ...daySummary(file.picks) });
      indexDirty = true;
    }
    if (indexDirty || changed || days.size !== index.days.length) {
      await writeJson(join(this.dir, 'index.json'), { days: [...days.values()].sort((a, b) => b.date.localeCompare(a.date)) });
    }
    return changed;
  }

  /** Daily records, newest first. */
  async days(limit = Infinity) {
    const index = await readJson(join(this.dir, 'index.json'), { days: [] });
    return index.days.slice(0, limit);
  }
}
