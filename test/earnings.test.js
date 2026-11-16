const test = require('node:test');
const assert = require('node:assert/strict');
const { nyseCalendar, usSession, nextTradingDate, nextUsSessionChange, attentionScore } = require('../src/earnings');

// November 2026 is Eastern Standard Time (UTC-5).
const et = (date, time) => new Date(`${date}T${time}:00-05:00`);

test('NYSE holidays and early closes, including observed and Good Friday dates', () => {
  const { holidays, earlyCloses } = nyseCalendar(2026);
  for (const day of ['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25']) {
    assert.ok(holidays.has(day), day);
  }
  assert.equal(holidays.size, 10);
  assert.deepEqual([...earlyCloses].sort(), ['2026-11-27', '2026-12-24']);
});

test("New Year's Day on a Saturday isn't observed on the previous Friday", () => {
  const { holidays } = nyseCalendar(2022);
  assert.ok(!holidays.has('2021-12-31'));
  assert.ok(!holidays.has('2022-01-01'));
});

test('usSession follows regular, extended, weekend, holiday and early-close hours', () => {
  assert.equal(usSession(et('2026-11-16', '03:59')), 'closed');
  assert.equal(usSession(et('2026-11-16', '04:00')), 'pre');
  assert.equal(usSession(et('2026-11-16', '09:30')), 'regular');
  assert.equal(usSession(et('2026-11-16', '16:00')), 'post');
  assert.equal(usSession(et('2026-11-16', '20:00')), 'closed');
  assert.equal(usSession(et('2026-11-21', '12:00')), 'closed');
  assert.equal(usSession(et('2026-11-26', '12:00')), 'closed');
  assert.equal(usSession(et('2026-11-27', '13:30')), 'post');
});

test('nextTradingDate skips weekends and holidays', () => {
  assert.equal(nextTradingDate('2026-11-16'), '2026-11-17');
  assert.equal(nextTradingDate('2026-11-25'), '2026-11-27');
  assert.equal(nextTradingDate('2026-11-27'), '2026-11-30');
  assert.equal(nextTradingDate('2026-12-24'), '2026-12-28');
  assert.equal(nextTradingDate('2026-12-31'), '2027-01-04');
});

test('nextUsSessionChange finds the next boundary across weekends and early closes', () => {
  assert.deepEqual(nextUsSessionChange(et('2026-11-16', '10:07')), { session: 'regular', next: 'post', at: et('2026-11-16', '16:00') });
  assert.deepEqual(nextUsSessionChange(et('2026-11-20', '21:00')), { session: 'closed', next: 'pre', at: et('2026-11-23', '04:00') });
  assert.deepEqual(nextUsSessionChange(et('2026-11-27', '12:00')), { session: 'regular', next: 'post', at: et('2026-11-27', '13:00') });
  assert.deepEqual(nextUsSessionChange(et('2026-11-27', '16:30')), { session: 'post', next: 'closed', at: et('2026-11-27', '17:00') });
  // Exactly on a boundary, the session has already changed.
  assert.deepEqual(nextUsSessionChange(et('2026-11-16', '09:30')), { session: 'regular', next: 'post', at: et('2026-11-16', '16:00') });
});

test('attentionScore ranks trending and unusual-volume reporters above bigger quiet ones', () => {
  const quiet = Array.from({ length: 20 }, () => [100, 1e6]);
  const surge = [...quiet.slice(0, 18), [100, 1e6], [100, 5e6]];
  const trendRank = new Map([['HOT', 0]]);
  const big = attentionScore({ symbol: 'BIG', marketCap: 500e9 }, quiet, trendRank);
  assert.ok(attentionScore({ symbol: 'HOT', marketCap: 5e9 }, quiet, trendRank) > big);
  assert.ok(attentionScore({ symbol: 'VOL', marketCap: 5e9 }, surge, trendRank) > big);
});
