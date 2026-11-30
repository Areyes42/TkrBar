const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function harness(dim = false) {
  const painted = [];
  const alphas = [];
  const ctx = {
    globalAlpha: 1,
    measureText: (text) => ({ width: text.length * 6 }),
    save() { alphas.push(this.globalAlpha); },
    restore() { this.globalAlpha = alphas.pop(); },
    clearRect() { painted.length = 0; },
    setTransform() {}, beginPath() {}, rect() {}, clip() {},
    moveTo() {}, lineTo() {}, setLineDash() {},
    stroke() { painted.push({ kind: 'chart', alpha: this.globalAlpha }); },
    fillText() { painted.push({ kind: 'text', alpha: this.globalAlpha }); },
  };
  const canvas = { width: 0, height: 0, getContext: () => ctx };
  const context = vm.createContext({ window: {}, clearTimeout });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/renderer/ticker-render.js'), 'utf8'), context);
  const animator = new context.window.TickerCanvas.Animator(canvas, () => {});
  const payload = {
    columns: [{
      key: 'AAPL', dim, animation: 'none',
      lines: [[
        { id: 'name', text: 'AAPL', color: '#30d158' },
        { id: 'chart', chart: [1, 2, 1], base: 1, color: '#30d158' },
      ]],
    }],
    oneLineFontSize: 12, bold: false, fixedLayout: true, transition: 'update',
  };
  return { animator, payload, painted, canvas };
}

test('focus-only opacity changes repaint both text and charts without changing layout', () => {
  const h = harness();
  h.animator.render(h.payload);
  const width = h.canvas.width;
  assert.equal(h.painted.find((p) => p.kind === 'text').alpha, 1);
  assert.equal(h.painted.at(-1).alpha, 1);
  h.animator.render({ ...h.payload, inactive: true });
  assert.ok(Math.abs(h.painted.find((p) => p.kind === 'text').alpha - 0.45) < 1e-12);
  assert.equal(h.painted.at(-1).alpha, 0.45);
  assert.equal(h.canvas.width, width);
  h.animator.render({ ...h.payload, inactive: false });
  assert.equal(h.painted.find((p) => p.kind === 'text').alpha, 1);
  assert.equal(h.painted.at(-1).alpha, 1);
});

test('inactive dimming preserves the existing stale/closed-market dimming distinction', () => {
  const h = harness(true);
  h.animator.render(h.payload);
  assert.ok(Math.abs(h.painted.find((p) => p.kind === 'text').alpha - 0.45) < 1e-12);
  h.animator.render({ ...h.payload, inactive: true });
  assert.ok(Math.abs(h.painted.find((p) => p.kind === 'text').alpha - 0.45 * 0.45) < 1e-12);
  h.animator.render({ ...h.payload, inactive: false });
  assert.ok(Math.abs(h.painted.find((p) => p.kind === 'text').alpha - 0.45) < 1e-12);
});
