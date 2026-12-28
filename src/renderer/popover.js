const $ = (selector) => document.querySelector(selector);

const LINE_NAMES = ['First', 'Second', 'Third'];
const PALETTE_ORDER = ['name', 'percent', 'price', 'change', 'extended', 'chart'];
const COLOR_ORDER = ['pricePos', 'priceNeg', 'changePos', 'changeNeg', 'percentPos', 'percentNeg', 'symbol', 'badge'];
const PRESETS = [
  '#30d158', '#66d4cf', '#40c8e0', '#0a84ff', '#5e5ce6', '#bf5af2', '#ff375f', '#ff453a',
  '#ff9f0a', '#ffd60a', '#ac8e68', '#ffffff', '#d1d1d6', '#8e8e93', '#48484a', '#000000',
];
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
// [chip label in the details sheet, suffix on the ticker token]
const SHOW_LABELS = {
  always: ['Always', ''],
  regular: ['Hide in pre/after hours', ' · market hours'],
  extended: ['Only in pre/after hours', ' · pre/after hours'],
};

let state = null;
let draft = null;
let names = {};
let selected = null; // { field, index }
let drag = null; // { kind, from, index, value }
let pickerKey = null;
let systemColorKey = null;
let suggestions = [];
let activeSuggestion = -1;
let searchTimer = null;
let searchSeq = 0;

// ---------- Token fields ----------

const fields = [
  {
    kind: 'ticker',
    el: $('#tickers'),
    placeholder: 'Search by company or symbol (Apple, AAPL, ^GSPC, EURUSD=X, BTC-USD)',
    get: () => draft.tickers,
    set: (list) => { draft.tickers = list; },
    label: tickerTokenLabel,
    submit: addTickers,
  },
  ...LINE_NAMES.map((lineName, i) => ({
    kind: 'element',
    el: $(`[data-line="${i}"]`),
    placeholder: `Type or drag from below - ${lineName} Line`,
    get: () => draft.lines[i],
    set: (list) => { draft.lines[i] = list; },
    label: (element) => state.elements[element],
    submit: addElement,
  })),
];

function tickerTokenLabel(symbol) {
  const o = draft.tickerOptions[symbol] ?? {};
  const hasAlert = draft.alertsEnabled && (o.alertAbove || o.alertBelow || o.alertMove);
  const show = SHOW_LABELS[o.show]?.[1] ?? '';
  return `${symbol}${o.label ? ` (${o.label})` : ''}${names[symbol] ? ` - ${names[symbol]}` : ''}${show}${hasAlert ? ' 🔔' : ''}`;
}

function renderFields() {
  for (const field of fields) {
    field.el.querySelectorAll('.token').forEach((n) => n.remove());
    const tokens = field.get().map((value, index) => {
      const token = document.createElement('span');
      token.className = 'token';
      token.classList.toggle('selected', selected?.field === field && selected.index === index);
      token.textContent = field.label(value);
      token.draggable = true;
      // Don't re-render here: replacing the element under the mouse would cancel a drag.
      token.addEventListener('mousedown', () => {
        document.activeElement?.blur();
        document.querySelectorAll('.token.selected').forEach((t) => t.classList.remove('selected'));
        token.classList.add('selected');
        selected = { field, index };
      });
      token.addEventListener('dragstart', (e) => {
        drag = { kind: field.kind, from: field, index, value };
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', field.label(value));
      });
      token.addEventListener('dragend', () => { drag = null; });
      if (field.kind === 'ticker') token.addEventListener('dblclick', () => openSheet(value));
      return token;
    });
    field.input.before(...tokens);
    field.input.placeholder = tokens.length ? '' : field.placeholder;
  }
}

function setupField(field) {
  const input = document.createElement('input');
  input.className = 'token-input';
  input.spellcheck = false;
  input.autocomplete = 'off';
  field.input = input;
  field.el.append(input);

  input.addEventListener('focus', clearSelection);
  input.addEventListener('input', () => {
    input.classList.remove('invalid');
    if (field.kind === 'ticker') scheduleSearch(input.value);
  });
  if (field.kind === 'ticker') input.addEventListener('blur', hideSuggestions);
  input.addEventListener('keydown', (e) => {
    if (field.kind === 'ticker' && handleSuggestionKey(e)) return;
    if (e.key === 'Enter' || (e.key === ',' && field.kind === 'ticker')) {
      e.preventDefault();
      if (input.value.trim()) field.submit(field, input);
    } else if (e.key === 'Backspace' && !input.value && field.get().length) {
      e.preventDefault();
      field.set(field.get().slice(0, -1));
      renderFields();
    }
  });
  field.el.addEventListener('mousedown', (e) => {
    if (e.target === field.el) {
      e.preventDefault();
      input.focus();
    }
  });

  field.el.addEventListener('dragover', (e) => {
    if (drag?.kind !== field.kind) return;
    e.preventDefault();
    field.el.classList.add('drop');
  });
  field.el.addEventListener('dragleave', () => field.el.classList.remove('drop'));
  field.el.addEventListener('drop', (e) => {
    e.preventDefault();
    field.el.classList.remove('drop');
    if (drag?.kind !== field.kind) return;

    const target = e.target.closest('.token');
    let index = target ? [...field.el.querySelectorAll('.token')].indexOf(target) : field.get().length;
    if (drag.from && drag.from !== field) {
      drag.from.set(drag.from.get().filter((_, i) => i !== drag.index));
    }
    const list = [...field.get()];
    const existing = drag.from === field ? drag.index : list.indexOf(drag.value);
    if (existing >= 0) {
      list.splice(existing, 1);
      if (existing < index) index--;
    }
    list.splice(index, 0, drag.value);
    field.set(list);
    drag = null;
    selected = null;
    renderFields();
  });
}

function clearSelection() {
  if (!selected) return;
  selected = null;
  renderFields();
}

async function addTickers(field, input) {
  cancelSearch();
  const symbols = input.value.split(/[\s,]+/).filter(Boolean);
  for (const raw of symbols) {
    setStatus(`Looking up ${raw.toUpperCase()}…`);
    const result = await window.ticker.lookup(raw);
    if (result.error) {
      setStatus(result.error, true);
      input.classList.add('invalid');
      return false;
    }
    names[result.symbol] = result.name;
    if (!draft.tickers.includes(result.symbol)) draft.tickers = [...draft.tickers, result.symbol];
  }
  input.value = '';
  setStatus('');
  renderFields();
  return true;
}

function addElement(field, input) {
  const text = input.value.trim().toLowerCase();
  const entries = Object.entries(state.elements);
  const match = entries.find(([, label]) => label.toLowerCase().startsWith(text))
    ?? entries.find(([, label]) => label.toLowerCase().includes(text));
  if (!match) {
    input.classList.add('invalid');
    return;
  }
  if (!field.get().includes(match[0])) field.set([...field.get(), match[0]]);
  input.value = '';
  renderFields();
}

function setStatus(text, isError = false) {
  $('#status').textContent = text;
  $('#status').classList.toggle('error', isError);
}

// ---------- Ticker search suggestions ----------

function scheduleSearch(text) {
  // Keep the current list visible while typing so it doesn't flicker; replace it when results arrive.
  clearTimeout(searchTimer);
  searchSeq++;
  const query = text.trim();
  if (!query || /[\s,]/.test(query)) {
    hideSuggestions();
    return;
  }

  searchTimer = setTimeout(async () => {
    const seq = ++searchSeq;
    const results = await window.ticker.search(query);
    if (seq !== searchSeq) return;
    suggestions = results.filter((r) => !draft.tickers.includes(r.symbol));
    const exact = suggestions.findIndex((r) => r.symbol === query.toUpperCase());
    activeSuggestion = suggestions.length ? Math.max(exact, 0) : -1;
    renderSuggestions();
  }, 200);
}

function cancelSearch() {
  clearTimeout(searchTimer);
  searchSeq++;
  hideSuggestions();
}

function renderSuggestions() {
  const list = $('#suggestions');
  if (!suggestions.length) {
    hideSuggestions();
    return;
  }
  list.replaceChildren(...suggestions.map((s, i) => {
    const li = document.createElement('li');
    li.append(
      Object.assign(document.createElement('span'), { className: 'suggestion-name', textContent: `${s.symbol} - ${s.name}` }),
      Object.assign(document.createElement('span'), {
        className: 'suggestion-meta',
        textContent: [s.exchange, s.type].filter(Boolean).join(' · '),
      }),
    );
    // mousedown + preventDefault keeps focus in the input so it doesn't blur and close the list.
    li.addEventListener('mousedown', (e) => {
      e.preventDefault();
      pickSuggestion(s);
    });
    li.addEventListener('mousemove', () => {
      if (activeSuggestion !== i) {
        activeSuggestion = i;
        highlightSuggestion();
      }
    });
    return li;
  }));

  list.hidden = false;
  const panel = $('#popover').getBoundingClientRect();
  const input = fields[0].input.getBoundingClientRect();
  list.style.top = `${input.bottom - panel.top + $('#popover').scrollTop + 4}px`;
  list.style.left = `${Math.max(8, Math.min(input.left - panel.left, panel.width - list.offsetWidth - 8))}px`;
  highlightSuggestion();
}

function highlightSuggestion() {
  const items = [...$('#suggestions').children];
  items.forEach((li, i) => li.classList.toggle('active', i === activeSuggestion));
  items[activeSuggestion]?.scrollIntoView({ block: 'nearest' });
}

function hideSuggestions() {
  suggestions = [];
  activeSuggestion = -1;
  $('#suggestions').hidden = true;
}

function handleSuggestionKey(e) {
  if ($('#suggestions').hidden) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const n = suggestions.length;
    activeSuggestion = (activeSuggestion + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    highlightSuggestion();
    return true;
  }
  if ((e.key === 'Enter' || e.key === 'Tab') && activeSuggestion >= 0) {
    e.preventDefault();
    pickSuggestion(suggestions[activeSuggestion]);
    return true;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    hideSuggestions();
    return true;
  }
  return false;
}

function pickSuggestion(suggestion) {
  const input = fields[0].input;
  names[suggestion.symbol] = suggestion.name;
  input.value = suggestion.symbol;
  addTickers(fields[0], input);
}

// ---------- Display elements palette ----------

function renderPalette() {
  $('#palette').replaceChildren(...PALETTE_ORDER.map((element) => {
    const token = document.createElement('span');
    token.className = 'token';
    token.textContent = state.elements[element];
    token.draggable = true;
    token.title = 'Drag onto a line, or double-click to add to the first line';
    token.addEventListener('dragstart', (e) => {
      drag = { kind: 'element', from: null, index: -1, value: element };
      e.dataTransfer.effectAllowed = 'copyMove';
      e.dataTransfer.setData('text/plain', state.elements[element]);
    });
    token.addEventListener('dragend', () => { drag = null; });
    token.addEventListener('dblclick', () => {
      if (!draft.lines[0].includes(element)) draft.lines[0] = [...draft.lines[0], element];
      renderFields();
    });
    return token;
  }));
}

// Dragging a token from a line back onto the palette removes it.
$('#palette').addEventListener('dragover', (e) => {
  if (drag?.kind !== 'element' || !drag.from) return;
  e.preventDefault();
  $('#palette').classList.add('drop');
});
$('#palette').addEventListener('dragleave', () => $('#palette').classList.remove('drop'));
$('#palette').addEventListener('drop', (e) => {
  e.preventDefault();
  $('#palette').classList.remove('drop');
  if (drag?.kind !== 'element' || !drag.from) return;
  drag.from.set(drag.from.get().filter((_, i) => i !== drag.index));
  drag = null;
  selected = null;
  renderFields();
});

// ---------- Colors ----------

function renderColors() {
  $('#colors').replaceChildren(...COLOR_ORDER.map((key) => {
    const row = document.createElement('div');
    row.className = 'color-row';
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = 'swatch';
    swatch.dataset.key = key;
    swatch.style.background = draft.colors[key];
    swatch.title = draft.colors[key];
    swatch.addEventListener('click', () => (pickerKey === key ? closePicker() : openPicker(key, swatch)));
    row.append(Object.assign(document.createElement('span'), { textContent: state.colorLabels[key] }), swatch);
    return row;
  }));
}

function renderPresets() {
  $('#presets').replaceChildren(...PRESETS.map((color) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'preset';
    b.style.background = color;
    b.title = color;
    b.addEventListener('click', () => {
      applyColor(pickerKey, color);
      closePicker();
    });
    return b;
  }));
}

function openPicker(key, swatch) {
  pickerKey = key;
  const picker = $('#picker');
  picker.hidden = false;
  $('#hex').value = draft.colors[key];
  $('#hex').classList.remove('invalid');
  for (const b of $('#presets').children) b.classList.toggle('current', b.title === draft.colors[key]);

  const panel = $('#popover').getBoundingClientRect();
  const s = swatch.getBoundingClientRect();
  const left = Math.min(s.left - panel.left, panel.width - picker.offsetWidth - 8);
  picker.style.left = `${Math.max(8, left)}px`;
  picker.style.top = `${s.top - panel.top + $('#popover').scrollTop - picker.offsetHeight - 6}px`;
}

function closePicker() {
  pickerKey = null;
  $('#picker').hidden = true;
}

function applyColor(key, color) {
  if (!key || !HEX_COLOR.test(color)) return;
  draft.colors[key] = color.toLowerCase();
  renderColors();
}

$('#hex').addEventListener('input', (e) => {
  let value = e.target.value.trim();
  if (value && !value.startsWith('#')) value = `#${value}`;
  const valid = HEX_COLOR.test(value);
  e.target.classList.toggle('invalid', !valid);
  if (valid) applyColor(pickerKey, value);
});
$('#hex').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') closePicker();
});

// Opens the macOS color panel (or the Windows color dialog) for the swatch being edited.
$('#system-color').addEventListener('click', () => {
  systemColorKey = pickerKey;
  closePicker();
  const input = $('#system-color-input');
  input.value = draft.colors[systemColorKey];
  // The panel is a separate window; keep the popover open while it's in use.
  window.ticker.pinPopover(true);
  try {
    input.showPicker();
  } catch {
    input.click();
  }
});
$('#system-color-input').addEventListener('input', (e) => applyColor(systemColorKey, e.target.value));
// Fires when the system color panel is closed.
$('#system-color-input').addEventListener('change', (e) => {
  applyColor(systemColorKey, e.target.value);
  systemColorKey = null;
  window.ticker.pinPopover(false);
});

document.addEventListener('mousedown', (e) => {
  if (pickerKey && !e.target.closest('#picker') && !e.target.closest('.swatch')) closePicker();
  if (selected && !e.target.closest('.token')) clearSelection();
});

// ---------- Ticker details sheet ----------

let sheetSymbol = null;
let sheetDetails = null;
let sheetShow = 'always';
let chartHoverX = null;

function renderSheetShow() {
  segmented($('#sheet-show'), Object.keys(SHOW_LABELS), sheetShow, (v) => SHOW_LABELS[v][0], (v) => {
    sheetShow = v;
    renderSheetShow();
    updateTickerOptions();
  });
}

async function openSheet(symbol) {
  sheetSymbol = symbol;
  sheetDetails = null;
  cancelSearch();
  closePicker();
  selected = null;

  const o = draft.tickerOptions[symbol] ?? {};
  sheetShow = o.show ?? 'always';
  renderSheetShow();
  $('#sheet-symbol').textContent = symbol;
  $('#sheet-name').textContent = names[symbol] ?? '';
  $('#sheet-label').value = o.label ?? '';
  $('#sheet-label').placeholder = symbol;
  $('#sheet-label').maxLength = state.maxLabelLength;
  $('#alert-above').value = o.alertAbove ?? '';
  $('#alert-below').value = o.alertBelow ?? '';
  $('#alert-move').value = o.alertMove ?? '';
  $('#alerts-enabled').checked = draft.alertsEnabled;
  updateAlertInputs();
  // Indexes watched from the gear menu are always on here.
  const watchedIndex = state.emaIndexes.includes(symbol);
  $('#sheet-ema-watch').checked = watchedIndex || !!o.ema;
  $('#sheet-ema-watch').disabled = watchedIndex;
  $('#sheet-ema').textContent = '';

  $('#main-view').hidden = true;
  $('#sheet').hidden = false;
  await refreshSheet();
}

function closeSheet() {
  sheetSymbol = null;
  $('#sheet').hidden = true;
  $('#main-view').hidden = false;
  renderFields();
}

async function refreshSheet() {
  const symbol = sheetSymbol;
  if (!symbol) return;
  const d = await window.ticker.details(symbol);
  if (!d || symbol !== sheetSymbol) return;
  sheetDetails = d;
  $('#sheet-name').textContent = d.name;
  $('#sheet-price').textContent = d.priceText;
  $('#sheet-change').textContent = d.changeText;
  $('#sheet-change').style.color = d.up ? draft.colors.changePos : draft.colors.changeNeg;
  $('#sheet-state').textContent = d.stateText;
  $('#sheet-extended').textContent = d.extendedText;
  $('#sheet-note').textContent = d.noteText;
  $('#sheet-ema').textContent = d.emaText;
  drawChart();
}

// Writes the sheet's inputs into the draft; saved for real when the user clicks OK.
function updateTickerOptions() {
  const number = (id) => {
    const v = parseFloat($(id).value);
    return Number.isFinite(v) && v > 0 ? v : undefined;
  };
  const prev = draft.tickerOptions[sheetSymbol] ?? {};
  const next = {
    label: $('#sheet-label').value.trim() || undefined,
    show: sheetShow === 'always' ? undefined : sheetShow,
    alertAbove: number('#alert-above'),
    alertBelow: number('#alert-below'),
    alertMove: number('#alert-move'),
    // A new daily-move threshold may notify again today.
    moveAlertedOn: number('#alert-move') === prev.alertMove ? prev.moveAlertedOn : undefined,
    ema: !state.emaIndexes.includes(sheetSymbol) && $('#sheet-ema-watch').checked ? true : undefined,
  };
  const clean = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined));
  if (Object.keys(clean).length) draft.tickerOptions[sheetSymbol] = clean;
  else delete draft.tickerOptions[sheetSymbol];
}

function updateAlertInputs() {
  for (const id of ['#alert-above', '#alert-below', '#alert-move']) $(id).disabled = !draft.alertsEnabled;
}

for (const id of ['#sheet-label', '#alert-above', '#alert-below', '#alert-move', '#sheet-ema-watch']) {
  $(id).addEventListener('input', updateTickerOptions);
}
$('#alerts-enabled').addEventListener('change', (e) => {
  draft.alertsEnabled = e.target.checked;
  updateAlertInputs();
});
$('#sheet-back').addEventListener('click', closeSheet);
$('#sheet-done').addEventListener('click', closeSheet);
$('#sheet-yahoo').addEventListener('click', () => window.ticker.openQuotePage(sheetSymbol));

function drawChart() {
  const canvas = $('#sheet-chart');
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const css = getComputedStyle(document.documentElement);
  const muted = css.getPropertyValue('--muted').trim();
  const text = css.getPropertyValue('--text').trim();
  ctx.font = '11px -apple-system, "Segoe UI", system-ui, sans-serif';

  const chart = sheetDetails?.chart;
  if (!chart || chart.points.length < 2) {
    ctx.fillStyle = muted;
    ctx.textAlign = 'center';
    ctx.fillText(sheetDetails ? 'No chart data for today yet' : 'Loading…', w / 2, h / 2);
    return;
  }

  const { points, period, previousClose, decimals, emas = [] } = chart;
  const regular = period?.regular;
  const lastT = points.at(-1)[0];
  const start = Math.min(points[0][0], regular?.start ?? Infinity);
  const end = regular && lastT < regular.end ? regular.end : Math.max(lastT, period?.post?.end ?? lastT);
  const prices = points.map(([, p]) => p).concat(previousClose, emas.map((e) => e.value));
  const pad = (Math.max(...prices) - Math.min(...prices)) * 0.08 || 1;
  const lo = Math.min(...prices) - pad;
  const hi = Math.max(...prices) + pad;

  const left = 6;
  const right = w - 58;
  const top = 8;
  const bottom = h - 18;
  const xOf = (t) => left + ((t - start) / (end - start || 1)) * (right - left);
  const yOf = (p) => bottom - ((p - lo) / (hi - lo)) * (bottom - top);
  const fmt = (p) => p.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  const time = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const up = points.at(-1)[1] >= previousClose;
  const color = up ? draft.colors.pricePos : draft.colors.priceNeg;

  // Shade pre-market and after-hours.
  if (regular) {
    ctx.fillStyle = 'rgba(128, 128, 128, 0.12)';
    if (start < regular.start) ctx.fillRect(left, top, xOf(regular.start) - left, bottom - top);
    if (end > regular.end) ctx.fillRect(xOf(regular.end), top, right - xOf(regular.end), bottom - top);
  }

  // Previous close.
  ctx.strokeStyle = muted;
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(left, yOf(previousClose));
  ctx.lineTo(right, yOf(previousClose));
  ctx.stroke();
  ctx.setLineDash([]);

  // Daily EMAs, labeled on the left.
  const emaColors = ['#0a84ff', '#ff9f0a'];
  emas.forEach(({ period: n, value }, i) => {
    const y = yOf(value);
    ctx.strokeStyle = emaColors[i % emaColors.length];
    ctx.lineWidth = 1;
    ctx.setLineDash([6, 3]);
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = emaColors[i % emaColors.length];
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`${n} EMA ${fmt(value)}`, left + 2 + i * 110, y - 2);
  });

  // Area + line.
  const gradient = ctx.createLinearGradient(0, top, 0, bottom);
  gradient.addColorStop(0, `${color}55`);
  gradient.addColorStop(1, `${color}00`);
  ctx.beginPath();
  points.forEach(([t, p], i) => (i ? ctx.lineTo(xOf(t), yOf(p)) : ctx.moveTo(xOf(t), yOf(p))));
  ctx.lineTo(xOf(lastT), bottom);
  ctx.lineTo(xOf(points[0][0]), bottom);
  ctx.closePath();
  ctx.fillStyle = gradient;
  ctx.fill();

  ctx.beginPath();
  points.forEach(([t, p], i) => (i ? ctx.lineTo(xOf(t), yOf(p)) : ctx.moveTo(xOf(t), yOf(p))));
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // Price axis: high, low, previous close.
  const high = Math.max(...points.map(([, p]) => p));
  const low = Math.min(...points.map(([, p]) => p));
  ctx.fillStyle = muted;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const labels = [[high, text], [low, text], [previousClose, muted]];
  const drawnAt = [];
  for (const [value, fill] of labels) {
    const y = Math.min(Math.max(yOf(value), top + 5), bottom - 5);
    if (drawnAt.some((d) => Math.abs(d - y) < 12)) continue;
    drawnAt.push(y);
    ctx.fillStyle = fill;
    ctx.fillText(fmt(value), right + 6, y);
  }

  // Time axis: regular-session open and close.
  ctx.fillStyle = muted;
  ctx.textBaseline = 'alphabetic';
  if (regular && regular.start > start) {
    ctx.textAlign = 'center';
    ctx.fillText(time(regular.start), xOf(regular.start), h - 4);
  } else {
    ctx.textAlign = 'left';
    ctx.fillText(time(start), left, h - 4);
  }
  if (regular && regular.end < end) {
    ctx.textAlign = 'center';
    ctx.fillText(time(regular.end), xOf(regular.end), h - 4);
  } else {
    ctx.textAlign = 'right';
    ctx.fillText(time(end), right, h - 4);
  }

  // Hover crosshair with the nearest point's price and time.
  if (chartHoverX !== null && chartHoverX >= left && chartHoverX <= right) {
    const [t, p] = points.reduce((best, pt) => (Math.abs(xOf(pt[0]) - chartHoverX) < Math.abs(xOf(best[0]) - chartHoverX) ? pt : best));
    const x = xOf(t);
    ctx.strokeStyle = muted;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, yOf(p), 3, 0, Math.PI * 2);
    ctx.fill();
    const label = `${fmt(p)}  ${time(t)}`;
    ctx.font = '600 11px -apple-system, "Segoe UI", system-ui, sans-serif';
    ctx.textBaseline = 'top';
    ctx.textAlign = x > (left + right) / 2 ? 'right' : 'left';
    ctx.fillStyle = text;
    ctx.fillText(label, x + (ctx.textAlign === 'right' ? -6 : 6), top);
  }
}

$('#sheet-chart').addEventListener('mousemove', (e) => {
  chartHoverX = e.offsetX;
  drawChart();
});
$('#sheet-chart').addEventListener('mouseleave', () => {
  chartHoverX = null;
  drawChart();
});

// ---------- Motion & timing sheet ----------

const ANIMATION_INFO = {
  none: ['None', 'changes instantly.'],
  soft: ['Soft slide', 'drifts a few pixels while cross-fading.'],
  fade: ['Fade', 'cross-fades.'],
  blur: ['Blur', 'blurs out and the new value comes into focus.'],
  roll: ['Roll digits', 'rolls only the digits that changed, like an odometer.'],
  slide: ['Slide', 'rolls a full line: up when a price rises, down when it falls.'],
  flip: ['Flip', 'flips over like a split-flap board.'],
  flash: ['Flash', 'briefly glows behind in its up/down color.'],
  glow: ['Glow', 'briefly gives the text a soft halo in its up/down color.'],
};
const PREVIEW_INTERVAL_MS = 1600;

let optionsOpen = false;
let previewAnimator = null;
let previewTimer = null;

function segmented(container, values, current, label, onPick) {
  container.replaceChildren(...values.map((value) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label(value);
    b.classList.toggle('active', value === current);
    b.addEventListener('click', () => onPick(value));
    return b;
  }));
}

function renderSliders() {
  const disabled = {
    rotateSeconds: !draft.rotateCount,
    alternateSeconds: !draft.alternateExtended,
    earningsCount: !draft.earningsMovers,
    earningsSeconds: !draft.earningsMovers,
  };
  for (const input of document.querySelectorAll('[data-setting]')) {
    const key = input.dataset.setting;
    const { min, max, unit } = state.ranges[key];
    input.min = min;
    input.max = max;
    input.step = 1;
    input.value = draft[key];
    input.disabled = !!disabled[key];
    input.nextElementSibling.textContent = `${draft[key]}${unit}`;
    input.closest('.slider-row').classList.toggle('disabled', !!disabled[key]);
  }
  $('#refresh-battery-hint').hidden = draft.refreshSeconds >= 10;
}

function renderOptions() {
  const pickAnimation = (key) => (v) => {
    draft[key] = v;
    renderOptions();
    restartPreview();
  };
  segmented($('#animation'), state.animations, draft.animation, (v) => ANIMATION_INFO[v][0], pickAnimation('animation'));
  segmented($('#earnings-animation'), state.animations, draft.earningsAnimation, (v) => ANIMATION_INFO[v][0], pickAnimation('earningsAnimation'));
  $('#animation-hint').textContent = `Tickers: a changed value ${ANIMATION_INFO[draft.animation][1]} `
    + `Earnings slot: ${ANIMATION_INFO[draft.earningsAnimation][1]}`;
  $('#preview-menubar').disabled = draft.animation === 'none' && draft.earningsAnimation === 'none';
  $('#fixed-layout').checked = draft.fixedLayout;

  segmented($('#rotate-count'), state.rotateCounts, draft.rotateCount, (n) => (n ? String(n) : 'Off'), (v) => {
    draft.rotateCount = v;
    renderOptions();
  });
  $('#alternate-extended').checked = draft.alternateExtended;
  $('#earnings-movers').checked = draft.earningsMovers;
  renderSliders();
}

function openOptions() {
  if (sheetSymbol) closeSheet();
  cancelSearch();
  closePicker();
  optionsOpen = true;
  renderOptions();
  $('#main-view').hidden = true;
  $('#options').hidden = false;
  restartPreview();
}

function closeOptions() {
  optionsOpen = false;
  stopPreview();
  $('#options').hidden = true;
  $('#main-view').hidden = false;
}

const demo = (symbol, price, percent, badge) => ({ symbol, price, percent, badge });

function demoColumn(key, { symbol, price, percent, badge }) {
  const c = draft.colors;
  const up = percent >= 0;
  const first = [{ id: 'name', text: symbol, color: c.symbol }];
  if (badge) first.push({ id: 'badge', badge, color: c.badge });
  first.push({ id: 'price', text: `$${price.toFixed(2)}`, value: price, color: up ? c.pricePos : c.priceNeg });
  const second = [{ id: 'percent', text: `${percent.toFixed(2)}%`, value: percent, color: up ? c.percentPos : c.percentNeg }];
  return { key, lines: [first, second] };
}

// [transition, caption, ticker, earnings slot, onlyEarningsChanges] — loops while the sheet is open.
const PREVIEW_STEPS = [
  ['update', 'Price rises', demo('AAPL', 230.58, 1.40), demo('ARM', 183.60, -4.28, 'ER')],
  ['cycle', 'Earnings slot: next company', demo('AAPL', 230.58, 1.40), demo('QCOM', 171.25, 3.12, 'ER'), true],
  ['update', 'Price falls', demo('AAPL', 229.86, 1.09), demo('QCOM', 170.90, 2.91, 'ER')],
  ['cycle', 'Switches to the after-hours price', demo('AAPL', 231.40, 0.67, 'AH'), demo('QCOM', 170.90, 2.91, 'ER')],
  ['cycle', 'Earnings slot: next company', demo('AAPL', 231.40, 0.67, 'AH'), demo('MELI', 2051.10, -6.02, 'ER'), true],
  ['cycle', 'Back to the closing price', demo('AAPL', 229.86, 1.09), demo('MELI', 2051.10, -6.02, 'ER')],
  ['cycle', 'Next ticker (rotation)', demo('NVDA', 141.07, -0.84), demo('ARM', 183.60, -4.28, 'ER')],
  ['cycle', 'Next ticker (rotation)', demo('AAPL', 230.12, 1.20), demo('ARM', 183.60, -4.28, 'ER')],
];

function restartPreview() {
  stopPreview();
  // Animations only run in the macOS menu bar.
  if (document.hidden || !state.isMac) return;
  const height = window.TickerCanvas.HEIGHT;
  const showEarnings = draft.earningsMovers;
  const steps = PREVIEW_STEPS.filter((step) => showEarnings || !step[4]);
  previewAnimator = new window.TickerCanvas.Animator($('#preview-canvas'), (canvas, width) => {
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
  });
  const alternatives = (index) => (draft.fixedLayout
    ? PREVIEW_STEPS.map((step) => demoColumn('', step[index]).lines)
    : undefined);
  const payload = (ticker, earnings, transition) => ({
    columns: [
      { ...demoColumn(draft.fixedLayout ? 'slot-0' : ticker.symbol, ticker), animation: draft.animation, alternatives: alternatives(2) },
      ...(showEarnings
        ? [{ ...demoColumn('earnings', earnings), animation: draft.earningsAnimation, alternatives: alternatives(3) }]
        : []),
    ],
    oneLineFontSize: draft.oneLineFontSize,
    bold: draft.bold,
    fixedLayout: draft.fixedLayout,
    transition,
  });
  previewAnimator.render(payload(demo('AAPL', 230.12, 1.20), demo('ARM', 183.60, -4.28, 'ER'), 'none'));
  $('#preview-caption').textContent = '';

  let step = 0;
  const tick = () => {
    const [transition, caption, ticker, earnings] = steps[step++ % steps.length];
    previewAnimator.render(payload(ticker, earnings, transition));
    $('#preview-caption').textContent = caption;
    previewTimer = setTimeout(tick, PREVIEW_INTERVAL_MS);
  };
  previewTimer = setTimeout(tick, PREVIEW_INTERVAL_MS / 2);
}

function stopPreview() {
  clearTimeout(previewTimer);
  previewTimer = null;
  previewAnimator?.stop();
  previewAnimator = null;
}

for (const input of document.querySelectorAll('[data-setting]')) {
  input.addEventListener('input', () => {
    draft[input.dataset.setting] = Number(input.value);
    renderSliders();
  });
}
$('#alternate-extended').addEventListener('change', (e) => {
  draft.alternateExtended = e.target.checked;
  renderSliders();
});
$('#fixed-layout').addEventListener('change', (e) => {
  draft.fixedLayout = e.target.checked;
  restartPreview();
});
$('#earnings-movers').addEventListener('change', (e) => {
  draft.earningsMovers = e.target.checked;
  renderSliders();
  restartPreview();
});
$('#preview-menubar').addEventListener('click', () => {
  window.ticker.previewAnimation({ tickers: draft.animation, earnings: draft.earningsAnimation });
});
$('#open-options').addEventListener('click', openOptions);
$('#options-back').addEventListener('click', closeOptions);
$('#options-done').addEventListener('click', closeOptions);
window.ticker.onShowOptions(openOptions);
// Don't keep the preview animating while the popover is hidden.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPreview();
  else if (optionsOpen) restartPreview();
});

// ---------- Keyboard, buttons, window ----------

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (pickerKey) closePicker();
    else if (sheetSymbol) closeSheet();
    else if (optionsOpen) closeOptions();
    else window.ticker.hidePopover();
  } else if ((e.key === 'Backspace' || e.key === 'Delete') && selected && !(e.target instanceof HTMLInputElement)) {
    e.preventDefault();
    selected.field.set(selected.field.get().filter((_, i) => i !== selected.index));
    selected = null;
    renderFields();
  }
});

$('#fontSize').addEventListener('change', (e) => {
  const size = Math.round(Number(e.target.value));
  draft.oneLineFontSize = Math.min(16, Math.max(8, Number.isFinite(size) ? size : 12));
  e.target.value = draft.oneLineFontSize;
});
$('#bold').addEventListener('change', (e) => { draft.bold = e.target.checked; });

$('#cancel').addEventListener('click', () => window.ticker.hidePopover());
$('#ok').addEventListener('click', async () => {
  // Include a symbol that was typed but not yet confirmed with Return.
  const tickerField = fields[0];
  if (tickerField.input.value.trim() && !(await addTickers(tickerField, tickerField.input))) return;
  await window.ticker.saveSettings(draft);
  window.ticker.hidePopover();
});

$('#gear').addEventListener('click', () => {
  const r = $('#gear').getBoundingClientRect();
  window.ticker.showGearMenu(Math.round(r.left), Math.round(r.bottom + 4));
});

window.ticker.onPlacement(({ side, arrowX }) => {
  document.body.className = `side-${side}`;
  $('#arrow').style.left = `${Math.round(arrowX - 11)}px`;
});

window.ticker.onOpen((newState) => {
  state = newState;
  document.documentElement.classList.toggle('windows', !state.isMac);
  // Leaves room for the arrow above or below the card on macOS.
  $('#popover').style.setProperty('--max-height', `${state.maxHeight - (state.isMac ? 10 : 0)}px`);
  draft = structuredClone(state.settings);
  names = { ...state.names };
  selected = null;
  systemColorKey = null;
  sheetSymbol = null;
  $('#sheet').hidden = true;
  closeOptions();
  closePicker();
  cancelSearch();
  setStatus('');
  for (const field of fields) {
    field.input.value = '';
    field.input.classList.remove('invalid');
  }
  $('#fontSize').value = draft.oneLineFontSize;
  $('#bold').checked = draft.bold;
  renderFields();
  renderPalette();
  renderColors();
  fields[0].input.focus();
});

window.ticker.onQuotes((items) => {
  if (!draft) return;
  const renamed = items.filter((item) => item.name && names[item.symbol] !== item.name);
  for (const item of renamed) names[item.symbol] = item.name;
  if (sheetSymbol) refreshSheet();
  // Rebuilding the tokens mid-drag would cancel the drag.
  else if (renamed.length && !drag) renderFields();
});

fields.forEach(setupField);
renderPresets();
new ResizeObserver(() => window.ticker.resizePopover(document.body.scrollHeight)).observe($('#popover'));
