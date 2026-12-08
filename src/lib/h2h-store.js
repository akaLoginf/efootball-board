// Persistent, incremental store of finished H2H results per player pair.
// Old meetings never change, so after the first full walk of the history
// a refresh only needs page 1 of the compare endpoint.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export class H2HStore {
  constructor(path) {
    this.path = path;
    this.pairs = new Map(); // key -> { complete, depth, totalPages, byId: Map<id, Result> }
    this.dirty = false;
    this.loading = null;
    this.timer = null;
  }

  /** Save at most every 10s while results keep arriving. */
  scheduleSave() {
    if (this.timer || !this.path) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.save().catch((e) => console.warn(`[h2h-store] save failed: ${e.message}`));
    }, 10_000);
    this.timer.unref?.();
  }

  static key(a, b) {
    return [a, b].map((s) => String(s).toLowerCase()).sort().join('|');
  }

  load() {
    if (!this.path) return Promise.resolve();
    this.loading ??= readFile(this.path, 'utf8')
      .then((txt) => {
        const json = JSON.parse(txt);
        for (const [k, v] of Object.entries(json.pairs ?? {})) {
          this.pairs.set(k, {
            complete: !!v.complete,
            depth: v.depth ?? 0,
            totalPages: v.totalPages,
            byId: new Map((v.results ?? []).map((r) => [r.id, r])),
          });
        }
      })
      .catch((e) => {
        if (e.code !== 'ENOENT') console.warn(`[h2h-store] ignoring unreadable store: ${e.message}`);
      });
    return this.loading;
  }

  entry(a, b) {
    const k = H2HStore.key(a, b);
    let e = this.pairs.get(k);
    if (!e) this.pairs.set(k, (e = { complete: false, depth: 0, totalPages: undefined, byId: new Map() }));
    return e;
  }

  async save() {
    if (!this.path || !this.dirty) return;
    this.dirty = false;
    const pairs = {};
    for (const [k, v] of this.pairs) {
      pairs[k] = { complete: v.complete, depth: v.depth, totalPages: v.totalPages, results: [...v.byId.values()] };
    }
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify({ savedAt: new Date().toISOString(), pairs }));
    await rename(tmp, this.path);
  }
}
