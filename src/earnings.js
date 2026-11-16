const { net } = require('electron');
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

const easternFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function easternClock(date = new Date()) {
  const p = Object.fromEntries(easternFormat.formatToParts(date).map(({ type, value }) => [type, value]));
  return { date: `${p.year}-${p.month}-${p.day}`, weekday: p.weekday, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

const calendars = new Map();

// NYSE full-day holidays and 1 pm early closes for a year, as YYYY-MM-DD sets.
function nyseCalendar(year) {
  if (calendars.has(year)) return calendars.get(year);
  const iso = (m, d) => new Date(Date.UTC(year, m - 1, d)).toISOString().slice(0, 10);
  const weekday = (m, d) => new Date(Date.UTC(year, m - 1, d)).getUTCDay();
  const nth = (m, wd, n) => 1 + ((wd - weekday(m, 1) + 7) % 7) + (n - 1) * 7;
  const last = (m, wd) => {
    const days = new Date(Date.UTC(year, m, 0)).getUTCDate();
    return days - ((weekday(m, days) - wd + 7) % 7);
  };
  // Saturday holidays move to Friday, Sunday ones to Monday.
  const observed = (m, d) => iso(m, d + ({ 6: -1, 0: 1 }[weekday(m, d)] ?? 0));

  // Easter Sunday (anonymous Gregorian algorithm), for Good Friday.
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const easterMonth = Math.floor((h + l - 7 * m + 114) / 31);
  const easterDay = ((h + l - 7 * m + 114) % 31) + 1;

  const holidays = new Set([
    // New Year's Day on a Saturday isn't moved to the previous Friday.
    weekday(1, 1) === 6 ? null : observed(1, 1),
    iso(1, nth(1, 1, 3)),
    iso(2, nth(2, 1, 3)),
    iso(easterMonth, easterDay - 2),
    iso(5, last(5, 1)),
    observed(6, 19),
    observed(7, 4),
    iso(9, nth(9, 1, 1)),
    iso(11, nth(11, 4, 4)),
    observed(12, 25),
  ].filter(Boolean));
  const isMonToThu = (m, d) => weekday(m, d) >= 1 && weekday(m, d) <= 4;
  const earlyCloses = new Set([
    iso(11, nth(11, 4, 4) + 1),
    isMonToThu(7, 3) ? iso(7, 3) : null,
    isMonToThu(12, 24) ? iso(12, 24) : null,
  ].filter(Boolean));

  const calendar = { holidays, earlyCloses };
  calendars.set(year, calendar);
  return calendar;
}

// 'pre' (4:00–9:30 ET), 'regular' (9:30–16:00, or 13:00 on early-close days), 'post' (4 hours after
// the close) or 'closed' (nights, weekends and NYSE holidays).
function usSession(date = new Date()) {
  const { date: day, weekday, minutes } = easternClock(date);
  const { holidays, earlyCloses } = nyseCalendar(Number(day.slice(0, 4)));
  if (weekday === 'Sat' || weekday === 'Sun' || holidays.has(day)) return 'closed';
  const close = earlyCloses.has(day) ? 780 : 960;
  if (minutes >= 240 && minutes < 570) return 'pre';
  if (minutes >= 570 && minutes < close) return 'regular';
  if (minutes >= close && minutes < close + 240) return 'post';
  return 'closed';
}

// 'pre' | 'post' | null
function usExtendedSession(date = new Date()) {
  const session = usSession(date);
  return session === 'pre' || session === 'post' ? session : null;
}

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

// The NYSE trading day after `date` (YYYY-MM-DD).
function nextTradingDate(date) {
  const day = new Date(`${date}T12:00:00Z`);
  for (;;) {
    day.setUTCDate(day.getUTCDate() + 1);
    const iso = day.toISOString().slice(0, 10);
    const weekday = day.getUTCDay();
    if (weekday !== 0 && weekday !== 6 && !nyseCalendar(day.getUTCFullYear()).holidays.has(iso)) return iso;
  }
}

const HALF_HOUR_MS = 30 * 60_000;

// When the US session next changes: { session, next, at: Date }. Every NYSE boundary falls on a
// half hour in both Eastern and UTC time, so stepping through half hours finds it exactly.
function nextUsSessionChange(date = new Date()) {
  const session = usSession(date);
  let t = Math.floor(date.getTime() / HALF_HOUR_MS) * HALF_HOUR_MS;
  for (let i = 0; i < 10 * 48; i++) {
    t += HALF_HOUR_MS;
    const next = usSession(new Date(t));
    if (next !== session) return { session, next, at: new Date(t) };
  }
  return { session, next: session, at: null };
}

module.exports = {
  easternClock,
  nyseCalendar,
  usSession,
  usExtendedSession,
  nextTradingDate,
  nextUsSessionChange,
  attentionScore,
  fetchCalendar,
  rankEarnings,
};
