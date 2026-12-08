#!/usr/bin/env node
// Build the dashboard as static files (for GitHub Pages or any static host):
//   site/            copy of public/ with the board URL pointed at board.json
//   site/board.json  the board, scored once
//
// When a build fails (API down, Cloudflare challenge), it republishes the last
// good board with lastError set, so the page shows a banner instead of going
// blank, and exits 1 so the CI run is marked failed.

import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { PicksHistory } from './lib/history.js';
import { PicksLedger } from './lib/picks.js';
import { buildBoard } from './pipeline.js';
import { createOddsSource, createProvider } from './providers/index.js';

const OUT = process.env.SITE_DIR || 'site';
const LAST = '.cache/last-board.json';
const cfg = loadConfig();

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

async function main() {
  await rm(OUT, { recursive: true, force: true });
  await mkdir('.cache', { recursive: true });
  await cp('public', OUT, { recursive: true });
  const indexPath = join(OUT, 'index.html');
  const html = await readFile(indexPath, 'utf8');
  await writeFile(indexPath, html.replace('content="api/board"', 'content="board.json"'));

  const provider = createProvider(cfg);
  const oddsSource = createOddsSource(cfg, provider);
  let payload;
  let failed = null;
  try {
    const res = await buildBoard({
      provider,
      oddsSource,
      cfg,
      onProgress: (d, n) => d % 10 === 0 && console.log(`scored ${d}/${n}`),
    });
    const bad = res.rows.filter((r) => r.error);
    if (res.rows.length && bad.length === res.rows.length) throw new Error(`every row failed: ${bad[0].error}`);
    const ledger = new PicksLedger(cfg.picksPath);
    await ledger.record(res.rows);
    await ledger.settle(provider);
    await ledger.save();
    const history = new PicksHistory(cfg.historyDir);
    await history.archive(ledger.settledAll());
    payload = {
      ...res,
      ...ledger.snapshot(cfg.settledWindowHours * 3600_000),
      history: await history.days(cfg.historyDays),
      static: true,
      building: false,
      lastError: null,
      progress: { done: res.rows.length, total: res.rows.length },
    };
    await writeFile(LAST, JSON.stringify(payload));
    console.log(`board: ${res.rows.length} rows (${bad.length} failed) in ${res.buildMs}ms`, provider.http?.stats ?? '');
  } catch (e) {
    failed = e;
    const prev = await readJson(LAST);
    payload = { ...(prev ?? { rows: [], provider: provider.name, oddsSource: 'none' }), static: true, building: false, lastError: e.message };
    console.error(`::error::board build failed: ${e.message}`);
  }
  await writeFile(join(OUT, 'board.json'), JSON.stringify(payload));
  // Results history pages read these files directly.
  await cp(cfg.historyDir, join(OUT, 'history'), { recursive: true }).catch((e) => {
    if (e.code !== 'ENOENT') console.warn(`history not copied: ${e.message}`);
  });
  await provider.flush?.().catch(() => {});
  if (failed) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
