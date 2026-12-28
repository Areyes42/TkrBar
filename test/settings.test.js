const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'tkrbar-test-'));
test.after(() => fs.rmSync(appData, { recursive: true, force: true }));
const app = { getPath: (name) => (name === 'appData' ? appData : path.join(appData, 'TkrBar')) };
require.cache[require.resolve('electron')] = { exports: { app } };
const store = require('../src/settings');

test('load carries over Open Stock Ticker settings until TkrBar has saved its own', () => {
  assert.deepEqual(store.load(), store.defaults());
  fs.mkdirSync(path.join(appData, 'Open Stock Ticker'));
  fs.writeFileSync(path.join(appData, 'Open Stock Ticker', 'settings.json'), '{"tickers":["VOO"]}');
  assert.deepEqual(store.load().tickers, ['VOO']);
  store.save({ ...store.load(), tickers: ['NVDA'] });
  assert.deepEqual(store.load().tickers, ['NVDA']);
});

test('sanitize keeps valid values and drops or clamps invalid ones', () => {
  const s = store.sanitize({
    tickers: ['aapl', 'AAPL', 'bad symbol!', '^vix'],
    refreshSeconds: 999,
    marketStatus: 'countdown',
    shortcut: store.SHORTCUTS[0],
    staleWarning: false,
    tickerOptions: { AAPL: { label: '  Apple  ', alertAbove: 200, alertBelow: -5 }, MSFT: { label: 'not tracked' } },
  });
  assert.deepEqual(s.tickers, ['AAPL', '^VIX']);
  assert.equal(s.refreshSeconds, store.SECONDS.max);
  assert.equal(s.marketStatus, 'countdown');
  assert.equal(s.shortcut, store.SHORTCUTS[0]);
  assert.equal(s.staleWarning, false);
  assert.deepEqual(s.tickerOptions, { AAPL: { label: 'Apple', alertAbove: 200 } });
});

test('sanitize rejects unknown market status and shortcut values', () => {
  const s = store.sanitize({ marketStatus: 'loud', shortcut: 'Command+Q', batterySaver: 'yes' });
  assert.equal(s.marketStatus, 'off');
  assert.equal(s.shortcut, '');
  assert.equal(s.batterySaver, true);
});

test('inactive menu-bar dimming is opt-in and survives settings export/import', () => {
  assert.equal(store.sanitize({}).dimWhenInactive, false);
  assert.equal(store.sanitize({ dimWhenInactive: 'true' }).dimWhenInactive, false);
  const settings = store.sanitize({ dimWhenInactive: true });
  const imported = store.importJson(store.exportJson(settings), store.defaults());
  assert.equal(imported.dimWhenInactive, true);
});

test('settings export and import round-trip, keeping machine-specific settings', () => {
  const mine = store.sanitize({ tickers: ['VOO', '^VIX'], refreshSeconds: 4, shortcut: store.SHORTCUTS[1], stripPosition: { x: 10, y: 20 } });
  const exported = store.exportJson(mine);
  assert.ok(!exported.includes('stripPosition'));
  assert.ok(!exported.includes('shortcut'));

  const other = store.sanitize({ shortcut: store.SHORTCUTS[0], stripPosition: { x: 1, y: 2 } });
  const imported = store.importJson(exported, other);
  assert.deepEqual(imported.tickers, ['VOO', '^VIX']);
  assert.equal(imported.refreshSeconds, 4);
  assert.equal(imported.shortcut, store.SHORTCUTS[0]);
  assert.deepEqual(imported.stripPosition, { x: 1, y: 2 });
});

test('sanitize keeps the floating bar width, which restores its right edge', () => {
  assert.deepEqual(store.sanitize({ stripPosition: { x: 5, y: 6, width: 420 } }).stripPosition, { x: 5, y: 6, width: 420 });
  assert.deepEqual(store.sanitize({ stripPosition: { x: 5, y: 6, width: 'wide' } }).stripPosition, { x: 5, y: 6 });
});

test('importJson rejects files that are not settings exports', () => {
  assert.throws(() => store.importJson('{not json', {}), /not valid JSON/);
  assert.throws(() => store.importJson('{"tickers":["AAPL"]}', {}), /not a settings export/);
  assert.throws(() => store.importJson('x'.repeat(1_000_001), {}), /too large/);
});

test('importJson sanitizes imported values', () => {
  const text = JSON.stringify({ format: 'open-stock-ticker-settings', version: 1, settings: { tickers: ['ok', '<script>'], refreshSeconds: -3 } });
  const s = store.importJson(text, store.defaults());
  assert.deepEqual(s.tickers, ['OK']);
  assert.equal(s.refreshSeconds, store.SECONDS.min);
});

test('sanitize keeps known EMA indexes, opted-in tickers and well-formed notified crosses', () => {
  const s = store.sanitize({
    tickers: ['AAPL'],
    emaIndexes: ['^NDX', '^GSPC', 'AAPL', '^FAKE'],
    emaBadges: 'sometimes',
    tickerOptions: { AAPL: { ema: true } },
    emaAlerted: { '^GSPC|21|close': '2026-11-16:above', '^GSPC|50|close': '2026-11-16:above', 'AAPL|9|pending': 'yesterday' },
  });
  assert.deepEqual(s.emaIndexes, ['^GSPC', '^NDX']);
  assert.equal(s.emaBadges, 'always');
  assert.deepEqual(s.tickerOptions, { AAPL: { ema: true } });
  assert.deepEqual(s.emaAlerted, { '^GSPC|21|close': '2026-11-16:above' });
  assert.ok(!store.exportJson(s).includes('emaAlerted'));
});
