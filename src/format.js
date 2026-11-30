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
const STALE_COLOR = '#ff9f0a';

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
// view.earnings: add an ER badge (the company reports soon). view.stale: add a "!" badge.
// view.ema: [{ period, up, strong }] adds ▲9 / ▼21 badges; strong marks a cross.
function tickerLines(symbol, q, settings, view = {}) {
  const ext = q && view.extended ? extendedQuote(q) : null;
  const main = view.badge ?? (ext && SESSION_BADGE[ext.session]);
  const badges = [
    main && { id: 'badge', badge: main, color: settings.colors.badge },
    view.earnings && main !== 'ER' && { id: 'badge-er', badge: 'ER', color: settings.colors.badge },
    view.stale && { id: 'badge-stale', badge: '!', color: STALE_COLOR },
    ...(view.ema ?? []).map(({ period, up, strong }) => ({
      id: `badge-ema${period}`,
      badge: `${up ? '▲' : '▼'}${period}`,
      color: up ? settings.colors.pricePos : settings.colors.priceNeg,
      strong: !!strong,
    })),
  ].filter(Boolean);
  // When values alternate (or in the earnings slot), the separate Pre/After-Hours element is redundant.
  const hideExtended = settings.alternateExtended || view.badge;

  const lines = settings.lines
    .filter((line) => line.length)
    .map((line) => line
      .filter((element) => !(element === 'extended' && hideExtended))
      .map((element) => segment(element, symbol, q, settings, ext))
      .filter(Boolean));

  if (badges.length && lines.length) {
    const line = lines.find((segs) => segs.some((s) => s.id === 'name')) ?? lines[0];
    const nameIndex = line.findIndex((s) => s.id === 'name');
    line.splice(nameIndex + 1, 0, ...badges);
  }
  return lines;
}

// "2d 6h", "2h 14m", "47m" or "<1m".
function duration(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes % 60}m`;
  return minutes ? `${minutes}m` : '<1m';
}

const STATUS_LABEL = { pre: 'Pre', regular: 'Open', post: 'AH', closed: 'Closed' };
const COUNTDOWN_LABEL = { pre: 'Opens', regular: 'Closes', post: 'AH ends', closed: 'Opens' };

// Lines for the US market status column. `session` is the current session and `target` the time of
// the next open (pre-market / closed) or close (regular / after hours).
function marketStatusLines({ session, target }, settings, now = Date.now()) {
  const { colors } = settings;
  const dotColor = session === 'regular' ? colors.pricePos : session === 'closed' ? colors.symbol : colors.badge;
  const dot = { id: 'name', text: '●', color: dotColor };
  if (settings.marketStatus === 'dot') return [[dot]];
  const label = { id: 'status', text: STATUS_LABEL[session], color: colors.symbol, label: true };
  const countdown = target && { id: 'countdown', text: `${COUNTDOWN_LABEL[session]} ${duration(target - now)}`, color: colors.symbol };
  const lineCount = settings.lines.filter((line) => line.length).length;
  if (!countdown) return [[dot, label]];
  return lineCount > 1 ? [[dot, label], [countdown]] : [[dot, countdown]];
}

// "Earnings today before the open", "Earnings Mon, Nov 17 after the close", ...
function earningsText(info, today) {
  if (!info) return '';
  const when = info.date === today
    ? 'today'
    : new Date(`${info.date}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
  const time = { pre: ' before the open', post: ' after the close' }[info.session] ?? '';
  return `Earnings ${when}${time}`;
}

// "9-day EMA 6,812.40 – above, crossed above today (if it closes there)". `today` is YYYY-MM-DD.
function emaText(q, signals, today, dateOf) {
  return signals.map(({ period, ema, state, crossed }) => {
    let text = `${period}-day EMA ${number(ema, q.decimals)} – ${state}`;
    if (crossed) {
      const day = dateOf(crossed.t);
      const when = day === today ? 'today' : `on ${new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })}`;
      text += crossed.pending ? `, crossing ${crossed.dir} ${when} (confirmed if it closes there)` : `, crossed ${crossed.dir} ${when}`;
    }
    return text;
  }).join('\n');
}

const clockTime = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

// extra: { earnings: earningsText string, stale: boolean, emaText: string, ema: [{ period, ema }] }
function tickerDetails(symbol, q, extra = {}) {
  if (!q) return { symbol, name: '', priceText: '–', changeText: '', up: true, stateText: '', extendedText: '', noteText: extra.earnings ?? '', emaText: '', chart: null };
  const ext = extendedQuote(q);
  const notes = [extra.stale && `Not updating since ${clockTime(q.fetchedAt)}`, extra.earnings].filter(Boolean);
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
    noteText: notes.join(' · '),
    emaText: extra.emaText ?? '',
    chart: {
      points: q.points,
      period: q.period,
      previousClose: q.previousClose,
      decimals: q.decimals,
      emas: (extra.ema ?? []).map(({ period, ema }) => ({ period, value: ema })),
    },
  };
}

// extra: { earnings: earningsText string, stale: boolean }
function formatMenuLine(symbol, q, extra = {}) {
  const notes = [extra.stale && q && `⚠ as of ${clockTime(q.fetchedAt)}`, extra.earnings].filter(Boolean);
  const suffix = notes.length ? `   (${notes.join(', ')})` : '';
  if (!q) return `${symbol}   unavailable${suffix}`;
  return `${symbol}   ${money(q, q.price)}   ${signed(q.change, q.decimals)} (${signed(q.changePercent, 2)}%)   ${q.name}${suffix}`;
}

module.exports = {
  tickerLines, tickerDetails, formatMenuLine, marketStatusLines, earningsText, emaText, duration, clockTime, money, signed, number,
};
