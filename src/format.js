const { marketState, extendedQuote } = require('./quotes');

const CHART_POINTS = 48;
const SESSION_SHORT = { pre: 'Pre', post: 'AH' };
const SESSION_LONG = { pre: 'Pre-market', post: 'After hours' };
const STATE_TEXT = { pre: 'Pre-market', regular: 'Market open', post: 'After hours', closed: 'Market closed' };

const number = (n, decimals) =>
  n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

const signed = (n, decimals) => (n > 0 ? '+' : n < 0 ? '-' : '') + number(Math.abs(n), decimals);

const money = (q, n) => `${q.currencySymbol ?? ''}${number(n, q.decimals)}`;

function sparkline(q) {
  if (q.points.length < 2) return null;
  const step = Math.ceil(q.points.length / CHART_POINTS);
  return q.points.filter((_, i) => i % step === 0 || i === q.points.length - 1).map(([, price]) => price);
}

const SESSION_BADGE = { pre: 'PRE', post: 'AH' };

// Segments are { id, text, color, value? }, { id, chart, base, color } or { id, badge, color }.
// `ext` (an extendedQuote) swaps price/change/percent for their pre/after-hours values.
function segment(element, symbol, q, settings, ext) {
  const { colors } = settings;
  const pick = (kind, n) => colors[`${kind}${n < 0 ? 'Neg' : 'Pos'}`];
  const id = element;

  if (element === 'name') return { id, text: settings.tickerOptions[symbol]?.label || symbol, color: colors.symbol };
  if (!q) return element === 'price' ? { id, text: '–', color: colors.symbol } : null;

  const price = ext?.price ?? q.price;
  const change = ext?.change ?? q.change;
  const changePercent = ext?.changePercent ?? q.changePercent;

  switch (element) {
    case 'price':
      return { id, text: money(q, price), value: price, color: pick('price', change) };
    case 'change':
      return { id, text: number(change, q.decimals), value: change, color: pick('change', change) };
    case 'percent':
      return { id, text: `${number(changePercent, 2)}%`, value: changePercent, color: pick('percent', change) };
    case 'extended': {
      const e = extendedQuote(q);
      if (!e) return null;
      return {
        id,
        text: `${SESSION_SHORT[e.session]} ${money(q, e.price)} ${signed(e.changePercent, 2)}%`,
        color: pick('percent', e.change),
      };
    }
    case 'chart': {
      const values = sparkline(q);
      return values && { id, chart: values, base: q.previousClose, color: pick('price', q.change) };
    }
    default:
      return null;
  }
}

// One entry per configured display line, each a list of segments.
// view.extended: show pre/after-hours values (with an AH/PRE badge) when available.
// view.badge: force a badge, e.g. 'ER' for the earnings slot.
function tickerLines(symbol, q, settings, view = {}) {
  const ext = q && view.extended ? extendedQuote(q) : null;
  const badge = view.badge ?? (ext && SESSION_BADGE[ext.session]);
  // When values alternate (or in the earnings slot), the separate Pre/After-Hours element is redundant.
  const hideExtended = settings.alternateExtended || view.badge;

  const lines = settings.lines
    .filter((line) => line.length)
    .map((line) => line
      .filter((element) => !(element === 'extended' && hideExtended))
      .map((element) => segment(element, symbol, q, settings, ext))
      .filter(Boolean));

  if (badge && lines.length) {
    const badgeSegment = { id: 'badge', badge, color: settings.colors.badge };
    const line = lines.find((segs) => segs.some((s) => s.id === 'name')) ?? lines[0];
    const nameIndex = line.findIndex((s) => s.id === 'name');
    line.splice(nameIndex + 1, 0, badgeSegment);
  }
  return lines;
}

function tickerDetails(symbol, q) {
  if (!q) return { symbol, name: '', priceText: '–', changeText: '', up: true, stateText: '', extendedText: '', chart: null };
  const ext = extendedQuote(q);
  return {
    symbol,
    name: q.name,
    priceText: money(q, q.price),
    changeText: `${signed(q.change, q.decimals)} (${signed(q.changePercent, 2)}%)`,
    up: q.change >= 0,
    stateText: STATE_TEXT[marketState(q)],
    extendedText: ext
      ? `${SESSION_LONG[ext.session]}: ${money(q, ext.price)} ${signed(ext.change, q.decimals)} (${signed(ext.changePercent, 2)}%)`
      : '',
    chart: { points: q.points, period: q.period, previousClose: q.previousClose, decimals: q.decimals },
  };
}

function formatMenuLine(symbol, q) {
  if (!q) return `${symbol}   unavailable`;
  return `${symbol}   ${money(q, q.price)}   ${signed(q.change, q.decimals)} (${signed(q.changePercent, 2)}%)   ${q.name}`;
}

module.exports = { tickerLines, tickerDetails, formatMenuLine, money, signed };
