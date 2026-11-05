const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, shell, screen, powerMonitor, nativeImage } = require('electron');
const path = require('node:path');
const store = require('./settings');
const { normalizeSymbol, fetchQuote, fetchQuotes, searchSymbols, marketState } = require('./quotes');
const { tickerLines, tickerDetails, formatMenuLine, money, signed } = require('./format');
const { easternClock, usSession, usExtendedSession, fetchEarnings } = require('./earnings');
const { createTrayIcon } = require('./icon');

const isMac = process.platform === 'darwin';
const STRIP_HEIGHT = 26;
const STRIP_MARGIN = 8;
const POPOVER_WIDTH = 480;
const MENU_BAR_IMAGE_HEIGHT = 44;
const POPOVER_IDLE_MS = 60_000;
const PAUSED_POLL_MS = 5 * 60_000;
// Hourly, so the "most watched" ranking picks up the day's trending list and volume.
const EARNINGS_TTL_MS = 3600_000;
const EARNINGS_RETRY_MS = 10 * 60_000;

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
let refreshTimer = null;
let refreshing = false;
let refreshQueued = false;
let failedRefreshes = 0;
let rotateTimer = null;
let rotationPage = 0;
// Odd phases show pre/after-hours values when alternation is on.
let alternateTimer = null;
let alternatePhase = 0;
let earningsTimer = null;
let earningsIndex = 0;
let earnings = { date: null, fetchedAt: 0, pre: [], post: [] };
let earningsRetryAt = 0;
let previewing = false;
const previewTimers = [];
const quotes = {};
// Keeps notifications referenced so their click handlers aren't garbage collected.
const activeNotifications = new Set();

// The menu bar image and popover are tiny 2D drawings; skipping the GPU process saves memory and wakeups.
app.disableHardwareAcceleration();

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showPopover());
  app.whenReady().then(init);
}

// Keep running in the menu bar / tray when windows are closed.
app.on('window-all-closed', () => {});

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
  render('none');
  refresh(true);
  scheduleTimers();
  watchSession();
  powerMonitor.on('resume', () => refresh(true));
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
  if (refreshing) {
    refreshQueued ||= force === true;
    return;
  }
  refreshing = true;
  try {
    await fetchAndRender(force === true);
  } finally {
    refreshing = false;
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

  const fresh = symbols.length ? await fetchQuotes(symbols) : {};
  const results = Object.values(fresh);
  failedRefreshes = results.length && results.every((q) => !q) ? failedRefreshes + 1 : 0;
  for (const [symbol, quote] of Object.entries(fresh)) {
    if (quote) quotes[symbol] = quote;
  }
  checkAlerts();
  render('update');
  // Back off when offline or rate-limited: 2x, 4x, ... capped at 5 minutes.
  const base = settings.refreshSeconds * 1000;
  const delay = Math.min(base * 2 ** failedRefreshes, Math.max(base, 300_000));
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, delay);
}

// Loads today's earnings calendar (at most every few hours) when the earnings slot is enabled.
async function refreshEarnings() {
  if (!settings.earningsMovers || Date.now() < earningsRetryAt) return;
  const { date } = easternClock();
  if (earnings.date === date && Date.now() - earnings.fetchedAt < EARNINGS_TTL_MS) return;
  earningsRetryAt = Date.now() + EARNINGS_RETRY_MS;
  try {
    earnings = { date, fetchedAt: Date.now(), ...(await fetchEarnings(date)) };
    earningsRetryAt = 0;
    if (earningsSymbols().length) refresh();
  } catch {
    // Try again after EARNINGS_RETRY_MS.
  }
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

const stripItems = (items) => items.map(({ symbol, name, lines, dim }) => ({ symbol, name, lines, dim }));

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
    return {
      key: symbol,
      symbol,
      name: q?.name ?? '',
      lines: tickerLines(symbol, q, settings, { extended }),
      // The other half of the close / after-hours alternation.
      other: settings.alternateExtended ? tickerLines(symbol, q, settings, { extended: !extended }) : null,
      dim: settings.dimWhenClosed && !!q && marketState(q) === 'closed',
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
  return earningsItem ? [...slotted, earningsItem] : slotted;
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

function every(seconds, tick) {
  return setInterval(() => {
    tick();
    render('cycle');
  }, seconds * 1000);
}

function scheduleTimers() {
  [rotateTimer, alternateTimer, earningsTimer].forEach(clearInterval);
  rotateTimer = settings.rotateCount ? every(settings.rotateSeconds, () => { rotationPage++; }) : null;
  alternateTimer = settings.alternateExtended ? every(settings.alternateSeconds, () => { alternatePhase++; }) : null;
  earningsTimer = settings.earningsMovers ? every(settings.earningsSeconds, () => { earningsIndex++; }) : null;
}

// transition: 'update' (new prices), 'cycle' (rotation / alternation) or 'none' (settings changed).
function render(transition = 'update') {
  const shown = displayItems();
  if (isMac && !previewing) renderTrayImage(shown, transition);
  const tooltip = settings.tickers.map((s) => formatMenuLine(s, quotes[s])).join('\n') || 'Open Stock Ticker';
  tray.setToolTip(tooltip.slice(0, 127));

  if (stripWindow && !stripWindow.isDestroyed()) stripWindow.webContents.send('quotes', stripItems(shown));
  if (popover?.isVisible()) popover.webContents.send('quotes', quoteItems());
}

// styles: { tickers, earnings } animation styles; the earnings slot can animate differently.
function renderTrayImage(items, transition, styles = { tickers: settings.animation, earnings: settings.earningsAnimation }) {
  if (!items.length || !trayRendererReady) {
    tray.setImage(trayIcon);
    return;
  }
  trayRenderer.webContents.send('tray:render', {
    columns: items.map(({ key, lines, dim, alternatives }) => ({
      key,
      lines,
      dim,
      alternatives,
      animation: key === 'earnings' ? styles.earnings : styles.tickers,
    })),
    oneLineFontSize: settings.oneLineFontSize,
    bold: settings.bold,
    fixedLayout: settings.fixedLayout,
    transition,
  });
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

// Right-click menu on the tray icon (and the floating bar).
function buildMenu() {
  const tickerItems = settings.tickers.map((symbol) => ({
    label: formatMenuLine(symbol, quotes[symbol]),
    click: () => openQuotePage(symbol),
  }));
  const reporters = earningsSymbols();
  const reporterTitle = usExtendedSession() === 'post' ? 'Reporting After the Close Today' : 'Reporting Before the Open Today';
  const reporterItems = reporters.map((symbol) => ({ label: formatMenuLine(symbol, quotes[symbol]), click: () => openQuotePage(symbol) }));
  // Long lists go in a submenu so the menu stays a manageable height.
  const earningsItems = !reporters.length ? [] : reporters.length > 10
    ? [{ type: 'separator' }, { label: `${reporterTitle} (${reporters.length})`, submenu: reporterItems }]
    : [{ type: 'separator' }, { label: reporterTitle, enabled: false }, ...reporterItems];

  return Menu.buildFromTemplate([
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
  ]);
}

const checkbox = (label, key) => ({
  label,
  type: 'checkbox',
  checked: settings[key],
  click: (item) => updateSettings({ [key]: item.checked }),
});

// Menu behind the gear icon in the popover.
function buildGearMenu() {
  return Menu.buildFromTemplate([
    { label: `Version ${app.getVersion()}`, enabled: false },
    { type: 'separator' },
    {
      label: 'Launch at Login',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
    },
    checkbox('Show Floating Ticker Bar', 'showStrip'),
    { type: 'separator' },
    { label: 'Motion & Timing…', click: () => popover?.webContents.send('popover:show-options') },
    checkbox('Pause Updates When Market Is Closed', 'pauseWhenClosed'),
    checkbox('Dim Tickers When Market Is Closed', 'dimWhenClosed'),
    { label: 'Refresh Now', click: () => refresh(true) },
    { type: 'separator' },
    { label: 'Quit', role: 'quit' },
  ]);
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
  const width = 300;
  const saved = settings.stripPosition;
  const pos = saved && isOnScreen(saved) ? saved : defaultStripPosition(width);

  stripWindow = new BrowserWindow({
    ...pos,
    width,
    height: STRIP_HEIGHT,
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
    const [x, y] = stripWindow.getPosition();
    settings.stripPosition = { x, y };
    store.save(settings);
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
  store.save(settings);

  if (settings.showStrip && !stripWindow) createStripWindow();
  if (!settings.showStrip && stripWindow) stripWindow.close();
  const timerKeys = ['rotateCount', 'rotateSeconds', 'alternateExtended', 'alternateSeconds', 'earningsMovers', 'earningsSeconds'];
  if (timerKeys.some((key) => prev[key] !== settings[key])) {
    rotationPage = 0;
    alternatePhase = 0;
    earningsIndex = 0;
    scheduleTimers();
  }
  render('none');
  if (
    prev.tickers.join() !== settings.tickers.join()
    || prev.refreshSeconds !== settings.refreshSeconds
    || (prev.pauseWhenClosed && !settings.pauseWhenClosed)
    || (!prev.earningsMovers && settings.earningsMovers)
    || prev.earningsCount !== settings.earningsCount
  ) {
    refresh(true);
  }
}

function createPopover() {
  popover = new BrowserWindow({
    width: POPOVER_WIDTH,
    height: 700,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: isMac,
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

function positionPopover() {
  const t = tray.getBounds();
  const [width, height] = popover.getSize();
  const center = { x: Math.round(t.x + t.width / 2), y: Math.round(t.y + t.height / 2) };
  const { workArea: a } = screen.getDisplayNearestPoint(center);
  // Menu bar at the top (macOS) opens below the icon; a bottom taskbar (Windows) opens above it.
  const below = center.y < a.y + a.height / 2;
  const x = Math.round(Math.min(Math.max(center.x - width / 2, a.x + 4), a.x + a.width - width - 4));
  const y = Math.round(below ? Math.max(t.y + t.height, a.y) + 2 : Math.min(t.y, a.y + a.height) - height - 2);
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
}

function hidePopover() {
  if (!popover) return;
  setPopoverPinned(false);
  if (!popover.isVisible()) return;
  popover.hide();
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

  ipcMain.handle('quotes:get', () => stripItems(displayItems()));

  ipcMain.handle('ticker:details', (event, input) => {
    const symbol = normalizeSymbol(input);
    if (!fromPopover(event) || !symbol) return null;
    return tickerDetails(symbol, quotes[symbol]);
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
    const h = Math.min(Math.max(Math.ceil(Number(height)) || 0, 200), 1200);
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
    // Keep the right edge fixed so the bar grows leftward from its corner.
    stripWindow.setBounds({ x: b.x + b.width - w, y: b.y, width: w, height: STRIP_HEIGHT });
  });

  ipcMain.on('strip:menu', (event) => {
    if (stripWindow && event.sender === stripWindow.webContents) buildMenu().popup({ window: stripWindow });
  });
}
