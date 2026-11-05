const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeSymbol } = require('./quotes');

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
  alertsEnabled: false,
  rotateCount: 0,
  rotateSeconds: 5,
  // { [symbol]: { label?, show?, alertAbove?, alertBelow?, alertMove?, moveAlertedOn? } }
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
  for (const key of ['pauseWhenClosed', 'dimWhenClosed', 'alertsEnabled', 'showStrip', 'alternateExtended', 'earningsMovers', 'fixedLayout']) {
    if (typeof raw[key] === 'boolean') s[key] = raw[key];
  }
  if (ANIMATIONS.includes(raw.animation)) s.animation = raw.animation;
  if (ANIMATIONS.includes(raw.earningsAnimation)) s.earningsAnimation = raw.earningsAnimation;
  if (Number.isInteger(raw.earningsCount)) {
    s.earningsCount = Math.min(EARNINGS_COUNT.max, Math.max(EARNINGS_COUNT.min, raw.earningsCount));
  }
  if (ROTATE_COUNTS.includes(raw.rotateCount)) s.rotateCount = raw.rotateCount;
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
      if (Object.keys(clean).length) s.tickerOptions[symbol] = clean;
    }
  }
  if (Number.isFinite(raw.stripPosition?.x) && Number.isFinite(raw.stripPosition?.y)) {
    s.stripPosition = { x: raw.stripPosition.x, y: raw.stripPosition.y };
  }
  return s;
}

const filePath = () => path.join(app.getPath('userData'), 'settings.json');

function load() {
  try {
    return sanitize(JSON.parse(fs.readFileSync(filePath(), 'utf8')));
  } catch {
    return defaults();
  }
}

function save(settings) {
  fs.mkdirSync(path.dirname(filePath()), { recursive: true });
  fs.writeFileSync(filePath(), JSON.stringify(settings, null, 2));
}

module.exports = {
  load,
  save,
  sanitize,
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
