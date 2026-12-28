# Changelog

## Unreleased

### Added
- 9- and 21-day EMA crosses: badges, chart lines and notifications
- Option to dim the macOS menu bar ticker while another app is active
- Earnings badges, US market status, stale-quote warnings, a global shortcut, and settings export and import
- App icon, and CI that tests, smoke-tests and packages the app on Windows and macOS

### Changed
- Renamed from Open Stock Ticker to TkrBar; existing settings and exports carry over
- Refreshes fetch only the latest quote between full chart updates
- Requests use the system's proxy settings and certificates
- Windows: the settings window is opaque with native rounded corners, and hides options that only apply to macOS
- Settings taller than the screen now scroll
- Building from source requires Node.js 22.12 or later

### Fixed
- Windows: notifications are registered to the installed app, so Windows can show them
- Windows: launch at login works with the portable build
- Windows: the floating bar stays out of Alt+Tab
- The floating bar follows the font size and bold settings, and returns to the same place after a restart
- Names containing "&", such as S&P 500, show correctly in menus
- An unexpected error no longer stops quotes from refreshing
- Being offline or rate-limited no longer triggers an extra request per ticker
- Price updates no longer interrupt dragging in settings
- Settings are written to a temporary file and swapped in, so a crash while saving doesn't corrupt them

## 0.2.0

- Animations, steady layout, rotation and pre/after-hours alternation
- Earnings slot for the day's most-watched reporters

## 0.1.0

- First version: macOS menu bar ticker, floating bar, custom layout and colors, charts and alerts
