# Open Stock Ticker

A free, open source (MIT) ticker for stocks, indexes, currencies and crypto that lives in the
**macOS menu bar** and the **Windows system tray**.

- Track tickers from NYSE, NASDAQ, AMEX, Euronext, TSX, indexes, forex and crypto
- Search tickers by company name or symbol with live suggestions
- Build your own layout: drag Ticker Name, Price, Price Change, Percentage Change, Pre/After-Hours and a mini Chart onto up to 3 stacked lines
- Double-click a ticker for an intraday chart, a custom short label (e.g. "S&P" for `^GSPC`), price alerts, and when to show it (always, hide in pre/after hours, or only in pre/after hours)
- Optional: pause updates and dim tickers while their market is closed, and rotate through tickers a few at a time
- Optional on macOS: dim the menu-bar ticker while another app/window is selected; full colors return while using the ticker's windows or menus (not on hover)
- Optional animations, chosen separately for your tickers and the earnings slot: soft slide, fade, blur, roll digits (odometer), slide, flip, flash or glow, with a live preview
- Steady layout (on by default): fixed-width digits, names on the left and values in reserved right-aligned slots, so updates don't shift the menu bar
- Optional: alternate each ticker between its closing price and its pre-market / after-hours price (PRE / AH badge)
- Optional: during US pre-market and after hours, cycle through the day's 1–50 most-watched earnings reporters (ER badge; calendar from Nasdaq, ranked by Yahoo trending tickers and unusual volume)
- US session timing follows the NYSE calendar, including holidays and 1 pm early closes
- ER badge on your own tickers that report earnings today or on the next trading day (date and session in the right-click menu and ticker details)
- Optional US market status at the start of the bar: an open/closed dot, or the dot plus a countdown to the next open or close
- 9/21-day EMA crosses: watch the S&P 500, Nasdaq Composite, Nasdaq 100, Dow and Russell 2000 (and any of your own tickers). Watched tickers get ▲9 / ▼21 badges for being above or below each daily EMA (filled solid on the day they cross), the EMAs are drawn on their chart, and you get a notification when the price crosses during the session and again if it closes there
- Stale-data warning: if a ticker's quotes stop updating (offline, blocked, rate-limited), it dims and gets a "!" badge, and the tooltip and menu say when it last updated
- Custom colors (presets, hex, or the system color picker) for up/down price, price change, percentage change and symbol; optional bold font
- Quotes refresh every 1–60 s (default 60 s), batched into one request per 20 tickers
- Battery friendly: between full chart downloads (every 5 minutes) refreshes fetch only the latest quote, updates stop while the screen is locked, and on battery the app refreshes at most every 15 s (optional)
- Optional global keyboard shortcut to open the popover
- Export and import settings as a JSON file
- Right-click the icon and pick a ticker to open it on Yahoo Finance
- Launch at login
- No account, no API key, no tracking

## How it looks on each platform

| | macOS | Windows |
|---|---|---|
| Always-visible quotes | Colored, stacked text right in the menu bar | Floating, always-on-top ticker bar (drag it anywhere, e.g. just above the taskbar) |
| Click the icon | Settings popover drops down from the menu bar | Settings popover opens above the tray |
| Right-click the icon | Menu with full quote details | Same |

The Windows tray can only show a tiny icon, not text, so the floating bar fills that role.
It's also available on macOS from the gear menu (**Show Floating Ticker Bar**). Animations currently
run in the macOS menu bar only.

## Where the settings are

| Setting | Where |
|---|---|
| Tickers, display lines, font, colors | Click the menu bar icon |
| Chart, label, alerts, when to show a ticker | Double-click a ticker in the popover |
| Animations, steady layout, refresh / rotation / alternation / earnings timing and count | **Motion & Timing…** at the bottom of the popover (also in the gear menu) |
| Launch at login, floating bar, pause / dim when closed, battery saver, stale warning, ER badges, US market status, keyboard shortcut, export / import | Gear menu in the popover |
| EMA crosses: indexes to watch, notifications, badge style | Gear menu → **9/21-Day EMA Crosses** (watch your own tickers from their details) |
| Focus-based menu-bar dimming (macOS, off by default) | Gear menu → **Dim Menu Bar When App Is Inactive** |

## Symbol examples

| Type | Symbol |
|---|---|
| US stock | `AAPL`, `MSFT` |
| Toronto (TSX) | `RY.TO` |
| Euronext Paris | `MC.PA` |
| Index | `^GSPC` (S&P 500), `^DJI`, `^IXIC` |
| Forex | `EURUSD=X` |
| Crypto | `BTC-USD` |

## Development

Requires Node.js 20+.

```sh
git clone https://github.com/example/open-stock-ticker.git
cd OST
npm install
npm start
```

Run the unit tests (no extra dependencies, uses Node's built-in test runner):

```sh
npm test
```

## Building installers

```sh
npm run dist:mac   # .dmg and .zip  (run on macOS)
npm run dist:win   # .exe installer and portable .exe  (run on Windows)
```

Output goes to `dist/`. Builds are unsigned; macOS will ask you to right-click → Open the
first time, and Windows SmartScreen may warn until the app is code-signed.

### macOS app running but missing from the menu bar

On macOS 26 Tahoe and later, first check **System Settings → Menu Bar → Allow in the Menu Bar**
and enable **Open Stock Ticker**. If this permission is off, the icon cannot appear, even with
a menu-bar manager such as Thaw quit. Rebuilding or reinstalling the app does not enable it.

If the permission is enabled, check your menu-bar manager's layout and available menu-bar
space, especially on notched displays.

## Data sources

- **Quotes, intraday charts, ticker search and trending tickers:** Yahoo Finance's public web endpoints.
- **Earnings calendar:** Nasdaq's public earnings calendar (also used for the ER badges on your tickers).

Both are unofficial, may be delayed for some exchanges, and may change without notice. The fetching code
is in `src/quotes.js` and `src/earnings.js`, so you can swap in another provider there. Requests go through
Electron's network stack, so system proxy settings (including corporate PAC files) are respected.

## License

MIT
