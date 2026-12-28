const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeSymbol } = require('./quotes');
const { productName } = require('../package.json');

const MAX_TICKERS = 50;
const LINE_COUNT = 3;
const SECONDS = { min: 1, max: 60 };
const TIMING_KEYS = ['refreshSeconds', 'rotateSeconds', 'alternateSeconds', 'earningsSeconds'];
const ROTATE_COUNTS = [0, 1, 2, 3, 4, 5];
const ANIMATIONS = ['none', 'soft', 'fade', 'blur', 'roll', 'slide', 'flip', 'flash', 'glow'];
// Per-ticker visibility by US session: always (default), 'regular' = hide in pre-market/after hours,
// 'extended' = only in pre-market/after hours.
const SHOW_OPTIONS = ['regular', 'extended'];
const EARNINGS_COUNT = { min: 1, max: 50 };
const MAX_LABEL_LENGTH = 16;
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const MARKET_STATUS = ['off', 'dot', 'countdown'];
// Indexes whose 9/21-day EMA crosses can be watched from the gear menu, even if they aren't tickers.
const EMA_INDEXES = { '^GSPC': 'S&P 500', '^IXIC': 'Nasdaq Composite', '^NDX': 'Nasdaq 100', '^DJI': 'Dow Jones', '^RUT': 'Russell 2000' };
// EMA badges on watched tickers: never, only on the day of a cross, or always (above / below).
const EMA_BADGES = ['off', 'crosses', 'always'];
const EMA_ALERT_KEY = /^[A-Z0-9^][A-Z0-9.\-=^]{0,19}\|(9|21)\|(pending|close)$/;
const EMA_ALERT_VALUE = /^\d{4}-\d{2}-\d{2}:(above|below)$/;
const MAX_EMA_ALERTS = 500;
// Global shortcuts offered in the gear menu (Electron accelerators), per platform.
const SHORTCUTS = process.platform === 'darwin'
  ? ['Control+Alt+Command+T', 'Control+Alt+Command+S', 'Alt+Command+T', 'Control+Alt+T']
  : ['Control+Alt+Shift+T', 'Control+Alt+Shift+S', 'Control+Alt+T', 'Alt+Shift+T'];
const BOOLEAN_KEYS = [
  'pauseWhenClosed', 'dimWhenClosed', 'alertsEnabled', 'showStrip', 'alternateExtended', 'earningsMovers',
  'fixedLayout', 'staleWarning', 'earningsBadges', 'batterySaver', 'emaNotify', 'dimWhenInactive',
];
// Machine-specific settings that aren't exported.
const LOCAL_KEYS = ['stripPosition', 'shortcut', 'emaAlerted'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const ELEMENT_LABELS = {
  name: 'Ticker Name',
  price: 'Price',
  change: 'Price Change',
  percent: 'Percentage Change',
  extended: 'Pre/After-Hours',
  chart: 'Chart',
};

const COLOR_LABELS = {
  pricePos: 'Price +',
  priceNeg: 'Price -',
  changePos: 'Price Change +',
  changeNeg: 'Price Change -',
  percentPos: 'Percentage Change +',
  percentNeg: 'Percentage Change -',
  symbol: 'Symbol',
  badge: 'AH / PRE / ER Badge',
};

const defaults = () => ({
  tickers: ['AAPL', 'MSFT', '^GSPC', 'EURUSD=X'],
  lines: [['name', 'price'], ['percent'], []],
  oneLineFontSize: 12,
  bold: false,
  colors: {
    pricePos: '#30d158',
    priceNeg: '#ff453a',
    changePos: '#30d158',
    changeNeg: '#ff453a',
    percentPos: '#30d158',
    percentNeg: '#ff453a',
    symbol: '#8e8e93',
    badge: '#bf5af2',
  },
  refreshSeconds: 60,
  animation: 'none',
  earningsAnimation: 'none',
  // Fixed-width digits and reserved space per value so updates don't shift things around.
  fixedLayout: true,
  alternateExtended: false,
  alternateSeconds: 3,
  earningsMovers: false,
  earningsCount: 5,
  earningsSeconds: 3,
  pauseWhenClosed: false,
  dimWhenClosed: false,
  dimWhenInactive: false,
  // Dim tickers and flag them with "!" when their quotes stop updating.
  staleWarning: true,
  // "ER" badge on your tickers that report earnings today or on the next trading day.
  earningsBadges: true,
  // US market open/closed dot (and optional countdown to the next change) at the start of the bar.
  marketStatus: 'off',
  // On battery, refresh no more often than every BATTERY_REFRESH_SECONDS.
  batterySaver: true,
  // Electron accelerator that toggles the popover, or '' for none.
  shortcut: '',
  // Indexes (keys of EMA_INDEXES) whose 9/21-day EMA crosses are watched. Tickers can opt in too.
  emaIndexes: [],
  emaBadges: 'always',
  emaNotify: true,
  // Crosses already notified: { 'SYMBOL|9|pending': 'YYYY-MM-DD:above' }.
  emaAlerted: {},
  alertsEnabled: false,
  rotateCount: 0,
  rotateSeconds: 5,
  // { [symbol]: { label?, show?, alertAbove?, alertBelow?, alertMove?, moveAlertedOn?, ema? } }
  tickerOptions: {},
  // The macOS menu bar can show text directly; the Windows tray cannot, so use the floating bar there.
  showStrip: process.platform !== 'darwin',
  stripPosition: null,
});

// Builds a complete, valid settings object from untrusted input (saved file or renderer).
function sanitize(raw = {}) {
  const s = defaults();

  if (Array.isArray(raw.tickers)) {
    s.tickers = [...new Set(raw.tickers.map(normalizeSymbol).filter(Boolean))].slice(0, MAX_TICKERS);
  }
  if (Array.isArray(raw.lines)) {
    const lines = Array.from({ length: LINE_COUNT }, (_, i) =>
      Array.isArray(raw.lines[i]) ? [...new Set(raw.lines[i].filter((e) => e in ELEMENT_LABELS))] : []);
    if (lines.some((line) => line.length)) s.lines = lines;
  }
  if (Number.isInteger(raw.oneLineFontSize) && raw.oneLineFontSize >= 8 && raw.oneLineFontSize <= 16) {
    s.oneLineFontSize = raw.oneLineFontSize;
  }
  if (typeof raw.bold === 'boolean') s.bold = raw.bold;
  if (raw.colors && typeof raw.colors === 'object') {
    for (const key of Object.keys(COLOR_LABELS)) {
      if (HEX_COLOR.test(raw.colors[key])) s.colors[key] = raw.colors[key];
    }
  }
  // Older versions used one shared `cycleSeconds` for alternation and the earnings slot.
  if (raw.cycleSeconds !== undefined) {
    raw = { alternateSeconds: raw.cycleSeconds, earningsSeconds: raw.cycleSeconds, ...raw };
  }
  for (const key of TIMING_KEYS) {
    if (Number.isInteger(raw[key])) s[key] = Math.min(SECONDS.max, Math.max(SECONDS.min, raw[key]));
  }
  for (const key of BOOLEAN_KEYS) {
    if (typeof raw[key] === 'boolean') s[key] = raw[key];
  }
  if (ANIMATIONS.includes(raw.animation)) s.animation = raw.animation;
  if (ANIMATIONS.includes(raw.earningsAnimation)) s.earningsAnimation = raw.earningsAnimation;
  if (Number.isInteger(raw.earningsCount)) {
    s.earningsCount = Math.min(EARNINGS_COUNT.max, Math.max(EARNINGS_COUNT.min, raw.earningsCount));
  }
  if (ROTATE_COUNTS.includes(raw.rotateCount)) s.rotateCount = raw.rotateCount;
  if (MARKET_STATUS.includes(raw.marketStatus)) s.marketStatus = raw.marketStatus;
  if (SHORTCUTS.includes(raw.shortcut)) s.shortcut = raw.shortcut;
  if (Array.isArray(raw.emaIndexes)) s.emaIndexes = Object.keys(EMA_INDEXES).filter((symbol) => raw.emaIndexes.includes(symbol));
  if (EMA_BADGES.includes(raw.emaBadges)) s.emaBadges = raw.emaBadges;
  if (raw.emaAlerted && typeof raw.emaAlerted === 'object') {
    const entries = Object.entries(raw.emaAlerted)
      .filter(([key, value]) => EMA_ALERT_KEY.test(key) && EMA_ALERT_VALUE.test(value))
      .sort(([, a], [, b]) => (a < b ? 1 : -1))
      .slice(0, MAX_EMA_ALERTS);
    s.emaAlerted = Object.fromEntries(entries);
  }
  if (raw.tickerOptions && typeof raw.tickerOptions === 'object') {
    for (const [key, o] of Object.entries(raw.tickerOptions)) {
      const symbol = normalizeSymbol(key);
      if (!symbol || !s.tickers.includes(symbol) || !o || typeof o !== 'object') continue;
      const clean = {};
      if (typeof o.label === 'string' && o.label.trim()) clean.label = o.label.trim().slice(0, MAX_LABEL_LENGTH);
      if (SHOW_OPTIONS.includes(o.show)) clean.show = o.show;
      for (const k of ['alertAbove', 'alertBelow', 'alertMove']) {
        if (Number.isFinite(o[k]) && o[k] > 0) clean[k] = o[k];
      }
      if (DATE.test(o.moveAlertedOn)) clean.moveAlertedOn = o.moveAlertedOn;
      if (o.ema === true) clean.ema = true;
      if (Object.keys(clean).length) s.tickerOptions[symbol] = clean;
    }
  }
  if (Number.isFinite(raw.stripPosition?.x) && Number.isFinite(raw.stripPosition?.y)) {
    const { x, y, width } = raw.stripPosition;
    s.stripPosition = { x, y, ...(Number.isInteger(width) && width > 0 ? { width } : {}) };
  }
  return s;
}

const filePath = () => path.join(app.getPath('userData'), 'settings.json');
// Where settings lived when the app was called Open Stock Ticker.
const legacyFilePath = () => path.join(app.getPath('appData'), 'Open Stock Ticker', 'settings.json');

function load() {
  try {
    const file = fs.existsSync(filePath()) ? filePath() : legacyFilePath();
    return sanitize(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return defaults();
  }
}

// Writes a temporary file and swaps it in, so a crash or power loss can't leave half-written settings.
function save(settings) {
  const file = filePath();
  const json = JSON.stringify(settings, null, 2);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(`${file}.tmp`, json);
    fs.renameSync(`${file}.tmp`, file);
  } catch {
    // On Windows, antivirus or indexing can briefly block the swap.
    fs.writeFileSync(file, json);
  }
}

const EXPORT_FORMAT = 'tkrbar-settings';
// Exports from when the app was called Open Stock Ticker still import.
const IMPORT_FORMATS = [EXPORT_FORMAT, 'open-stock-ticker-settings'];
const MAX_IMPORT_BYTES = 1_000_000;

// Settings as a portable JSON document (without machine-specific window positions or shortcuts).
function exportJson(settings) {
  const portable = Object.fromEntries(Object.entries(settings).filter(([key]) => !LOCAL_KEYS.includes(key)));
  return JSON.stringify({ format: EXPORT_FORMAT, version: 1, settings: portable }, null, 2);
}

// Parses an exported document into a complete settings object, keeping `current`'s local settings.
// Throws with a user-facing message if the text isn't a settings export.
function importJson(text, current) {
  if (typeof text !== 'string' || text.length > MAX_IMPORT_BYTES) throw new Error('The file is too large to be a settings export.');
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error('The file is not valid JSON.');
  }
  if (!IMPORT_FORMATS.includes(doc?.format) || !doc.settings || typeof doc.settings !== 'object') {
    throw new Error(`The file is not a settings export from ${productName}.`);
  }
  const local = Object.fromEntries(LOCAL_KEYS.map((key) => [key, current?.[key]]));
  return sanitize({ ...doc.settings, ...local });
}

module.exports = {
  load,
  save,
  sanitize,
  defaults,
  exportJson,
  importJson,
  MARKET_STATUS,
  SHORTCUTS,
  EMA_INDEXES,
  EMA_BADGES,
  MAX_TICKERS,
  MAX_LABEL_LENGTH,
  SECONDS,
  ROTATE_COUNTS,
  ANIMATIONS,
  EARNINGS_COUNT,
  TIMING_KEYS,
  ELEMENT_LABELS,
  COLOR_LABELS,
};
