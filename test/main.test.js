const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const store = require('../src/settings');

const mainPath = path.join(__dirname, '../src/main.js');
const mainRequire = createRequire(mainPath);
const source = fs.readFileSync(mainPath, 'utf8');

function harness(enabled = true) {
  const events = {};
  const frames = [];
  let focusedWindow = null;
  const context = vm.createContext({
    require: (name) => name === 'electron' ? {
      app: {
        disableHardwareAcceleration() {},
        requestSingleInstanceLock: () => true,
        on: (event, callback) => { events[event] = callback; },
        whenReady: () => ({ then() {} }),
        getVersion: () => 'test',
        getLoginItemSettings: () => ({ openAtLogin: false }),
      },
      BrowserWindow: { getFocusedWindow: () => focusedWindow },
      Menu: {
        buildFromTemplate: (items) => Object.assign(new EventEmitter(), { items }),
      },
    } : mainRequire(name),
    process: { platform: 'darwin' },
    console,
    Buffer,
    Uint8Array,
    __dirname: path.dirname(mainPath),
    testSettings: { ...store.defaults(), dimWhenInactive: enabled },
    testRenderer: { webContents: { send: (_channel, payload) => frames.push(payload) } },
  });
  vm.runInContext(source, context);
  vm.runInContext('settings = testSettings; trayRenderer = testRenderer; trayRendererReady = true;', context);
  return {
    events, frames,
    focus: (value) => { focusedWindow = value; },
    run: (code) => vm.runInContext(code, context),
  };
}

test('focus-based menu-bar dimming repaints unchanged quotes on focus and blur', () => {
  const h = harness();
  h.events['browser-window-blur']();
  assert.equal(h.frames.at(-1).inactive, true);
  const columns = JSON.stringify(h.frames.at(-1).columns);
  h.focus({});
  h.events['browser-window-focus']();
  assert.equal(h.frames.at(-1).inactive, false);
  assert.equal(JSON.stringify(h.frames.at(-1).columns), columns);
  assert.equal(h.frames.at(-1).transition, 'update');
  h.focus(null);
  h.events['browser-window-blur']();
  assert.equal(h.frames.at(-1).inactive, true);
});

test('ticker menus stay bright without a focused window until the last menu closes', () => {
  const h = harness();
  const trayMenu = h.run('buildMenu()');
  const gearMenu = h.run('buildGearMenu()');
  trayMenu.emit('menu-will-show');
  gearMenu.emit('menu-will-show');
  assert.equal(h.frames.at(-1).inactive, false);
  trayMenu.emit('menu-will-close');
  assert.equal(h.frames.at(-1).inactive, false);
  gearMenu.emit('menu-will-close');
  assert.equal(h.frames.at(-1).inactive, true);
});

test('disabled setting preserves full opacity and avoids focus-driven redraws', () => {
  const h = harness(false);
  h.events['browser-window-blur']();
  h.events['browser-window-focus']();
  assert.equal(h.frames.length, 0);
  h.run('renderTrayImage(displayItems(), "update")');
  assert.equal(h.frames.at(-1).inactive, false);
});
