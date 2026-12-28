const strip = document.getElementById('strip');
const SVG = 'http://www.w3.org/2000/svg';

function sparkline({ chart, base, color }) {
  const width = 36;
  const height = 14;
  const min = Math.min(base, ...chart);
  const range = Math.max(base, ...chart) - min || 1;
  const y = (v) => (height - ((v - min) / range) * height).toFixed(1);
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('width', width);
  svg.setAttribute('height', height);
  const line = document.createElementNS(SVG, 'polyline');
  line.setAttribute('points', chart.map((v, i) => `${((i / (chart.length - 1)) * width).toFixed(1)},${y(v)}`).join(' '));
  line.setAttribute('fill', 'none');
  line.setAttribute('stroke', color);
  svg.append(line);
  return svg;
}

function render({ items, fontSize, bold }) {
  strip.style.fontSize = `${fontSize}px`;
  strip.style.fontWeight = bold ? 700 : 400;
  const entries = items.length
    ? items.map((item) => {
      const ticker = document.createElement('span');
      ticker.className = item.dim ? 'ticker dim' : 'ticker';
      ticker.title = item.name;
      ticker.append(...item.lines.flat().map((segment) => {
        if (segment.chart) return sparkline(segment);
        const span = document.createElement('span');
        if (segment.badge) {
          span.className = 'badge';
          span.textContent = segment.badge;
          span.style.color = segment.strong ? '#fff' : segment.color;
          span.style.borderColor = segment.color;
          if (segment.strong) span.style.background = segment.color;
          return span;
        }
        span.textContent = segment.text;
        span.style.color = segment.color;
        return span;
      }));
      return ticker;
    })
    : [Object.assign(document.createElement('span'), { textContent: 'No tickers', className: 'none' })];

  const menu = Object.assign(document.createElement('button'), { className: 'menu', textContent: '⋯', title: 'Menu' });
  menu.addEventListener('click', () => window.ticker.showMenu());

  strip.replaceChildren(...entries, menu);
  requestAnimationFrame(() => window.ticker.resizeStrip(strip.offsetWidth));
}

window.ticker.onQuotes(render);
window.ticker.getQuotes().then(render);
