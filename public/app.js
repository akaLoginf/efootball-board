// Pick feed: polls the board, groups upcoming matches by day, lists settled
// picks under RESULTS, and auto-refreshes.
// ?lang=pt-BR (or the browser locale) sets number, date and time formatting.

const params = new URLSearchParams(location.search);
const LOCALE = params.get('lang') || navigator.language || 'en-US';
// api/board when served by server.js; board.json in the static (GitHub Pages) build.
const BOARD_URL = document.querySelector('meta[name="board-url"]')?.content || 'api/board';
const BUSY_POLL_SEC = 4; // poll faster while the server is still scoring rows
const STATIC_POLL_SEC = 60;
const HIDE_AFTER_KICKOFF_MS = 5 * 60_000; // a static board can be ~15 min old: drop games already under way

// Confidence tiers on the pick's probability.
const TIER_HIGH = 0.55;
const TIER_PICK = 0.45;

const $ = (id) => document.getElementById(id);
const els = { feed: $('feed'), status: $('status'), banner: $('banner'), empty: $('empty'), filter: $('filter') };

const pctFmt = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const oddsFmt = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const timeFmt = new Intl.DateTimeFormat(LOCALE, { hour: '2-digit', minute: '2-digit', hour12: false });
const clockFmt = new Intl.DateTimeFormat(LOCALE, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const dayFmt = new Intl.DateTimeFormat(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' });

const pct = (p) => `${pctFmt.format(p * 100)}%`;
const signed = (x, digits = 1) => `${x >= 0 ? '+' : '−'}${new Intl.NumberFormat(LOCALE, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Math.abs(x))}`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const side = (s) => `${esc(s.team)} (${esc(s.nickname)})`;
const tournamentName = (r) => (r.tournament?.name ?? '').replace(/\s+\d{4}-\d{2}-\d{2}$/, '') || r.location || 'eFootball';
const KEY = { 1: 'home', X: 'draw', 2: 'away' };
const DOT = '<span class="dot">·</span>';

/** "MON 7 DEC" in any locale. */
function dayLabel(d) {
  const parts = Object.fromEntries(dayFmt.formatToParts(d).map((p) => [p.type, p.value]));
  return `${parts.weekday ?? ''} ${parts.day ?? ''} ${parts.month ?? ''}`.replace(/\./g, '').toUpperCase().trim();
}
const dayKey = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

const ICON = {
  margin: '<svg viewBox="0 0 12 12"><path d="M1.5 9.5 4.5 6.5 6.5 8.5 10.5 3.5"/><path d="M8 3.5h2.5V6"/></svg>',
  lock: '<svg viewBox="0 0 12 12"><rect x="2.5" y="5.5" width="7" height="5" rx="1"/><path d="M4 5.5V4a2 2 0 0 1 4 0v1.5"/></svg>',
  clock: '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.5"/><path d="M6 3.5V6l1.7 1"/></svg>',
};

let board = null;
let nextAt = 0;
let timer = null;
const collapsed = new Set(JSON.parse(localStorage.getItem('collapsedGroups') || '[]'));

// ------------------------------------------------------------ row parts --

function pickInfo(r) {
  const pick = r.prediction?.pick ?? r.pick;
  const probs = r.probs;
  if (!pick || !probs) return null;
  const k = KEY[pick];
  const p = probs[k];
  const label = pick === 'X' ? 'Draw' : `${side(pick === '1' ? r.home : r.away)} To Win`;
  const book = r.odds?.[k] > 1 ? r.odds[k] : null;
  const sorted = [probs.home, probs.draw, probs.away].sort((a, b) => b - a);
  const model = r.model?.[k] ?? p;
  return {
    pick,
    p,
    label,
    price: book ?? 1 / p,
    isBook: !!book,
    margin: sorted[0] - sorted[1],
    ev: book ? model * book - 1 : null,
    tier: p >= TIER_HIGH ? 'high' : p >= TIER_PICK ? 'pick' : 'lean',
  };
}

function tooltip(r, info) {
  if (r.pending) return 'Scoring…';
  if (r.error) return `Error: ${r.error}`;
  const d = r.detail ?? {};
  const f = (p) => (p ? `${pct(p.home)} / ${pct(p.draw)} / ${pct(p.away)}` : '-');
  const wdl = (c) => (c ? `${c.w}-${c.d}-${c.l}` : '-');
  const lines = [
    `${r.tournament?.name ?? ''}${r.location ? ` · ${r.location}` : ''}`,
    `Final      ${f(r.probs)}`,
    r.model && `Model      ${f(r.model)}`,
    d.h2hProbs && `  H2H      ${f(d.h2hProbs)}  (weight ${pct(d.h2hWeight ?? 0)})`,
    d.formProbs && `  Form     ${f(d.formProbs)}`,
    d.form && `  Recent   ${r.home.nickname} ${wdl(d.form.home)} · ${r.away.nickname} ${wdl(d.form.away)}`,
    r.market && `Market     ${f(r.market)}  (${r.market.method}, margin ${pct(r.market.overround)})`,
    r.odds && `Odds       ${r.odds.home} / ${r.odds.draw} / ${r.odds.away}${r.odds.bookmaker ? ` · ${r.odds.bookmaker}` : ''}`,
    info && `Pick       ${info.pick} at ${pct(info.p)}, fair @${oddsFmt.format(1 / info.p)}`,
    r.h2hComplete === false && 'H2H history still loading: older meetings are added on each refresh',
  ];
  return lines.filter(Boolean).join('\n');
}

function leftZone(r, extra = '') {
  const h2h = r.h2h
    ? `H2H <b>${r.h2h.w}-${r.h2h.d}-${r.h2h.l}</b>${r.h2hComplete === false ? '+' : ''}`
    : r.pending ? '' : 'H2H –';
  const meta = [esc(tournamentName(r)), extra, h2h].filter(Boolean).join(DOT);
  return `<div class="z-left">
    <span class="time">${timeFmt.format(new Date(r.startsAt))}</span>
    <div class="stack">
      <div class="title">${side(r.home)}<span class="vs">vs</span>${side(r.away)}</div>
      <div class="sub">${meta || '<span class="skel s"></span>'}</div>
    </div>
  </div>`;
}

function midZone(r, info) {
  if (!info) {
    return `<div class="z-mid"><div class="title">${r.pending ? '<span class="skel"></span>' : '–'}</div><div class="sub">${r.pending ? '<span class="skel s"></span>' : esc(r.error ?? '')}</div></div>`;
  }
  const p = r.probs;
  const fair = info.isBook ? `${DOT}fair @${oddsFmt.format(1 / info.p)}` : '';
  return `<div class="z-mid">
    <div class="title">${info.label}<span class="gold">@${oddsFmt.format(info.price)}</span></div>
    <div class="sub">1: ${pct(p.home)}${DOT}X: ${pct(p.draw)}${DOT}2: ${pct(p.away)}${fair}</div>
  </div>`;
}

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

function settledRow(s) {
  const info = pickInfo(s);
  const score = s.score ? `FT <b>${s.score.home}-${s.score.away}</b>` : '';
  const pill =
    s.result === 'won' ? '<span class="pill">Won</span>' : s.result === 'lost' ? '<span class="pill red">Lost</span>' : '<span class="pill slate">Void</span>';
  const metric =
    s.units != null
      ? `<span class="metric ${s.units < 0 ? 'neg' : ''}">${signed(s.units, 2)}u</span>`
      : s.score
        ? `<span class="metric ${s.result === 'lost' ? 'neg' : ''}">${s.score.home}-${s.score.away}</span>`
        : '<span class="metric neutral">–</span>';
  return `<article class="row settled ${s.result}" title="${esc(tooltip(s, info))}">
    ${leftZone(s, score)}${midZone(s, info)}
    <div class="z-right">${pill}${metric}<span class="hint">${ICON.lock}settled</span></div>
  </article>`;
}

// --------------------------------------------------------------- groups --

function group(key, title, meta, metric, metricCls, rowsHtml) {
  const isCollapsed = collapsed.has(key);
  return `<section class="group${isCollapsed ? ' collapsed' : ''}" data-key="${esc(key)}">
    <header class="group-head" role="button" tabindex="0" aria-expanded="${!isCollapsed}">
      <div class="gh-left"><h2>${esc(title)}</h2><span class="gh-meta">${meta}</span></div>
      <div class="gh-right">${metric ? `<span class="gh-metric ${metricCls}">${metric}</span>` : ''}<span class="chev" aria-hidden="true">▲</span></div>
    </header>
    <div class="rows">${rowsHtml}</div>
  </section>`;
}

const matches = (q) => (r) =>
  !q ||
  [r.home.nickname, r.home.team, r.away.nickname, r.away.team, r.location, r.tournament?.name].some((s) =>
    String(s ?? '').toLowerCase().includes(q),
  );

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

  // Settled picks.
  if (settled.length) {
    const won = settled.filter((s) => s.result === 'won').length;
    const lost = settled.filter((s) => s.result === 'lost').length;
    const hit = won + lost ? won / (won + lost) : null;
    const units = settled.some((s) => s.units != null) ? settled.reduce((a, s) => a + (s.units ?? 0), 0) : null;
    const metric = units != null ? `${signed(units, 2)}u` : `${won}-${lost}`;
    const cls = units != null ? (units < 0 ? 'neg' : '') : hit != null && hit < 0.45 ? 'neg' : '';
    const meta = `${settled.length} settled${DOT}${hit != null ? `${pct(hit)} hit rate` : 'no results yet'}`;
    html.push(group('results', 'Results', meta, metric, cls, settled.map(settledRow).join('')));
  }

  els.feed.innerHTML = html.join('');
  els.empty.hidden = upcoming.length > 0 || settled.length > 0 || (board.building && !board.generatedAt && !board.rows.length);
  els.empty.textContent = q ? 'No matches for that filter.' : 'No upcoming matches in the window.';
}

function toggleGroup(head) {
  const sec = head.closest('.group');
  const key = sec.dataset.key;
  const on = sec.classList.toggle('collapsed');
  head.setAttribute('aria-expanded', String(!on));
  if (on) collapsed.add(key);
  else collapsed.delete(key);
  localStorage.setItem('collapsedGroups', JSON.stringify([...collapsed]));
}

els.feed.addEventListener('click', (e) => {
  const head = e.target.closest('.group-head');
  if (head) toggleGroup(head);
});
els.feed.addEventListener('keydown', (e) => {
  const head = e.target.closest('.group-head');
  if (head && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    toggleGroup(head);
  }
});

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
