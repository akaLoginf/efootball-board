// Pick feed: polls the board, groups upcoming matches by day, lists the latest
// settled picks under RESULTS and the record of each day under DAILY RECORD,
// and auto-refreshes. Full results per day are on history.html.

import {
  DOT,
  ICON,
  clockFmt,
  dayKey,
  dayLabel,
  dayRow,
  esc,
  group,
  historyUrl,
  leftZone,
  matches,
  midZone,
  pct,
  pickInfo,
  recordMetric,
  settledRow,
  signed,
  tally,
  timeFmt,
  tooltip,
  wireGroups,
} from './render.js';

// api/board when served by server.js; board.json in the static (GitHub Pages) build.
const BOARD_URL = document.querySelector('meta[name="board-url"]')?.content || 'api/board';
const BUSY_POLL_SEC = 4; // poll faster while the server is still scoring rows
const STATIC_POLL_SEC = 60;
const HIDE_AFTER_KICKOFF_MS = 5 * 60_000; // a static board can be ~15 min old: drop games already under way

const $ = (id) => document.getElementById(id);
const els = { feed: $('feed'), status: $('status'), banner: $('banner'), empty: $('empty'), filter: $('filter') };

let board = null;
let nextAt = 0;
let timer = null;

// ------------------------------------------------------------ row parts --

function upcomingRight(r, info, now) {
  if (!info) return `<div class="z-right"><span class="pill slate">${r.pending ? '…' : 'N/A'}</span></div>`;
  const started = Date.parse(r.startsAt) <= now;
  const pill = started
    ? '<span class="pill amber">Live</span>'
    : info.tier === 'high'
      ? '<span class="pill">High</span>'
      : info.tier === 'pick'
        ? `<span class="pill">Pick ${info.pick}</span>`
        : `<span class="pill amber">Lean ${info.pick}</span>`;
  const metric = info.ev != null
    ? `<span class="metric ${info.ev < 0 ? 'neg' : ''}">${signed(info.ev * 100)}%<small>EV</small></span>`
    : `<span class="metric ${info.tier === 'lean' ? 'neutral' : ''}">${signed(info.margin * 100)}%</span>`;
  const mins = Math.round((Date.parse(r.startsAt) - now) / 60_000);
  const hint = started
    ? `<span class="hint">${ICON.lock}locked</span>`
    : info.ev != null
      ? `<span class="hint">${ICON.margin}vs market</span>`
      : `<span class="hint" title="Lead over the next most likely outcome">${ICON.margin}margin · ${mins > 0 ? `in ${mins} min` : 'now'}</span>`;
  return `<div class="z-right">${pill}${metric}${hint}</div>`;
}

function upcomingRow(r, now) {
  const info = pickInfo(r);
  const cls = ['row', Date.parse(r.startsAt) <= now && 'started', r.pending && 'pending'].filter(Boolean).join(' ');
  return `<article class="${cls}" title="${esc(tooltip(r, info))}">${leftZone(r)}${midZone(r, info)}${upcomingRight(r, info, now)}</article>`;
}

// --------------------------------------------------------------- render --

function render() {
  if (!board) return;
  const q = els.filter.value.trim().toLowerCase();
  const now = Date.now();
  const upcoming = board.rows.filter((r) => Date.parse(r.startsAt) > now - HIDE_AFTER_KICKOFF_MS).filter(matches(q));
  const settled = (board.settled ?? []).filter(matches(q));

  // Upcoming, one group per local day.
  const days = new Map();
  for (const r of upcoming) {
    const d = new Date(r.startsAt);
    const k = dayKey(d);
    if (!days.has(k)) days.set(k, { date: d, rows: [] });
    days.get(k).rows.push(r);
  }
  const html = [];
  for (const [k, { date, rows }] of days) {
    const infos = rows.map(pickInfo).filter(Boolean);
    const high = infos.filter((i) => i.tier === 'high').length;
    const evs = infos.filter((i) => i.ev != null);
    const posEv = evs.filter((i) => i.ev > 0);
    const metric = evs.length ? `${posEv.length} +EV` : `${high} HIGH`;
    const meta = `${rows.length} match${rows.length === 1 ? '' : 'es'}${DOT}${high} high-confidence pick${high === 1 ? '' : 's'}`;
    html.push(group(`day:${k}`, dayLabel(date), meta, metric, high || posEv.length ? '' : 'neutral', rows.map((r) => upcomingRow(r, now)).join('')));
  }

  // Latest settled picks.
  if (settled.length) {
    const t = tally(settled);
    const { metric, cls } = recordMetric(t);
    const meta = `latest ${settled.length}${DOT}${t.hit != null ? `${pct(t.hit)} hit rate` : 'no results yet'}`;
    const more = `<a class="row more" href="${historyUrl()}">All results by day${ICON.arrow}</a>`;
    html.push(group('results', 'Results', meta, metric, cls, settled.map(settledRow).join('') + more));
  }

  // Record of each day (full days, not just the latest picks).
  const history = q ? [] : (board.history ?? []);
  if (history.length) {
    const won = history.reduce((a, d) => a + d.won, 0);
    const lost = history.reduce((a, d) => a + d.lost, 0);
    const hit = won + lost ? won / (won + lost) : null;
    const meta = `${history.length} day${history.length === 1 ? '' : 's'}${DOT}${hit != null ? `${pct(hit)} hit rate` : 'no results yet'}`;
    const { metric, cls } = recordMetric({ won, lost, hit, units: history.some((d) => d.units != null) ? history.reduce((a, d) => a + (d.units ?? 0), 0) : null });
    html.push(group('daily', 'Daily record', meta, metric, cls, history.map((d) => dayRow(d)).join('')));
  }

  els.feed.innerHTML = html.join('');
  els.empty.hidden = upcoming.length > 0 || settled.length > 0 || (board.building && !board.generatedAt && !board.rows.length);
  els.empty.textContent = q ? 'No matches for that filter.' : 'No upcoming matches in the window.';
}

wireGroups(els.feed);

// --------------------------------------------------------------- status --

function renderStatus() {
  if (!board) return;
  const secs = Math.max(0, Math.round((nextAt - Date.now()) / 1000));
  const s = els.status;
  s.classList.toggle('busy', !!board.building);
  s.classList.toggle('err', !!board.lastError);
  if (board.building && board.progress?.total) {
    s.textContent = `Scoring ${board.progress.done}/${board.progress.total}`;
  } else if (board.generatedAt && board.static) {
    const mins = Math.max(0, Math.round((Date.now() - Date.parse(board.generatedAt)) / 60_000));
    s.textContent = `Built ${timeFmt.format(new Date(board.generatedAt))} · ${mins} min ago`;
  } else if (board.generatedAt) {
    s.textContent = `Updated ${clockFmt.format(new Date(board.generatedAt))} · next ${secs}s`;
  } else {
    s.textContent = 'Fetching fixtures…';
  }
}

async function load() {
  clearTimeout(timer);
  let wait = 30;
  try {
    const res = await fetch(`${BOARD_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    board = await res.json();
    els.banner.hidden = !board.lastError;
    els.banner.textContent = board.lastError ? `Last refresh failed: ${board.lastError}. Showing the previous data.` : '';
    if (board.static && board.generatedAt && Date.now() - Date.parse(board.generatedAt) > 45 * 60_000) {
      els.banner.hidden = false;
      els.banner.textContent = `This board was built ${Math.round((Date.now() - Date.parse(board.generatedAt)) / 60_000)} minutes ago. The scheduled rebuild may be delayed or failing.`;
    }
    wait = board.static ? STATIC_POLL_SEC : board.building ? BUSY_POLL_SEC : board.refreshSec || 30;
    render();
  } catch (e) {
    els.banner.hidden = false;
    els.banner.textContent = `Can't load the board (${e.message}). Retrying…`;
    wait = 10;
  }
  nextAt = Date.now() + wait * 1000;
  renderStatus();
  timer = setTimeout(load, wait * 1000);
}

els.filter.addEventListener('input', render);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') load();
});
let minute = -1;
setInterval(() => {
  renderStatus();
  // Re-render once a minute so countdowns, live pills and hidden kickoffs stay current.
  const m = Math.floor(Date.now() / 60_000);
  if (m !== minute) {
    minute = m;
    render();
  }
}, 1000);

load();
