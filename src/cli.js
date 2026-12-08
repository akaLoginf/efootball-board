#!/usr/bin/env node
// node src/cli.js inspect   probe each ESportsBattle endpoint and print its shape
// node src/cli.js board     build the board once and print it as a table

import { loadConfig } from './config.js';
import { HttpClient } from './lib/http.js';
import { buildBoard } from './pipeline.js';
import { createOddsSource, createProvider } from './providers/index.js';
import { ESB_BASE } from './providers/esportsbattle.js';

const cfg = loadConfig();
const cmd = process.argv[2] ?? 'board';

function shape(v, depth = 0) {
  if (Array.isArray(v)) return v.length ? `[${shape(v[0], depth)}] x${v.length}` : '[]';
  if (v && typeof v === 'object') {
    if (depth > 1) return '{...}';
    return `{ ${Object.entries(v).map(([k, x]) => `${k}: ${shape(x, depth + 1)}`).join(', ')} }`;
  }
  return v === null ? 'null' : typeof v;
}

async function inspect() {
  const http = new HttpClient({
    baseUrl: ESB_BASE,
    headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
    ratePerSec: 2,
  });
  const nearest = await http.getJson('/api/tournaments/nearest-matches');
  const m = nearest[0];
  const a = m.participant1.nickname;
  const b = m.participant2.nickname;
  const since = new Date(Date.now() - 3 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const tours = await http.getJson('/api/tournaments', { query: { page: 1, dateFrom: since } });
  const probes = [
    ['/api/statuses'],
    ['/api/tournaments/nearest-matches', null, nearest],
    [`/api/tournaments?page=1&dateFrom=${since}`, null, tours],
    [`/api/tournaments/${tours.tournaments[0]?.id}/matches`],
    [`/api/participants/${a}`],
    [`/api/participants/${a}/tournaments?page=1`],
    [`/api/participants/${a}/compare/${b}/matches?page=1`],
  ];
  for (const [path, , pre] of probes) {
    const t = Date.now();
    const data = pre ?? (await http.getJson(path));
    console.log(`\nGET ${path}  (${Date.now() - t}ms)\n  ${shape(data)}`);
  }
  console.log('\nhttp stats', http.stats);
}

async function board() {
  const provider = createProvider(cfg);
  const oddsSource = createOddsSource(cfg, provider);
  const t0 = Date.now();
  const res = await buildBoard({
    provider,
    oddsSource,
    cfg,
    onProgress: (d, n) => process.stderr.write(`\rscoring ${d}/${n} `),
  });
  process.stderr.write('\n');
  const pct = (x) => (x == null ? '   -  ' : `${(x * 100).toFixed(1).padStart(5)}%`);
  const hhmm = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  console.log('TIME   MATCH                                                   P(1)    P(X)    P(2)  PRED  H2H');
  for (const r of res.rows) {
    const match = `${r.home.team} (${r.home.nickname}) vs ${r.away.team} (${r.away.nickname})`;
    console.log(
      `${hhmm(r.startsAt)}  ${match.padEnd(54).slice(0, 54)} ${pct(r.probs?.home)} ${pct(r.probs?.draw)} ${pct(r.probs?.away)}   ${r.prediction?.pick ?? '-'}   H2H ${r.h2h.w}-${r.h2h.d}-${r.h2h.l}${r.h2hComplete ? "" : "+"}${r.error ? `  ERROR ${r.error}` : ''}`,
    );
  }
  console.log(`\n${res.rows.length} matches in ${Date.now() - t0}ms; http`, provider.http?.stats);
}

(cmd === 'inspect' ? inspect() : board()).catch((e) => {
  console.error(e);
  process.exit(1);
});
