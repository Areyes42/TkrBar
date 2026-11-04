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

// A colored text segment ({ text, color }) or a mini chart segment ({ chart, base, color }).
function segment(element, symbol, q, settings) {
  const { colors } = settings;
  const pick = (kind, n) => colors[`${kind}${n < 0 ? 'Neg' : 'Pos'}`];

  if (element === 'name') return { text: settings.tickerOptions[symbol]?.label || symbol, color: colors.symbol };
  if (!q) return element === 'price' ? { text: '–', color: colors.symbol } : null;

  switch (element) {
    case 'price':
      return { text: money(q, q.price), color: pick('price', q.change) };
    case 'change':
      return { text: number(q.change, q.decimals), color: pick('change', q.change) };
    case 'percent':
      return { text: `${number(q.changePercent, 2)}%`, color: pick('percent', q.change) };
    case 'extended': {
      const ext = extendedQuote(q);
      if (!ext) return null;
      return {
        text: `${SESSION_SHORT[ext.session]} ${money(q, ext.price)} ${signed(ext.changePercent, 2)}%`,
        color: pick('percent', ext.change),
      };
    }
    case 'chart': {
      const values = sparkline(q);
      return values && { chart: values, base: q.previousClose, color: pick('price', q.change) };
    }
    default:
      return null;
  }
}

// One entry per configured display line, each a list of segments.
function tickerLines(symbol, q, settings) {
  return settings.lines
    .filter((line) => line.length)
    .map((line) => line.map((element) => segment(element, symbol, q, settings)).filter(Boolean));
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
