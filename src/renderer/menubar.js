// Renders the menu bar image (Tray.setTitle only supports plain single-line text) and streams
// each animation frame to the main process as a raw bitmap, which avoids PNG encode/decode per frame.
const canvas = document.getElementById('canvas');
let bgra = new Uint8Array(0);

const animator = new window.TickerCanvas.Animator(canvas, () => {
  const { width, height } = canvas;
  const rgba = animator.ctx.getImageData(0, 0, width, height).data;
  if (bgra.length !== rgba.length) bgra = new Uint8Array(rgba.length);
  // Electron bitmaps are premultiplied BGRA; canvas gives straight RGBA.
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    bgra[i] = (rgba[i + 2] * a + 127) / 255;
    bgra[i + 1] = (rgba[i + 1] * a + 127) / 255;
    bgra[i + 2] = (rgba[i] * a + 127) / 255;
    bgra[i + 3] = a;
  }
  window.ticker.sendTrayImage({ width, height, data: bgra });
});

window.ticker.onRenderTray((payload) => animator.render(payload));
