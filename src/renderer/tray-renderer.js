// Draws the tickers as a colored, multi-line image for the macOS menu bar
// (Tray.setTitle only supports plain single-line text).
const HEIGHT = 22;
const SCALE = 2;
const COLUMN_GAP = 10;
const WORD_GAP = 4;
const DIM_ALPHA = 0.45;

const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d');

function drawSparkline({ chart, base, color }, x, top, width, height) {
  const min = Math.min(base, ...chart);
  const max = Math.max(base, ...chart);
  const range = max - min || 1;
  const yOf = (v) => top + height - ((v - min) / range) * height;

  ctx.save();
  ctx.strokeStyle = color;
  ctx.globalAlpha *= 0.35;
  ctx.lineWidth = 0.5;
  ctx.setLineDash([1, 1.5]);
  ctx.beginPath();
  ctx.moveTo(x, yOf(base));
  ctx.lineTo(x + width, yOf(base));
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  chart.forEach((v, i) => {
    const px = x + (i / (chart.length - 1)) * width;
    if (i === 0) ctx.moveTo(px, yOf(v));
    else ctx.lineTo(px, yOf(v));
  });
  ctx.stroke();
  ctx.restore();
}

window.ticker.onRenderTray(({ columns, oneLineFontSize, bold }) => {
  const lineCount = Math.max(1, ...columns.map((c) => c.lines.length));
  const lineHeight = HEIGHT / lineCount;
  const fontSize = lineCount === 1 ? oneLineFontSize : lineHeight * 0.86;
  const font = `${bold ? 700 : 400} ${fontSize}px -apple-system, system-ui, sans-serif`;
  const chartWidth = lineCount === 1 ? 36 : 28;

  ctx.font = font;
  const measured = columns.map((c) => ({
    dim: c.dim,
    lines: c.lines.map((segments) => segments.map((s) => ({
      ...s,
      width: s.chart ? chartWidth : ctx.measureText(s.text).width,
    }))),
  }));
  const lineWidth = (segments) =>
    segments.reduce((w, s) => w + s.width, 0) + WORD_GAP * Math.max(0, segments.length - 1);
  const columnWidths = measured.map((c) => Math.max(0, ...c.lines.map(lineWidth)));
  const width = Math.max(1, Math.ceil(columnWidths.reduce((a, b) => a + b, 0) + COLUMN_GAP * (columns.length - 1)));

  // Resizing resets the context, so set state afterwards.
  canvas.width = width * SCALE;
  canvas.height = HEIGHT * SCALE;
  ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
  ctx.font = font;
  ctx.textBaseline = 'middle';

  let x = 0;
  measured.forEach((column, c) => {
    ctx.globalAlpha = column.dim ? DIM_ALPHA : 1;
    const top = (HEIGHT - lineHeight * column.lines.length) / 2;
    column.lines.forEach((segments, l) => {
      const lineTop = top + lineHeight * l;
      let sx = x;
      for (const s of segments) {
        if (s.chart) {
          drawSparkline(s, sx, lineTop + 2, s.width, lineHeight - 4);
        } else {
          ctx.fillStyle = s.color;
          ctx.fillText(s.text, sx, lineTop + lineHeight / 2 + 0.5);
        }
        sx += s.width + WORD_GAP;
      }
    });
    x += columnWidths[c] + COLUMN_GAP;
  });

  window.ticker.sendTrayImage(canvas.toDataURL('image/png'));
});
