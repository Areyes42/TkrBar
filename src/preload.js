const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ticker', {
  getQuotes: () => ipcRenderer.invoke('quotes:get'),
  onQuotes: (callback) => ipcRenderer.on('quotes', (_event, items) => callback(items)),

  // Popover
  onOpen: (callback) => ipcRenderer.on('popover:open', (_event, state) => callback(state)),
  onPlacement: (callback) => ipcRenderer.on('popover:placement', (_event, placement) => callback(placement)),
  onShowOptions: (callback) => ipcRenderer.on('popover:show-options', () => callback()),
  lookup: (symbol) => ipcRenderer.invoke('tickers:lookup', symbol),
  search: (query) => ipcRenderer.invoke('tickers:search', query),
  details: (symbol) => ipcRenderer.invoke('ticker:details', symbol),
  openQuotePage: (symbol) => ipcRenderer.send('ticker:open', symbol),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  hidePopover: () => ipcRenderer.send('popover:hide'),
  pinPopover: (pinned) => ipcRenderer.send('popover:pin', pinned),
  resizePopover: (height) => ipcRenderer.send('popover:resize', height),
  showGearMenu: (x, y) => ipcRenderer.send('popover:gear', x, y),
  previewAnimation: (style) => ipcRenderer.send('animation:preview', style),

  // Floating ticker bar
  resizeStrip: (width) => ipcRenderer.send('strip:resize', width),
  showMenu: () => ipcRenderer.send('strip:menu'),

  // Hidden window that draws the menu bar image
  onRenderTray: (callback) => ipcRenderer.on('tray:render', (_event, payload) => callback(payload)),
  sendTrayImage: (dataUrl) => ipcRenderer.send('tray:image', dataUrl),
});
