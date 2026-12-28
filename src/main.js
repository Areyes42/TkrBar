const {
  app, BrowserWindow, Tray, Menu, Notification, ipcMain, shell, screen, powerMonitor, nativeImage, nativeTheme, globalShortcut, dialog,
} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const store = require('./settings');
const {
  normalizeSymbol, fetchQuote, fetchQuotes, fetchLightQuotes, fetchDailyCloses, searchSymbols, marketState, extendedQuote,
} = require('./quotes');
const {
  tickerLines, tickerDetails, formatMenuLine, marketStatusLines, earningsText, emaText, clockTime, money, signed, number,
} = require('./format');
const { emaSignals, tradingDate } = require('./ema');
const { fetchCalendar, rankEarnings } = require('./earnings');
const {
  easternClock, usSession, usExtendedSession, nextTradingDate, nextUsSessionChange,
} = require('./market-hours');
const { createTrayIcon } = require('./icon');
const { productName } = require('../package.json');

const isMac = process.platform === 'darwin';
// Must match build.appId in package.json: the installer's Start Menu shortcut carries that ID, and
// Windows drops notifications from apps whose ID has no matching shortcut.
const APP_ID = 'io.github.tkrbar';
const STRIP_HEIGHT = 26;
const STRIP_MARGIN = 8;
const DEFAULT_STRIP_WIDTH = 300;
const STRIP_SAVE_MS = 300;
const POPOVER_WIDTH = 480;
const POPOVER_MIN_HEIGHT = 200;
// Space between the popover and the menu bar or taskbar. Windows 11 flyouts float further away.
const POPOVER_GAP = isMac ? 2 : 12;
const MENU_BAR_IMAGE_HEIGHT = 44;
const POPOVER_IDLE_MS = 60_000;
const PAUSED_POLL_MS = 5 * 60_000;
// Hourly, so the "most watched" ranking picks up the day's trending list and volume.
const EARNINGS_TTL_MS = 3600_000;
const EARNINGS_RETRY_MS = 10 * 60_000;
// The ranking is only needed while the earnings slot shows (pre-market and after hours), so it
// starts this long before those sessions instead of running all day.
const EARNINGS_LEAD_MS = 30 * 60_000;
const CALENDAR_TTL_MS = 6 * 3600_000;
const BATTERY_REFRESH_SECONDS = 15;
// A ticker is flagged as stale after this many failed fetches in a row, once its data is this old.
const STALE_FAILURES = 2;
const STALE_AGE_MS = 60_000;
// Watched EMA indexes that aren't tickers get light quotes at most this often.
const EMA_QUOTE_MS = 60_000;
const EMA_RETRY_MS = 10 * 60_000;

let settings;
let tray = null;
let trayIcon = null;
let trayRenderer = null;
let trayRendererReady = false;
let popover = null;
let popoverReady = null;
let popoverIdleTimer = null;
let popoverHiddenAt = 0;
let popoverPinned = false;
let stripWindow = null;
let stripSaveTimer = null;
let refreshTimer = null;
let refreshing = false;
let refreshQueued = false;
let failedRefreshes = 0;
let rotationPage = 0;
// Odd phases show pre/after-hours values when alternation is on.
let alternatePhase = 0;
let earningsIndex = 0;
let earnings = { date: null, fetchedAt: 0, pre: [], post: [] };
let earningsRetryAt = 0;
let earningsLoading = false;
// { [YYYY-MM-DD]: { fetchedAt, entries, bySymbol } } from Nasdaq's earnings calendar.
const calendars = new Map();
// Rotation, alternation and earnings-slot timers, and the period each is running at.
const cycleTimers = {};
const cyclePeriods = {};
let statusTimer = null;
let sessionChangeCache = null;
let onBattery = false;
let locked = false;
// Consecutive failed fetches per symbol.
const failCounts = new Map();
// Daily closes for EMA crosses: { [symbol]: { dayStart, bars } }, refetched once per trading day.
const emaHistory = new Map();
const emaRetryAt = new Map();
let emaLoading = false;
let previewing = false;
const previewTimers = [];
const quotes = {};
// Keeps notifications referenced so their click handlers aren't garbage collected.
const activeNotifications = new Set();
const activeMenus = new Set();

// The menu bar image and popover are tiny 2D drawings; skipping the GPU process saves memory and wakeups.
app.disableHardwareAcceleration();
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? APP_ID : process.execPath);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showPopover());
  app.whenReady().then(init);
}

// Keep running in the menu bar / tray when windows are closed.
app.on('window-all-closed', () => {});
app.on('browser-window-focus', renderTrayFocus);
app.on('browser-window-blur', renderTrayFocus);

function init() {
  if (isMac) {
    app.dock.hide();
    // Needed so Cmd+C / Cmd+V work in the popover.
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]));
  } else {
    Menu.setApplicationMenu(null);
  }

  settings = store.load();
  trayIcon = createTrayIcon(isMac);
  tray = new Tray(trayIcon);
  tray.setIgnoreDoubleClickEvents(true);
  tray.on('click', togglePopover);
  tray.on('right-click', () => tray.popUpContextMenu(buildMenu()));

  registerIpc();
  if (isMac) createTrayRenderer();
  if (settings.showStrip) createStripWindow();
  applyShortcut();
  render('none');
  refresh(true);
  syncTimers();
  watchSession();
  watchPower();
}

app.on('will-quit', () => globalShortcut.unregisterAll());

function watchPower() {
  onBattery = powerMonitor.isOnBatteryPower();
  const setBattery = (value) => {
    onBattery = value;
    if (!refreshing) scheduleNextRefresh();
  };
  powerMonitor.on('on-battery', () => setBattery(true));
  powerMonitor.on('on-ac', () => setBattery(false));
  powerMonitor.on('resume', () => refresh(true));
  // Nobody can see the menu bar while the screen is locked, so stop refreshing and animating.
  powerMonitor.on('lock-screen', () => {
    locked = true;
    clearTimeout(refreshTimer);
    syncTimers();
  });
  powerMonitor.on('unlock-screen', () => {
    locked = false;
    syncTimers();
    refresh(true);
  });
}

// Switches "Show" visibility and the earnings slot within ~30 s of the US session changing,
// instead of waiting for the next price refresh.
function watchSession() {
  let last = usSession();
  setInterval(() => {
    const session = usSession();
    if (session === last) return;
    last = session;
    refresh(true);
  }, 30_000);
}

// Pass force=true to fetch every ticker, even ones paused because their market is closed.
// Only one refresh runs at a time, so short intervals can't pile up overlapping requests.
async function refresh(force = false) {
  if (locked) return;
  if (refreshing) {
    refreshQueued ||= force === true;
    return;
  }
  refreshing = true;
  try {
    await fetchAndRender(force === true);
  } catch (err) {
    console.error('Refresh failed:', err);
  } finally {
    refreshing = false;
    // Always keep the cycle going, or one unexpected error would freeze the ticker.
    scheduleNextRefresh();
  }
  if (refreshQueued) {
    refreshQueued = false;
    refresh(true);
  }
}

async function fetchAndRender(force) {
  const now = Date.now();
  refreshEarnings();
  const userSymbols = settings.pauseWhenClosed && !force
    ? settings.tickers.filter((s) => {
      const q = quotes[s];
      // Closed markets are still re-checked every few minutes so we notice when they open.
      return !q || marketState(q) !== 'closed' || now - q.fetchedAt >= PAUSED_POLL_MS;
    })
    : settings.tickers;
  const symbols = [...new Set([...userSymbols, ...earningsSymbols()])];
  const shown = new Set([...settings.tickers, ...earningsSymbols()]);
  const emaOnly = emaWatched().filter((s) => {
    if (shown.has(s)) return false;
    const q = quotes[s];
    const every = q && marketState(q) === 'closed' ? PAUSED_POLL_MS : Math.max(EMA_QUOTE_MS, refreshIntervalMs());
    return force || !q || now - q.fetchedAt >= every;
  });

  const [fresh, emaFresh] = await Promise.all([
    symbols.length ? fetchQuotes(symbols, quotes) : {},
    emaOnly.length ? fetchLightQuotes(emaOnly).catch(() => ({})) : {},
  ]);
  for (const [symbol, quote] of Object.entries(emaFresh)) {
    if (quote) quotes[symbol] = quote;
  }
  const results = Object.values(fresh);
  failedRefreshes = results.length && results.every((q) => !q) ? failedRefreshes + 1 : 0;
  for (const [symbol, quote] of Object.entries(fresh)) {
    if (quote) {
      quotes[symbol] = quote;
      failCounts.delete(symbol);
    } else {
      failCounts.set(symbol, (failCounts.get(symbol) ?? 0) + 1);
    }
  }
  checkAlerts();
  checkEmaAlerts();
  render('update');
  syncTimers();
  refreshEmaHistory();
}

// Symbols whose 9/21-day EMA crosses are watched: indexes picked in the gear menu, plus tickers
// that opted in from their details.
function emaWatched(s = settings) {
  const tickers = s.tickers.filter((symbol) => s.tickerOptions[symbol]?.ema);
  return [...new Set([...s.emaIndexes, ...tickers])];
}

// Fetches daily closes for watched symbols whose trading day has changed since the last fetch.
async function refreshEmaHistory() {
  if (emaLoading) return;
  const now = Date.now();
  const due = emaWatched().filter((s) => {
    const q = quotes[s];
    return q && emaHistory.get(s)?.dayStart !== dayStartOf(q) && now >= (emaRetryAt.get(s) ?? 0);
  });
  if (!due.length) return;
  emaLoading = true;
  try {
    for (const symbol of due) {
      try {
        emaHistory.set(symbol, { dayStart: dayStartOf(quotes[symbol]), bars: await fetchDailyCloses(symbol) });
        emaRetryAt.delete(symbol);
      } catch {
        emaRetryAt.set(symbol, Date.now() + EMA_RETRY_MS);
      }
    }
    const watched = new Set(emaWatched());
    for (const symbol of emaHistory.keys()) {
      if (!watched.has(symbol)) emaHistory.delete(symbol);
    }
  } finally {
    emaLoading = false;
  }
  checkEmaAlerts();
  render('update');
}

const dayStartOf = (q) => q.period?.regular?.start ?? 0;

// 9/21-day EMA signals for a watched symbol, or [] until its history for today has loaded.
function emaFor(symbol) {
  const q = quotes[symbol];
  const history = emaHistory.get(symbol);
  if (!q || !history || history.dayStart !== dayStartOf(q)) return [];
  return emaSignals(history.bars, q);
}

const emaName = (symbol) =>
  settings.tickerOptions[symbol]?.label || store.EMA_INDEXES[symbol] || quotes[symbol]?.name || symbol;

// Notifies each new cross once: when the price crosses during the session (pending), and again if
// the session closes on the other side.
function checkEmaAlerts() {
  if (!settings.emaNotify || !Notification.isSupported()) return;
  let changed = false;
  for (const symbol of emaWatched()) {
    const q = quotes[symbol];
    const groups = new Map();
    for (const signal of emaFor(symbol)) {
      const { crossed } = signal;
      if (!crossed) continue;
      const kind = crossed.pending ? 'pending' : 'close';
      const key = `${symbol}|${signal.period}|${kind}`;
      const value = `${tradingDate(crossed.t, q.timezone)}:${crossed.dir}`;
      if (settings.emaAlerted[key] === value) continue;
      settings.emaAlerted[key] = value;
      changed = true;
      const group = `${kind}|${crossed.dir}`;
      groups.set(group, [...(groups.get(group) ?? []), signal]);
    }
    for (const [group, signals] of groups) {
      const [kind, dir] = group.split('|');
      const periods = signals.map((s) => s.period).join('- and ');
      const plural = signals.length > 1 ? 'EMAs' : 'EMA';
      const title = kind === 'pending'
        ? `${emaName(symbol)} is crossing ${dir} its ${periods}-day ${plural}`
        : `${emaName(symbol)} closed ${dir} its ${periods}-day ${plural}`;
      const levels = signals.map((s) => `${s.period}-day EMA ${number(s.ema, q.decimals)}`).join(', ');
      const body = `${kind === 'pending' ? 'Now' : 'Closed at'} ${money(q, q.price)} (${signed(q.changePercent, 2)}%). ${levels}.`
        + (kind === 'pending' ? ' Confirmed if it closes there.' : '');
      notify(symbol, title, body);
    }
  }
  if (changed) {
    // Forget notified crosses for symbols that are no longer watched.
    const watched = new Set(emaWatched());
    for (const key of Object.keys(settings.emaAlerted)) {
      if (!watched.has(key.split('|')[0])) delete settings.emaAlerted[key];
    }
    store.save(settings);
  }
}

// ▲9 / ▼21 badges for a watched ticker, per the "EMA badges" setting.
function emaBadges(symbol) {
  if (settings.emaBadges === 'off') return [];
  return emaFor(symbol)
    .filter((s) => settings.emaBadges === 'always' || s.crossed)
    .map((s) => ({ period: s.period, up: s.state === 'above', strong: !!s.crossed }));
}

// The refresh interval, stretched while on battery power when "Slow Down on Battery" is on.
function refreshIntervalMs() {
  const seconds = settings.batterySaver && onBattery
    ? Math.max(settings.refreshSeconds, BATTERY_REFRESH_SECONDS)
    : settings.refreshSeconds;
  return seconds * 1000;
}

function scheduleNextRefresh() {
  clearTimeout(refreshTimer);
  if (locked) return;
  // Back off when offline or rate-limited: 2x, 4x, ... capped at 5 minutes.
  const base = refreshIntervalMs();
  const delay = Math.min(base * 2 ** failedRefreshes, Math.max(base, 300_000));
  refreshTimer = setTimeout(refresh, delay);
}

// True when a ticker's quotes have stopped updating (it keeps failing and its data is getting old).
function isStale(symbol) {
  const q = quotes[symbol];
  return settings.staleWarning && !!q && (failCounts.get(symbol) ?? 0) >= STALE_FAILURES
    && Date.now() - q.fetchedAt >= STALE_AGE_MS;
}

// The next US session change, recomputed only once it has passed.
function sessionChange(now = new Date()) {
  const c = sessionChangeCache;
  if (!c || !c.at || now >= c.at || now < c.from) sessionChangeCache = { ...nextUsSessionChange(now), from: now };
  return sessionChangeCache;
}

// { session, target }: the current US session and the next open (from pre-market or closed) or close.
function marketStatus(now = new Date()) {
  const c = sessionChange(now);
  if (c.session === 'closed' && c.next === 'pre' && c.at) {
    c.openAt ??= nextUsSessionChange(c.at).at;
    return { session: c.session, target: c.openAt };
  }
  return { session: c.session, target: c.at };
}

// The ranked earnings slot is needed during pre-market and after hours, or shortly before them.
function earningsSlotSoon(now = new Date()) {
  if (!settings.earningsMovers) return false;
  if (usExtendedSession(now)) return true;
  const { next, at } = sessionChange(now);
  return (next === 'pre' || next === 'post') && !!at && at - now <= EARNINGS_LEAD_MS;
}

// Loads the earnings calendars needed for ER badges (today and the next trading day) and, around
// pre-market and after hours, ranks today's reporters for the earnings slot (at most hourly).
async function refreshEarnings() {
  const now = Date.now();
  if (earningsLoading || now < earningsRetryAt) return;
  const today = easternClock().date;
  const slot = earningsSlotSoon();
  const dates = new Set();
  if (settings.earningsBadges && settings.tickers.length) dates.add(today).add(nextTradingDate(today));
  if (slot) dates.add(today);
  const needsRank = slot && (earnings.date !== today || now - earnings.fetchedAt >= EARNINGS_TTL_MS);
  const stale = [...dates].filter((date) => !calendars.has(date) || now - calendars.get(date).fetchedAt >= CALENDAR_TTL_MS);
  if (!stale.length && !needsRank) return;

  earningsLoading = true;
  try {
    for (const date of stale) {
      const entries = await fetchCalendar(date);
      calendars.set(date, { fetchedAt: Date.now(), entries, bySymbol: new Map(entries.map((e) => [e.symbol, e])) });
    }
    for (const date of calendars.keys()) {
      if (date < today) calendars.delete(date);
    }
    if (stale.length) render('update');
    if (needsRank) {
      earnings = { date: today, fetchedAt: Date.now(), ...(await rankEarnings(calendars.get(today).entries, today)) };
      if (earningsSymbols().length) refresh();
    }
    earningsRetryAt = 0;
  } catch {
    earningsRetryAt = Date.now() + EARNINGS_RETRY_MS;
  } finally {
    earningsLoading = false;
  }
}

// { date, session } when one of your tickers reports today or on the next trading day.
function earningsFor(symbol) {
  if (!settings.earningsBadges) return null;
  const today = easternClock().date;
  for (const date of [today, nextTradingDate(today)]) {
    const entry = calendars.get(date)?.bySymbol.get(symbol);
    if (entry) return { date, session: entry.session };
  }
  return null;
}

function tickerExtra(symbol) {
  const signals = emaFor(symbol);
  const q = quotes[symbol];
  return {
    stale: isStale(symbol),
    earnings: earningsText(earningsFor(symbol), easternClock().date),
    ema: signals,
    emaText: q && signals.length
      ? emaText(q, signals, tradingDate(Date.now() / 1000, q.timezone), (t) => tradingDate(t, q.timezone))
      : '',
  };
}

// Biggest companies reporting in the current US pre-market or after-hours session.
function earningsSymbols() {
  const session = settings.earningsMovers && usExtendedSession();
  if (!session || earnings.date !== easternClock().date) return [];
  return earnings[session].slice(0, settings.earningsCount).map((e) => e.symbol);
}

const tradingDay = (q) => new Date((q.period?.regular?.start ?? q.marketTime) * 1000).toISOString().slice(0, 10);

function notify(symbol, title, body) {
  const notification = new Notification({ title, body });
  activeNotifications.add(notification);
  notification.on('click', () => openQuotePage(symbol));
  notification.on('close', () => activeNotifications.delete(notification));
  notification.show();
}

// Price alerts fire once and then clear; the daily-move alert fires at most once per trading day.
function checkAlerts() {
  if (!settings.alertsEnabled || !Notification.isSupported()) return;
  let changed = false;

  for (const symbol of settings.tickers) {
    const q = quotes[symbol];
    const o = settings.tickerOptions[symbol];
    if (!q || !o) continue;
    const name = o.label || symbol;
    const body = `${name} is at ${money(q, q.price)}, ${signed(q.changePercent, 2)}% today.`;

    if (o.alertAbove && q.price >= o.alertAbove) {
      notify(symbol, `${name} rose above ${money(q, o.alertAbove)}`, body);
      delete o.alertAbove;
      changed = true;
    }
    if (o.alertBelow && q.price <= o.alertBelow) {
      notify(symbol, `${name} fell below ${money(q, o.alertBelow)}`, body);
      delete o.alertBelow;
      changed = true;
    }
    const day = tradingDay(q);
    if (o.alertMove && Math.abs(q.changePercent) >= o.alertMove && o.moveAlertedOn !== day) {
      notify(symbol, `${name} is ${q.change >= 0 ? 'up' : 'down'} ${Math.abs(q.changePercent).toFixed(2)}% today`, body);
      o.moveAlertedOn = day;
      changed = true;
    }
  }
  if (changed) store.save(settings);
}

function quoteItems() {
  return settings.tickers.map((symbol) => ({ symbol, name: quotes[symbol]?.name ?? '' }));
}

// Chart data doesn't affect size, so drop it from content that's only measured.
const measureOnly = (lines) => lines.map((segs) => segs.map((s) => (s.chart ? { id: s.id, chart: [] } : s)));

const stripContent = (items) => ({
  items: items.map(({ symbol, name, lines, dim }) => ({ symbol, name, lines, dim })),
  fontSize: settings.oneLineFontSize,
  bold: settings.bold,
});

// Tickers whose "Show" setting allows them in the current US session.
function sessionTickers() {
  const session = usSession();
  const extendedHours = session === 'pre' || session === 'post';
  return settings.tickers.filter((symbol) => {
    const show = settings.tickerOptions[symbol]?.show;
    return !(show === 'regular' && extendedHours) && !(show === 'extended' && !extendedHours);
  });
}

// What the menu bar / floating bar shows right now. `source` lets the animation preview pass fake quotes.
function displayItems(source = quotes) {
  const extended = settings.alternateExtended && alternatePhase % 2 === 1;
  const items = sessionTickers().map((symbol) => {
    const q = source[symbol];
    const stale = isStale(symbol);
    const flags = { stale, earnings: !!earningsFor(symbol), ema: emaBadges(symbol) };
    return {
      key: symbol,
      symbol,
      name: q?.name ?? '',
      lines: tickerLines(symbol, q, settings, { ...flags, extended }),
      // The other half of the close / after-hours alternation.
      other: settings.alternateExtended ? tickerLines(symbol, q, settings, { ...flags, extended: !extended }) : null,
      dim: stale || (settings.dimWhenClosed && !!q && marketState(q) === 'closed'),
    };
  });
  const shown = visibleItems(items);
  const rotating = shown !== items;
  // With a fixed layout, each slot reserves room for everything it might show, and rotating
  // pages reuse the same slots, so the menu bar width stays put.
  const slotted = settings.fixedLayout
    ? shown.map((item, i) => {
      const sameSlot = rotating ? items.filter((_, j) => j % settings.rotateCount === i) : [item];
      const alternatives = sameSlot.flatMap((it) => [it.lines, it.other]).filter(Boolean).map(measureOnly);
      return { ...item, key: rotating ? `slot-${i}` : item.key, alternatives };
    })
    : shown;
  const earningsItem = earningsSlot(source);
  const statusItem = settings.marketStatus === 'off'
    ? null
    : { key: 'status', symbol: '', name: 'US market', dim: false, lines: marketStatusLines(marketStatus(), settings) };
  return [statusItem, ...slotted, earningsItem].filter(Boolean);
}

function earningsSlot(source) {
  const symbols = earningsSymbols().filter((s) => source[s]);
  if (!symbols.length) return null;
  const linesFor = (symbol) => tickerLines(symbol, source[symbol], settings, { extended: true, badge: 'ER' });
  const symbol = symbols[earningsIndex % symbols.length];
  return {
    key: 'earnings',
    symbol,
    name: source[symbol].name,
    dim: false,
    lines: linesFor(symbol),
    alternatives: settings.fixedLayout ? symbols.map((s) => measureOnly(linesFor(s))) : undefined,
  };
}

// With rotation on, show one page of `rotateCount` tickers at a time.
function visibleItems(items) {
  const n = settings.rotateCount;
  if (!n || items.length <= n) return items;
  const page = rotationPage % Math.ceil(items.length / n);
  return items.slice(page * n, page * n + n);
}

const CYCLE_TICKS = {
  rotate: () => { rotationPage++; },
  alternate: () => { alternatePhase++; },
  earnings: () => { earningsIndex++; },
};

// Runs each cycling timer only while it would change what's shown: rotation with more tickers than
// fit on a page, alternation while some ticker has a pre/after-hours price, and the earnings slot
// with more than one company. Timers that keep running keep their phase.
function syncTimers({ restart = false } = {}) {
  const wanted = locked ? {} : {
    rotate: settings.rotateCount && sessionTickers().length > settings.rotateCount ? settings.rotateSeconds : 0,
    alternate: settings.alternateExtended && settings.tickers.some((s) => quotes[s] && extendedQuote(quotes[s]))
      ? settings.alternateSeconds : 0,
    earnings: earningsSymbols().filter((s) => quotes[s]).length > 1 ? settings.earningsSeconds : 0,
  };
  for (const name of Object.keys(CYCLE_TICKS)) {
    const seconds = wanted[name] || 0;
    if (!restart && (cyclePeriods[name] ?? 0) === seconds) continue;
    clearInterval(cycleTimers[name]);
    cyclePeriods[name] = seconds;
    cycleTimers[name] = seconds
      ? setInterval(() => {
        CYCLE_TICKS[name]();
        render('cycle');
      }, seconds * 1000)
      : null;
    if (!seconds && name === 'alternate') alternatePhase = 0;
  }
  syncStatusTimer();
}

// Updates the market status countdown on each minute boundary.
function syncStatusTimer() {
  const wanted = !locked && settings.marketStatus === 'countdown';
  if (wanted && !statusTimer) {
    const tick = () => {
      statusTimer = setTimeout(() => {
        render('cycle');
        tick();
      }, 60_000 - (Date.now() % 60_000) + 50);
    };
    tick();
  } else if (!wanted && statusTimer) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
}

// transition: 'update' (new prices), 'cycle' (rotation / alternation) or 'none' (settings changed).
function render(transition = 'update') {
  const shown = displayItems();
  if (isMac && !previewing) renderTrayImage(shown, transition);
  const lines = settings.tickers.map((s) => formatMenuLine(s, quotes[s]));
  const stale = settings.tickers.filter(isStale);
  if (stale.length) {
    const since = Math.min(...stale.map((s) => quotes[s].fetchedAt));
    lines.unshift(`⚠ Quotes not updating since ${clockTime(since)}`);
  }
  tray.setToolTip((lines.join('\n') || productName).slice(0, 127));

  if (stripWindow && !stripWindow.isDestroyed()) stripWindow.webContents.send('quotes', stripContent(shown));
  if (popover?.isVisible()) popover.webContents.send('quotes', quoteItems());
}

// styles: { tickers, earnings } animation styles; the earnings slot can animate differently.
function renderTrayImage(items, transition, styles = { tickers: settings.animation, earnings: settings.earningsAnimation }) {
  if (!items.length || !trayRendererReady) {
    tray.setImage(trayIcon);
    return;
  }
  trayRenderer.webContents.send('tray:render', {
    inactive: settings.dimWhenInactive && !BrowserWindow.getFocusedWindow() && !activeMenus.size,
    columns: items.map(({ key, lines, dim, alternatives }) => ({
      key,
      lines,
      dim,
      alternatives,
      animation: key === 'earnings' ? styles.earnings : key === 'status' ? 'none' : styles.tickers,
    })),
    oneLineFontSize: settings.oneLineFontSize,
    bold: settings.bold,
    fixedLayout: settings.fixedLayout,
    transition,
  });
}

function renderTrayFocus() {
  if (isMac && settings?.dimWhenInactive && trayRendererReady && !previewing) {
    renderTrayImage(displayItems(), 'update');
  }
}

function trackMenuFocus(menu) {
  if (!isMac) return menu;
  menu.on('menu-will-show', () => {
    activeMenus.add(menu);
    renderTrayFocus();
  });
  menu.on('menu-will-close', () => {
    activeMenus.delete(menu);
    renderTrayFocus();
  });
  return menu;
}

function nudgedQuotes(factor) {
  return Object.fromEntries(Object.entries(quotes).map(([symbol, q]) => {
    const price = q.price * (1 + factor);
    const change = price - q.previousClose;
    return [symbol, { ...q, price, change, changePercent: q.previousClose ? (change / q.previousClose) * 100 : 0 }];
  }));
}

// Plays a short demo in the real menu bar: a price rise, a fall, then back to live values.
function previewAnimation(styles) {
  previewTimers.splice(0).forEach(clearTimeout);
  previewing = true;
  const steps = [[0, 0.004], [1400, -0.003], [2800, 0]];
  for (const [delay, factor] of steps) {
    previewTimers.push(setTimeout(() => {
      renderTrayImage(displayItems(factor ? nudgedQuotes(factor) : quotes), 'update', styles);
    }, delay));
  }
  previewTimers.push(setTimeout(() => {
    previewing = false;
    render('update');
  }, 3800));
}

function createTrayRenderer() {
  trayRenderer = new BrowserWindow({
    show: false,
    width: 100,
    height: 100,
    webPreferences: { ...webPreferences(), backgroundThrottling: false },
  });
  lockDown(trayRenderer);
  trayRenderer.loadFile(path.join(__dirname, 'renderer', 'tray-renderer.html'));
  trayRenderer.webContents.once('did-finish-load', () => {
    trayRendererReady = true;
    render();
  });
}

const openQuotePage = (symbol) =>
  shell.openExternal(`https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}`);

// Menus treat "&" as a keyboard-mnemonic marker, so "S&P 500" would show as "SP 500".
const menuText = (text) => text.replaceAll('&', '&&');

// Right-click menu on the tray icon (and the floating bar).
function buildMenu() {
  const tickerItems = settings.tickers.map((symbol) => ({
    label: menuText(formatMenuLine(symbol, quotes[symbol], tickerExtra(symbol))),
    click: () => openQuotePage(symbol),
  }));
  const stale = settings.tickers.filter(isStale);
  const staleItems = stale.length
    ? [{ label: `⚠ Quotes not updating since ${clockTime(Math.min(...stale.map((s) => quotes[s].fetchedAt)))} – check your connection`, enabled: false }, { type: 'separator' }]
    : [];
  const reporters = earningsSymbols();
  const reporterTitle = usExtendedSession() === 'post' ? 'Reporting After the Close Today' : 'Reporting Before the Open Today';
  const reporterItems = reporters.map((symbol) => ({ label: menuText(formatMenuLine(symbol, quotes[symbol])), click: () => openQuotePage(symbol) }));
  // Long lists go in a submenu so the menu stays a manageable height.
  const earningsItems = !reporters.length ? [] : reporters.length > 10
    ? [{ type: 'separator' }, { label: `${reporterTitle} (${reporters.length})`, submenu: reporterItems }]
    : [{ type: 'separator' }, { label: reporterTitle, enabled: false }, ...reporterItems];

  return trackMenuFocus(Menu.buildFromTemplate([
    ...staleItems,
    ...(tickerItems.length ? tickerItems : [{ label: 'No tickers – open Settings to add some', enabled: false }]),
    ...earningsItems,
    { type: 'separator' },
    { label: 'Settings…', click: () => showPopover() },
    {
      label: 'Show Floating Ticker Bar',
      type: 'checkbox',
      checked: settings.showStrip,
      click: (item) => updateSettings({ showStrip: item.checked }),
    },
    { label: 'Refresh Now', click: () => refresh(true) },
    { type: 'separator' },
    { label: 'Quit', role: 'quit' },
  ]));
}

const checkbox = (label, key) => ({
  label,
  type: 'checkbox',
  checked: settings[key],
  click: (item) => updateSettings({ [key]: item.checked }),
});

const radio = (label, key, value) => ({
  label,
  type: 'radio',
  checked: settings[key] === value,
  click: () => updateSettings({ [key]: value }),
});

const SHORTCUT_SYMBOLS = { Control: '⌃', Alt: '⌥', Shift: '⇧', Command: '⌘' };
// "Control+Alt+Command+T" → "⌃⌥⌘T" on macOS, "Ctrl+Alt+Shift+T" elsewhere.
const shortcutLabel = (accelerator) => (isMac
  ? accelerator.split('+').map((k) => SHORTCUT_SYMBOLS[k] ?? k).join('')
  : accelerator.replace('Control', 'Ctrl'));

// The portable Windows build runs from a temporary folder, so launch the .exe the user opened instead.
const loginItem = process.env.PORTABLE_EXECUTABLE_FILE ? { path: process.env.PORTABLE_EXECUTABLE_FILE } : {};

// Menu behind the gear icon in the popover.
function buildGearMenu() {
  return trackMenuFocus(Menu.buildFromTemplate([
    { label: `Version ${app.getVersion()}`, enabled: false },
    { type: 'separator' },
    {
      label: 'Launch at Login',
      type: 'checkbox',
      // From source this would register the bare Electron binary.
      enabled: app.isPackaged,
      checked: app.getLoginItemSettings(loginItem).openAtLogin,
      click: (item) => app.setLoginItemSettings({ ...loginItem, openAtLogin: item.checked }),
    },
    checkbox('Show Floating Ticker Bar', 'showStrip'),
    { type: 'separator' },
    { label: isMac ? 'Motion && Timing…' : 'Timing…', click: () => popover?.webContents.send('popover:show-options') },
    checkbox('Pause Updates When Market Is Closed', 'pauseWhenClosed'),
    checkbox('Dim Tickers When Market Is Closed', 'dimWhenClosed'),
    ...(isMac ? [checkbox('Dim Menu Bar When App Is Inactive', 'dimWhenInactive')] : []),
    checkbox('Slow Down on Battery', 'batterySaver'),
    checkbox('Warn When Quotes Stop Updating', 'staleWarning'),
    checkbox('Show Earnings Badges (ER)', 'earningsBadges'),
    {
      label: '9/21-Day EMA Crosses',
      submenu: [
        { label: 'Watch Indexes', enabled: false },
        ...Object.entries(store.EMA_INDEXES).map(([symbol, name]) => ({
          label: menuText(`${name} (${symbol})`),
          type: 'checkbox',
          checked: settings.emaIndexes.includes(symbol),
          click: (item) => updateSettings({
            emaIndexes: item.checked ? [...settings.emaIndexes, symbol] : settings.emaIndexes.filter((s) => s !== symbol),
          }),
        })),
        { label: 'Other tickers: turn on in their details (double-click)', enabled: false },
        { type: 'separator' },
        checkbox('Notify on Crosses', 'emaNotify'),
        {
          label: isMac ? 'Menu Bar Badges' : 'Ticker Bar Badges',
          submenu: [
            radio('Off', 'emaBadges', 'off'),
            radio('Only on the Day of a Cross', 'emaBadges', 'crosses'),
            radio('Always (Above ▲ / Below ▼)', 'emaBadges', 'always'),
          ],
        },
      ],
    },
    {
      label: 'US Market Status',
      submenu: [
        radio('Off', 'marketStatus', 'off'),
        radio('Open/Closed Dot', 'marketStatus', 'dot'),
        radio('Dot and Countdown', 'marketStatus', 'countdown'),
      ],
    },
    {
      label: 'Keyboard Shortcut',
      submenu: [
        radio('None', 'shortcut', ''),
        ...store.SHORTCUTS.map((accelerator) => radio(shortcutLabel(accelerator), 'shortcut', accelerator)),
      ],
    },
    { label: 'Refresh Now', click: () => refresh(true) },
    { type: 'separator' },
    { label: 'Export Settings…', click: () => withDialog(exportSettings) },
    { label: 'Import Settings…', click: () => withDialog(importSettings) },
    { type: 'separator' },
    { label: 'Quit', role: 'quit' },
  ]));
}

// Registers the global shortcut that opens and closes the popover. Returns false if another app has it.
function applyShortcut() {
  globalShortcut.unregisterAll();
  return !settings.shortcut || globalShortcut.register(settings.shortcut, togglePopover);
}

// Keeps the popover open (and the app in front) while a system dialog is showing. If `fn` returns
// true (settings were replaced), the popover reloads them.
async function withDialog(fn) {
  const open = !!popover?.isVisible();
  if (open) setPopoverPinned(true);
  if (isMac) app.focus({ steal: true });
  let changed = false;
  try {
    changed = await fn();
  } finally {
    if (open && popover) {
      setPopoverPinned(false);
      if (changed) popover.webContents.send('popover:open', getPopoverState());
      popover.focus();
    }
  }
}

async function exportSettings() {
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: 'Export Settings',
    defaultPath: path.join(app.getPath('documents'), 'tkrbar-settings.json'),
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (canceled || !filePath) return;
  try {
    await fs.promises.writeFile(filePath, store.exportJson(settings));
  } catch (err) {
    dialog.showErrorBox('Couldn\'t export settings', err.message);
  }
}

async function importSettings() {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Import Settings',
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (canceled || !filePaths?.[0]) return;
  let next;
  try {
    const { size } = await fs.promises.stat(filePaths[0]);
    if (size > 1_000_000) throw new Error('The file is too large to be a settings export.');
    next = store.importJson(await fs.promises.readFile(filePaths[0], 'utf8'), settings);
  } catch (err) {
    dialog.showErrorBox('Couldn\'t import settings', err.message);
    return;
  }
  const { response } = await dialog.showMessageBox({
    type: 'question',
    buttons: ['Replace', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: 'Replace your current settings?',
    detail: `The file has ${next.tickers.length} ticker${next.tickers.length === 1 ? '' : 's'}: ${next.tickers.slice(0, 8).join(', ')}${next.tickers.length > 8 ? ', …' : ''}. Your display, color, timing and alert settings will be replaced too.`,
  });
  if (response !== 0) return false;
  updateSettings(next);
  return true;
}

const webPreferences = () => ({
  preload: path.join(__dirname, 'preload.js'),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
});

function lockDown(win) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
}

function isOnScreen({ x, y }) {
  return screen.getAllDisplays().some(({ workArea: a }) =>
    x >= a.x && y >= a.y && x < a.x + a.width && y < a.y + a.height);
}

function defaultStripPosition(width) {
  const a = screen.getPrimaryDisplay().workArea;
  return {
    x: a.x + a.width - width - STRIP_MARGIN,
    y: isMac ? a.y + STRIP_MARGIN : a.y + a.height - STRIP_HEIGHT - STRIP_MARGIN,
  };
}

function createStripWindow() {
  // The bar resizes to its content from the right edge, so restore that edge rather than the left one.
  const saved = settings.stripPosition;
  const savedWidth = saved?.width ?? DEFAULT_STRIP_WIDTH;
  const restore = saved && isOnScreen({ x: saved.x + savedWidth - 1, y: saved.y });
  const width = restore ? savedWidth : DEFAULT_STRIP_WIDTH;
  const { x, y } = restore ? saved : defaultStripPosition(width);

  stripWindow = new BrowserWindow({
    x,
    y,
    width,
    height: STRIP_HEIGHT,
    // Tool windows stay out of Alt+Tab and Task View.
    ...(isMac ? {} : { type: 'toolbar' }),
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#1e1e1e',
    webPreferences: webPreferences(),
  });
  lockDown(stripWindow);
  if (isMac) stripWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  stripWindow.loadFile(path.join(__dirname, 'renderer', 'strip.html'));
  stripWindow.once('ready-to-show', () => stripWindow.showInactive());
  stripWindow.on('moved', () => {
    const bounds = stripWindow.getBounds();
    settings.stripPosition = { x: bounds.x, y: bounds.y, width: bounds.width };
    // macOS fires this continuously during a drag.
    clearTimeout(stripSaveTimer);
    stripSaveTimer = setTimeout(() => store.save(settings), STRIP_SAVE_MS);
  });
  // Windows shows the system menu when right-clicking a drag region; show ours instead.
  stripWindow.on('system-context-menu', (event) => {
    event.preventDefault();
    buildMenu().popup({ window: stripWindow });
  });
  stripWindow.on('closed', () => {
    stripWindow = null;
  });
}

function updateSettings(patch) {
  const prev = settings;
  const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  settings = store.sanitize({ ...settings, ...defined });
  if (prev.shortcut !== settings.shortcut && !applyShortcut()) {
    const taken = settings.shortcut;
    settings.shortcut = prev.shortcut;
    applyShortcut();
    dialog.showMessageBox({
      type: 'warning',
      message: `${shortcutLabel(taken)} is already in use`,
      detail: 'Another app or the system has this shortcut. Pick a different one from the gear menu.',
    });
  }
  store.save(settings);

  if (settings.showStrip && !stripWindow) createStripWindow();
  if (!settings.showStrip && stripWindow) stripWindow.close();
  const timerKeys = ['rotateCount', 'rotateSeconds', 'alternateExtended', 'alternateSeconds', 'earningsMovers', 'earningsSeconds'];
  if (timerKeys.some((key) => prev[key] !== settings[key])) {
    rotationPage = 0;
    alternatePhase = 0;
    earningsIndex = 0;
  }
  render('none');
  syncTimers({ restart: timerKeys.some((key) => prev[key] !== settings[key]) });
  if (
    prev.tickers.join() !== settings.tickers.join()
    || prev.refreshSeconds !== settings.refreshSeconds
    || (prev.pauseWhenClosed && !settings.pauseWhenClosed)
    || (!prev.earningsMovers && settings.earningsMovers)
    || (!prev.earningsBadges && settings.earningsBadges)
    || emaWatched(prev).join() !== emaWatched().join()
    || prev.earningsCount !== settings.earningsCount
  ) {
    refresh(true);
  } else if (prev.batterySaver !== settings.batterySaver && !refreshing) {
    scheduleNextRefresh();
  }
}

function createPopover() {
  // Transparent windows turn black on some Windows PCs (electron/electron#40515), so there the popover
  // is an opaque window that Windows 11 rounds and shadows itself; only macOS draws its own shape.
  const surface = isMac
    ? { transparent: true }
    : { backgroundColor: nativeTheme.shouldUseDarkColors ? '#2c2c2e' : '#ececec' };
  popover = new BrowserWindow({
    ...surface,
    width: POPOVER_WIDTH,
    height: 700,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: webPreferences(),
  });
  lockDown(popover);
  popover.setAlwaysOnTop(true, 'pop-up-menu');
  if (isMac) popover.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  popover.loadFile(path.join(__dirname, 'renderer', 'popover.html'));
  popoverReady = new Promise((resolve) => popover.webContents.once('did-finish-load', resolve));
  popover.on('blur', () => {
    if (!popoverPinned) hidePopover();
  });
  popover.on('closed', () => {
    popover = null;
    popoverReady = null;
  });
}

const POPOVER_KEYS = [
  'tickers', 'lines', 'oneLineFontSize', 'bold', 'colors', 'alertsEnabled', 'tickerOptions',
  'animation', 'earningsAnimation', 'fixedLayout', 'refreshSeconds', 'rotateCount', 'rotateSeconds',
  'alternateExtended', 'alternateSeconds', 'earningsMovers', 'earningsCount', 'earningsSeconds',
];

function getPopoverState() {
  return {
    isMac,
    maxHeight: popoverMaxHeight(),
    emaIndexes: settings.emaIndexes,
    settings: Object.fromEntries(POPOVER_KEYS.map((key) => [key, settings[key]])),
    animations: store.ANIMATIONS,
    seconds: store.SECONDS,
    rotateCounts: store.ROTATE_COUNTS,
    // Slider bounds and units, keyed by setting.
    ranges: {
      ...Object.fromEntries(store.TIMING_KEYS.map((key) => [key, { ...store.SECONDS, unit: ' s' }])),
      earningsCount: { ...store.EARNINGS_COUNT, unit: '' },
    },
    elements: store.ELEMENT_LABELS,
    colorLabels: store.COLOR_LABELS,
    maxLabelLength: store.MAX_LABEL_LENGTH,
    names: Object.fromEntries(Object.entries(quotes).map(([symbol, q]) => [symbol, q.name])),
  };
}

function trayPlacement() {
  const bounds = tray.getBounds();
  const center = { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) };
  return { bounds, center, workArea: screen.getDisplayNearestPoint(center).workArea };
}

// Taller content scrolls, e.g. on a 1080p laptop at 150% scaling.
const popoverMaxHeight = () => trayPlacement().workArea.height - 2 * POPOVER_GAP;

function positionPopover() {
  const { bounds: t, center, workArea: a } = trayPlacement();
  const [width, height] = popover.getSize();
  // Menu bar at the top (macOS) opens below the icon; a bottom taskbar (Windows) opens above it.
  const below = center.y < a.y + a.height / 2;
  const x = Math.round(Math.min(Math.max(center.x - width / 2, a.x + 4), a.x + a.width - width - 4));
  const y = Math.round(below
    ? Math.max(t.y + t.height, a.y) + POPOVER_GAP
    : Math.max(a.y, Math.min(t.y, a.y + a.height) - height - POPOVER_GAP));
  popover.setPosition(x, y);
  popover.webContents.send('popover:placement', { side: below ? 'top' : 'bottom', arrowX: center.x - x });
}

async function showPopover() {
  clearTimeout(popoverIdleTimer);
  if (!popover) createPopover();
  await popoverReady;
  popover.webContents.send('popover:open', getPopoverState());
  positionPopover();
  if (isMac) app.focus({ steal: true });
  popover.show();
  popover.focus();
  renderTrayFocus();
}

function hidePopover() {
  if (!popover) return;
  setPopoverPinned(false);
  if (!popover.isVisible()) return;
  popover.hide();
  renderTrayFocus();
  popoverHiddenAt = Date.now();
  // The popover's renderer uses ~100 MB, so release it when it hasn't been opened for a while.
  clearTimeout(popoverIdleTimer);
  popoverIdleTimer = setTimeout(() => popover?.destroy(), POPOVER_IDLE_MS);
}

// While the system color panel is open, keep the popover visible and let the panel float above it.
function setPopoverPinned(pinned) {
  popoverPinned = pinned;
  popover?.setAlwaysOnTop(true, pinned ? 'floating' : 'pop-up-menu');
}

function togglePopover() {
  if (popover?.isVisible()) hidePopover();
  // Clicking the tray icon blurs (and hides) the popover first; don't immediately reopen it.
  else if (Date.now() - popoverHiddenAt > 300) showPopover();
}

function registerIpc() {
  const fromPopover = (event) => event.sender === popover?.webContents;

  ipcMain.handle('quotes:get', () => stripContent(displayItems()));

  ipcMain.handle('ticker:details', (event, input) => {
    const symbol = normalizeSymbol(input);
    if (!fromPopover(event) || !symbol) return null;
    return tickerDetails(symbol, quotes[symbol], tickerExtra(symbol));
  });

  ipcMain.on('ticker:open', (event, input) => {
    const symbol = normalizeSymbol(input);
    if (fromPopover(event) && symbol) openQuotePage(symbol);
  });

  ipcMain.handle('tickers:lookup', async (event, input) => {
    if (!fromPopover(event)) return { error: 'Not allowed.' };
    const symbol = normalizeSymbol(input);
    if (!symbol) return { error: 'Enter a valid symbol, e.g. AAPL, ^GSPC, EURUSD=X, BTC-USD.' };
    try {
      quotes[symbol] = await fetchQuote(symbol);
      return { symbol, name: quotes[symbol].name };
    } catch {
      return { error: `Couldn't find a quote for "${symbol}".` };
    }
  });

  ipcMain.handle('tickers:search', async (event, query) => {
    if (!fromPopover(event) || typeof query !== 'string') return [];
    const q = query.trim().slice(0, 50);
    if (!q) return [];
    try {
      return await searchSymbols(q);
    } catch {
      return [];
    }
  });

  ipcMain.handle('settings:save', (event, draft) => {
    if (!fromPopover(event) || !draft || typeof draft !== 'object') return;
    updateSettings(Object.fromEntries(POPOVER_KEYS.map((key) => [key, draft[key]])));
  });

  ipcMain.on('animation:preview', (event, styles) => {
    if (!fromPopover(event) || !isMac || !styles) return;
    const { tickers, earnings: earningsStyle } = styles;
    if (store.ANIMATIONS.includes(tickers) && store.ANIMATIONS.includes(earningsStyle)) {
      previewAnimation({ tickers, earnings: earningsStyle });
    }
  });

  ipcMain.on('popover:hide', (event) => {
    if (fromPopover(event)) hidePopover();
  });

  ipcMain.on('popover:pin', (event, pinned) => {
    if (fromPopover(event)) setPopoverPinned(pinned === true);
  });

  ipcMain.on('popover:resize', (event, height) => {
    if (!fromPopover(event)) return;
    const h = Math.min(Math.max(Math.ceil(Number(height)) || 0, POPOVER_MIN_HEIGHT), popoverMaxHeight());
    popover.setSize(POPOVER_WIDTH, h);
    if (popover.isVisible()) positionPopover();
    if (isMac) popover.invalidateShadow();
  });

  ipcMain.on('popover:gear', (event, x, y) => {
    if (!fromPopover(event)) return;
    buildGearMenu().popup({ window: popover, x: Math.round(Number(x)) || 0, y: Math.round(Number(y)) || 0 });
  });

  // Frames arrive as raw premultiplied BGRA bitmaps at 2x scale.
  ipcMain.on('tray:image', (event, frame) => {
    if (event.sender !== trayRenderer?.webContents) return;
    const { width, height, data } = frame ?? {};
    if (!(data instanceof Uint8Array) || height !== MENU_BAR_IMAGE_HEIGHT || !Number.isInteger(width)) return;
    if (width <= 0 || width > 8000 || data.byteLength !== width * height * 4) return;
    const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    tray.setImage(nativeImage.createFromBitmap(buffer, { width, height, scaleFactor: 2 }));
  });

  ipcMain.on('strip:resize', (event, width) => {
    if (!stripWindow || event.sender !== stripWindow.webContents) return;
    const w = Math.min(Math.max(Math.ceil(Number(width)) || 0, 60), 4000);
    const b = stripWindow.getBounds();
    if (b.width === w) return;
    // Keep the right edge fixed so the bar grows leftward from its corner.
    stripWindow.setBounds({ x: b.x + b.width - w, y: b.y, width: w, height: STRIP_HEIGHT });
  });

  ipcMain.on('strip:menu', (event) => {
    if (stripWindow && event.sender === stripWindow.webContents) buildMenu().popup({ window: stripWindow });
  });
}
