const { net } = require('electron');
const { easternClock } = require('./market-hours');
const { normalizeSymbol, fetchTrending, fetchDailyBars, fetchDayStats } = require('./quotes');

// Nasdaq's public earnings calendar (no API key); it rejects requests without browser-like headers.
const CALENDAR_URL = 'https://api.nasdaq.com/api/calendar/earnings';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  Origin: 'https://www.nasdaq.com',
  Referer: 'https://www.nasdaq.com/',
};
const TIME_TO_SESSION = { 'time-pre-market': 'pre', 'time-after-hours': 'post' };
// Scored per session: the largest and the most-traded reporters, plus any on the trending list.
const CANDIDATES_BY_SIZE = 25;
const CANDIDATES_BY_VOLUME = 25;
// Skips micro-caps when looking for the most-traded reporters.
const MIN_MARKET_CAP = 300e6;
const FETCH_CONCURRENCY = 5;

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]).catch(() => null);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Higher = more attention: being on Yahoo's trending list, trading well above normal volume,
// and heavy dollar volume. Market cap only breaks ties.
function attentionScore(entry, bars, trendRank) {
  let score = 0;
  if (trendRank.has(entry.symbol)) score += 3 + 2 * (1 - trendRank.get(entry.symbol) / trendRank.size);
  if (bars?.length >= 6) {
    const volumes = bars.map(([, v]) => v);
    const base = volumes.slice(0, -2);
    const average = base.reduce((a, b) => a + b, 0) / base.length;
    // The last two sessions, so pre-market reporters (no volume yet today) still count yesterday's surge.
    const relativeVolume = average ? Math.max(...volumes.slice(-2)) / average : 1;
    score += 1.5 * Math.log2(1 + Math.min(relativeVolume, 6));
    score += 0.6 * Math.log10(1 + (average * bars.at(-1)[0]) / 1e6);
  }
  return score + 0.2 * Math.log10(1 + entry.marketCap / 1e9);
}

const easternDate = (unixSeconds) => easternClock(new Date(unixSeconds * 1000)).date;

// Daily bars before `today` don't change during the day, so each company's are fetched once a day.
const historyCache = new Map();

async function historyBars(symbol, today) {
  const hit = historyCache.get(symbol);
  if (hit?.date === today) return hit.bars;
  const bars = (await fetchDailyBars(symbol)).filter(([t]) => easternDate(t) !== today);
  historyCache.set(symbol, { date: today, bars });
  return bars;
}

// "Most watched" order for one session's reporters (which arrive sorted by market cap).
async function rankByAttention(list, trending, today) {
  const trendRank = new Map(trending.map((symbol, i) => [symbol, i]));
  const sizable = list.filter((e) => e.marketCap >= MIN_MARKET_CAP);
  const trendingReporters = list.filter((e) => trendRank.has(e.symbol));
  const statSymbols = [...new Set([...sizable, ...list.slice(0, CANDIDATES_BY_SIZE), ...trendingReporters].map((e) => e.symbol))];
  // Today's price and volume, which also stand in for today's (still changing) daily bar.
  const stats = await fetchDayStats(statSymbols).catch(() => new Map());
  const dollarVolume = (e) => {
    const s = stats.get(e.symbol);
    return s ? s.price * s.volume : 0;
  };
  const mostTraded = [...sizable].sort((a, b) => dollarVolume(b) - dollarVolume(a)).slice(0, CANDIDATES_BY_VOLUME);
  const candidates = [...new Set([...list.slice(0, CANDIDATES_BY_SIZE), ...mostTraded, ...trendingReporters])];
  const histories = await mapLimit(candidates, FETCH_CONCURRENCY, (e) => historyBars(e.symbol, today));
  const bars = candidates.map((e, i) => {
    if (!histories[i]) return null;
    const s = stats.get(e.symbol);
    const todayBar = s && easternDate(s.time) === today ? [[s.time, s.price, s.volume]] : [];
    return [...histories[i], ...todayBar].map(([, close, volume]) => [close, volume]);
  });
  const scored = candidates
    .map((e, i) => ({ ...e, score: attentionScore(e, bars[i], trendRank) }))
    .sort((a, b) => b.score - a.score);
  return [...scored, ...list.filter((e) => !candidates.includes(e))];
}

// Companies reporting on `date` (YYYY-MM-DD) as { symbol, name, marketCap, session }, largest first.
// session is 'pre', 'post' or null when Nasdaq doesn't say.
async function fetchCalendar(date) {
  const res = await net.fetch(`${CALENDAR_URL}?date=${date}`, {
    cache: 'no-store',
    headers: HEADERS,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const rows = (await res.json())?.data?.rows ?? [];
  const entries = [];
  for (const row of rows) {
    // Nasdaq writes share classes as BRK.B; Yahoo uses BRK-B.
    const symbol = normalizeSymbol(String(row.symbol ?? '').replace(/[./]/g, '-'));
    if (!symbol) continue;
    entries.push({
      symbol,
      name: String(row.name ?? symbol),
      marketCap: Number(String(row.marketCap ?? '').replace(/[$,]/g, '')) || 0,
      session: TIME_TO_SESSION[row.time] ?? null,
    });
  }
  return entries.sort((a, b) => b.marketCap - a.marketCap);
}

// A day's reporters (from fetchCalendar) split by session, most watched first
// (falls back to largest market cap first if Yahoo's data is unavailable).
async function rankEarnings(entries, date) {
  for (const [symbol, hit] of historyCache) {
    if (hit.date !== date) historyCache.delete(symbol);
  }
  const result = { pre: [], post: [] };
  for (const { session, ...entry } of entries) {
    if (session) result[session].push(entry);
  }
  const trending = await fetchTrending().catch(() => []);
  for (const session of Object.keys(result)) {
    try {
      result[session] = await rankByAttention(result[session], trending, date);
    } catch {
      // Keep market-cap order.
    }
  }
  return result;
}

module.exports = {
  attentionScore,
  fetchCalendar,
  rankEarnings,
};
