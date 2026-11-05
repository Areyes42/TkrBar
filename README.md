# Open Stock Ticker

A free, open source (MIT) ticker for stocks, indexes, currencies and crypto that lives in the
**macOS menu bar** and the **Windows system tray**.

- Track tickers from NYSE, NASDAQ, AMEX, Euronext, TSX, indexes, forex and crypto
- Search tickers by company name or symbol with live suggestions
- Build your own layout: drag Ticker Name, Price, Price Change, Percentage Change, Pre/After-Hours and a mini Chart onto up to 3 stacked lines
- Double-click a ticker for an intraday chart, a custom short label (e.g. "S&P" for `^GSPC`), price alerts, and when to show it (always, hide in pre/after hours, or only in pre/after hours)
- Optional: pause updates and dim tickers while their market is closed, and rotate through tickers a few at a time
- Optional animations for price changes and rotation (slide, fade or flash), with a live preview
- Steady layout (on by default): fixed-width digits and reserved space for every value, badge and rotating slot, so updates don't shift the menu bar
- Optional: alternate each ticker between its closing price and its pre-market / after-hours price (PRE / AH badge)
- Optional: during US pre-market and after hours, cycle through the day's most-watched earnings reporters (ER badge; calendar from Nasdaq, ranked by Yahoo trending tickers and unusual volume)
- Custom colors (presets, hex, or the system color picker) for up/down price, price change, percentage change and symbol; optional bold font
- Quotes refresh every 1–60 s (default 60 s), batched into one request per 20 tickers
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
It's also available on macOS from the gear menu (**Show Floating Ticker Bar**).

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

## Building installers

```sh
npm run dist:mac   # .dmg and .zip  (run on macOS)
npm run dist:win   # .exe installer and portable .exe  (run on Windows)
```

Output goes to `dist/`. Builds are unsigned; macOS will ask you to right-click → Open the
first time, and Windows SmartScreen may warn until the app is code-signed.

## Data source

Quotes, intraday charts and ticker search come from Yahoo Finance's public web endpoints. They're
unofficial, may be delayed for some exchanges, and may change without notice. All the fetching code
is in `src/quotes.js`, so you can swap in another provider there.

## License

MIT
