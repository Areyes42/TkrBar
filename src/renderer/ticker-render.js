// Draws ticker columns into a canvas and animates between updates.
// Shared by the hidden menu bar renderer and the popover's animation preview.
(() => {
  const HEIGHT = 22;
  const SCALE = 2;
  const COLUMN_GAP = 10;
  const WORD_GAP = 4;
  // Minimum space between a ticker's name/badge and its values in the fixed layout.
  const LABEL_GAP = 8;
  const DIM_ALPHA = 0.45;
  const FRAME_MS = 33;
  const DURATIONS = { soft: 420, fade: 320, blur: 380, roll: 420, slide: 360, flip: 380, flash: 900, glow: 900 };
  // Highlight styles only make sense for value updates; rotation and cycling fall back to a fade.
  const HIGHLIGHTS = new Set(['flash', 'glow']);
  const DIGIT = /\d/;

  const lerp = (a, b, t) => a + (b - a) * t;
  const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

  // Fixed-width digits so a price like 99.81 → 100.02 doesn't shift neighbouring text
  // (canvas has no font-variant-numeric).
  function tabularMetrics(ctx, font) {
    ctx.font = font;
    const widths = new Map();
    const digitWidths = new Map('0123456789'.split('').map((d) => [d, ctx.measureText(d).width]));
    const digit = Math.max(...digitWidths.values());
    const charWidth = (ch) => {
      if (DIGIT.test(ch)) return digit;
      if (!widths.has(ch)) widths.set(ch, ctx.measureText(ch).width);
      return widths.get(ch);
    };
    // Digits are centered in their fixed-width cell.
    const offset = (ch) => (digitWidths.has(ch) ? (digit - digitWidths.get(ch)) / 2 : 0);
    return { charWidth, offset, textWidth: (text) => [...text].reduce((w, ch) => w + charWidth(ch), 0) };
  }

  // Keeps the order in which segment ids have appeared on a line, so absent ones keep their spot.
  function mergeOrder(order, ids) {
    const merged = [...order];
    ids.forEach((id, i) => {
      if (merged.includes(id)) return;
      const before = ids.slice(0, i).reverse().find((x) => merged.includes(x));
      merged.splice(before ? merged.indexOf(before) + 1 : 0, 0, id);
    });
    return merged;
  }

  const packedWidth = (segs) => segs.reduce((w, s) => w + s.width, 0) + WORD_GAP * Math.max(0, segs.length - 1);

  // The name and badges at the start of a line (and segments marked `label`) are its label;
  // everything after it is values.
  function splitLabel(segs) {
    let i = 0;
    while (i < segs.length && (segs[i].id === 'name' || segs[i].badge || segs[i].label)) i++;
    return [segs.slice(0, i), segs.slice(i)];
  }

  // sticky: { widths: Map, orders: Map } — in the fixed layout, labels hug the left, values sit in
  // reserved right-aligned slots, and every slot keeps the widest size it has needed (including
  // `alternatives`: content the column will show later), so updates never push things around.
  function layout(ctx, { columns, oneLineFontSize, bold, fixedLayout, inactive = false }, sticky) {
    const lineCount = Math.max(1, ...columns.map((c) => c.lines.length));
    const lineHeight = HEIGHT / lineCount;
    const fontSize = lineCount === 1 ? oneLineFontSize : lineHeight * 0.86;
    const font = `${bold ? 700 : 400} ${fontSize}px -apple-system, system-ui, sans-serif`;
    const badgeFont = `700 ${Math.max(6, fontSize * 0.7)}px -apple-system, system-ui, sans-serif`;
    const chartWidth = lineCount === 1 ? 36 : 28;
    const tabular = fixedLayout ? tabularMetrics(ctx, font) : null;

    const measure = (s) => {
      if (s.chart) return chartWidth;
      if (s.badge) {
        ctx.font = badgeFont;
        const width = ctx.measureText(s.badge).width + 6;
        ctx.font = font;
        return width;
      }
      return tabular ? tabular.textWidth(s.text) : ctx.measureText(s.text).width;
    };
    const withWidths = (segs) => segs.map((s) => ({ ...s, width: measure(s) }));
    const keep = (key, width) => {
      const w = Math.max(sticky.widths.get(key) ?? 0, width);
      sticky.widths.set(key, w);
      return w;
    };

    // Reserves room for one line of a column and returns the width it needs.
    const reserveLine = (key, line, segs) => {
      const [label, values] = splitLabel(segs);
      const labelWidth = keep(`${key}|${line}|label`, packedWidth(label));
      const orderKey = `${key}|${line}`;
      const order = mergeOrder(sticky.orders.get(orderKey) ?? [], values.map((s) => s.id));
      sticky.orders.set(orderKey, order);
      for (const s of values) keep(`${orderKey}|${s.id}`, s.width);
      const valuesWidth = order.reduce((w, id) => w + sticky.widths.get(`${orderKey}|${id}`), 0)
        + WORD_GAP * Math.max(0, order.length - 1);
      return labelWidth + (labelWidth && valuesWidth ? LABEL_GAP : 0) + valuesWidth;
    };

    ctx.font = font;
    let x = 0;
    const laidOut = columns.map((c) => {
      const lines = c.lines.map(withWidths);
      const top = (HEIGHT - lineHeight * lines.length) / 2;
      let width = 0;
      if (sticky) {
        for (const alternative of c.alternatives ?? []) {
          alternative.forEach((segs, line) => { width = Math.max(width, reserveLine(c.key, line, withWidths(segs))); });
        }
        lines.forEach((segs, line) => { width = Math.max(width, reserveLine(c.key, line, segs)); });
        width = keep(`${c.key}|width`, width);
      } else {
        width = Math.max(0, ...lines.map(packedWidth));
      }

      const segments = [];
      lines.forEach((segs, line) => {
        const y = top + lineHeight * line;
        if (!sticky) {
          let sx = x;
          for (const s of segs) {
            segments.push({ ...s, line, x: sx, top: y });
            sx += s.width + WORD_GAP;
          }
          return;
        }
        const [label, values] = splitLabel(segs);
        let sx = x;
        for (const s of label) {
          segments.push({ ...s, line, x: sx, top: y });
          sx += s.width + WORD_GAP;
        }
        const orderKey = `${c.key}|${line}`;
        let right = x + width;
        for (const id of [...sticky.orders.get(orderKey)].reverse()) {
          const slot = sticky.widths.get(`${orderKey}|${id}`);
          const s = values.find((v) => v.id === id);
          // Numbers are right-aligned in their slot so the decimal point stays put.
          if (s) segments.push({ ...s, line, x: Number.isFinite(s.value) ? right - s.width : right - slot, top: y });
          right -= slot + WORD_GAP;
        }
      });

      const column = { key: c.key, dim: !!c.dim, animation: c.animation ?? 'none', segments };
      x += width + COLUMN_GAP;
      return column;
    });

    const width = Math.max(1, Math.ceil(x - (columns.length ? COLUMN_GAP : 0)));
    return { width, lineCount, lineHeight, font, badgeFont, tabular, columns: laidOut, inactive };
  }

  const signature = (l) => JSON.stringify([l.inactive, l.columns.map((c) =>
    [c.key, c.dim, c.segments.map((s) => [s.id, s.line, s.x, s.text, s.badge, s.strong, s.color, s.chart?.join()])])]);

  const sameSegment = (a, b) => {
    if (a.chart || b.chart) return !!(a.chart && b.chart);
    if (a.badge || b.badge) return a.badge === b.badge && a.color === b.color && !!a.strong === !!b.strong;
    return a.text === b.text && a.color === b.color;
  };

  function drawSparkline(ctx, { chart, base, color }, x, top, width, height) {
    const min = Math.min(base, ...chart);
    const range = Math.max(base, ...chart) - min || 1;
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
  }

  // Strong badges (e.g. an EMA cross today) are filled solid with white text.
  function drawBadge(ctx, l, s, x, y) {
    const h = Math.min(l.lineHeight - 1, 12);
    const top = y + (l.lineHeight - h) / 2;
    ctx.save();
    ctx.globalAlpha *= s.strong ? 0.9 : 0.28;
    ctx.fillStyle = s.color;
    ctx.beginPath();
    ctx.roundRect(x, top, s.width, h, 3);
    ctx.fill();
    ctx.restore();
    ctx.font = l.badgeFont;
    ctx.fillStyle = s.strong ? '#ffffff' : s.color;
    ctx.textBaseline = 'middle';
    ctx.fillText(s.badge, x + 3, top + h / 2 + 0.5);
  }

  // Each character's x offset within `text`, using fixed-width digits when the layout has them.
  function charCells(ctx, l, text) {
    const chars = [...text];
    if (l.tabular) {
      let dx = 0;
      return chars.map((ch) => {
        const cell = { ch, dx };
        dx += l.tabular.charWidth(ch);
        return cell;
      });
    }
    ctx.font = l.font;
    return chars.map((ch, i) => ({ ch, dx: ctx.measureText(chars.slice(0, i).join('')).width }));
  }

  function drawText(ctx, l, text, x, y) {
    if (!l.tabular) {
      ctx.fillText(text, x, y);
      return;
    }
    let cx = x;
    for (const ch of text) {
      ctx.fillText(ch, cx + l.tabular.offset(ch), y);
      cx += l.tabular.charWidth(ch);
    }
  }

  // fx: dy (vertical offset), alpha, highlight (pill behind), blur (px), scaleY (flip), glow — all 0–1 except dy/blur.
  function drawSegment(ctx, l, s, x, { dy = 0, alpha = 1, highlight = 0, blur = 0, scaleY = 1, glow = 0 } = {}) {
    if (alpha <= 0.01 || scaleY <= 0.01) return;
    ctx.save();
    ctx.globalAlpha *= Math.min(1, alpha);
    ctx.beginPath();
    ctx.rect(0, s.top, 100000, l.lineHeight);
    ctx.clip();
    if (scaleY < 1) {
      const center = s.top + l.lineHeight / 2;
      ctx.translate(0, center);
      ctx.scale(1, scaleY);
      ctx.translate(0, -center);
    }
    if (blur > 0.05) ctx.filter = `blur(${blur.toFixed(2)}px)`;
    const y = s.top + dy;
    if (highlight > 0) {
      ctx.save();
      ctx.globalAlpha *= highlight * 0.4;
      ctx.fillStyle = s.color;
      ctx.beginPath();
      ctx.roundRect(x - 2, y + 0.5, s.width + 4, l.lineHeight - 1, 3);
      ctx.fill();
      ctx.restore();
    }
    if (glow > 0) {
      ctx.shadowColor = s.color;
      ctx.shadowBlur = glow * 10;
    }
    if (s.chart) drawSparkline(ctx, s, x, y + 2, s.width, l.lineHeight - 4);
    else if (s.badge) drawBadge(ctx, l, s, x, y);
    else {
      ctx.font = l.font;
      ctx.textBaseline = 'middle';
      ctx.fillStyle = s.color;
      drawText(ctx, l, s.text, x, y + l.lineHeight / 2 + 0.5);
    }
    ctx.restore();
  }

  // How a segment looks while leaving (or, mirrored, arriving): t = 0 fully shown, 1 fully gone.
  // dir = 1 moves upward (rising values), -1 downward.
  function look(style, t, dir, lineHeight, arriving) {
    const way = arriving ? dir : -dir;
    switch (style) {
      case 'slide': return { dy: way * t * lineHeight, alpha: 1 - t };
      case 'soft': return { dy: way * t * lineHeight * 0.4, alpha: 1 - t };
      case 'roll': return { dy: way * t * lineHeight, alpha: 1 - t * 0.6 };
      case 'blur': return { blur: t * 2.5, alpha: 1 - t };
      case 'flip': return { scaleY: 1 - 2 * t };
      default: return { alpha: 1 - t };
    }
  }

  const withAlpha = (fx, alpha) => ({ ...fx, alpha: (fx.alpha ?? 1) * alpha });

  // Styles that only animate value changes use a plain fade or soft slide for whole segments.
  const segmentStyle = (style) => (HIGHLIGHTS.has(style) ? 'fade' : style === 'roll' ? 'soft' : style);

  function enter(ctx, l, s, x, e, style, alpha) {
    drawSegment(ctx, l, s, x, withAlpha(look(segmentStyle(style), 1 - e, 1, l.lineHeight, true), alpha));
  }

  function exit(ctx, l, s, x, e, style, alpha) {
    drawSegment(ctx, l, s, x, withAlpha(look(segmentStyle(style), e, 1, l.lineHeight, false), alpha));
  }

  // Odometer: only the characters that changed roll; aligned from the right so digits line up.
  function rollDigits(ctx, from, to, o, s, x, e, dir, alpha) {
    const oldCells = charCells(ctx, from, o.text);
    const newCells = charCells(ctx, to, s.text);
    const oldX = x + s.width - o.width;
    for (let k = 0; k < Math.max(oldCells.length, newCells.length); k++) {
      const oc = oldCells[oldCells.length - 1 - k];
      const nc = newCells[newCells.length - 1 - k];
      if (oc && nc && oc.ch === nc.ch && o.color === s.color && Math.abs(oldX + oc.dx - (x + nc.dx)) < 0.5) {
        drawSegment(ctx, to, { ...s, text: nc.ch }, x + nc.dx, { alpha });
        continue;
      }
      if (oc) drawSegment(ctx, from, { ...o, text: oc.ch }, oldX + oc.dx, withAlpha(look('roll', e, dir, from.lineHeight, false), alpha));
      if (nc) drawSegment(ctx, to, { ...s, text: nc.ch }, x + nc.dx, withAlpha(look('roll', 1 - e, dir, to.lineHeight, true), alpha));
    }
  }

  function change(ctx, from, to, o, s, x, p, e, style, transition, alpha) {
    if (HIGHLIGHTS.has(style) && transition === 'update') {
      drawSegment(ctx, to, s, x, style === 'flash' ? { alpha, highlight: 1 - p } : { alpha, glow: 1 - p });
      return;
    }
    // Rising values move up (the new number comes from below); falling values move down.
    const falling = transition === 'update' && Number.isFinite(o.value) && Number.isFinite(s.value) && s.value < o.value;
    const dir = falling ? -1 : 1;
    if (style === 'roll' && o.text && s.text && DIGIT.test(o.text) && DIGIT.test(s.text)) {
      rollDigits(ctx, from, to, o, s, x, e, dir, alpha);
      return;
    }
    const kind = segmentStyle(style);
    drawSegment(ctx, from, o, x, withAlpha(look(kind, e, dir, from.lineHeight, false), alpha));
    drawSegment(ctx, to, s, x, withAlpha(look(kind, 1 - e, dir, to.lineHeight, true), alpha));
  }

  const durationOf = (style, transition) => {
    if (!style || style === 'none') return 0;
    return HIGHLIGHTS.has(style) && transition !== 'update' ? DURATIONS.fade : DURATIONS[style] ?? DURATIONS.fade;
  };

  const matches = (a, b) => a.id === b.id && a.line === b.line;

  // True if any animated column has a visible change; e.g. a chart-only update is just repainted.
  function needsAnimation(from, to) {
    const animated = (c) => c.animation && c.animation !== 'none';
    for (const column of to.columns.filter(animated)) {
      const old = from.columns.find((c) => c.key === column.key);
      if (!old || old.dim !== column.dim || old.segments.length !== column.segments.length) return true;
      for (const s of column.segments) {
        const o = old.segments.find((x) => matches(x, s));
        if (!o || !sameSegment(o, s) || Math.abs(o.x - s.x) > 0.5) return true;
      }
    }
    return from.columns.some((old) => animated(old) && !to.columns.some((c) => c.key === old.key));
  }

  // Each column animates with its own style (e.g. tickers vs. the earnings slot) over its own duration.
  function drawFrame(ctx, from, to, elapsed, transition) {
    const progress = (style) => {
      const duration = durationOf(style, transition);
      return duration ? Math.min(1, elapsed / duration) : 1;
    };

    for (const column of to.columns) {
      const style = column.animation;
      const p = progress(style);
      const e = ease(p);
      const old = from?.columns.find((c) => c.key === column.key);
      const alpha = lerp(old?.dim ? DIM_ALPHA : 1, column.dim ? DIM_ALPHA : 1, old ? e : 1);
      for (const s of column.segments) {
        const o = old?.segments.find((x) => matches(x, s));
        if (!o) enter(ctx, to, s, s.x, e, style, alpha);
        else if (sameSegment(o, s)) drawSegment(ctx, to, s, lerp(o.x, s.x, e), { alpha });
        else change(ctx, from, to, o, s, lerp(o.x, s.x, e), p, e, style, transition, alpha);
      }
      for (const o of old?.segments ?? []) {
        if (!column.segments.some((s) => matches(o, s))) exit(ctx, from, o, o.x, e, style, alpha);
      }
    }
    for (const old of from?.columns ?? []) {
      if (to.columns.some((c) => c.key === old.key)) continue;
      const e = ease(progress(old.animation));
      for (const o of old.segments) exit(ctx, from, o, o.x, e, old.animation, old.dim ? DIM_ALPHA : 1);
    }
  }

  class Animator {
    // onFrame(canvas, cssWidth) is called after every painted frame.
    constructor(canvas, onFrame) {
      this.canvas = canvas;
      // Frames are read back every time, so keep the canvas on the CPU (GPU readback stalls).
      this.ctx = canvas.getContext('2d', { willReadFrequently: true });
      this.onFrame = onFrame;
      this.current = null;
      this.target = null;
      this.timer = null;
      this.sticky = null;
    }

    // payload: { columns: [{ key, dim, animation, lines, alternatives? }], oneLineFontSize, bold,
    //            fixedLayout, inactive?, transition: 'update' | 'cycle' | 'none' }
    render(payload) {
      // Reserved slot widths start over when settings change (transition 'none').
      if (!payload.fixedLayout) this.sticky = null;
      else if (!this.sticky || payload.transition === 'none') this.sticky = { widths: new Map(), orders: new Map() };
      const next = layout(this.ctx, payload, this.sticky);
      // If an animation is still running, jump to its end state and animate from there.
      const from = this.timer ? this.target : this.current;
      clearTimeout(this.timer);
      this.timer = null;
      this.target = next;

      if (from && signature(from) === signature(next) && from.width === next.width) {
        this.current = next;
        return;
      }
      const { transition } = payload;
      const duration = Math.max(0, ...[...next.columns, ...(from?.columns ?? [])]
        .map((c) => durationOf(c.animation, transition)));
      if (!from || transition === 'none' || !duration || from.lineCount !== next.lineCount || !needsAnimation(from, next)) {
        this.paint(null, next, 0);
        this.current = next;
        return;
      }

      const start = performance.now();
      const step = () => {
        const elapsed = performance.now() - start;
        if (elapsed >= duration) {
          this.timer = null;
          this.current = next;
          this.paint(null, next, 0);
          return;
        }
        this.paint(from, next, elapsed, transition);
        this.timer = setTimeout(step, FRAME_MS);
      };
      step();
    }

    paint(from, to, elapsed, transition) {
      // Hold the widest size while animating: resizing the menu bar item every frame makes
      // macOS re-layout the whole menu bar, which is what causes stutter.
      const width = from ? Math.max(from.width, to.width) : to.width;
      if (this.canvas.width !== width * SCALE) this.canvas.width = width * SCALE;
      if (this.canvas.height !== HEIGHT * SCALE) this.canvas.height = HEIGHT * SCALE;
      this.ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
      this.ctx.clearRect(0, 0, width, HEIGHT);
      this.ctx.globalAlpha = to.inactive ? DIM_ALPHA : 1;
      if (from) drawFrame(this.ctx, from, to, elapsed, transition);
      else drawFrame(this.ctx, null, to, Infinity, 'none');
      this.onFrame(this.canvas, width);
    }

    stop() {
      clearTimeout(this.timer);
      this.timer = null;
      this.current = null;
      this.sticky = null;
    }
  }

  window.TickerCanvas = { Animator, HEIGHT };
})();
