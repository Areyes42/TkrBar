const test = require('node:test');
const assert = require('node:assert/strict');
const { ema, emaSignals, tradingDate } = require('../src/ema');

const DAY = 86_400;
// Mon 2026-11-16 9:30 ET, and the regular session that day.
const OPEN = 1794839400;
const CLOSE = OPEN + 6.5 * 3600;
const period = { pre: { start: OPEN - 5.5 * 3600, end: OPEN }, regular: { start: OPEN, end: CLOSE }, post: { start: CLOSE, end: CLOSE + 4 * 3600 } };

// Daily bars ending the trading day before OPEN, stamped at the open like Yahoo's.
const barsFrom = (closes) => closes.map((c, i) => [OPEN - (closes.length - i) * DAY, c]);
// Gently falling or rising closes, so the side of the EMA before today is unambiguous.
const falling = (n, from = 100) => Array.from({ length: n }, (_, i) => from - i * 0.1);
const rising = (n, from = 100) => Array.from({ length: n }, (_, i) => from + i * 0.1);
const quote = (price, marketTime, overrides = {}) => ({ price, marketTime, period, decimals: 2, timezone: 'America/New_York', ...overrides });

test('ema is seeded with the simple average, then weights recent values by 2 / (n + 1)', () => {
  const e = ema([1, 2, 3, 4, 5], 3);
  assert.deepEqual(e.slice(0, 2), [null, null]);
  assert.equal(e[2], 2);
  assert.equal(e[3], 3);
  assert.equal(e[4], 4);
  assert.deepEqual(ema([1, 2], 3), [null, null]);
});

test('a live price crossing above both EMAs is a pending cross until the close', () => {
  const bars = barsFrom(falling(30));
  const q = quote(105, OPEN + 3600);
  const signals = emaSignals(bars, q, OPEN + 3700);
  assert.deepEqual(signals.map((s) => [s.period, s.state, s.crossed?.dir, s.crossed?.pending, s.live]), [
    [9, 'above', 'above', true, true],
    [21, 'above', 'above', true, true],
  ]);
  // The EMA includes today's price, like charting sites show it.
  const flat = emaSignals(barsFrom(Array(30).fill(100)), q, OPEN + 3700);
  assert.equal(flat[0].ema, 100 + (2 / 10) * 5);
});

test('after the session closes the cross is confirmed', () => {
  const bars = barsFrom(falling(30));
  const [nine] = emaSignals(bars, quote(105, CLOSE), CLOSE + 60);
  assert.deepEqual(nine.crossed, { dir: 'above', t: CLOSE, pending: false });
});

test("before today's session trades, the last close decides and its cross is reported", () => {
  const bars = barsFrom([...rising(29), 95]);
  const q = quote(95, OPEN - DAY + 6.5 * 3600);
  const signals = emaSignals(bars, q, OPEN - 3600);
  assert.deepEqual(signals.map((s) => [s.state, s.crossed?.dir, s.crossed?.pending, s.live]), [
    ['below', 'below', false, false],
    ['below', 'below', false, false],
  ]);
  assert.equal(signals[0].crossed.t, bars.at(-1)[0]);
});

test("today's partial daily bar is ignored in favor of the live price", () => {
  const bars = [...barsFrom(Array(30).fill(100)), [OPEN, 90]];
  const [nine] = emaSignals(bars, quote(105, OPEN + 600), OPEN + 700);
  assert.equal(nine.state, 'above');
});

test('no cross when the price stays on the same side, and no signal without enough history', () => {
  const signals = emaSignals(barsFrom(rising(30)), quote(110, OPEN + 600), OPEN + 700);
  assert.ok(signals.every((s) => s.state === 'above' && s.crossed === null));
  assert.deepEqual(emaSignals(barsFrom(Array(15).fill(100)), quote(105, OPEN + 600), OPEN + 700).map((s) => s.period), [9]);
  assert.deepEqual(emaSignals(barsFrom([100, 101]), quote(105, OPEN + 600)), []);
});

test('tradingDate uses the exchange time zone', () => {
  // 11:30 pm ET on Nov 16 is already Nov 17 in UTC.
  const lateEvening = CLOSE + 7.5 * 3600;
  assert.equal(tradingDate(lateEvening, 'America/New_York'), '2026-11-16');
  assert.equal(tradingDate(lateEvening, ''), '2026-11-17');
  assert.equal(tradingDate(lateEvening, 'Not/AZone'), '2026-11-17');
});
