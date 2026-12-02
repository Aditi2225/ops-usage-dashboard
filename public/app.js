// Dashboard client. No framework: fetches the API, renders with template
// strings (all data passes through esc()), draws small SVG charts.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ---------- formatting ----------
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const nf = new Intl.NumberFormat('en-US');
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const usdCompact = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 });
const DASH = '–';
const fmt = {
  int: (v) => (v == null ? DASH : nf.format(Math.round(v))),
  compact: (v) => (v == null ? DASH : compact.format(v)),
  pct: (v, d = 2) => (v == null ? DASH : `${v.toFixed(d)}%`),
  ms: (v) => (v == null ? DASH : `${nf.format(Math.round(v))} ms`),
  usd: (v) => (v == null ? DASH : usd.format(v)),
  usdCompact: (v) => (v == null ? DASH : v < 1000 ? usd.format(v) : usdCompact.format(v)),
  ratio: (v) => (v == null ? DASH : `${v >= 10 ? Math.round(v) : v.toFixed(1)}×`),
  day: (iso, opts = {}) =>
    iso ? new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC', ...opts }) : DASH,
};

const METRICS = {
  p95: { label: 'p95 latency', short: 'p95', format: fmt.ms, axis: (v) => compact.format(v) },
  errorRate: { label: 'Error rate', short: 'Error rate', format: (v) => fmt.pct(v), axis: (v) => `${+v.toFixed(2)}%` },
  requests: { label: 'Requests', short: 'Requests/day', format: fmt.compact, axis: (v) => compact.format(v) },
  cost: { label: 'Cost', short: 'Cost/day', format: fmt.usd, axis: (v) => `$${compact.format(v)}` },
};

const ICONS = {
  critical: '<svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.5v4.2M8 11v.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
  warning: '<svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14"><path d="M8 1.8 14.8 13.8H1.2L8 1.8Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.2v3.3M8 11.5v.3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  ok: '<svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="m5.2 8.2 1.9 1.9 3.8-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  info: '<svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 7.3v4M8 4.8v.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
};
const STATUS_LABEL = { critical: 'Critical', warning: 'Watch', ok: 'Normal', info: 'Info' };
const badge = (status, label = STATUS_LABEL[status]) => `<span class="badge ${status}">${ICONS[status]}${esc(label)}</span>`;

const FLAG_LABEL = {
  renamed: ['Name normalised', 'info'],
  'missing-p95': ['p95 missing', ''],
  'invalid-cost': ['Cost invalid', ''],
  'invalid-errors': ['Errors invalid', ''],
};

// ---------- state ----------
const PAGE = 50;
const state = {
  meta: null,
  summary: null,
  from: null,
  to: null,
  services: [], // selected service names; all selected = no filter
  metric: 'p95',
  q: '',
  limit: PAGE,
  sort: { key: 'status', dir: 1 },
  focus: null,
};
let summaryController;
let recordsController;

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const allServices = () => state.meta.services.map((s) => s.name);
const noneSelected = () => state.services.length === 0;
const filterParams = () => {
  const p = new URLSearchParams();
  if (state.services.length && state.services.length < allServices().length) p.set('services', state.services.join(','));
  if (state.from) p.set('from', state.from);
  if (state.to) p.set('to', state.to);
  return p;
};

async function getJson(url, signal) {
  const res = await fetch(url, { signal });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

// ---------- URL state ----------
function readUrl() {
  const p = new URLSearchParams(location.search);
  const { min, max } = state.meta.dateRange;
  const valid = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d ?? '') && d >= min && d <= max;
  state.from = valid(p.get('from')) ? p.get('from') : min;
  state.to = valid(p.get('to')) ? p.get('to') : max;
  if (state.from > state.to) [state.from, state.to] = [min, max];
  const known = new Set(allServices());
  const picked = (p.get('services') ?? '').split(',').filter((s) => known.has(s));
  state.services = picked.length ? picked : allServices();
  state.metric = METRICS[p.get('metric')] ? p.get('metric') : 'p95';
  state.q = (p.get('q') ?? '').slice(0, 100);
}
function writeUrl() {
  const p = filterParams();
  if (state.from === state.meta.dateRange.min) p.delete('from');
  if (state.to === state.meta.dateRange.max) p.delete('to');
  if (state.metric !== 'p95') p.set('metric', state.metric);
  if (state.q) p.set('q', state.q);
  const qs = p.toString();
  history.replaceState(null, '', qs ? `?${qs}` : location.pathname);
}

// ---------- loading ----------
async function loadSummary() {
  summaryController?.abort();
  summaryController = new AbortController();
  const main = $('#main');
  main.setAttribute('aria-busy', 'true');
  try {
    if (noneSelected()) {
      state.summary = null;
    } else {
      state.summary = await getJson(`/api/summary?${filterParams()}`, summaryController.signal);
    }
    hideError();
    renderSummary();
  } catch (err) {
    if (err.name !== 'AbortError') showError(err.message, loadSummary);
  } finally {
    if (!summaryController.signal.aborted) main.setAttribute('aria-busy', 'false');
  }
}

async function loadRecords() {
  recordsController?.abort();
  recordsController = new AbortController();
  const tbody = $('#records-table tbody');
  if (noneSelected()) {
    tbody.innerHTML = emptyRow(9, 'No services selected.');
    $('#records-count').textContent = '';
    $('#more').hidden = true;
    return;
  }
  const p = filterParams();
  if (state.q) p.set('q', state.q);
  p.set('limit', state.limit);
  try {
    const data = await getJson(`/api/records?${p}`, recordsController.signal);
    renderRecords(data);
  } catch (err) {
    if (err.name !== 'AbortError') showError(err.message, loadRecords);
  }
}

function refresh() {
  state.limit = PAGE;
  writeUrl();
  syncControls();
  loadSummary();
  loadRecords();
}

function showError(message, retry) {
  const el = $('#error');
  el.innerHTML = `Couldn’t load data: ${esc(message)} <button type="button" class="button-quiet">Retry</button>`;
  el.hidden = false;
  $('button', el).addEventListener('click', () => { hideError(); retry(); }, { once: true });
}
function hideError() { $('#error').hidden = true; }

// ---------- controls ----------
function buildControls() {
  const { min, max } = state.meta.dateRange;
  for (const input of [$('#from'), $('#to')]) { input.min = min; input.max = max; }

  $('#service-options').innerHTML = state.meta.services
    .map((s) => `<label><input type="checkbox" value="${esc(s.name)}"><span>${esc(s.name)}</span><span class="region">${esc(s.region ?? '')}</span></label>`)
    .join('');

  $('#service-options').addEventListener('change', () => {
    state.services = $$('#service-options input:checked').map((i) => i.value);
    refresh();
  });
  $('#services-all').addEventListener('click', () => { state.services = allServices(); refresh(); });
  $('#services-none').addEventListener('click', () => { state.services = []; refresh(); });

  const dropdown = $('#service-dropdown');
  document.addEventListener('click', (e) => { if (dropdown.open && !dropdown.contains(e.target)) dropdown.open = false; });
  dropdown.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && dropdown.open) { dropdown.open = false; $('summary', dropdown).focus(); }
  });

  $$('[data-preset]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const { min: lo, max: hi } = state.meta.dateRange;
      state.to = hi;
      if (btn.dataset.preset === 'all') state.from = lo;
      else {
        const d = new Date(`${hi}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() - (Number(btn.dataset.preset) - 1));
        const iso = d.toISOString().slice(0, 10);
        state.from = iso < lo ? lo : iso;
      }
      refresh();
    }),
  );

  const onDate = () => {
    const from = $('#from').value || state.meta.dateRange.min;
    const to = $('#to').value || state.meta.dateRange.max;
    // Clamp typed values to the data window and keep from <= to.
    const clamp = (d) => (d < min ? min : d > max ? max : d);
    state.from = clamp(from);
    state.to = clamp(to);
    if (state.from > state.to) {
      if (document.activeElement === $('#to')) state.from = state.to;
      else state.to = state.from;
    }
    refresh();
  };
  $('#from').addEventListener('change', onDate);
  $('#to').addEventListener('change', onDate);

  $('#reset').addEventListener('click', () => {
    state.from = min;
    state.to = max;
    state.services = allServices();
    state.metric = 'p95';
    state.q = '';
    state.focus = null;
    $('#search').value = '';
    refresh();
  });

  $$('#metric-switch [data-metric]').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.metric = btn.dataset.metric;
      writeUrl();
      syncControls();
      renderMultiples();
    }),
  );
  $('#metric-switch').addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    const keys = Object.keys(METRICS);
    const next = keys[(keys.indexOf(state.metric) + (e.key === 'ArrowRight' ? 1 : keys.length - 1)) % keys.length];
    $(`#metric-switch [data-metric="${next}"]`).click();
    $(`#metric-switch [data-metric="${next}"]`).focus();
  });

  let searchTimer;
  $('#search').value = state.q;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.q = e.target.value.trim();
      state.limit = PAGE;
      writeUrl();
      loadRecords();
    }, 200);
  });
  $('#more').addEventListener('click', () => { state.limit += PAGE; loadRecords(); });

  $$('#service-table th[data-sort]').forEach((th) => {
    th.innerHTML = `<button type="button">${th.textContent}<span class="sort-icon" aria-hidden="true"></span></button>`;
    $('button', th).addEventListener('click', () => {
      const key = th.dataset.sort;
      state.sort = state.sort.key === key ? { key, dir: -state.sort.dir } : { key, dir: ['service', 'status'].includes(key) ? 1 : -1 };
      renderServiceTable();
    });
  });

  $('#notes-link').addEventListener('click', () => setTimeout(() => $('#data-notes').focus({ preventScroll: true }), 0));
}

function syncControls() {
  const { min, max } = state.meta.dateRange;
  $('#from').value = state.from;
  $('#to').value = state.to;
  const days = Math.round((Date.parse(state.to) - Date.parse(state.from)) / 864e5) + 1;
  $$('[data-preset]').forEach((b) => {
    const p = b.dataset.preset;
    const on = state.to === max && (p === 'all' ? state.from === min : days === Number(p));
    b.setAttribute('aria-pressed', String(on));
  });
  const selected = new Set(state.services);
  $$('#service-options input').forEach((i) => { i.checked = selected.has(i.value); });
  const n = state.services.length;
  $('#services-summary').textContent =
    n === allServices().length ? 'All services' : n === 0 ? 'None selected' : n === 1 ? state.services[0] : `${n} of ${allServices().length} services`;
  $$('#metric-switch [data-metric]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.metric === state.metric)));
}

// ---------- rendering ----------
function renderHeader() {
  const { meta } = state;
  $('#subtitle').textContent =
    `${meta.services.length} services · daily data, ${fmt.day(meta.dateRange.min)} – ${fmt.day(meta.dateRange.max, { year: 'numeric' })}`;
  const warnings = meta.dataQuality.filter((i) => i.severity === 'warning').length;
  const total = meta.dataQuality.length;
  if (total) {
    $('#notes-link').hidden = false;
    $('#notes-count').textContent = `${total} data note${total > 1 ? 's' : ''}${warnings ? ` · ${warnings} need${warnings > 1 ? '' : 's'} review` : ''}`;
  }
}

function renderNotes() {
  const issues = state.meta.dataQuality;
  $('#notes').innerHTML = issues.length
    ? issues
        .map(
          (i) => `<li class="note">${badge(i.severity === 'warning' ? 'warning' : 'info', i.severity === 'warning' ? 'Review' : 'Handled')}
            <span class="note-title">${esc(i.title)}</span>
            <span class="note-detail">${esc(i.detail)}</span>
            <span class="note-action"><strong>Handling:</strong> ${esc(i.action)}</span></li>`,
        )
        .join('')
    : `<li class="insight-empty">${ICONS.ok} No data problems found.</li>`;
}

function renderSummary() {
  renderKpis();
  renderInsights();
  renderMultiples();
  renderServiceTable();
}

function deltaHtml(change, { upIsBad = false, neutral = false } = {}) {
  if (change == null || !Number.isFinite(change)) return '';
  const flat = Math.abs(change) < 0.5;
  const arrow = flat ? '→' : change > 0 ? '↑' : '↓';
  const tone = neutral || flat ? 'neutral' : (change > 0) === upIsBad ? 'bad' : 'good';
  const text = `${arrow} ${Math.abs(change) >= 100 ? Math.round(Math.abs(change)) : Math.abs(change).toFixed(1)}%`;
  const word = flat ? 'flat' : change > 0 ? 'up' : 'down';
  return `<span class="delta ${tone}"><span class="visually-hidden">${word} </span><span aria-hidden="true">${text}</span><span class="visually-hidden">${Math.abs(change).toFixed(1)} percent</span></span>`;
}

function renderKpis() {
  const s = state.summary;
  const el = $('#kpis');
  if (!s || !s.kpis) {
    el.innerHTML = `<div class="card kpi"><span class="kpi-label">No data</span><span class="kpi-sub">${noneSelected() ? 'Select at least one service.' : 'Nothing matches these filters.'}</span></div>`;
    $('#comparison-note').textContent = '';
    return;
  }
  const { kpis, comparison } = s;
  const cmp = comparison ? `vs previous ${comparison.days} days` : '';
  const attention = kpis.attention;
  const names = s.services.filter((x) => x.status !== 'ok').map((x) => x.service);
  const attentionSub = !comparison
    ? 'Needs 14 days of history'
    : attention.value
      ? `${names.slice(0, 3).map(esc).join(', ')}${names.length > 3 ? ` +${names.length - 3}` : ''}`
      : `All ${attention.total} within normal range`;
  const tile = (cls, label, value, sub) =>
    `<div class="card kpi ${cls}"><span class="kpi-label">${label}</span><span class="kpi-value">${value}</span><span class="kpi-sub">${sub}</span></div>`;

  el.innerHTML = [
    tile(
      attention.value ? 'is-alert' : comparison ? 'is-calm' : '',
      'Services needing attention',
      `${attention.value}<small>of ${attention.total}</small>`,
      attentionSub,
    ),
    tile('', 'Error rate', fmt.pct(kpis.errorRate.value), comparison
      ? `${deltaHtml(kpis.errorRate.change, { upIsBad: true })} ${cmp}`
      : 'Errors ÷ requests'),
    tile('', 'Requests per day', fmt.compact(kpis.requests.value), comparison
      ? `${deltaHtml(kpis.requests.change, { neutral: true })} ${cmp}`
      : 'Average across the period'),
    tile('', 'Spend', fmt.usdCompact(kpis.cost.total), `${fmt.usd(kpis.cost.value)}/day${comparison ? ` · ${deltaHtml(kpis.cost.change, { neutral: true })}` : ''}`),
  ].join('');

  const period = `Totals cover ${fmt.day(s.range.from)} – ${fmt.day(s.range.to)} (${s.range.days} day${s.range.days > 1 ? 's' : ''}).`;
  $('#comparison-note').textContent = comparison
    ? `${period} Changes compare ${fmt.day(comparison.current[0])} – ${fmt.day(comparison.current.at(-1))} with the ${comparison.days} days before; flags compare it with all earlier days.`
    : `${period} Trends need 14 days of history up to the end date, so move “To” to ${fmt.day(addDays(state.meta.dateRange.min, 13))} or later.`;
}

function signalText(sig) {
  const m = METRICS[sig.metric];
  const label = sig.metric === 'cost' ? 'Daily cost' : m.label;
  const title = `${label} ${sig.ratio >= 1.95 ? fmt.ratio(sig.ratio) : `up ${Math.round((sig.ratio - 1) * 100)}%`} vs baseline`;
  const detail = `${m.format(sig.recent)} recently vs ${m.format(sig.base)} before${sig.since ? ` · rising since ${fmt.day(sig.since)}` : ''}`;
  return { title, detail };
}

function renderInsights() {
  const s = state.summary;
  const el = $('#insights');
  if (!s || !s.kpis) { el.innerHTML = `<li class="insight-empty">Nothing to assess.</li>`; return; }
  if (!s.comparison) {
    el.innerHTML = `<li class="insight-empty">${ICONS.info} Not enough history to judge trends: needs 14 days up to the selected end date.</li>`;
    return;
  }
  if (!s.insights.length) {
    el.innerHTML = `<li class="insight-empty">${ICONS.ok} No service is getting worse: latency, errors and cost are all within their normal range.</li>`;
    return;
  }
  el.innerHTML = s.insights
    .map((sig, i) => {
      const { title, detail } = signalText(sig);
      return `<li class="insight">${badge(sig.level)}
        <span class="insight-title">${esc(sig.service)}: ${esc(title)}</span>
        <span class="insight-detail">${esc(detail)}</span>
        <button type="button" class="button-quiet" data-insight="${i}">View chart</button></li>`;
    })
    .join('');
  $$('[data-insight]', el).forEach((btn) =>
    btn.addEventListener('click', () => {
      const sig = s.insights[Number(btn.dataset.insight)];
      state.metric = sig.metric;
      state.focus = sig.service;
      writeUrl();
      syncControls();
      renderMultiples();
      const card = $(`.mini[data-service="${CSS.escape(sig.service)}"]`);
      card?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
      $('.mini-chart', card)?.focus({ preventScroll: true });
    }),
  );
}

// ---------- small-multiple charts ----------
function niceMax(v) {
  if (!(v > 0)) return 1;
  const exp = 10 ** Math.floor(Math.log10(v));
  const f = v / exp;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * exp;
}

function renderMultiples() {
  const s = state.summary;
  const el = $('#multiples');
  if (!s || !s.services.length) { el.innerHTML = ''; return; }
  const metric = METRICS[state.metric];
  el.innerHTML = s.services
    .map((svc) => {
      const t = svc.trend?.[state.metric];
      const headline = t ? metric.format(t.recent) : metric.format(lastValue(svc.daily, state.metric));
      const sub = t?.ratio != null ? `${fmt.ratio(t.ratio)} baseline` : s.comparison ? 'no baseline' : 'latest';
      return `<article class="card mini${state.focus === svc.service ? ' is-focused' : ''}" data-service="${esc(svc.service)}">
        <div class="mini-head">
          <div><div class="mini-name">${esc(svc.service)}</div><div class="mini-region">${esc(svc.region ?? '')}</div></div>
          ${s.comparison ? badge(svc.status) : ''}
        </div>
        <div class="mini-value">${headline}<small>${t ? `recent · ${esc(sub)}` : esc(sub)}</small></div>
        <div class="mini-chart" tabindex="0" role="img"></div>
      </article>`;
    })
    .join('');
  drawCharts();
}

const lastValue = (daily, key) => [...daily].reverse().find((d) => d[key] != null)?.[key] ?? null;

function drawCharts() {
  const s = state.summary;
  if (!s) return;
  const metric = METRICS[state.metric];
  const key = state.metric;
  // The recent window may start before the selected period; then it shades the whole chart.
  const recentIndex = s.recentFrom ? s.dates.findIndex((d) => d >= s.recentFrom) : -1;

  $$('.mini').forEach((card) => {
    const svc = s.services.find((x) => x.service === card.dataset.service);
    const box = $('.mini-chart', card);
    const W = box.clientWidth;
    const H = box.clientHeight;
    if (!svc || W === 0) return;
    const values = svc.daily.map((d) => d[key]);
    const present = values.filter((v) => v != null);
    const base = svc.trend?.[key]?.base;
    if (!present.length) {
      box.innerHTML = `<div class="chart-empty">No ${esc(metric.label.toLowerCase())} data</div>`;
      box.setAttribute('aria-label', `${svc.service}: no ${metric.label} data`);
      return;
    }

    const pad = { l: 34, r: 6, t: 6, b: 18 };
    const n = values.length;
    const yMax = niceMax(Math.max(...present, base ?? 0));
    const x = (i) => pad.l + (n === 1 ? (W - pad.l - pad.r) / 2 : (i * (W - pad.l - pad.r)) / (n - 1));
    const y = (v) => pad.t + (1 - v / yMax) * (H - pad.t - pad.b);
    const step = n > 1 ? (W - pad.l - pad.r) / (n - 1) : W;

    let path = '';
    const isolated = [];
    values.forEach((v, i) => {
      if (v == null) return;
      const prev = values[i - 1];
      const next = values[i + 1];
      path += `${prev == null ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      if (prev == null && next == null) isolated.push(i);
    });

    const gaps = values.map((v, i) => (v == null ? i : -1)).filter((i) => i >= 0);
    const ticks = [0, yMax / 2, yMax];
    const xLabels = n > 1 ? [0, n - 1] : [0];

    box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" aria-hidden="true" focusable="false">
      ${recentIndex >= 0 ? (() => {
        const x0 = recentIndex === 0 ? pad.l : x(recentIndex) - step / 2;
        return `<rect class="chart-recent" x="${x0.toFixed(1)}" y="${pad.t}" width="${(W - pad.r - x0).toFixed(1)}" height="${H - pad.t - pad.b}"/>`;
      })() : ''}
      <g class="chart-axis">
        ${ticks.map((t, i) => `<line class="${i ? 'chart-grid' : 'chart-base'}" x1="${pad.l}" x2="${W - pad.r}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/><text x="${pad.l - 6}" y="${y(t) + 3.5}" text-anchor="end">${esc(metric.axis(t))}</text>`).join('')}
        ${xLabels.map((i) => `<text x="${x(i)}" y="${H - 4}" text-anchor="${i === 0 && n > 1 ? 'start' : i === n - 1 && n > 1 ? 'end' : 'middle'}">${esc(fmt.day(s.dates[i]))}</text>`).join('')}
      </g>
      ${base != null ? `<line class="chart-baseline" x1="${pad.l}" x2="${W - pad.r}" y1="${y(base).toFixed(1)}" y2="${y(base).toFixed(1)}"/>` : ''}
      ${gaps.map((i) => `<rect class="chart-gap" x="${(x(i) - 1).toFixed(1)}" y="${(H - pad.b - 4).toFixed(1)}" width="2" height="4" rx="1"/>`).join('')}
      <path class="chart-line" d="${path}"/>
      ${isolated.map((i) => `<circle class="chart-dot" cx="${x(i)}" cy="${y(values[i])}" r="3"/>`).join('')}
      <g class="hover" visibility="hidden"><line class="chart-cross" y1="${pad.t}" y2="${H - pad.b}"/><circle class="chart-dot" r="4"/></g>
    </svg>`;

    const t = svc.trend?.[key];
    box.setAttribute(
      'aria-label',
      `${svc.service} ${metric.label} from ${fmt.day(s.dates[0])} to ${fmt.day(s.dates.at(-1))}. ` +
        (t ? `Recent median ${metric.format(t.recent)}, baseline ${metric.format(t.base)}. ` : '') +
        'Use left and right arrow keys to read daily values.',
    );
    attachHover(box, { svc, values, x, y, n, key });
  });
}

const tooltip = () => $('#tooltip');
function attachHover(box, { svc, values, x, y, n, key }) {
  const hover = $('.hover', box);
  let index = null;
  const show = (i, anchorToPoint) => {
    index = Math.max(0, Math.min(n - 1, i));
    const v = values[index];
    const cx = x(index);
    $('line', hover).setAttribute('x1', cx);
    $('line', hover).setAttribute('x2', cx);
    const dot = $('circle', hover);
    dot.setAttribute('cx', cx);
    dot.setAttribute('cy', v == null ? -100 : y(v));
    hover.setAttribute('visibility', 'visible');

    const tt = tooltip();
    const day = svc.daily[index];
    tt.innerHTML = `<span class="tt-date">${esc(fmt.day(day.date, { weekday: 'short' }))}</span>
      <strong>${v == null ? 'No data' : esc(METRICS[key].format(v))}</strong>
      <span><span class="tt-key"></span>${esc(svc.service)}</span>`;
    tt.hidden = false;
    const rect = box.getBoundingClientRect();
    const px = rect.left + cx;
    const py = rect.top + (v == null ? rect.height / 2 : y(v));
    const ttRect = tt.getBoundingClientRect();
    let left = px + 12;
    if (left + ttRect.width > window.innerWidth - 8) left = px - ttRect.width - 12;
    let top = py - ttRect.height - 10;
    if (top < 8) top = py + 14;
    tt.style.left = `${Math.max(8, left)}px`;
    tt.style.top = `${top}px`;
    if (anchorToPoint) $('#chart-live').textContent = `${fmt.day(day.date)}: ${v == null ? 'no data' : METRICS[key].format(v)}`;
  };
  const hide = () => { hover.setAttribute('visibility', 'hidden'); tooltip().hidden = true; };

  box.addEventListener('pointermove', (e) => {
    const rect = box.getBoundingClientRect();
    const px = e.clientX - rect.left;
    let best = 0;
    for (let i = 1; i < n; i++) if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i;
    show(best);
  });
  box.addEventListener('pointerleave', hide);
  box.addEventListener('blur', hide);
  box.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      show(index == null ? (e.key === 'ArrowRight' ? 0 : n - 1) : index + (e.key === 'ArrowRight' ? 1 : -1), true);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      show(e.key === 'Home' ? 0 : n - 1, true);
    } else if (e.key === 'Escape') hide();
  });
}

// ---------- tables ----------
const emptyRow = (cols, text) => `<tr class="empty-row"><td colspan="${cols}">${esc(text)}</td></tr>`;

function renderServiceTable() {
  const s = state.summary;
  const tbody = $('#service-table tbody');
  const { key, dir } = state.sort;
  $$('#service-table th[data-sort]').forEach((th) => {
    const active = th.dataset.sort === key;
    if (active) th.setAttribute('aria-sort', dir === 1 ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
    $('.sort-icon', th).textContent = active ? (dir === 1 ? ' ↑' : ' ↓') : ' ↕';
  });
  if (!s || !s.services.length) {
    tbody.innerHTML = emptyRow(7, noneSelected() ? 'No services selected.' : 'Nothing matches these filters.');
    return;
  }
  const rank = { critical: 0, warning: 1, ok: 2 };
  const val = (r) => (key === 'status' ? rank[r.status] : r[key]);
  const rows = [...s.services].sort((a, b) => {
    const va = val(a);
    const vb = val(b);
    if (va == null) return 1;
    if (vb == null) return -1;
    const c = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
    return c * dir || b.requests - a.requests;
  });
  tbody.innerHTML = rows
    .map(
      (r) => `<tr>
        <td class="text" data-label="Service"><span class="service-cell"><strong>${esc(r.service)}</strong><small>${esc(r.region ?? '')}</small></span></td>
        <td class="text">${s.comparison ? badge(r.status) : '<span class="muted">–</span>'}</td>
        <td data-label="Requests">${fmt.int(r.requests)}</td>
        <td data-label="Error rate">${fmt.pct(r.errorRate)}</td>
        <td data-label="p95 (recent)">${fmt.ms(r.p95Recent)}</td>
        <td data-label="Cost">${fmt.usd(r.cost)}</td>
        <td data-label="Cost / 1M req">${fmt.usd(r.costPerMillion)}</td>
      </tr>`,
    )
    .join('');
}

function renderRecords(data) {
  const tbody = $('#records-table tbody');
  $('#records-count').textContent = data.total
    ? `Showing ${Math.min(data.rows.length, data.total)} of ${nf.format(data.total)} rows, newest first${state.q ? ` matching “${state.q}”` : ''}`
    : '';
  if (!data.rows.length) {
    tbody.innerHTML = emptyRow(9, state.q ? `No rows match “${state.q}”.` : 'No rows for these filters.');
  } else {
    tbody.innerHTML = data.rows
      .map((r) => {
        const rate = r.errors != null && r.requests > 0 ? (r.errors / r.requests) * 100 : null;
        const flags = r.flags
          .map((f) => {
            const [label, cls] = FLAG_LABEL[f] ?? [f, ''];
            return `<span class="flag ${cls}">${esc(label)}</span>`;
          })
          .join('');
        return `<tr>
          <td class="text">${esc(fmt.day(r.date, { weekday: 'short' }))}</td>
          <td class="text">${esc(r.service)}</td>
          <td class="text hide-sm muted">${esc(r.region ?? '')}</td>
          <td>${fmt.int(r.requests)}</td>
          <td>${fmt.int(r.errors)}</td>
          <td>${fmt.pct(rate)}</td>
          <td>${fmt.ms(r.p95_ms)}</td>
          <td>${fmt.usd(r.cost_usd)}</td>
          <td class="text">${flags || '<span class="muted">–</span>'}</td>
        </tr>`;
      })
      .join('');
  }
  $('#more').hidden = data.rows.length >= data.total;
}

// ---------- boot ----------
async function init() {
  try {
    state.meta = await getJson('/api/meta');
  } catch (err) {
    $('#subtitle').textContent = 'Could not load data.';
    showError(err.message, init);
    $('#main').setAttribute('aria-busy', 'false');
    return;
  }
  readUrl();
  renderHeader();
  renderNotes();
  buildControls();
  refresh();

  let frame;
  new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(drawCharts);
  }).observe($('#multiples'));
  window.addEventListener('scroll', () => { tooltip().hidden = true; }, { passive: true });
}

init();
