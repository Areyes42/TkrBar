<div align="center">

<img src="build/icon.png" width="112" alt="">

# TkrBar

**Live stocks, indexes, currencies and crypto, always in view.**<br>
In the menu bar on macOS, and in a slim floating bar on Windows.

[![CI](../../actions/workflows/ci.yml/badge.svg)](../../actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platforms: macOS and Windows](https://img.shields.io/badge/platforms-macOS%20%7C%20Windows-lightgrey.svg)

<img src="docs/images/menu-bar.png" width="444" alt="Four tickers stacked on two lines in the macOS menu bar">

<img src="docs/images/ticker-bar.png" width="700" alt="The same four tickers in the floating bar used on Windows">

</div>

No account, no API key, no tracking. Quotes come straight from public web endpoints to your computer.

<p align="center">
  <img src="docs/images/settings.png" width="380" alt="Settings: tickers, display lines and colors">
  &nbsp;
  <img src="docs/images/ticker-details.png" width="380" alt="Ticker details: intraday chart, label, EMA crosses and alerts">
</p>
<p align="center"><sub>Screenshots use sample data.</sub></p>

## Features

**Your tickers, your layout**
- Stocks from NYSE, NASDAQ, AMEX, Euronext, TSX and more, plus indexes, forex and crypto, found by name or symbol
- Drag name, price, change, percentage, pre/after-hours and a mini chart onto up to three lines
- Custom labels, colors, font size and weight, and optional rotation through a few tickers at a time

**Market-aware**
- Pre-market and after-hours prices, with US sessions that follow NYSE holidays and early closes
- Optional open/closed dot with a countdown to the next open or close
- Earnings badges on your tickers, and an optional slot that cycles through the day's most-watched reporters

**Alerts**
- Notifications when a price crosses a level or moves by a percentage in a day
- 9- and 21-day EMA crosses for major indexes and any of your tickers, shown as badges and on the chart

**Light on resources**
- Batched requests that fetch only the latest quote between full chart updates
- Pauses while the screen is locked, slows down on battery, and backs off when offline or rate-limited
- Flags tickers whose quotes have stopped updating, so old prices never pass for live ones

## Install

Download a build from the [Releases](../../releases) page, or [build it yourself](#building-installers).

### Windows 10 and 11

1. Run **TkrBar Setup**. Builds aren't code-signed, so SmartScreen may appear: choose **More info → Run anyway**.
2. The floating ticker bar appears above the taskbar. Drag it wherever you like.
3. Windows 11 hides new tray icons. To keep this one visible, open **Settings → Personalization → Taskbar → Other system tray icons** and turn it on.

The **Portable** `.exe` runs without installing, but Windows only delivers notifications to installed apps,
so use the installer if you want alerts.

### macOS

1. Open the `.dmg` and drag the app to **Applications**.
2. Builds aren't notarized. If macOS blocks the first launch, allow it under **System Settings → Privacy & Security → Open Anyway**.

## Using it

| Action | Result |
|---|---|
| Click the icon | Open settings |
| Right-click the icon | Full quotes; pick one to open it on Yahoo Finance |
| Double-click a ticker in settings | Intraday chart, label, alerts, EMA crosses and when to show it |
| **Motion & Timing…** (**Timing…** on Windows) | Refresh rate, rotation, pre/after-hours alternation and the earnings slot |
| Gear menu | Launch at login, floating bar, market status, keyboard shortcut, battery saver, export / import and more |

### Platform differences

| | macOS | Windows |
|---|---|---|
| Always-visible quotes | Stacked text in the menu bar | Floating always-on-top bar, on one line |
| Floating bar | Optional, from the gear menu | On by default |
| Animations, steady layout, dim when inactive | Yes | Not available |

The Windows tray only has room for a small icon, so the floating bar takes the menu bar's place.

### Symbols

| Type | Examples |
|---|---|
| US stocks | `AAPL`, `BRK-B` |
| Other exchanges | `RY.TO` (Toronto), `MC.PA` (Paris) |
| Indexes | `^GSPC` (S&P 500), `^DJI`, `^IXIC` |
| Forex | `EURUSD=X` |
| Crypto | `BTC-USD` |

## Troubleshooting

<details>
<summary><strong>macOS: the app is running but isn't in the menu bar</strong></summary>

On macOS 26 Tahoe and later, open **System Settings → Menu Bar → Allow in the Menu Bar** and turn on
**TkrBar**. Reinstalling doesn't change this permission. If it's already on, check your menu bar
manager's layout and the space available, especially on displays with a notch.
</details>

<details>
<summary><strong>Tickers are dimmed with a "!" badge</strong></summary>

Their quotes have stopped updating, usually because you're offline or Yahoo is limiting requests. The app retries
by itself, less often each time. If it keeps happening, choose a slower refresh rate.
</details>

<details>
<summary><strong>Where settings are stored</strong></summary>

In `settings.json`, under `~/Library/Application Support/TkrBar` on macOS and
`%APPDATA%\TkrBar` on Windows. Use **Export Settings…** in the gear menu to move them to another computer.
</details>

## Development

Requires [Node.js](https://nodejs.org) 22.12 or later.

```sh
npm install
npm start
```

| Command | What it does |
|---|---|
| `npm test` | Unit tests |
| `npm run smoke` | Launches the app with sample data, opens each view, and saves screenshots to `dist/smoke` |
| `npm run smoke -- --as=win32` | The same, following the Windows code paths from another system |

CI runs both on Windows and macOS and keeps the screenshots as build artifacts.

### Project structure

```
src/
  main.js           App lifecycle, tray, windows, menus, refresh loop and alerts
  settings.js       Defaults, validation, storage, import and export
  quotes.js         Yahoo Finance quotes, charts and search
  earnings.js       Nasdaq earnings calendar and "most watched" ranking
  market-hours.js   NYSE sessions, holidays and early closes
  ema.js            EMA calculation and cross detection
  format.js         Quotes → display text and segments
  icon.js           Tray icon
  preload.js        The only bridge between windows and the main process
  renderer/         Settings popover, floating bar and menu bar drawing
scripts/smoke.js    End-to-end smoke test
test/               Unit tests
```

### Building installers

```sh
npm run dist:win   # x64 installer and portable .exe
npm run dist:mac   # .dmg and .zip (requires macOS)
```

Output goes to `dist/`. The Windows build also works from macOS. Pushing a `v*` tag builds both on CI and
attaches them to a draft GitHub release.

## Data sources

- **Quotes, charts, search and trending tickers:** Yahoo Finance
- **Earnings calendar:** Nasdaq

These are unofficial public endpoints: they can be delayed, and may change without notice. To use another
provider, replace [`src/quotes.js`](src/quotes.js) and [`src/earnings.js`](src/earnings.js).

This project isn't affiliated with Yahoo or Nasdaq. Data is for information only and isn't investment advice.

## License

[MIT](LICENSE)
