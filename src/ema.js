// Daily exponential moving averages and price crosses, e.g. the S&P 500 closing above its 21-day EMA.

const EMA_PERIODS = [9, 21];
// Daily bars are stamped near the session open; anything stamped within this long before today's
// open is treated as today's (still changing) bar.
const DAY_SLACK_SECONDS = 12 * 3600;

// EMA of `values`, seeded with the simple average of the first n values; null before that.
function ema(values, n) {
  const out = new Array(values.length).fill(null);
  if (values.length < n) return out;
  const k = 2 / (n + 1);
  let e = values.slice(0, n).reduce((a, b) => a + b, 0) / n;
  out[n - 1] = e;
  for (let i = n; i < values.length; i++) {
    e += k * (values[i] - e);
    out[i] = e;
  }
  return out;
}

// bars: daily [unixSeconds, close] from Yahoo, oldest first. q: the latest quote.
// Returns one { period, ema, state, crossed, live } per EMA period, where state is the latest close
// (or today's live price) 'above' or 'below' its EMA, and crossed is { dir, t, pending } when that
// point is on the other side from the day before. pending: today's session hasn't closed yet.
// The EMA includes the latest price, as charting sites show it; comparing the price with it is
// equivalent to comparing it with the EMA through the previous close.
function emaSignals(bars, q, now = Date.now() / 1000) {
  if (!q || !Array.isArray(bars)) return [];
  const dayStart = q.period?.regular?.start ?? q.marketTime;
  const points = bars
    .filter(([t, close]) => t < dayStart - DAY_SLACK_SECONDS && Number.isFinite(close))
    .map(([t, close]) => ({ t, close, live: false, final: true }));
  if (q.marketTime >= dayStart && Number.isFinite(q.price)) {
    points.push({ t: q.marketTime, close: q.price, live: true, final: q.period ? now >= q.period.regular.end : true });
  }
  const closes = points.map((p) => p.close);
  const last = closes.length - 1;

  return EMA_PERIODS.map((period) => {
    const e = ema(closes, period);
    if (last < period) return null;
    const side = (i) => (closes[i] > e[i] ? 'above' : 'below');
    const state = side(last);
    const point = points[last];
    return {
      period,
      ema: e[last],
      state,
      live: point.live,
      crossed: state === side(last - 1) ? null : { dir: state, t: point.t, pending: point.live && !point.final },
    };
  }).filter(Boolean);
}

// YYYY-MM-DD of `unixSeconds` in an exchange's time zone (UTC if unknown).
function tradingDate(unixSeconds, timeZone) {
  const format = (tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(unixSeconds * 1000));
  try {
    return format(timeZone || 'UTC');
  } catch {
    return format('UTC');
  }
}

module.exports = { EMA_PERIODS, ema, emaSignals, tradingDate };
