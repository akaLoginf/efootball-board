// Shared rendering for the feed (app.js) and the results pages (history.js).
// ?lang=pt-BR (or the browser locale) sets number, date and time formatting.

const params = new URLSearchParams(location.search);
export const LOCALE = params.get('lang') || navigator.language || 'en-US';

// Confidence tiers on the pick's probability.
export const TIER_HIGH = 0.55;
export const TIER_PICK = 0.45;

const pctFmt = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
export const oddsFmt = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const timeFmt = new Intl.DateTimeFormat(LOCALE, { hour: '2-digit', minute: '2-digit', hour12: false });
export const clockFmt = new Intl.DateTimeFormat(LOCALE, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const dayFmt = new Intl.DateTimeFormat(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' });

export const pct = (p) => `${pctFmt.format(p * 100)}%`;
export const signed = (x, digits = 1) =>
  `${x >= 0 ? '+' : '−'}${new Intl.NumberFormat(LOCALE, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Math.abs(x))}`;
export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const side = (s) => `${esc(s.team)} (${esc(s.nickname)})`;
const tournamentName = (r) => (r.tournament?.name ?? '').replace(/\s+\d{4}-\d{2}-\d{2}$/, '') || r.location || 'eFootball';
const KEY = { 1: 'home', X: 'draw', 2: 'away' };
export const DOT = '<span class="dot">·</span>';

/** "MON 7 DEC" in any locale. */
export function dayLabel(d) {
  const parts = Object.fromEntries(dayFmt.formatToParts(d).map((p) => [p.type, p.value]));
  return `${parts.weekday ?? ''} ${parts.day ?? ''} ${parts.month ?? ''}`.replace(/\./g, '').toUpperCase().trim();
}
export const dayKey = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
/** Local Date for a "YYYY-MM-DD" history key. */
export const dateOfKey = (k) => {
  const [y, m, d] = k.split('-').map(Number);
  return new Date(y, m - 1, d);
};

export const ICON = {
  margin: '<svg viewBox="0 0 12 12"><path d="M1.5 9.5 4.5 6.5 6.5 8.5 10.5 3.5"/><path d="M8 3.5h2.5V6"/></svg>',
  lock: '<svg viewBox="0 0 12 12"><rect x="2.5" y="5.5" width="7" height="5" rx="1"/><path d="M4 5.5V4a2 2 0 0 1 4 0v1.5"/></svg>',
  clock: '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.5"/><path d="M6 3.5V6l1.7 1"/></svg>',
  arrow: '<svg viewBox="0 0 12 12"><path d="M4.5 2.5 8 6l-3.5 3.5"/></svg>',
};

// ------------------------------------------------------------ row parts --

export function pickInfo(r) {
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

export function tooltip(r, info) {
  if (r.pending) return 'Scoring…';
  if (r.error) return `Error: ${r.error}`;
  const d = r.detail ?? {};
  const f = (p) => (p ? `${pct(p.home)} / ${pct(p.draw)} / ${pct(p.away)}` : '-');
  const wdl = (c) => (c ? `${c.w}-${c.d}-${c.l}` : '-');
  const lines = [
    `${r.tournament?.name ?? ''}${r.location ? ` · ${r.location}` : ''}`,
    `Final      ${f(r.probs)}`,
    r.xg && `Exp. goals ${r.xg.home} – ${r.xg.away}`,
    d.ratingsProbs && `  Ratings  ${f(d.ratingsProbs)}`,
    d.h2hFormProbs && `  H2H/form ${f(d.h2hFormProbs)}`,
    d.h2hProbs && `    H2H    ${f(d.h2hProbs)}  (weight ${pct(d.h2hWeight ?? 0)})`,
    d.formProbs && `    Form   ${f(d.formProbs)}`,
    d.form && `  Recent   ${r.home.nickname} ${wdl(d.form.home)} · ${r.away.nickname} ${wdl(d.form.away)}`,
    r.market && `Market     ${f(r.market)}  (${r.market.method}, margin ${pct(r.market.overround)})`,
    r.odds && `Odds       ${r.odds.home} / ${r.odds.draw} / ${r.odds.away}${r.odds.bookmaker ? ` · ${r.odds.bookmaker}` : ''}`,
    info && `Pick       ${info.pick} at ${pct(info.p)}, fair @${oddsFmt.format(1 / info.p)}`,
    r.h2hComplete === false && 'H2H history still loading: older meetings are added on each refresh',
  ];
  return lines.filter(Boolean).join('\n');
}

export function leftZone(r, extra = '') {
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

export function midZone(r, info) {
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

// --------------------------------------------------------- settled picks --
// The record counts confident picks only (PICK tier and up, p >= 45%). LEAN
// picks are shown as "No pick" and kept out of it. Units are a flat 1u stake at
// the bookmaker price when odds were loaded, otherwise at the fair price
// (1 / probability): a calibration check, where a perfectly calibrated model
// averages 0% ROI. Mirrors daySummary() in src/lib/picks.js.

const OUTCOME_LABEL = { home: '1', draw: 'X', away: '2' };
export const outcomeOf = (s) =>
  !s.score ? null : s.score.home > s.score.away ? 'home' : s.score.home < s.score.away ? 'away' : 'draw';
export const isConfident = (s) => (pickInfo(s)?.p ?? 0) >= TIER_PICK;
/** 1u result of a settled confident pick: bookmaker price if known, else fair price. */
export function unitsOf(s) {
  if (s.result !== 'won' && s.result !== 'lost') return 0;
  if (s.units != null) return s.units;
  const info = pickInfo(s);
  return s.result === 'won' ? 1 / info.p - 1 : -1;
}

export function settledRow(s) {
  const info = pickInfo(s);
  const conf = isConfident(s);
  const actual = outcomeOf(s);
  const p = s.probs;
  const part = (k) => {
    const txt = `${OUTCOME_LABEL[k]}: ${pct(p[k])}`;
    return k === actual ? `<b class="actual" title="What happened">${txt}</b>` : txt;
  };
  const u = conf && (s.result === 'won' || s.result === 'lost') ? unitsOf(s) : null;
  const units = u != null ? `${DOT}<span class="u ${u < 0 ? 'neg' : ''}">${signed(u, 2)}u</span>` : '';
  const pill = s.result === 'void'
    ? '<span class="pill slate">Void</span>'
    : !conf
      ? '<span class="pill slate" title="Under 45%: not counted in the record">No pick</span>'
      : s.result === 'won'
        ? '<span class="pill">Won</span>'
        : '<span class="pill red">Lost</span>';
  const score = s.score ? `<span class="score ${conf ? s.result : ''}">${s.score.home}-${s.score.away}</span>` : '';
  const h2h = s.h2h ? `${DOT}H2H <b>${s.h2h.w}-${s.h2h.d}-${s.h2h.l}</b>` : '';
  return `<article class="row settled compact ${s.result}${conf ? '' : ' lean'}" data-id="${esc(s.id)}" title="${esc(tooltip(s, info))}">
    <div class="z-left">
      <span class="time">${timeFmt.format(new Date(s.startsAt))}</span>
      <div class="stack">
        <div class="title">${side(s.home)}<span class="vs">vs</span>${side(s.away)}</div>
        <div class="sub">${esc(tournamentName(s))}${h2h}</div>
      </div>
    </div>
    <div class="z-mid">
      <div class="title">${info ? `${info.label}<span class="gold">@${oddsFmt.format(info.price)}</span>` : '–'}</div>
      <div class="sub">${p ? `${part('home')}${DOT}${part('draw')}${DOT}${part('away')}` : ''}${units}</div>
    </div>
    <div class="z-right">${score}${pill}</div>
  </article>`;
}

/**
 * Record over settled picks (confident only), with per-tier records, units,
 * ROI and the current streak (newest first input).
 */
export function tally(settled) {
  const decided = (l) => l.filter((s) => s.result === 'won' || s.result === 'lost');
  const wl = (l) => ({ won: l.filter((s) => s.result === 'won').length, lost: l.filter((s) => s.result === 'lost').length });
  const conf = settled.filter(isConfident);
  const tiers = { high: [], pick: [], lean: [] };
  for (const s of settled) tiers[pickInfo(s)?.tier ?? 'lean'].push(s);
  const d = decided(conf);
  const units = d.reduce((a, s) => a + unitsOf(s), 0);
  let streak = null;
  for (const s of d) {
    const r = s.result === 'won' ? 'W' : 'L';
    if (!streak) streak = { r, n: 1 };
    else if (streak.r === r) streak.n++;
    else break;
  }
  const { won, lost } = wl(conf);
  return {
    won,
    lost,
    void: settled.filter((s) => s.result === 'void').length,
    hit: won + lost ? won / (won + lost) : null,
    units: d.length ? units : null,
    roi: d.length ? units / d.length : null,
    atBook: d.some((s) => s.units != null),
    tiers: { high: wl(tiers.high), pick: wl(tiers.pick), lean: wl(tiers.lean) },
    streak,
  };
}

/** Header figure: net units, red when negative; W-L when there are no units. */
export function recordMetric(t) {
  if (t.units != null) return { metric: `${signed(t.units, 2)}u`, cls: t.units < 0 ? 'neg' : '' };
  return { metric: `${t.won}-${t.lost}`, cls: t.hit != null && t.hit < 0.45 ? 'neg' : '' };
}

/** "23-19 · 54.8% hit · ROI +5.5%" */
export function recordMeta(t) {
  return [
    `<b>${t.won}-${t.lost}</b>`,
    t.hit != null ? `${pct(t.hit)} hit` : 'no results yet',
    t.roi != null ? `<span title="${t.atBook ? 'Flat 1u at the bookmaker price' : 'Flat 1u at the fair price (1 ÷ probability). 0% means the model was exactly right about its chances; this is not bookmaker profit.'}">ROI ${signed(t.roi * 100)}%${t.atBook ? '' : ' at fair odds'}</span>` : '',
  ]
    .filter(Boolean)
    .join(DOT);
}

// Results filters: result (all / won / lost) and tier (all / high / pick / lean).
export const resultsFilter = { result: 'all', tier: 'all' };

export function filterResults(list) {
  return list.filter(
    (s) =>
      (resultsFilter.result === 'all' || s.result === resultsFilter.result) &&
      (resultsFilter.tier === 'all' || (pickInfo(s)?.tier ?? 'lean') === resultsFilter.tier),
  );
}

export function chipsHtml(t) {
  const chip = (f, v, label) =>
    `<button type="button" class="chip${resultsFilter[f] === v ? ' on' : ''}" data-f="${f}" data-v="${v}">${label}</button>`;
  const rec = (x) => `<small>${x.won}-${x.lost}</small>`;
  const streak = t.streak ? `<span class="streak ${t.streak.r === 'W' ? 'w' : 'l'}" title="Current streak of counted picks">${t.streak.r}${t.streak.n}</span>` : '';
  return `<div class="chips" role="toolbar" aria-label="Filter results">
    ${chip('result', 'all', 'All')}${chip('result', 'won', 'Won')}${chip('result', 'lost', 'Lost')}
    <span class="chip-sep"></span>
    ${chip('tier', 'high', `High ${rec(t.tiers.high)}`)}${chip('tier', 'pick', `Pick ${rec(t.tiers.pick)}`)}${chip('tier', 'lean', `No pick ${rec(t.tiers.lean)}`)}
    ${streak}
  </div>`;
}

/** Chip clicks update resultsFilter and call onChange. A second click on a tier clears it. */
export function wireChips(container, onChange) {
  container.addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    e.stopPropagation();
    const { f, v } = b.dataset;
    resultsFilter[f] = f === 'tier' && resultsFilter.tier === v ? 'all' : v;
    onChange();
  });
}

/** Link to the results page, keeping ?lang. */
export function historyUrl(date) {
  const q = new URLSearchParams();
  if (date) q.set('date', date);
  if (params.get('lang')) q.set('lang', params.get('lang'));
  const s = q.toString();
  return `history.html${s ? `?${s}` : ''}`;
}

/** Day summary from history/index.json as a tally-like record (older entries lack units). */
export function dayRecord(d) {
  const decided = d.won + d.lost;
  return {
    won: d.won,
    lost: d.lost,
    void: d.void,
    hit: decided ? d.won / decided : null,
    units: d.units ?? (d.v === 2 ? d.fairUnits : null),
    roi: d.units != null && d.pricedCount ? d.units / d.pricedCount : d.v === 2 ? d.roi : null,
    atBook: d.units != null,
    lean: d.lean,
  };
}

/** Several days added up. */
export function sumDays(days) {
  const t = { won: 0, lost: 0, void: 0, units: 0, hasUnits: false, atBook: false };
  for (const d of days.map(dayRecord)) {
    t.won += d.won;
    t.lost += d.lost;
    t.void += d.void;
    if (d.units != null) {
      t.units += d.units;
      t.hasUnits = true;
    }
    t.atBook ||= d.atBook;
  }
  const decided = t.won + t.lost;
  return { ...t, hit: decided ? t.won / decided : null, units: t.hasUnits ? t.units : null, roi: t.hasUnits && decided ? t.units / decided : null };
}

/** One day of the record: links to that day's full results. */
export function dayRow(d, { current = false } = {}) {
  const t = dayRecord(d);
  const { metric, cls } = recordMetric(t);
  const counts = [`<b>${d.won}</b> won`, `<b>${d.lost}</b> lost`, d.void ? `<b>${d.void}</b> void` : ''].filter(Boolean).join(DOT);
  const extra = [
    t.hit != null ? `${pct(t.hit)} hit` : 'no results',
    t.roi != null ? `ROI ${signed(t.roi * 100)}%` : '',
    t.lean ? `${t.lean.won + t.lean.lost} no-pick` : '',
  ].filter(Boolean).join(DOT);
  return `<a class="row dayrow${current ? ' current' : ''}" href="${historyUrl(d.date)}"${current ? ' aria-current="page"' : ''}>
    <div class="z-left"><div class="stack"><div class="title">${esc(dayLabel(dateOfKey(d.date)))}</div><div class="sub">${d.n} counted pick${d.n === 1 ? '' : 's'}</div></div></div>
    <div class="z-mid"><div class="title">${counts}</div><div class="sub">${extra}</div></div>
    <div class="z-right"><span class="metric ${cls}">${metric}</span><span class="hint">all results${ICON.arrow}</span></div>
  </a>`;
}

// --------------------------------------------------------------- groups --

const collapsed = new Set(JSON.parse(localStorage.getItem('collapsedGroups') || '[]'));

export function group(key, title, meta, metric, metricCls, rowsHtml) {
  const isCollapsed = collapsed.has(key);
  return `<section class="group${isCollapsed ? ' collapsed' : ''}" data-key="${esc(key)}">
    <header class="group-head" role="button" tabindex="0" aria-expanded="${!isCollapsed}">
      <div class="gh-left"><h2>${esc(title)}</h2><span class="gh-meta">${meta}</span></div>
      <div class="gh-right">${metric ? `<span class="gh-metric ${metricCls}">${metric}</span>` : ''}<span class="chev" aria-hidden="true">▲</span></div>
    </header>
    <div class="rows">${rowsHtml}</div>
  </section>`;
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

/** Click / Enter / Space on a group header collapses it. */
export function wireGroups(container) {
  container.addEventListener('click', (e) => {
    const head = e.target.closest('.group-head');
    if (head) toggleGroup(head);
  });
  container.addEventListener('keydown', (e) => {
    const head = e.target.closest('.group-head');
    if (head && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      toggleGroup(head);
    }
  });
}

export const matches = (q) => (r) =>
  !q ||
  [r.home.nickname, r.home.team, r.away.nickname, r.away.team, r.location, r.tournament?.name].some((s) =>
    String(s ?? '').toLowerCase().includes(q),
  );
