const { nativeImage } = require('electron');

const SIZE = 32;
const POINTS = [[3, 25], [11, 15], [17, 20], [28, 7]];

function distanceToSegment(px, py, [x1, y1], [x2, y2]) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

// Draws a small rising line chart at runtime so no binary icon assets are needed.
function createTrayIcon(template) {
  const [r, g, b] = template ? [0, 0, 0] : [61, 220, 132];
  const buf = Buffer.alloc(SIZE * SIZE * 4);

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let d = Infinity;
      for (let i = 1; i < POINTS.length; i++) {
        d = Math.min(d, distanceToSegment(x + 0.5, y + 0.5, POINTS[i - 1], POINTS[i]));
      }
      const a = Math.max(0, Math.min(1, 2.5 - d));
      const o = (y * SIZE + x) * 4; // BGRA, premultiplied
      buf[o] = b * a;
      buf[o + 1] = g * a;
      buf[o + 2] = r * a;
      buf[o + 3] = 255 * a;
    }
  }

  const image = nativeImage.createFromBitmap(buf, { width: SIZE, height: SIZE, scaleFactor: 2 });
  image.setTemplateImage(template);
  return image;
}

module.exports = { createTrayIcon };
