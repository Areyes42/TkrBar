const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../src/settings');
const { tickerLines, marketStatusLines, earningsText, emaText, duration } = require('../src/format');

const settings = (overrides = {}) => store.sanitize({ tickers: ['VOO'], lines: [['name', 'price'], ['percent'], []], ...overrides });
const quote = { symbol: 'VOO', price: 100, previousClose: 98, change: 2, changePercent: 2.04, decimals: 2, currencySymbol: '$', points: [], period: null };

const badges = (lines) => lines.flat().filter((s) => s.badge).map((s) => s.badge);

test('tickerLines puts ER and stale badges right after the name', () => {
  const lines = tickerLines('VOO', quote, settings(), { earnings: true, stale: true });
  assert.deepEqual(lines[0].map((s) => s.id), ['name', 'badge-er', 'badge-stale', 'price']);
  assert.deepEqual(badges(lines), ['ER', '!']);
  assert.deepEqual(badges(tickerLines('VOO', quote, settings())), []);
});

test("the earnings slot's ER badge isn't doubled for a ticker that reports soon", () => {
  assert.deepEqual(badges(tickerLines('VOO', quote, settings(), { badge: 'ER', earnings: true })), ['ER']);
});

test('duration formats days, hours and minutes', () => {
  assert.equal(duration(30_000), '<1m');
  assert.equal(duration(47 * 60_000), '47m');
  assert.equal(duration((2 * 60 + 14) * 60_000), '2h 14m');
  assert.equal(duration((2 * 1440 + 6 * 60 + 5) * 60_000), '2d 6h');
  assert.equal(duration(-5), '<1m');
});

test('marketStatusLines shows a dot, or a dot with a countdown', () => {
  const now = Date.UTC(2026, 10, 16, 15, 0);
  const status = { session: 'regular', target: new Date(now + (60 + 5) * 60_000) };
  const text = (lines) => lines.map((line) => line.map((s) => s.text).join(' '));

  assert.deepEqual(text(marketStatusLines(status, settings({ marketStatus: 'dot' }), now)), ['●']);
  assert.deepEqual(text(marketStatusLines(status, settings({ marketStatus: 'countdown', lines: [['name', 'price'], [], []] }), now)), ['● Closes 1h 5m']);
  assert.deepEqual(text(marketStatusLines(status, settings({ marketStatus: 'countdown' }), now)), ['● Open', 'Closes 1h 5m']);
  assert.deepEqual(text(marketStatusLines({ session: 'closed', target: null }, settings({ marketStatus: 'countdown' }), now)), ['● Closed']);

  const s = settings({ marketStatus: 'dot' });
  assert.equal(marketStatusLines(status, s, now)[0][0].color, s.colors.pricePos);
  assert.equal(marketStatusLines({ session: 'closed', target: null }, s, now)[0][0].color, s.colors.symbol);
});

test('earningsText describes today or the next trading day and the session', () => {
  assert.equal(earningsText({ date: '2026-11-16', session: 'post' }, '2026-11-16'), 'Earnings today after the close');
  assert.equal(earningsText({ date: '2026-11-17', session: 'pre' }, '2026-11-16'), 'Earnings Tue, Nov 17 before the open');
  assert.equal(earningsText({ date: '2026-11-17', session: null }, '2026-11-16'), 'Earnings Tue, Nov 17');
  assert.equal(earningsText(null, '2026-11-16'), '');
});

test('EMA badges show direction and period, and are strong on a cross', () => {
  const s = settings();
  const lines = tickerLines('VOO', quote, s, { ema: [{ period: 9, up: true, strong: true }, { period: 21, up: false, strong: false }] });
  const ema = lines[0].filter((seg) => seg.id.startsWith('badge-ema'));
  assert.deepEqual(ema.map((seg) => [seg.badge, seg.color, seg.strong]), [['▲9', s.colors.pricePos, true], ['▼21', s.colors.priceNeg, false]]);
});

test('emaText describes the level, side and any cross', () => {
  const signals = [
    { period: 9, ema: 6812.4, state: 'above', crossed: { dir: 'above', t: 1, pending: true } },
    { period: 21, ema: 6790.1, state: 'below', crossed: { dir: 'below', t: 2, pending: false } },
  ];
  const dateOf = (t) => (t === 1 ? '2026-11-16' : '2026-11-13');
  assert.equal(emaText({ decimals: 2 }, signals, '2026-11-16', dateOf),
    '9-day EMA 6,812.40 – above, crossing above today (confirmed if it closes there)\n21-day EMA 6,790.10 – below, crossed below on Fri, Nov 13');
});
