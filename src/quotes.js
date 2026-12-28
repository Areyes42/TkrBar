// Electron's net.fetch uses Chromium's network stack, so it honors system proxy/PAC settings and OS
// certificate stores (needed behind corporate proxies like Zscaler); Node's global fetch does not.
const { net } = require('electron');

// Unofficial Yahoo Finance endpoints (no API key). US stocks are near real-time; many other exchanges are delayed 15-20 min.
const CHART_URL = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const SPARK_URL = 'https://query1.finance.yahoo.com/v7/finance/spark';
const SEARCH_URL = 'https://query2.finance.yahoo.com/v1/finance/search';
const TRENDING_URL = 'https://query1.finance.yahoo.com/v1/finance/trending/US?count=50';
const SPARK_BATCH_SIZE = 20;
const SYMBOL_RE = /^[A-Z0-9^][A-Z0-9.\-=^]{0,19}$/;
const PRICED_IN_CURRENCY = new Set(['EQUITY', 'ETF', 'MUTUALFUND', 'CRYPTOCURRENCY']);

// "$" for USD stocks, "CA$" for TSX, "€" for Euronext; indexes and forex get no symbol.
function currencySymbol(meta) {
  if (!PRICED_IN_CURRENCY.has(meta.instrumentType) || !meta.currency) return '';
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: meta.currency })
      .formatToParts(0).find((p) => p.type === 'currency')?.value ?? '';
  } catch {
    return '';
  }
}

function normalizeSymbol(input) {
  const symbol = String(input ?? '').trim().toUpperCase();
  return SYMBOL_RE.test(symbol) ? symbol : null;
}

// Yahoo responses carry max-age=300, and its edge (or a proxy in between) can replay a cached copy
// to Chromium's network stack for minutes. Skipping the local cache and making each URL unique keeps
// quotes live.
async function getJson(url) {
  const fresh = new URL(url);
  fresh.searchParams.set('_', Date.now());
  const res = await net.fetch(fresh.href, {
    cache: 'no-store',
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return res.json();
}

function parseResult(symbol, result) {
  const meta = result?.meta;
  if (!meta || typeof meta.regularMarketPrice !== 'number') return null;

  const price = meta.regularMarketPrice;
  const previousClose = meta.previousClose ?? meta.chartPreviousClose;
  const change = previousClose ? price - previousClose : 0;
  const closes = result.indicators?.quote?.[0]?.close ?? [];
  const period = meta.currentTradingPeriod;

  return {
    symbol,
    name: (meta.shortName || meta.longName || symbol).trim(),
    currency: meta.currency ?? '',
    currencySymbol: currencySymbol(meta),
    price,
    previousClose: previousClose ?? price,
    change,
    changePercent: previousClose ? (change / previousClose) * 100 : 0,
    decimals: Math.min(Math.max(meta.priceHint ?? 2, 0), 6),
    marketTime: meta.regularMarketTime ?? 0,
    hasPrePost: meta.hasPrePostMarketData === true,
    period: period?.regular
      ? Object.fromEntries(['pre', 'regular', 'post'].map((k) => [k, period[k] && { start: period[k].start, end: period[k].end }]))
      : null,
    // [unixSeconds, price] for today's 5-minute bars, including pre/post-market.
    points: (result.timestamp ?? []).map((t, i) => [t, closes[i]]).filter(([, c]) => typeof c === 'number'),
    timezone: meta.exchangeTimezoneName ?? '',
    fetchedAt: Date.now(),
  };
}

const nowSeconds = () => Date.now() / 1000;
const within = (range, t) => range && t >= range.start && t < range.end;

// 'pre' | 'regular' | 'post' | 'closed'
function marketState(q, now = nowSeconds()) {
  const p = q.period;
  if (!p) return 'regular';
  // 24-hour markets (crypto, forex): treat as open while trades keep coming in.
  if (p.regular.end - p.regular.start >= 23 * 3600) return now - q.marketTime < 3600 ? 'regular' : 'closed';
  if (within(p.regular, now)) return 'regular';
  if (q.hasPrePost && within(p.pre, now)) return 'pre';
  if (q.hasPrePost && within(p.post, now)) return 'post';
  return 'closed';
}

// Latest pre-market or after-hours trade, compared with the regular-session price.
function extendedQuote(q, now = nowSeconds()) {
  if (!q.hasPrePost || !q.period || marketState(q, now) === 'regular') return null;
  const last = q.points.at(-1);
  if (!last) return null;
  const [t, price] = last;
  const session = t >= q.period.regular.end ? 'post' : t < q.period.regular.start ? 'pre' : null;
  if (!session) return null;
  const change = price - q.price;
  return { session, price, change, changePercent: q.price ? (change / q.price) * 100 : 0 };
}

// Full: today's 5-minute bars including pre/post-market. Light: the latest quote only, about a
// third of the size, used between full fetches.
const QUERY = 'range=1d&interval=5m&includePrePost=true';
const LIGHT_QUERY = 'range=1d&interval=1d';
// How long intraday bars are reused (and topped up from light quotes) before a full fetch.
const BARS_TTL_MS = 5 * 60_000;
const BAR_SECONDS = 300;

// Full fetches are needed for new symbols, every BARS_TTL_MS for the chart, and during pre-market /
// after hours, where the extended-hours price comes from the latest bar.
function needsBars(q, now = Date.now()) {
  if (!q?.barsAt || now - q.barsAt >= BARS_TTL_MS) return true;
  const state = marketState(q, now / 1000);
  return state === 'pre' || state === 'post';
}

// Applies a light quote to a cached full one, extending the intraday chart with the new price.
function mergeLight(prev, light) {
  // A new trading day: drop yesterday's bars and fetch fresh ones on the next refresh.
  if (prev?.period?.regular?.start !== light.period?.regular?.start) return { ...light, points: [], barsAt: 0 };
  const points = [...prev.points];
  const t = light.marketTime;
  const last = points.at(-1);
  if (t && (!last || t > last[0])) {
    // Yahoo's latest bar is stamped with the last trade time; keep that shape within a 5-minute bar.
    if (last && Math.floor(last[0] / BAR_SECONDS) === Math.floor(t / BAR_SECONDS)) points.pop();
    points.push([t, light.price]);
  }
  return { ...light, points, barsAt: prev.barsAt };
}

async function fetchQuote(symbol) {
  const json = await getJson(`${CHART_URL}${encodeURIComponent(symbol)}?${QUERY}`);
  const quote = parseResult(symbol, json?.chart?.result?.[0]);
  if (!quote) throw new Error(`No data for ${symbol}`);
  return { ...quote, barsAt: quote.fetchedAt };
}

// One request for up to 20 symbols.
async function fetchSparkBatch(symbols, light = false) {
  const query = light ? LIGHT_QUERY : QUERY;
  const json = await getJson(`${SPARK_URL}?symbols=${symbols.map(encodeURIComponent).join(',')}&${query}`);
  const bySymbol = Object.fromEntries((json?.spark?.result ?? []).map((r) => [r.symbol, r.response?.[0]]));
  return symbols.map((symbol) => {
    const quote = parseResult(symbol, bySymbol[symbol]);
    return quote && { ...quote, barsAt: light ? 0 : quote.fetchedAt };
  });
}

async function fetchBatches(symbols, light) {
  const result = {};
  for (let i = 0; i < symbols.length; i += SPARK_BATCH_SIZE) {
    const batch = symbols.slice(i, i + SPARK_BATCH_SIZE);
    let quotes;
    try {
      quotes = await fetchSparkBatch(batch, light);
    } catch (err) {
      // Offline or rate-limited: a request per symbol would fail too, and prolong the rate limit.
      if (!err.status || err.status === 429) {
        batch.forEach((symbol) => { result[symbol] = null; });
        continue;
      }
      // Fall back to one request per symbol if the batch endpoint is unavailable.
      const settled = await Promise.allSettled(batch.map(fetchQuote));
      quotes = settled.map((r) => (r.status === 'fulfilled' ? r.value : null));
    }
    batch.forEach((symbol, j) => { result[symbol] = quotes[j]; });
  }
  return result;
}

// Returns { [symbol]: quote | null }; a failed symbol never fails the whole batch.
// With `cached` quotes, symbols whose intraday bars are still fresh get a light update instead.
async function fetchQuotes(symbols, cached = {}) {
  const now = Date.now();
  const full = symbols.filter((s) => needsBars(cached[s], now));
  const light = symbols.filter((s) => !full.includes(s));
  const [fullResults, lightResults] = await Promise.all([fetchBatches(full, false), fetchBatches(light, true)]);
  for (const [symbol, q] of Object.entries(lightResults)) {
    // Results from the per-symbol fallback already carry full bars.
    if (q && !q.barsAt) lightResults[symbol] = mergeLight(cached[symbol], q);
  }
  return Object.fromEntries(symbols.map((s) => [s, fullResults[s] ?? lightResults[s] ?? null]));
}

// Symbols on Yahoo's US "trending tickers" list, most-watched first.
async function fetchTrending() {
  const json = await getJson(TRENDING_URL);
  return (json?.finance?.result?.[0]?.quotes ?? []).map((q) => normalizeSymbol(q.symbol)).filter(Boolean);
}

// About a month of daily [unixSeconds, close, volume] bars, oldest first.
async function fetchDailyBars(symbol) {
  const json = await getJson(`${CHART_URL}${encodeURIComponent(symbol)}?range=1mo&interval=1d`);
  const result = json?.chart?.result?.[0];
  const { close = [], volume = [] } = result?.indicators?.quote?.[0] ?? {};
  return (result?.timestamp ?? [])
    .map((t, i) => [t, close[i], volume[i]])
    .filter(([, c, v]) => Number.isFinite(c) && Number.isFinite(v));
}

// About six months of daily [unixSeconds, close] bars, oldest first (enough for a settled 21-day EMA).
async function fetchDailyCloses(symbol) {
  const json = await getJson(`${CHART_URL}${encodeURIComponent(symbol)}?range=6mo&interval=1d`);
  const result = json?.chart?.result?.[0];
  const close = result?.indicators?.quote?.[0]?.close ?? [];
  let lastT = -Infinity;
  return (result?.timestamp ?? [])
    .map((t, i) => [t, close[i]])
    .filter(([t, c]) => {
      if (!Number.isFinite(c) || t <= lastT) return false;
      lastT = t;
      return true;
    });
}

// Latest quotes only (no intraday chart), 20 symbols per request.
const fetchLightQuotes = (symbols) => fetchBatches(symbols, true);

// Today's { price, volume, time } per symbol from light quotes, 20 symbols per request.
async function fetchDayStats(symbols) {
  const stats = new Map();
  for (let i = 0; i < symbols.length; i += SPARK_BATCH_SIZE) {
    const batch = symbols.slice(i, i + SPARK_BATCH_SIZE);
    const json = await getJson(`${SPARK_URL}?symbols=${batch.map(encodeURIComponent).join(',')}&${LIGHT_QUERY}`);
    for (const r of json?.spark?.result ?? []) {
      const meta = r.response?.[0]?.meta;
      if (meta?.regularMarketPrice && meta.regularMarketVolume) {
        stats.set(r.symbol, { price: meta.regularMarketPrice, volume: meta.regularMarketVolume, time: meta.regularMarketTime ?? 0 });
      }
    }
  }
  return stats;
}

async function searchSymbols(query) {
  const json = await getJson(
    `${SEARCH_URL}?q=${encodeURIComponent(query)}&quotesCount=10&newsCount=0&listsCount=0`,
  );
  return (json?.quotes ?? [])
    .map((q) => ({
      symbol: normalizeSymbol(q.symbol),
      name: q.shortname || q.longname || q.symbol,
      exchange: q.exchDisp ?? q.exchange ?? '',
      type: q.typeDisp ?? q.quoteType ?? '',
    }))
    .filter((q) => q.symbol);
}

module.exports = {
  normalizeSymbol,
  fetchQuote,
  fetchQuotes,
  searchSymbols,
  marketState,
  extendedQuote,
  fetchTrending,
  fetchDailyBars,
  fetchDailyCloses,
  fetchLightQuotes,
  fetchDayStats,
  parseResult,
  needsBars,
  mergeLight,
};
