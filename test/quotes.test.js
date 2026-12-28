const test = require('node:test');
const assert = require('node:assert/strict');

// Stands in for Electron's network stack; each test that fetches sets its own `respond`.
let respond;
const net = { fetch: async (url) => respond(new URL(url)) };
require.cache[require.resolve('electron')] = { exports: { net } };
const {
  normalizeSymbol, marketState, extendedQuote, parseResult, needsBars, mergeLight, fetchQuotes,
} = require('../src/quotes');

// A US stock's trading periods on Mon 2026-11-16 (Eastern Standard Time), in unix seconds.
const PRE = 1794819600;
const OPEN = 1794839400;
const CLOSE = 1794862800;
const POST_END = 1794877200;
const period = { pre: { start: PRE, end: OPEN }, regular: { start: OPEN, end: CLOSE }, post: { start: CLOSE, end: POST_END } };

const quote = (overrides = {}) => ({
  symbol: 'VOO',
  price: 100,
  previousClose: 98,
  marketTime: OPEN + 3600,
  hasPrePost: true,
  period,
  points: [[OPEN, 99], [OPEN + 300, 100]],
  fetchedAt: (OPEN + 3600) * 1000,
  barsAt: (OPEN + 3600) * 1000,
  ...overrides,
});

test('normalizeSymbol uppercases valid symbols and rejects junk', () => {
  assert.equal(normalizeSymbol(' aapl '), 'AAPL');
  assert.equal(normalizeSymbol('^gspc'), '^GSPC');
  assert.equal(normalizeSymbol('eurusd=x'), 'EURUSD=X');
  assert.equal(normalizeSymbol('brk-b'), 'BRK-B');
  assert.equal(normalizeSymbol('AAPL; rm -rf'), null);
  assert.equal(normalizeSymbol(''), null);
  assert.equal(normalizeSymbol(undefined), null);
});

test('marketState uses the trading periods, and recent trades for 24-hour markets', () => {
  const q = quote();
  assert.equal(marketState(q, PRE + 60), 'pre');
  assert.equal(marketState(q, OPEN + 60), 'regular');
  assert.equal(marketState(q, CLOSE + 60), 'post');
  assert.equal(marketState(q, POST_END + 60), 'closed');
  assert.equal(marketState({ ...q, hasPrePost: false }, CLOSE + 60), 'closed');

  const crypto = quote({ period: { regular: { start: 0, end: 24 * 3600 } }, marketTime: 1000 });
  assert.equal(marketState(crypto, 1000 + 60), 'regular');
  assert.equal(marketState(crypto, 1000 + 7200), 'closed');
});

test('extendedQuote compares the latest after-hours trade with the close', () => {
  const q = quote({ points: [[OPEN, 99], [CLOSE + 600, 102]] });
  assert.deepEqual(extendedQuote(q, CLOSE + 900), { session: 'post', price: 102, change: 2, changePercent: 2 });
  assert.equal(extendedQuote(q, OPEN + 60), null);
});

test('parseResult reads light quotes, using the chart previous close', () => {
  const q = parseResult('VOO', {
    meta: { regularMarketPrice: 102, chartPreviousClose: 100, currency: 'USD', instrumentType: 'ETF', priceHint: 2, currentTradingPeriod: period },
  });
  assert.equal(q.change, 2);
  assert.equal(q.changePercent, 2);
  assert.equal(q.currencySymbol, '$');
  assert.equal(parseResult('X', { meta: {} }), null);
});

test('needsBars refetches the chart when missing, old, or during extended hours', () => {
  const nowMs = (OPEN + 3700) * 1000;
  assert.equal(needsBars(undefined, nowMs), true);
  assert.equal(needsBars(quote(), nowMs), false);
  assert.equal(needsBars(quote(), nowMs + 5 * 60_000), true);
  assert.equal(needsBars(quote({ barsAt: 0 }), nowMs), true);
  assert.equal(needsBars(quote(), (CLOSE + 60) * 1000), true);
});

test('mergeLight extends the intraday chart with the latest trade', () => {
  const prev = quote();
  const sameBar = mergeLight(prev, quote({ price: 101, marketTime: OPEN + 450, barsAt: 0 }));
  assert.deepEqual(sameBar.points, [[OPEN, 99], [OPEN + 450, 101]]);
  assert.equal(sameBar.barsAt, prev.barsAt);

  const nextBar = mergeLight(prev, quote({ price: 103, marketTime: OPEN + 900, barsAt: 0 }));
  assert.deepEqual(nextBar.points, [[OPEN, 99], [OPEN + 300, 100], [OPEN + 900, 103]]);

  const noTrade = mergeLight(prev, quote({ marketTime: OPEN + 300, barsAt: 0 }));
  assert.deepEqual(noTrade.points, prev.points);
});

test('mergeLight drops old bars on a new trading day so they get refetched', () => {
  const day = 24 * 3600;
  const shift = (r) => ({ start: r.start + day, end: r.end + day });
  const tomorrow = { pre: shift(period.pre), regular: shift(period.regular), post: shift(period.post) };
  const merged = mergeLight(quote(), quote({ period: tomorrow, marketTime: OPEN + day, barsAt: 0 }));
  assert.deepEqual(merged.points, []);
  assert.equal(merged.barsAt, 0);
});

test('fetchQuotes falls back to one request per symbol only when the batch endpoint is broken', async () => {
  const chart = { chart: { result: [{ meta: { regularMarketPrice: 10, previousClose: 9 } }] } };
  const requestsWhenBatch = async (batchFailure) => {
    const paths = [];
    respond = ({ pathname }) => {
      paths.push(pathname);
      return pathname.endsWith('/spark') ? batchFailure() : { ok: true, json: async () => chart };
    };
    const result = await fetchQuotes(['AAPL', 'MSFT']);
    return { requests: paths.length, prices: Object.values(result).map((q) => q?.price ?? null) };
  };

  assert.deepEqual(await requestsWhenBatch(() => ({ ok: false, status: 404 })), { requests: 3, prices: [10, 10] });
  assert.deepEqual(await requestsWhenBatch(() => ({ ok: false, status: 429 })), { requests: 1, prices: [null, null] });
  assert.deepEqual(await requestsWhenBatch(() => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); }), { requests: 1, prices: [null, null] });
});
