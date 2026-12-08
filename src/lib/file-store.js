// Small persistent key/value store: a JSON file, newest-last eviction.
// Holds data that never changes once final (e.g. finished tournaments), so
// separate runs (scheduled CI builds, server restarts) don't fetch it again.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export class JsonFileStore {
  constructor(path, { maxEntries = 3000 } = {}) {
    this.path = path;
    this.max = maxEntries;
    this.map = new Map();
    this.dirty = false;
    this.loading = null;
  }

  load() {
    if (!this.path) return Promise.resolve();
    this.loading ??= readFile(this.path, 'utf8')
      .then((txt) => {
        for (const [k, v] of Object.entries(JSON.parse(txt).entries ?? {})) this.map.set(k, v);
      })
      .catch((e) => {
        if (e.code !== 'ENOENT') console.warn(`[file-store] ignoring unreadable ${this.path}: ${e.message}`);
      });
    return this.loading;
  }

  get(key) {
    return this.map.get(String(key));
  }

  set(key, value) {
    const k = String(key);
    this.map.delete(k);
    this.map.set(k, value);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    this.dirty = true;
  }

  async save() {
    if (!this.path || !this.dirty) return;
    this.dirty = false;
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(`${this.path}.tmp`, JSON.stringify({ savedAt: new Date().toISOString(), entries: Object.fromEntries(this.map) }));
    await rename(`${this.path}.tmp`, this.path);
  }
}
