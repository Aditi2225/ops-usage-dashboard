// Dashboard client. No framework: fetches the API, renders with template
// strings (every data value passes through esc()), draws small SVG charts.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---------- storage (per-viewer conveniences only; may be unavailable) ----------
const store = {
  get(key) {
    try { return localStorage.getItem(`ops-dashboard:${key}`); } catch { return null; }
  },
  set(key, value) {
    try { localStorage.setItem(`ops-dashboard:${key}`, value); } catch { /* ignore */ }
  },
};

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
const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const listJoin = (items) =>
  items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

const METRICS = {
  p95: { label: 'p95 latency', format: fmt.ms, axis: (v) => compact.format(v) },
  errorRate: { label: 'Error rate', format: (v) => fmt.pct(v), axis: (v) => `${+v.toFixed(2)}%` },
  requests: { label: 'Requests', format: fmt.compact, axis: (v) => compact.format(v) },
  cost: { label: 'Cost', format: fmt.usd, axis: (v) => `$${compact.format(v)}` },
};
const METRIC_KEYS = Object.keys(METRICS);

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
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const SAMPLE = 'sample';
const state = {
  dataset: SAMPLE,
  meta: null,
  summary: null,
  from: null,
  to: null,
  services: [], // selected names; all selected = no filter
  metric: 'p95',
  q: '',
  limit: PAGE,
  sort: { key: 'status', dir: 1 },
  focus: null,
  animate: false, // play entrance animations on the next render
};
let summaryController;
let recordsController;

const allServices = () => state.meta.services.map((s) => s.name);
const noneSelected = () => state.services.length === 0;
const datasetParam = (p) => {
  if (state.dataset !== SAMPLE) p.set('dataset', state.dataset);
  return p;
};
const filterParams = () => {
  const p = datasetParam(new URLSearchParams());
  if (state.services.length && state.services.length < allServices().length) p.set('services', state.services.join(','));
  if (state.from) p.set('from', state.from);
  if (state.to) p.set('to', state.to);
  return p;
};

async function getJson(url, signal) {
  const res = await fetch(url, { signal });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return body;
}

// ---------- URL state ----------
function readFiltersFromUrl() {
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
function resetFilters() {
  state.from = state.meta.dateRange.min;
  state.to = state.meta.dateRange.max;
  state.services = allServices();
  state.metric = 'p95';
  state.q = '';
  state.focus = null;
  state.sort = { key: 'status', dir: 1 };
  $('#search').value = '';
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
async function loadDataset(id, { fromUrl = false } = {}) {
  const p = new URLSearchParams();
  if (id !== SAMPLE) p.set('dataset', id);
  const meta = await getJson(`/api/meta?${p}`);
  state.dataset = id;
  state.meta = meta;
  hideError();
  applyMeta();
  if (meta.recordCount === 0) {
    showEmptyState();
    return;
  }
  document.body.classList.remove('is-empty');
  $('#empty-state').hidden = true;
  if (fromUrl) readFiltersFromUrl();
  else resetFilters();
  $('#search').value = state.q;
  state.animate = true;
  refresh();
}

async function loadSummary() {
  summaryController?.abort();
  const controller = (summaryController = new AbortController());
  const main = $('#main');
  main.setAttribute('aria-busy', 'true');
  try {
    state.summary = noneSelected() ? null : await getJson(`/api/summary?${filterParams()}`, controller.signal);
    hideError();
    renderSummary();
  } catch (err) {
    if (err.name !== 'AbortError') showError(err.message, loadSummary);
  } finally {
    if (!controller.signal.aborted) main.setAttribute('aria-busy', 'false');
  }
}

async function loadRecords() {
  recordsController?.abort();
  const controller = (recordsController = new AbortController());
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
    renderRecords(await getJson(`/api/records?${p}`, controller.signal));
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

function showEmptyState() {
  document.body.classList.add('is-empty');
  $('#empty-state').hidden = false;
  const reason = state.meta.dataQuality.find((i) => i.type === 'no-usable-rows');
  $('#empty-reason').textContent = reason ? `${reason.title}. ${reason.detail}` : 'This file has no rows yet.';
  $('#main').setAttribute('aria-busy', 'false');
}

// ---------- toasts ----------
function toast({ type = 'success', title, text = '', action, timeout = 6000 }) {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `${type === 'error' ? ICONS.critical : type === 'info' ? ICONS.info : ICONS.ok}
    <div><strong></strong>${text ? '<p></p>' : ''}${action ? '<button type="button" class="link-button toast-action"></button>' : ''}</div>
    <button type="button" class="toast-close" aria-label="Dismiss">×</button>`;
  $('strong', el).textContent = title;
  if (text) $('p', el).textContent = text;
  const close = () => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 200);
  };
  if (action) {
    const btn = $('.toast-action', el);
    btn.textContent = action.label;
    btn.addEventListener('click', () => { close(); action.run(); });
  }
  $('.toast-close', el).addEventListener('click', () => { close(); action?.onDismiss?.(); });
  $('#toasts').append(el);
  if (timeout) setTimeout(close, timeout);
  return el;
}

// ---------- upload ----------
let uploading = false;
async function uploadFile(file) {
  if (!file || uploading) return;
  if (!/\.json$/i.test(file.name) && file.type !== 'application/json') {
    toast({ type: 'error', title: 'That isn’t a JSON file', text: `${file.name} — choose a .json file.` });
    return;
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    toast({ type: 'error', title: 'File is too large', text: `${file.name} is ${(file.size / 1048576).toFixed(1)} MB; the limit is 5 MB.` });
    return;
  }
  uploading = true;
  const button = $('#upload-button');
  button.setAttribute('aria-busy', 'true');
  $('.label', button).textContent = 'Analysing…';
  try {
    const res = await fetch('/api/datasets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-File-Name': encodeURIComponent(file.name) },
      body: file,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const found = body.details?.found?.length ? ` Fields found: ${body.details.found.join(', ')}.` : '';
      toast({ type: 'error', title: `Couldn’t use ${file.name}`, text: `${body.error ?? `Upload failed (${res.status}).`}${found}`, timeout: 12000 });
      return;
    }
    await loadDataset(body.id);
    toast({
      title: `Loaded ${body.name}`,
      text: `${plural(body.recordCount, 'row')} · ${plural(body.serviceCount, 'service')} · ${plural(body.issueCount, 'data note')}`,
    });
  } catch (err) {
    toast({ type: 'error', title: 'Upload failed', text: err.message });
  } finally {
    uploading = false;
    button.removeAttribute('aria-busy');
    $('.label', button).textContent = 'Upload JSON';
    $('#file-input').value = '';
  }
}

function bindUpload() {
  const input = $('#file-input');
  const open = () => input.click();
  $('#upload-button').addEventListener('click', open);
  $$('[data-action="upload"]').forEach((b) => b.addEventListener('click', open));
  input.addEventListener('change', () => uploadFile(input.files[0]));

  // Drag a file anywhere onto the page.
  const overlay = $('#drop-overlay');
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  document.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth += 1;
    overlay.hidden = false;
  });
  document.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) overlay.hidden = true;
  });
  document.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    overlay.hidden = true;
    uploadFile(e.dataTransfer.files[0]);
  });
}

// ---------- theme ----------
function effectiveTheme() {
  return document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
}
function syncThemeButton() {
  const theme = effectiveTheme();
  const btn = $('#theme-toggle');
  btn.dataset.mode = theme;
  btn.setAttribute('aria-label', `Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`);
  btn.title = btn.getAttribute('aria-label');
}
function toggleTheme() {
  const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  store.set('theme', next);
  syncThemeButton();
}

// ---------- controls ----------
function bindControls() {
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
      if (btn.dataset.preset === 'custom') {
        // Custom range: hand over to the date fields and open the picker where supported.
        const from = $('#from');
        from.focus();
        try { from.showPicker?.(); } catch { /* not allowed or unsupported: focus is enough */ }
        return;
      }
      const { min, max } = state.meta.dateRange;
      state.to = max;
      if (btn.dataset.preset === 'all') state.from = min;
      else {
        const from = addDays(max, -(Number(btn.dataset.preset) - 1));
        state.from = from < min ? min : from;
      }
      refresh();
    }),
  );

  const onDate = (e) => {
    const { min, max } = state.meta.dateRange;
    const clamp = (d) => (d < min ? min : d > max ? max : d);
    state.from = clamp($('#from').value || min);
    state.to = clamp($('#to').value || max);
    if (state.from > state.to) {
      if (e.target.id === 'to') state.from = state.to;
      else state.to = state.from;
    }
    refresh();
  };
  $('#from').addEventListener('change', onDate);
  $('#to').addEventListener('change', onDate);
  $('#reset').addEventListener('click', () => { resetFilters(); refresh(); });

  $$('#metric-switch [data-metric]').forEach((btn) => btn.addEventListener('click', () => setMetric(btn.dataset.metric)));
  $('#metric-switch').addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    const next = METRIC_KEYS[(METRIC_KEYS.indexOf(state.metric) + (e.key === 'ArrowRight' ? 1 : METRIC_KEYS.length - 1)) % METRIC_KEYS.length];
    setMetric(next);
    $(`#metric-switch [data-metric="${next}"]`).focus();
  });

  let searchTimer;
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
  $('#theme-toggle').addEventListener('click', toggleTheme);
  $('#guide-button').addEventListener('click', () => tour.start());
  $('#shortcuts-link').addEventListener('click', () => $('#shortcuts').showModal());
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeButton);

  bindUpload();
  bindShortcuts();
}

function setMetric(metric) {
  state.metric = metric;
  writeUrl();
  syncControls();
  state.animate = true;
  renderMultiples();
}

function bindShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (tour.active || $('#shortcuts').open) return;
    const t = e.target;
    if (t.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    const empty = document.body.classList.contains('is-empty');
    const actions = {
      '/': () => !empty && $('#search').focus(),
      u: () => $('#upload-button').click(),
      t: toggleTheme,
      g: () => tour.start(),
      '?': () => $('#shortcuts').showModal(),
      r: () => { if (!empty) { resetFilters(); refresh(); } },
    };
    METRIC_KEYS.forEach((k, i) => { actions[String(i + 1)] = () => !empty && setMetric(k); });
    const action = actions[e.key];
    if (action) {
      e.preventDefault();
      action();
    }
  });
}

function applyMeta() {
  const { meta } = state;
  const { min, max } = meta.dateRange;
  for (const input of [$('#from'), $('#to')]) {
    input.min = min ?? '';
    input.max = max ?? '';
  }
  $('#service-options').innerHTML = meta.services
    .map((s) => `<label><input type="checkbox" value="${esc(s.name)}"><span>${esc(s.name)}</span><span class="region">${esc(s.region ?? '')}</span></label>`)
    .join('');

  const chip = $('#dataset-chip');
  chip.className = `dataset-chip${meta.dataset.uploaded ? '' : ' is-sample'}`;
  chip.innerHTML = meta.dataset.uploaded
    ? `<span class="chip-name"></span><button type="button" aria-label="Close this file and go back to the sample data" title="Back to sample data">×</button>`
    : '<span class="chip-name"></span>';
  $('.chip-name', chip).textContent = meta.dataset.name;
  $('button', chip)?.addEventListener('click', async () => {
    await loadDataset(SAMPLE);
    toast({ type: 'info', title: 'Back to the sample data', timeout: 3000 });
  });

  $('#subtitle').textContent = min
    ? `${plural(meta.services.length, 'service')} · ${fmt.day(min)} – ${fmt.day(max, { year: 'numeric' })}`
    : 'No usable rows';
  const warnings = meta.dataQuality.filter((i) => i.severity === 'warning').length;
  const total = meta.dataQuality.length;
  $('#notes-link').hidden = total === 0 || meta.recordCount === 0;
  $('#notes-count').textContent = `${plural(total, 'data note')}${warnings ? ` · ${warnings} to review` : ''}`;
  renderNotes();
}

function syncControls() {
  const { min, max } = state.meta.dateRange;
  $('#from').value = state.from;
  $('#to').value = state.to;
  const dayCount = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5) + 1;
  const days = dayCount(state.from, state.to);
  const span = dayCount(min, max);
  const isPreset = (p) => state.to === max && (p === 'all' ? state.from === min : days === Number(p));
  const matched = ['7', '14', 'all'].find(isPreset);
  $$('[data-preset]').forEach((b) => {
    const p = b.dataset.preset;
    // A preset longer than the data would just equal "All", so it is disabled.
    const tooLong = p !== 'all' && p !== 'custom' && Number(p) >= span;
    b.disabled = tooLong;
    b.title = tooLong ? `The data only covers ${span} day${span === 1 ? '' : 's'}` : '';
    b.setAttribute('aria-pressed', String(p === 'custom' ? !matched : p === matched));
  });
  const selected = new Set(state.services);
  $$('#service-options input').forEach((i) => { i.checked = selected.has(i.value); });
  const n = state.services.length;
  $('#services-summary').textContent =
    n === allServices().length ? 'All services' : n === 0 ? 'None selected' : n === 1 ? state.services[0] : `${n} of ${allServices().length} services`;
  $$('#metric-switch [data-metric]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.metric === state.metric)));
}

// ---------- rendering ----------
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
    : `<li class="insight-empty">${ICONS.ok} No data problems found. Every row was usable as-is.</li>`;
}

function renderSummary() {
  renderBriefing();
  renderKpis();
  renderInsights();
  renderMultiples();
  renderServiceTable();
  state.animate = false;
}

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

const VERB = { p95: 'getting slower', errorRate: 'failing more often', cost: 'costing more' };

function renderBriefing() {
  const s = state.summary;
  const card = $('#briefing');
  const ring = $('#health-ring');
  const strip = $('#health-strip');
  $('#greeting').textContent = `${greeting()} · data through ${fmt.day(state.meta.dateRange.max, { year: 'numeric' })}`;

  if (!s || !s.kpis) {
    card.className = 'briefing card';
    ring.innerHTML = '';
    strip.innerHTML = '';
    $('#briefing-heading').textContent = noneSelected() ? 'No services selected' : 'Nothing in this period';
    $('#briefing-text').textContent = noneSelected() ? 'Choose at least one service in the filter above.' : 'Try a wider date range.';
    return;
  }

  const total = s.services.length;
  const flagged = s.services.filter((x) => x.status !== 'ok');
  const critical = flagged.filter((x) => x.status === 'critical');
  const judged = Boolean(s.comparison);
  const level = !judged ? '' : critical.length ? 'critical' : flagged.length ? 'warning' : 'ok';
  card.className = `briefing card${level ? ` is-${level}` : ''}`;

  // Health ring: one segment per service, worst first. The centre text carries the meaning.
  const R = 52;
  const C = 2 * Math.PI * R;
  const gap = total > 1 ? 3 : 0;
  const order = { critical: 0, warning: 1, ok: 2 };
  const segs = [...s.services].sort((a, b) => order[a.status] - order[b.status]);
  const healthy = total - flagged.length;
  ring.setAttribute('role', 'img');
  ring.setAttribute('aria-label', judged ? `${healthy} of ${total} services healthy` : `${total} services, not enough history to judge`);
  ring.innerHTML = `<svg viewBox="0 0 120 120" aria-hidden="true"><circle class="ring-track" cx="60" cy="60" r="${R}"/>
    ${judged ? segs.map((x, i) => {
      const len = Math.max(C / total - gap, 1);
      return `<circle class="ring-seg ${x.status}${state.animate ? ' draw' : ''}" cx="60" cy="60" r="${R}" stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(-(i * C) / total).toFixed(2)}"/>`;
    }).join('') : ''}</svg>
    <div class="ring-center" aria-hidden="true"><strong>${judged ? `${healthy}/${total}` : total}</strong><span>${judged ? 'healthy' : 'services'}</span></div>`;

  // Headline and plain-English summary.
  let headline;
  if (!judged) headline = 'Not enough history to judge trends yet';
  else if (critical.length) headline = critical.length === 1 ? `${critical[0].service} needs attention` : `${critical.length} services need attention`;
  else if (flagged.length) headline = flagged.length === 1 ? `Keep an eye on ${flagged[0].service}` : `Keep an eye on ${flagged.length} services`;
  else headline = 'All clear: every service is within its normal range';
  $('#briefing-heading').textContent = headline;

  const parts = [];
  for (const svc of flagged.slice(0, 2)) {
    const sigs = svc.signals;
    const since = sigs.map((x) => x.since).filter(Boolean).sort()[0];
    const verbs = listJoin([...new Set(sigs.map((x) => VERB[x.metric]))]);
    const detail = sigs
      .map((x) => `${x.metric === 'p95' ? 'p95' : x.metric === 'errorRate' ? 'errors' : 'cost'} ${fmt.ratio(x.ratio)} normal`)
      .join(', ');
    parts.push(`<strong>${esc(svc.service)}</strong> has been ${verbs}${since ? ` since ${esc(fmt.day(since))}` : ''} (${esc(detail)}).`);
  }
  if (flagged.length > 2) parts.push(`${flagged.length - 2} more flagged below.`);
  if (judged && flagged.length && healthy) parts.push(`The other ${plural(healthy, 'service is', 'services are')} normal.`);
  const k = s.kpis;
  if (s.comparison && k.requests.change != null) {
    const dir = (c) => (Math.abs(c) < 0.5 ? 'flat' : c > 0 ? `up ${Math.abs(c).toFixed(1)}%` : `down ${Math.abs(c).toFixed(1)}%`);
    parts.push(`Traffic is ${dir(k.requests.change)} on the previous week; spend is <strong>${esc(fmt.usd(k.cost.current))}/day</strong> (${dir(k.cost.change)}).`);
  } else if (!judged) {
    parts.push(`Flags need 14 days of history up to the end date — move “To” to ${esc(fmt.day(addDays(state.meta.dateRange.min, 13)))} or later.`);
  }
  $('#briefing-text').innerHTML = parts.join(' ');

  strip.innerHTML = segs
    .map((x) => `<li><button type="button" class="${judged ? x.status : ''}" data-service="${esc(x.service)}" aria-label="${esc(x.service)}: ${judged ? STATUS_LABEL[x.status] : 'not judged'}. Show chart.">${ICONS[judged ? x.status : 'info']}${esc(x.service)}</button></li>`)
    .join('');
  $$('button', strip).forEach((b) => b.addEventListener('click', () => focusService(b.dataset.service)));
}

function focusService(service, metric) {
  if (metric) {
    state.metric = metric;
    writeUrl();
    syncControls();
  }
  state.focus = service;
  renderMultiples();
  const card = $(`.mini[data-service="${CSS.escape(service)}"]`);
  if (!card) return;
  card.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' });
  card.classList.add('is-pulse');
  $('.mini-chart', card)?.focus({ preventScroll: true });
}

function deltaHtml(change, { upIsBad = false, neutral = false } = {}) {
  if (change == null || !Number.isFinite(change)) return '';
  const flat = Math.abs(change) < 0.5;
  const arrow = flat ? '→' : change > 0 ? '↑' : '↓';
  const tone = neutral || flat ? 'neutral' : (change > 0) === upIsBad ? 'bad' : 'good';
  const abs = Math.abs(change);
  const word = flat ? 'flat' : change > 0 ? 'up' : 'down';
  return `<span class="delta ${tone}"><span class="visually-hidden">${word} ${abs.toFixed(1)} percent</span><span aria-hidden="true">${arrow} ${abs >= 100 ? Math.round(abs) : abs.toFixed(1)}%</span></span>`;
}

function renderKpis() {
  const s = state.summary;
  const el = $('#kpis');
  el.classList.toggle('reveal', state.animate);
  if (!s || !s.kpis) {
    el.innerHTML = '';
    $('#comparison-note').textContent = '';
    return;
  }
  const { kpis, comparison } = s;
  const cmp = comparison ? 'vs previous 7 days' : '';
  const tile = (key, label, value, display, sub) =>
    `<div class="card kpi"><span class="kpi-label">${label}</span><span class="kpi-value" data-kpi="${key}" data-value="${value ?? ''}">${display}</span><span class="kpi-sub">${sub}</span></div>`;
  el.innerHTML = [
    tile('errorRate', 'Error rate', kpis.errorRate.value, fmt.pct(kpis.errorRate.value),
      comparison ? `${deltaHtml(kpis.errorRate.change, { upIsBad: true })} ${cmp}` : 'Errors ÷ requests'),
    tile('requests', 'Requests per day', kpis.requests.value, fmt.compact(kpis.requests.value),
      comparison ? `${deltaHtml(kpis.requests.change, { neutral: true })} ${cmp}` : 'Average across the period'),
    tile('cost', 'Spend', kpis.cost.total, fmt.usdCompact(kpis.cost.total),
      `${fmt.usd(kpis.cost.value)}/day${comparison ? ` · ${deltaHtml(kpis.cost.change, { neutral: true })}` : ''}`),
    tile('costPerMillion', 'Cost per 1M requests', kpis.costPerMillion.value, fmt.usd(kpis.costPerMillion.value),
      comparison ? `${deltaHtml(kpis.costPerMillion.change, { upIsBad: true })} ${cmp}` : 'Efficiency across services'),
  ].join('');
  if (state.animate) countUp(el);

  const period = `Totals cover ${fmt.day(s.range.from)} – ${fmt.day(s.range.to)} (${plural(s.range.days, 'day')}).`;
  $('#comparison-note').textContent = comparison
    ? `${period} Changes compare ${fmt.day(comparison.current[0])} – ${fmt.day(comparison.current.at(-1))} with the 7 days before; flags compare it with all earlier days.`
    : `${period} Trends need 14 days of history up to the end date.`;
}

/** Animate KPI numbers up from zero; they always end on the exact formatted value. */
function countUp(root) {
  if (reducedMotion()) return;
  const formatters = { errorRate: (v) => fmt.pct(v), requests: fmt.compact, cost: fmt.usdCompact, costPerMillion: fmt.usd };
  $$('[data-kpi]', root).forEach((el) => {
    const target = Number(el.dataset.value);
    const format = formatters[el.dataset.kpi];
    if (!el.dataset.value || !Number.isFinite(target) || !format) return;
    const final = el.textContent;
    const start = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - start) / 700);
      const eased = 1 - (1 - t) ** 3;
      el.textContent = t < 1 ? format(target * eased) : final;
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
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
  if (!s || !s.kpis) { el.innerHTML = '<li class="insight-empty">Nothing to assess.</li>'; return; }
  if (!s.comparison) {
    el.innerHTML = `<li class="insight-empty">${ICONS.info} Not enough history to judge trends: needs 14 days up to the selected end date.</li>`;
    return;
  }
  if (!s.insights.length) {
    el.innerHTML = `<li class="insight-empty">${ICONS.ok} Nothing is getting worse: latency, errors and cost are all within their normal range.</li>`;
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
      state.animate = true;
      focusService(sig.service, sig.metric);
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
const lastValue = (daily, key) => [...daily].reverse().find((d) => d[key] != null)?.[key] ?? null;

function renderMultiples() {
  const s = state.summary;
  const el = $('#multiples');
  if (!s || !s.services.length) { el.innerHTML = ''; return; }
  const metric = METRICS[state.metric];
  el.classList.toggle('reveal', state.animate);
  el.innerHTML = s.services
    .map((svc) => {
      const t = svc.trend?.[state.metric];
      const headline = t ? metric.format(t.recent) : metric.format(lastValue(svc.daily, state.metric));
      const sub = t ? (t.ratio != null ? `last 7d · ${fmt.ratio(t.ratio)} baseline` : 'last 7d') : 'latest';
      return `<article class="card mini${state.focus === svc.service ? ' is-focused' : ''}" data-service="${esc(svc.service)}">
        <div class="mini-head">
          <div><div class="mini-name">${esc(svc.service)}</div><div class="mini-region">${esc(svc.region ?? '')}</div></div>
          ${s.comparison ? badge(svc.status) : ''}
        </div>
        <div class="mini-value">${esc(headline)}<small>${esc(sub)}</small></div>
        <div class="mini-chart" tabindex="0" role="img"></div>
      </article>`;
    })
    .join('');
  drawCharts(state.animate);
}

function drawCharts(animate = false) {
  const s = state.summary;
  if (!s) return;
  const metric = METRICS[state.metric];
  const key = state.metric;
  // The recent window may start before the selected period; then it shades the whole chart.
  const recentIndex = s.recentFrom ? s.dates.findIndex((d) => d >= s.recentFrom) : -1;
  const animateLines = animate && !reducedMotion();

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
    const x0 = recentIndex <= 0 ? pad.l : x(recentIndex) - step / 2;

    box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" aria-hidden="true" focusable="false">
      ${recentIndex >= 0 ? `<rect class="chart-recent" x="${x0.toFixed(1)}" y="${pad.t}" width="${(W - pad.r - x0).toFixed(1)}" height="${H - pad.t - pad.b}"/>` : ''}
      <g class="chart-axis">
        ${ticks.map((t, i) => `<line class="${i ? 'chart-grid' : 'chart-base'}" x1="${pad.l}" x2="${W - pad.r}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/><text x="${pad.l - 6}" y="${y(t) + 3.5}" text-anchor="end">${esc(metric.axis(t))}</text>`).join('')}
        ${xLabels.map((i) => `<text x="${x(i)}" y="${H - 4}" text-anchor="${n === 1 ? 'middle' : i === 0 ? 'start' : 'end'}">${esc(fmt.day(s.dates[i]))}</text>`).join('')}
      </g>
      ${base != null ? `<line class="chart-baseline" x1="${pad.l}" x2="${W - pad.r}" y1="${y(base).toFixed(1)}" y2="${y(base).toFixed(1)}"/>` : ''}
      ${gaps.map((i) => `<rect class="chart-gap" x="${(x(i) - 1).toFixed(1)}" y="${(H - pad.b - 4).toFixed(1)}" width="2" height="4" rx="1"/>`).join('')}
      <path class="chart-line${animateLines ? ' draw' : ''}" pathLength="1" d="${path}"/>
      ${isolated.map((i) => `<circle class="chart-dot" cx="${x(i)}" cy="${y(values[i])}" r="3"/>`).join('')}
      <g class="hover" visibility="hidden"><line class="chart-cross" y1="${pad.t}" y2="${H - pad.b}"/><circle class="chart-dot" r="4"/></g>
    </svg>`;

    const t = svc.trend?.[key];
    box.setAttribute(
      'aria-label',
      `${svc.service} ${metric.label} from ${fmt.day(s.dates[0])} to ${fmt.day(s.dates.at(-1))}. ` +
        (t ? `Last 7 days median ${metric.format(t.recent)}, baseline ${metric.format(t.base)}. ` : '') +
        'Use left and right arrow keys to read daily values.',
    );
    attachHover(box, { svc, values, x, y, n, key });
  });
}

const tooltip = () => $('#tooltip');
function attachHover(box, { svc, values, x, y, n, key }) {
  const hover = $('.hover', box);
  let index = null;
  const show = (i, announce) => {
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
    if (announce) $('#chart-live').textContent = `${fmt.day(day.date)}: ${v == null ? 'no data' : METRICS[key].format(v)}`;
  };
  const hide = () => { hover.setAttribute('visibility', 'hidden'); tooltip().hidden = true; };

  box.addEventListener('pointermove', (e) => {
    const px = e.clientX - box.getBoundingClientRect().left;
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
        <td data-label="p95 (last 7d)">${fmt.ms(r.p95Recent)}</td>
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

// ---------- guided tour ----------
const TOUR_STEPS = [
  {
    title: 'Welcome',
    body: 'This page answers one question each morning: <strong>is anything getting worse?</strong> This tour takes about a minute. Use the arrow keys or the buttons; Esc leaves at any time.',
  },
  { sel: '#briefing', title: 'Your morning briefing', body: 'A plain-English summary of the selected period. The ring shows how many services are healthy, and the sentence names what changed and when it started.' },
  { sel: '#health-strip', title: 'Service status', body: 'Every service, worst first. <strong>Critical</strong> and <strong>Watch</strong> are compared with each service’s own normal, not a fixed number. Select one to jump to its chart.' },
  { sel: '#kpis', title: 'Key numbers', body: 'Error rate, traffic, spend and cost efficiency for the selected period. The arrows compare the last 7 days with the 7 before; red means worse.' },
  { sel: '#insights', closest: '.card', title: 'Needs attention', body: 'Found automatically: a service is flagged when its last 7 days drift well away from all the days before. “View chart” shows the evidence.' },
  { sel: '#filters', title: 'Filters', body: 'Choose a period (7 days, 14 days, all, or <strong>Custom</strong> for any From–To range) and which services to include. Everything on the page follows these, and the link in your address bar keeps them, so you can share a view.' },
  { sel: '#metric-switch', title: 'Pick a metric', body: 'Switch every chart between p95 latency, error rate, requests and cost. Shortcut: keys <strong>1</strong>–<strong>4</strong>.' },
  { sel: '#multiples .mini', title: 'Trend charts', body: 'One chart per service, each on its own scale from zero. <strong>Dashed line</strong>: that service’s normal. <strong>Shaded area</strong>: the last 7 days. Hover, or focus and use ← →, to read any day.' },
  { sel: '#service-table', closest: '.card', title: 'Service comparison', body: 'Totals side by side. Select a column heading to sort; cost per million requests shows which services are expensive for the work they do.' },
  { sel: '#search', closest: '.card', title: 'Daily records', body: 'Every cleaned row, newest first. Search by service, region, date or data flag (try “missing-p95”). Shortcut: <strong>/</strong>.' },
  { sel: '#data-notes', title: 'Data notes', body: 'Real data is messy. Every problem found in the file is listed here with exactly how it was handled. Nothing is silently changed or filled in.' },
  { sel: '#upload-button', title: 'Use your own data', body: 'Upload a JSON file, or drag one onto the page. It is checked, cleaned and analysed the same way, and stays in memory only. Select × on the file name to go back.' },
  { sel: '#theme-toggle', title: 'Light or dark', body: 'Switch themes here or press <strong>t</strong>. Your choice is remembered on this device.' },
  { sel: '#guide-button', title: 'That’s it', body: 'Reopen this guide any time from here, or press <strong>g</strong>. Press <strong>?</strong> for all keyboard shortcuts.' },
];

const tour = {
  active: false,
  index: 0,
  steps: [],
  target: null,
  returnFocus: null,
  start() {
    if (this.active) return;
    store.set('guide-seen', '1');
    $('#service-dropdown').open = false;
    const visible = (el) => el && el.getClientRects().length > 0;
    this.steps = TOUR_STEPS.filter((s) => !s.sel || visible($(s.sel)));
    this.index = 0;
    this.active = true;
    this.returnFocus = document.activeElement;
    this.backdrop = Object.assign(document.createElement('div'), { className: 'tour-backdrop' });
    this.ring = Object.assign(document.createElement('div'), { className: 'tour-ring' });
    this.pop = Object.assign(document.createElement('div'), { className: 'tour-pop', tabIndex: -1 });
    this.pop.setAttribute('role', 'dialog');
    this.pop.setAttribute('aria-modal', 'true');
    this.pop.setAttribute('aria-labelledby', 'tour-title');
    this.pop.setAttribute('aria-describedby', 'tour-body');
    document.body.append(this.backdrop, this.ring, this.pop);
    this.onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); this.end(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); this.go(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); this.go(-1); }
      else if (e.key === 'Tab') this.trapFocus(e);
    };
    this.onMove = () => requestAnimationFrame(() => this.position());
    document.addEventListener('keydown', this.onKey, true);
    window.addEventListener('resize', this.onMove);
    window.addEventListener('scroll', this.onMove, { passive: true });
    this.show();
  },
  go(delta) {
    const next = this.index + delta;
    if (next < 0) return;
    if (next >= this.steps.length) { this.end(); return; }
    this.index = next;
    this.show();
  },
  show() {
    const step = this.steps[this.index];
    const el = step.sel ? $(step.sel) : null;
    this.target = el && step.closest ? el.closest(step.closest) ?? el : el;
    const last = this.index === this.steps.length - 1;
    this.pop.innerHTML = `<p class="tour-step">Step ${this.index + 1} of ${this.steps.length}</p>
      <h2 id="tour-title"></h2>
      <p class="tour-body" id="tour-body">${step.body}</p>
      <div class="tour-progress" aria-hidden="true">${this.steps.map((_, i) => `<span class="${i <= this.index ? 'done' : ''}"></span>`).join('')}</div>
      <div class="tour-actions">
        <button type="button" class="button-quiet" data-tour="leave">Leave guide</button>
        <span class="spacer"></span>
        ${this.index > 0 ? '<button type="button" class="button-quiet" data-tour="back">Back</button>' : ''}
        <button type="button" class="button-primary" data-tour="next">${last ? 'Finish' : this.index === 0 ? 'Start' : 'Next'}</button>
      </div>`;
    $('#tour-title', this.pop).textContent = step.title;
    $('[data-tour="leave"]', this.pop).addEventListener('click', () => this.end());
    $('[data-tour="back"]', this.pop)?.addEventListener('click', () => this.go(-1));
    $('[data-tour="next"]', this.pop).addEventListener('click', () => this.go(1));

    this.backdrop.hidden = Boolean(this.target);
    this.ring.hidden = !this.target;
    if (this.target) {
      const r = this.target.getBoundingClientRect();
      const fits = r.top >= 70 && r.bottom <= window.innerHeight - 20;
      if (!fits) this.target.scrollIntoView({ block: r.height > window.innerHeight * 0.6 ? 'start' : 'center', behavior: 'auto' });
    }
    this.position();
    $('[data-tour="next"]', this.pop).focus({ preventScroll: true });
  },
  position() {
    if (!this.active) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pop = this.pop;
    const pw = pop.offsetWidth;
    const ph = pop.offsetHeight;
    if (!this.target) {
      pop.style.left = `${Math.max(12, (vw - pw) / 2)}px`;
      pop.style.top = `${Math.max(12, (vh - ph) / 2)}px`;
      return;
    }
    const r = this.target.getBoundingClientRect();
    const padding = 6;
    const ring = {
      top: Math.max(4, r.top - padding),
      left: Math.max(4, r.left - padding),
      right: Math.min(vw - 4, r.right + padding),
      bottom: Math.min(vh - 4, r.bottom + padding),
    };
    Object.assign(this.ring.style, {
      top: `${ring.top}px`,
      left: `${ring.left}px`,
      width: `${Math.max(0, ring.right - ring.left)}px`,
      height: `${Math.max(0, ring.bottom - ring.top)}px`,
    });
    // Prefer below, then above, then inside the bottom of the viewport.
    const gap = 12;
    let top = ring.bottom + gap;
    if (top + ph > vh - 12) top = ring.top - gap - ph;
    if (top < 12) top = vh - ph - 16;
    const left = Math.min(Math.max(12, ring.left), vw - pw - 12);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  },
  trapFocus(e) {
    const focusable = $$('button', this.pop);
    const first = focusable[0];
    const last = focusable.at(-1);
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    else if (!this.pop.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
  },
  end() {
    if (!this.active) return;
    this.active = false;
    document.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('resize', this.onMove);
    window.removeEventListener('scroll', this.onMove);
    this.backdrop.remove();
    this.ring.remove();
    this.pop.remove();
    (this.returnFocus?.isConnected ? this.returnFocus : $('#guide-button')).focus({ preventScroll: true });
  },
};

// ---------- boot ----------
// Event listeners are attached exactly once here. Retrying after an error
// reloads data only (loadInitial); re-binding would make one click fire twice.
function boot() {
  syncThemeButton();
  bindControls();
  let frame;
  new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => drawCharts(false));
  }).observe($('#multiples'));
  window.addEventListener('scroll', () => { tooltip().hidden = true; }, { passive: true });
  loadInitial();
}

let guideOffered = false;
async function loadInitial() {
  const urlDataset = new URLSearchParams(location.search).get('dataset');
  try {
    if (urlDataset && urlDataset !== SAMPLE) {
      try {
        await loadDataset(urlDataset, { fromUrl: true });
      } catch (err) {
        if (err.status !== 404) throw err;
        history.replaceState(null, '', location.pathname);
        toast({ type: 'error', title: 'Uploaded file not found', text: err.message, timeout: 10000 });
        await loadDataset(SAMPLE);
      }
    } else {
      await loadDataset(SAMPLE, { fromUrl: true });
    }
  } catch (err) {
    $('#subtitle').textContent = 'Could not load data.';
    showError(err.message, loadInitial);
    $('#main').setAttribute('aria-busy', 'false');
    return;
  }

  if (!store.get('guide-seen') && !guideOffered) {
    guideOffered = true;
    setTimeout(() => {
      toast({
        type: 'info',
        title: 'New here?',
        text: 'A one-minute guide explains each part of the page.',
        timeout: 0,
        action: { label: 'Take the guide', run: () => tour.start(), onDismiss: () => store.set('guide-seen', '1') },
      });
    }, 900);
  }
}

boot();
