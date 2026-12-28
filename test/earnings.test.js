const test = require('node:test');
const assert = require('node:assert/strict');
const { attentionScore } = require('../src/earnings');

test('attentionScore ranks trending and unusual-volume reporters above bigger quiet ones', () => {
  const quiet = Array.from({ length: 20 }, () => [100, 1e6]);
  const surge = [...quiet.slice(0, 18), [100, 1e6], [100, 5e6]];
  const trendRank = new Map([['HOT', 0]]);
  const big = attentionScore({ symbol: 'BIG', marketCap: 500e9 }, quiet, trendRank);
  assert.ok(attentionScore({ symbol: 'HOT', marketCap: 5e9 }, quiet, trendRank) > big);
  assert.ok(attentionScore({ symbol: 'VOL', marketCap: 5e9 }, surge, trendRank) > big);
});
