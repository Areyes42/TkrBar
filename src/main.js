const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, shell, screen, powerMonitor, nativeImage } = require('electron');
const path = require('node:path');
const store = require('./settings');
const { normalizeSymbol, fetchQuote, fetchQuotes, searchSymbols, marketState } = require('./quotes');
const { tickerLines, tickerDetails, formatMenuLine, money, signed } = require('./format');
const { createTrayIcon } = require('./icon');

const isMac = process.platform === 'darwin';
const STRIP_HEIGHT = 26;
const STRIP_MARGIN = 8;
const POPOVER_WIDTH = 480;
const PNG_PREFIX = 'data:image/png;base64,';
const PAUSED_POLL_MS = 5 * 60_000;

let settings;
let tray = null;
let trayIcon = null;
let trayRenderer = null;
let trayRendererReady = false;
let popover = null;
let popoverHiddenAt = 0;
let popoverPinned = false;
let stripWindow = null;
let refreshTimer = null;
let failedRefreshes = 0;
let rotateTimer = null;
let rotationPage = 0;
const quotes = {};
// Keeps notifications referenced so their click handlers aren't garbage collected.
const activeNotifications = new Set();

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
  createPopover();
  if (isMac) createTrayRenderer();
  if (settings.showStrip) createStripWindow();
  render();
  refresh(true);
  scheduleRotation();
  powerMonitor.on('resume', () => refresh(true));
}

// Pass force=true to fetch every ticker, even ones paused because their market is closed.
async function refresh(force = false) {
  const now = Date.now();
  const symbols = settings.pauseWhenClosed && force !== true
    ? settings.tickers.filter((s) => {
      const q = quotes[s];
      // Closed markets are still re-checked every few minutes so we notice when they open.
      return !q || marketState(q) !== 'closed' || now - q.fetchedAt >= PAUSED_POLL_MS;
    })
    : settings.tickers;

  const fresh = symbols.length ? await fetchQuotes(symbols) : {};
  const results = Object.values(fresh);
  failedRefreshes = results.length && results.every((q) => !q) ? failedRefreshes + 1 : 0;
  for (const [symbol, quote] of Object.entries(fresh)) {
    if (quote) quotes[symbol] = quote;
  }
  checkAlerts();
  render();
  // Back off when offline or rate-limited: 2x, 4x, ... capped at 5 minutes.
  const base = settings.refreshSeconds * 1000;
  const delay = Math.min(base * 2 ** failedRefreshes, Math.max(base, 300_000));
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, delay);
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
  return settings.tickers.map((symbol) => {
    const q = quotes[symbol];
    return {
      symbol,
      name: q?.name ?? '',
      lines: tickerLines(symbol, q, settings),
      dim: settings.dimWhenClosed && !!q && marketState(q) === 'closed',
    };
  });
}

// With rotation on, show one page of `rotateCount` tickers at a time.
function visibleItems(items) {
  const n = settings.rotateCount;
  if (!n || items.length <= n) return items;
  const page = rotationPage % Math.ceil(items.length / n);
  return items.slice(page * n, page * n + n);
}

function scheduleRotation() {
  clearInterval(rotateTimer);
  rotateTimer = null;
  if (!settings.rotateCount) return;
  rotateTimer = setInterval(() => {
    rotationPage++;
    render();
  }, settings.rotateSeconds * 1000);
}

function render() {
  const items = quoteItems();
  const shown = visibleItems(items);
  if (isMac) renderTrayImage(shown);
  const tooltip = settings.tickers.map((s) => formatMenuLine(s, quotes[s])).join('\n') || 'Open Stock Ticker';
  tray.setToolTip(tooltip.slice(0, 127));

  if (stripWindow && !stripWindow.isDestroyed()) stripWindow.webContents.send('quotes', shown);
  if (popover && !popover.isDestroyed()) popover.webContents.send('quotes', items);
}

function renderTrayImage(items) {
  if (!items.length || !trayRendererReady) {
    tray.setImage(trayIcon);
    return;
  }
  trayRenderer.webContents.send('tray:render', {
    columns: items.map(({ lines, dim }) => ({ lines, dim })),
    oneLineFontSize: settings.oneLineFontSize,
    bold: settings.bold,
  });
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

const intervalLabel = (sec) => (sec < 60 ? `${sec} seconds` : `${sec / 60} minute${sec === 60 ? '' : 's'}`);

// Right-click menu on the tray icon (and the floating bar).
function buildMenu() {
  const tickerItems = settings.tickers.map((symbol) => ({
    label: formatMenuLine(symbol, quotes[symbol]),
    click: () => openQuotePage(symbol),
  }));

  return Menu.buildFromTemplate([
    ...(tickerItems.length ? tickerItems : [{ label: 'No tickers – open Settings to add some', enabled: false }]),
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
    {
      label: 'Refresh Interval',
      submenu: store.REFRESH_OPTIONS.map((sec) => ({
        label: intervalLabel(sec),
        type: 'radio',
        checked: sec === settings.refreshSeconds,
        click: () => updateSettings({ refreshSeconds: sec }),
      })),
    },
    checkbox('Pause Updates When Market Is Closed', 'pauseWhenClosed'),
    checkbox('Dim Tickers When Market Is Closed', 'dimWhenClosed'),
    {
      label: 'Rotate Tickers',
      submenu: [
        ...store.ROTATE_COUNTS.map((n) => ({
          label: n ? `Show ${n} at a Time` : 'Off (Show All)',
          type: 'radio',
          checked: n === settings.rotateCount,
          click: () => updateSettings({ rotateCount: n }),
        })),
        { type: 'separator' },
        ...store.ROTATE_SECONDS.map((sec) => ({
          label: `Every ${sec} Seconds`,
          type: 'radio',
          checked: sec === settings.rotateSeconds,
          enabled: settings.rotateCount > 0,
          click: () => updateSettings({ rotateSeconds: sec }),
        })),
      ],
    },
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
  if (prev.rotateCount !== settings.rotateCount || prev.rotateSeconds !== settings.rotateSeconds) {
    rotationPage = 0;
    scheduleRotation();
  }
  render();
  if (
    prev.tickers.join() !== settings.tickers.join()
    || prev.refreshSeconds !== settings.refreshSeconds
    || (prev.pauseWhenClosed && !settings.pauseWhenClosed)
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
  popover.on('blur', () => {
    if (!popoverPinned) hidePopover();
  });
}

function getPopoverState() {
  const { tickers, lines, oneLineFontSize, bold, colors, alertsEnabled, tickerOptions } = settings;
  return {
    settings: { tickers, lines, oneLineFontSize, bold, colors, alertsEnabled, tickerOptions },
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

function showPopover() {
  popover.webContents.send('popover:open', getPopoverState());
  positionPopover();
  if (isMac) app.focus({ steal: true });
  popover.show();
  popover.focus();
}

function hidePopover() {
  setPopoverPinned(false);
  if (!popover.isVisible()) return;
  popover.hide();
  popoverHiddenAt = Date.now();
}

// While the system color panel is open, keep the popover visible and let the panel float above it.
function setPopoverPinned(pinned) {
  popoverPinned = pinned;
  popover.setAlwaysOnTop(true, pinned ? 'floating' : 'pop-up-menu');
}

function togglePopover() {
  if (popover.isVisible()) hidePopover();
  // Clicking the tray icon blurs (and hides) the popover first; don't immediately reopen it.
  else if (Date.now() - popoverHiddenAt > 300) showPopover();
}

function registerIpc() {
  const fromPopover = (event) => event.sender === popover?.webContents;

  ipcMain.handle('quotes:get', () => visibleItems(quoteItems()));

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
    const { tickers, lines, oneLineFontSize, bold, colors, alertsEnabled, tickerOptions } = draft;
    updateSettings({ tickers, lines, oneLineFontSize, bold, colors, alertsEnabled, tickerOptions });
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

  ipcMain.on('tray:image', (event, dataUrl) => {
    if (event.sender !== trayRenderer?.webContents) return;
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith(PNG_PREFIX)) return;
    const image = nativeImage.createFromBuffer(Buffer.from(dataUrl.slice(PNG_PREFIX.length), 'base64'), { scaleFactor: 2 });
    if (!image.isEmpty()) tray.setImage(image);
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
