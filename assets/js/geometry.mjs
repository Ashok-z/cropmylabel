// Coordinates always refer to the displayed, rotated page. PDF.js already
// includes /Rotate in its default viewport, so do not apply it twice.
export function turnClockwise(r) {
  return { x: Math.max(0, 1 - r.y - r.h), y: r.x, w: r.h, h: r.w };
}

// Only auto-fit on initial import. Never override subsequent manual turns.
// Starting from PDF.js's own viewport preserves page-level rotation metadata.
export function initialCrop(view, det, rotation) {
  const {x,y,w,h} = det;
  const autoTurned = !det.blank && !det.multi && w * view.width > 1.15 * h * view.height;
  if (!autoTurned) return {rect: {x,y,w,h}, rot: rotation, autoTurned};
  return {
    rect: {x: y, y: Math.max(0, 1 - x - w), w: h, h: w},
    rot: (rotation + 270) % 360, autoTurned
  };
}

export function placement(view, rect, width, height) {
  const w = view.width * rect.w;
  const h = view.height * rect.h;
  const scale = Math.min(width / w, height / h);
  const left = (width - scale * w) / 2;
  const top = (height - scale * h) / 2;
  return {
    scale, left, top, width: w * scale, height: h * scale,
    transform: [1, 0, 0, 1, left - view.width * rect.x * scale,
      top - view.height * rect.y * scale]
  };
}

// Look for actual long, straight border rules BEFORE dilating text blocks.
// A nearby receipt can touch the dilated component without touching the frame.
// Input is one byte per pixel, 1 for ink, at up to 100 dpi.
export function framedLabels(ink, width, height, pixelsPerInch) {
  const minEdge = Math.max(48, Math.round(1.9 * pixelsPerInch));
  const rules = [];
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width;) {
      if (!ink[row + x]) { x++; continue; }
      const start = x;
      while (x < width && ink[row + x]) x++;
      if (x - start >= minEdge) {
        const prev = rules[rules.length - 1];
        if (prev && y <= prev.y1 + 1 && Math.abs(start - prev.x) <= 2 &&
            Math.abs(x - prev.end) <= 2) {
          prev.y1 = y;
        } else {
          rules.push({ x: start, end: x, y, y1: y });
        }
      }
    }
  }
  // Bound work on striped/scanned sheets. The general detector handles them.
  if (rules.length > 128) return null;
  function side(x, top, bottom) {
    let n = 0;
    for (let y = top; y < bottom; y++) {
      const i = y * width + x;
      if (ink[i] || (x > 0 && ink[i - 1]) || (x + 1 < width && ink[i + 1])) n++;
    }
    return n >= (bottom - top) * 0.97;
  }
  const candidates = [];
  for (let i = 0; i < rules.length; i++) {
    const a = rules[i];
    for (const b of rules.slice(i + 1)) {
      const w = a.end - a.x, h = b.y1 + 1 - a.y;
      if (h < minEdge || Math.abs(a.x - b.x) > 2 || Math.abs(a.end - b.end) > 2) continue;
      const fits = (span, height) => {
        const ratio = Math.max(span,height) / Math.min(span,height);
        return ratio >= 1.32 && ratio <= 1.74 && Math.min(span,height) <= 4.5 * pixelsPerInch;
      };
      // A shared vertical border joins two top rules into one continuous line.
      // Require both outside edges, a full divider and ink inside both halves.
      const half = Math.floor(w / 2);
      const pair = half >= minEdge && fits(half,h);
      if (!pair && !fits(w,h)) continue;
      if (!side(a.x, a.y, b.y1) || !side(a.end - 1, a.y, b.y1)) continue;
      function region(x, span) {
        let areaInk = 0;
        for (let y = a.y + 4; y <= b.y1 - 4; y++) {
          for (let col = x + 4; col < x + span - 4; col++) areaInk += ink[y * width + col];
        }
        if (areaInk < span * h * 0.004 || areaInk > span * h * 0.8) return null;
        return {x, y:a.y, w:span, h, areaInk};
      }
      if (pair && side(a.x + half, a.y, b.y1)) {
        const left = region(a.x, half), right = region(a.x + half, w - half);
        if (left && right) {
          candidates.push(left, right);
          continue;
        }
      }
      if (fits(w,h)) {
        const box = region(a.x,w);
        if (box) candidates.push(box);
      }
    }
  }
  const boxes = [];
  for (const b of candidates.sort((a,b) => b.w*b.h - a.w*a.h)) {
    // Adjacent frames may share the pixels of a single printed rule.
    if (!boxes.some(a => a.x + 4 < b.x+b.w && b.x + 4 < a.x+a.w &&
        a.y + 4 < b.y+b.h && b.y + 4 < a.y+a.h)) boxes.push(b);
  }
  if (!boxes.length) return null;
  const multi = boxes.length > 1;
  const pad = Math.max(2, Math.round(0.035 * pixelsPerInch));
  const x = Math.max(0, Math.min(...boxes.map(b=>b.x)) - pad);
  const y = Math.max(0, Math.min(...boxes.map(b=>b.y)) - pad);
  const end = Math.min(width, Math.max(...boxes.map(b=>b.x+b.w)) + pad);
  const bottom = Math.min(height, Math.max(...boxes.map(b=>b.y+b.h)) + pad);
  let outside = 0;
  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      if (j < y || j >= bottom || i < x || i >= end) outside += ink[j * width + i];
    }
  }
  // If there's a lot of unrelated ink it might be a large internal table
  // rather than a shipping label. Do not silently select just that table.
  if (!multi && outside > boxes[0].areaInk * 0.65) return null;
  // Keep unpadded frames for splitting. The single-area selection above has
  // extra padding which could include the neighboring label on a tight sheet.
  const parts = multi && boxes.length <= 4 ? readingOrder(boxes.map(b => ({
    x:b.x/width, y:b.y/height, w:b.w/width, h:b.h/height
  }))) : [];
  return {x:x/width, y:y/height, w:(end-x)/width, h:(bottom-y)/height, parts,
    extra:outside > 100, blank:false, multi};
}

// Group slightly misaligned tops into rows before sorting left to right.
// Use the sheet's displayed orientation, including any manual turns.
export function readingOrder(rects) {
  const pending = [...rects].sort((a,b) => a.y-b.y);
  const result = [];
  while (pending.length) {
    const first = pending.shift();
    const row = [first];
    while (pending.length && pending[0].y < first.y + first.h * 0.35) {
      row.push(pending.shift());
    }
    result.push(...row.sort((a,b) => a.x-b.x));
  }
  return result;
}
