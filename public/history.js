// Results page: every settled pick of one day with its record, units and ROI,
// filters by result and tier, and the record of every archived day. Reads history/index.json and
// history/YYYY-MM-DD.json (written by the build, see src/lib/history.js).

import {
  DOT,
  chipsHtml,
  clockFmt,
  dateOfKey,
  dayLabel,
  dayRow,
  esc,
  filterResults,
  group,
  historyUrl,
  matches,
  pct,
  recordMeta,
  recordMetric,
  settledRow,
  signed,
  sumDays,
  tally,
  wireChips,
  wireGroups,
} from './render.js';

const $ = (id) => document.getElementById(id);
const els = { feed: $('feed'), status: $('status'), banner: $('banner'), empty: $('empty'), filter: $('filter'), nav: $('daynav'), tiers: $('tiers') };
const lang = new URLSearchParams(location.search).get('lang');
if (lang) $('home').href = `./?lang=${encodeURIComponent(lang)}`;

const POLL_SEC = 60; // the board publishes every ~10 min; a minute keeps the page close behind

let days = [];
let date = new URLSearchParams(location.search).get('date');
let follow = !date; // no day chosen: stay on the newest day, also across midnight
let picks = [];
let signature = '';
let known = null; // pick ids already shown, to flag new results
let timer = null;

const getJson = async (url) => {
  const res = await fetch(`${url}?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(res.status === 404 ? 'no results archived yet' : `HTTP ${res.status}`);
  return res.json();
};

function renderNav() {
  const i = days.findIndex((d) => d.date === date);
  const newer = i > 0 ? days[i - 1] : null;
  const older = i >= 0 && i < days.length - 1 ? days[i + 1] : null;
  const link = (d, text) => (d ? `<a href="${historyUrl(d.date)}" data-date="${esc(d.date)}">${text}</a>` : `<span class="off">${text}</span>`);
  els.nav.innerHTML = `${link(older, '‹ Older')}<h1>${date ? esc(dayLabel(dateOfKey(date))) : 'Results'}</h1>${link(newer, 'Newer ›')}`;
}

/** Summary boxes: record, hit rate, units and ROI, and the no-pick record. */
function renderSummary(t) {
  const box = (k, v, sub, neg) => `<div class="tier"><span class="k">${k}</span><span class="v ${neg ? 'neg' : ''}">${v}</span><span class="s">${sub}</span></div>`;
  const fair = !t.atBook;
  els.tiers.innerHTML = [
    box('Record', `${t.won}-${t.lost}`, `HIGH + PICK picks${t.void ? `${DOT}${t.void} void` : ''}`, false),
    box('Hit rate', t.hit != null ? pct(t.hit) : '–', `High ${t.tiers.high.won}-${t.tiers.high.lost}${DOT}Pick ${t.tiers.pick.won}-${t.tiers.pick.lost}`, t.hit != null && t.hit < 0.45),
    box('Units', t.units != null ? `${signed(t.units, 2)}u` : '–', t.roi != null ? `ROI ${signed(t.roi * 100)}%${fair ? ' at fair odds' : ''}` : 'flat 1u stake', t.units != null && t.units < 0),
    box('No pick', `${t.tiers.lean.won}-${t.tiers.lean.lost}`, 'under 45%, not counted', false),
  ].join('');
}

function render() {
  const q = els.filter.value.trim().toLowerCase();
  const list = picks.filter(matches(q));
  renderNav();
  const t = tally(list);
  renderSummary(t);
  const html = [];
  if (list.length) {
    const { metric, cls } = recordMetric(t);
    const meta = `${list.length} settled${DOT}${recordMeta(t)}`;
    const shown = filterResults(list);
    const rows = shown.length ? shown.map(settledRow).join('') : '<p class="empty">No results for this filter.</p>';
    html.push(group('history:day', date ? dayLabel(dateOfKey(date)) : 'Results', meta, metric, cls, chipsHtml(t) + rows));
  }
  if (days.length && !q) {
    const all = sumDays(days);
    const { metric, cls } = recordMetric(all);
    const meta = `${days.length} day${days.length === 1 ? '' : 's'}${DOT}${recordMeta(all)}`;
    html.push(group('history:days', 'All days', meta, metric, cls, days.map((d) => dayRow(d, { current: d.date === date })).join('')));
  }
  els.feed.innerHTML = html.join('');
  els.empty.hidden = list.length > 0;
  els.empty.textContent = q ? 'No matches for that filter.' : 'No settled picks for this day.';
}

/** Mark results that arrived since the last refresh. */
function flagNew() {
  const ids = new Set(picks.map((p) => String(p.id)));
  if (known) {
    for (const row of els.feed.querySelectorAll('article[data-id]')) {
      if (!known.has(row.dataset.id)) row.classList.add('fresh');
    }
  }
  known = ids;
}

async function load({ quiet = false } = {}) {
  clearTimeout(timer);
  try {
    days = (await getJson('history/index.json')).days ?? [];
    if (follow || !days.some((d) => d.date === date)) {
      const next = days[0]?.date ?? null;
      if (next !== date) known = null; // a different day: nothing is "new"
      date = next;
    }
    picks = date ? ((await getJson(`history/${date}.json`)).picks ?? []) : [];
    els.banner.hidden = true;
    els.status.classList.remove('err');
    els.status.textContent = `Updated ${clockFmt.format(new Date())} · ${days.length} day${days.length === 1 ? '' : 's'} archived`;
  } catch (e) {
    els.banner.hidden = false;
    els.banner.textContent = `Can't load results (${e.message}). Retrying…`;
    els.status.classList.add('err');
  }
  // Re-render only when something changed, so hovering and reading aren't disturbed.
  const sig = `${date}|${JSON.stringify(days)}|${picks.length}|${picks[0]?.id}|${picks.map((p) => p.result).join('')}`;
  if (!quiet || sig !== signature) {
    signature = sig;
    render();
    flagNew();
  }
  timer = setTimeout(() => load({ quiet: true }), POLL_SEC * 1000);
}

// Day links switch in place, without a full reload.
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-date], a.dayrow');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
  const next = a.dataset.date ?? new URL(a.href).searchParams.get('date');
  if (!next) return;
  e.preventDefault();
  date = next;
  follow = next === days[0]?.date; // picking today keeps following new days
  known = null;
  history.pushState(null, '', historyUrl(date));
  load();
  window.scrollTo({ top: 0 });
});
window.addEventListener('popstate', () => {
  date = new URLSearchParams(location.search).get('date');
  follow = !date;
  known = null;
  load();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') load({ quiet: true });
});

els.filter.addEventListener('input', render);
wireGroups(els.feed);
wireChips(els.feed, render);
load();
