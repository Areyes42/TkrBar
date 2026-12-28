// Launches the real app with offline sample data, walks through its windows, saves a screenshot of
// each, and fails on any error. Usage: npm run smoke -- [--as=win32] [--theme=light] [--out=folder]
//
// --as=win32 follows the Windows code paths on another system: useful for checking layout, but the
// window manager, tray and notifications are still the host's.
const { app, BrowserWindow, ipcMain, nativeImage, nativeTheme, net, screen } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const option = (name, fallback) =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const platform = option('as', process.platform);
const outDir = path.resolve(option('out', path.join(__dirname, '..', 'dist', 'smoke')));
const TIMEOUT_MS = 60_000;

const SAMPLES = {
  AAPL: ['Apple Inc.', 231.4, 228.1, 'EQUITY'],
  NVDA: ['NVIDIA Corporation', 186.25, 189.02, 'EQUITY'],
  '^GSPC': ['S&P 500', 6842.15, 6801.4, 'INDEX'],
  'BTC-USD': ['Bitcoin USD', 94210.5, 92875.25, 'CRYPTOCURRENCY'],
};
const SETTINGS = {
  tickers: Object.keys(SAMPLES),
  lines: [['name', 'price'], ['percent', 'chart'], []],
  tickerOptions: { '^GSPC': { label: 'S&P', ema: true } },
  marketStatus: 'dot',
};

const errors = [];
const fail = (source) => (err) => errors.push(`${source}: ${err?.stack ?? err}`);
process.on('uncaughtException', fail('uncaught exception'));
process.on('unhandledRejection', fail('unhandled rejection'));
const logError = console.error;
console.error = (...args) => {
  errors.push(args.map(String).join(' '));
  logError(...args);
};

// Yahoo-shaped data for one symbol: five-minute bars for `range=1d`, daily bars otherwise.
function sampleResult(symbol, daily) {
  const [shortName, price, previousClose, instrumentType] = SAMPLES[symbol];
  const now = Math.floor(Date.now() / 1000);
  const start = now - 4 * 3600;
  const [count, step] = daily ? [120, 86400] : [48, 300];
  const drift = price - previousClose;
  const close = Array.from({ length: count }, (_, i) => {
    const t = i / (count - 1);
    const wobble = Math.sin(i * 0.9 + price) + Math.sin(i * 0.37);
    return previousClose + drift * t + wobble * Math.abs(drift) * 0.22 * (1 - t);
  });
  return {
    meta: {
      shortName, instrumentType, currency: 'USD', priceHint: 2, regularMarketPrice: price, previousClose,
      regularMarketTime: now, hasPrePostMarketData: false, exchangeTimezoneName: 'America/New_York',
      currentTradingPeriod: { regular: { start, end: start + 6.5 * 3600 } },
    },
    timestamp: close.map((_, i) => now - (count - 1 - i) * step),
    indicators: { quote: [{ close }] },
  };
}

function respond(url) {
  const daily = url.searchParams.get('range') !== '1d';
  if (url.pathname.endsWith('/spark')) {
    const symbols = url.searchParams.get('symbols').split(',');
    return { spark: { result: symbols.map((symbol) => ({ symbol, response: [sampleResult(symbol, daily)] })) } };
  }
  if (url.pathname.includes('/chart/')) {
    return { chart: { result: [sampleResult(decodeURIComponent(url.pathname.split('/').pop()), daily)] } };
  }
  return {};
}

async function until(description, check) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const findWindow = (page) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(page));
const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

async function capture(win, name) {
  await settle();
  const image = await win.webContents.capturePage();
  assert.ok(!image.isEmpty(), `${name} rendered nothing`);
  fs.writeFileSync(path.join(outDir, `${name}.png`), image.toPNG());
}

function assertOnScreen(win, name) {
  const b = win.getBounds();
  const { workArea: a } = screen.getDisplayMatching(b);
  const inside = b.x >= a.x && b.y >= a.y && b.x + b.width <= a.x + a.width && b.y + b.height <= a.y + a.height;
  assert.ok(inside, `${name} ${JSON.stringify(b)} is outside the work area ${JSON.stringify(a)}`);
}

async function walkThrough() {
  if (platform === 'darwin') {
    const frame = await until('the menu bar image', () => lastFrame);
    const image = nativeImage.createFromBitmap(Buffer.from(frame.data), { width: frame.width, height: frame.height });
    fs.writeFileSync(path.join(outDir, 'menu-bar.png'), image.toPNG());
  } else {
    const strip = await until('the floating bar', () => findWindow('strip.html'));
    const text = () => strip.webContents.executeJavaScript('document.body.innerText');
    await until('quotes in the floating bar', async () => (await text()).includes('231.40'));
    await capture(strip, 'ticker-bar');
    assertOnScreen(strip, 'Floating bar');
  }

  app.emit('second-instance');
  const popover = await until('the popover', () => {
    const win = findWindow('popover.html');
    return win?.isVisible() && win;
  });
  const run = (code) => popover.webContents.executeJavaScript(code);
  const views = [
    ['popover', 'null'],
    ['ticker-details', 'document.querySelectorAll("#tickers .token")[2].dispatchEvent(new MouseEvent("dblclick")); null'],
    ['timing', 'document.querySelector("#sheet-back").click(); document.querySelector("#open-options").click()'],
  ];
  for (const [name, action] of views) {
    await run(action);
    await capture(popover, name);
    assertOnScreen(popover, name);
    const { scroll, client } = await run('({ scroll: document.body.scrollHeight, client: innerHeight })');
    assert.ok(scroll <= client, `${name} is cut off: ${scroll}px of content in a ${client}px window`);
  }
}

let lastFrame = null;
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ticker-smoke-'));
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify(SETTINGS));
app.setPath('userData', userData);
app.setAppUserModelId ??= () => {};
Object.defineProperty(process, 'platform', { value: platform });
nativeTheme.themeSource = option('theme', 'dark');
net.fetch = async (url) => ({ ok: true, json: async () => respond(new URL(url)) });
ipcMain.on('tray:image', (_event, frame) => { lastFrame = frame; });
app.on('web-contents-created', (_event, contents) => {
  contents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(`renderer: ${message}`); });
  contents.on('render-process-gone', (_e, { reason }) => errors.push(`renderer gone: ${reason}`));
});

require('../src/main');

setTimeout(() => {
  logError('Smoke test timed out.');
  app.exit(1);
}, TIMEOUT_MS);

app.whenReady().then(walkThrough).catch(fail('walkthrough')).finally(() => {
  if (errors.length) logError(`Smoke test failed:\n${errors.join('\n')}`);
  else console.log(`Smoke test passed (${platform}). Screenshots: ${outDir}`);
  try {
    fs.rmSync(userData, { recursive: true, force: true });
  } catch {
    // Windows can still have files open; the temp folder gets cleaned up eventually.
  }
  app.exit(errors.length ? 1 : 0);
});
