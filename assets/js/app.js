import {framedLabels, turnClockwise, readingOrder, placement, initialCrop} from './geometry.mjs';

// Pin the main module, worker and supporting assets to one distribution.
const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/';
const BUILD = PDFJS + 'legacy/build/';
let pdfjsLib;

(function () {
  var $ = function (id) { return document.getElementById(id); };

  // ---- usage analytics (Umami, privacy-friendly) ----
  // Events carry counts, paper sizes and fixed action or error categories —
  // never file names, page content, or anything from the user's PDFs.
  function track(name, data) {
    try {
      if (!['cropmylabel.com', 'www.cropmylabel.com'].includes(location.hostname)) return;
      if (window.umami && typeof window.umami.track === 'function') {
        window.umami.track(name, data);
      }
    } catch (e) { /* analytics must never break the tool */ }
  }

  // ---- output sizes: double-check the math ----
  // PDF points: 72 pt = 1 inch  =>  4 in = 288 pt, 6 in = 432 pt. Correct.
  // 100 mm = 100/25.4 in = 3.9370 in => 283.46 pt; 150 mm = 5.9055 in => 425.20 pt.
  // 300 dpi for 4×6, 304.8 dpi for 100×150. Both are exactly 2:3.
  var SIZES = {
    '4x6': {
      wPt: 288, hPt: 432,
      wPx: 1200, hPx: 1800,
      fileSuffix: '-4x6.pdf',
      shortName: '4×6',
      paperName: '4×6 in (101.6 × 152.4 mm)',
      hint: 'Output pages are exactly 4×6 in (101.6×152.4 mm, 288×432 pt). The cropped label is scaled to fit inside — never stretched — and centered on a white background.'
    },
    '100x150': {
      wPt: 100 * 72 / 25.4, hPt: 150 * 72 / 25.4,
      wPx: 1200, hPx: 1800,
      fileSuffix: '-100x150mm.pdf',
      shortName: '100×150',
      paperName: '100 × 150 mm',
      hint: 'Output pages are exactly 100×150 mm (≈283.5×425.2 pt). The cropped label is scaled to fit inside — never stretched — and centered on a white background.'
    }
  };
  function outSize() {
    var sel = $('sizeSelect');
    var v = sel && sel.value;
    return SIZES[v] || SIZES['4x6'];
  }
  function exportPages() {
    var skip = $('skipBlank') && $('skipBlank').checked;
    return state.pages.filter(function (p) { return !(skip && p.blank); });
  }
  function distinctSrcs() {
    var seen = {}, out = [];
    state.pages.forEach(function (p) {
      if (!seen[p.srcId]) { seen[p.srcId] = 1; out.push({ id: p.srcId, name: p.src }); }
    });
    return out;
  }
  function syncZipBtn() {
    var b = $('btnZip');
    if (!b) return;
    // ZIP export only makes sense with 2+ source files (and JSZip loaded).
    b.hidden = !(typeof JSZip !== 'undefined' && distinctSrcs().length >= 2);
  }

  var MIN_SIZE = 0.03; // min crop-box edge, normalized units

  var state = { loaders: [], pages: [], current: 0, srcSeq: 0 };
  // pages[i] = { page, wPt, hPt,
  //   rect:{x,y,w,h} normalized 0..1 (y-down) in the page's ROTATED frame,
  //   rot: 0|90|180|270, blank: bool, extra: bool, thumb,
  //   srcId: unique id of the imported file this page came from,
  //   src: that file's base name (display / export naming only) }

  function setStatus(msg, isError) {
    var el = $('status');
    el.textContent = msg || '';
    el.classList.toggle('error', !!isError);
  }

  function resetAll() {
    state.loaders.forEach(task => task.destroy().catch(() => {}));
    disposePrintFrame();
    state.loaders = [];
    for (const id of ['previewCanvas', 'resultCanvas']) {
      const canvas = $(id);
      if (canvas) canvas.width = canvas.width;
    }
    state.pages = [];
    state.current = 0;
    state.srcSeq = 0;
    $('pageList').innerHTML = '';
    $('toolUI').hidden = true;
    $('emptyState').hidden = false;
    var fi = $('fileInput');
    if (fi) fi.value = '';
    syncZipBtn();
    setStatus('');
  }

  // Keep the displayed crop and output options stable throughout an operation.
  let busy = false;
  async function run(task) {
    if (busy) return;
    busy = true;
    $('toolUI').inert = $('emptyState').inert = true;
    try {
      await task();
    } catch (error) {
      setStatus('Could not process this page. Please retry or choose another PDF.', true);
    } finally {
      busy = false;
      $('toolUI').inert = $('emptyState').inert = false;
    }
  }

  function onAction(id, task) {
    $(id).addEventListener('click', () => run(task));
  }

  // ---------------- file intake ----------------
  function initIntake() {
    var dropZone = $('dropZone'), fileInput = $('fileInput'), browseBtn = $('browseBtn');
    browseBtn.addEventListener('click', function (e) { e.stopPropagation(); fileInput.click(); });
    dropZone.addEventListener('click', e => {
      if (e.target !== fileInput) fileInput.click();
    });
    dropZone.addEventListener('keydown', e => {
      if (e.target === dropZone && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        fileInput.click();
      }
    });
    ['dragover', 'dragenter'].forEach(function (ev) {
      dropZone.addEventListener(ev, function (e) { e.preventDefault(); dropZone.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      dropZone.addEventListener(ev, function (e) { e.preventDefault(); dropZone.classList.remove('drag'); });
    });
    dropZone.addEventListener('drop', function (e) {
      var fs = e.dataTransfer.files;
      if (fs && fs.length) run(() => loadFiles(fs));
    });
    fileInput.addEventListener('change', function () {
      const selected = Array.from(fileInput.files || []);
      fileInput.value = '';
      if (selected.length) run(() => loadFiles(selected));
    });
    var addBtn = $('btnAdd');
    if (addBtn) {
      addBtn.addEventListener('click', function () { fileInput.click(); });
    }
  }

  // Batch intake: one or more PDFs at once. Pages from every file are
  // APPENDED to the workspace (use "Start over" to clear); each page
  // remembers its source file so ZIP export can emit one PDF per file.
  // A bad file is skipped and reported; the rest still load.
  async function loadFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    var addedPages = 0, addedFiles = 0, problems = [];
    for (var fi = 0; fi < files.length; fi++) {
      var file = files[fi];
      if (!/\.pdf$/i.test(file.name || '')) {
        problems.push((file.name || 'a file') + ' (not a PDF)');
        continue;
      }
      setStatus('Loading file ' + (fi + 1) + ' of ' + files.length + ': ' + file.name + '\u2026');
      var base = (file.name || 'labels').replace(/\.pdf$/i, '') || 'labels';
      var res = await loadOnePdf(file, base, ++state.srcSeq);
      if (res.error) problems.push(file.name + ' (' + res.error + ')');
      else { addedPages += res.pages; addedFiles++; }
    }
    if (!state.pages.length) {
      setStatus('Could not load any of the selected files.' +
        (problems.length ? ' Skipped: ' + problems.join('; ') + '.' : ''), true);
      return;
    }
    $('emptyState').hidden = true;
    $('toolUI').hidden = false;
    renderPageList();
    await selectPage(state.current);
    syncZipBtn();
    if (addedPages === 0) {
      setStatus('No new pages were added.' +
        (problems.length ? ' Skipped: ' + problems.join('; ') + '.' : ''), true);
      return;
    }
    var srcs = distinctSrcs();
    var blanks = state.pages.filter(function (p) { return p.blank; }).length;
    var msg = 'Ready \u2014 ' + state.pages.length + ' page' + (state.pages.length === 1 ? '' : 's') +
      ' from ' + srcs.length + (srcs.length === 1 ? ' file' : ' files') + '.';
    if (blanks > 0) {
      msg += ' ' + blanks + ' blank page' + (blanks === 1 ? '' : 's') + ($('skipBlank').checked ? ' will be skipped on export.' : ' will be included on export.');
    }
    if (problems.length) msg += ' Skipped: ' + problems.join('; ') + '.';
    msg += ' Drag the blue box to adjust the crop, then download.';
    track('import_success', { files: addedFiles, pages: addedPages, total_files: srcs.length });
    setStatus(msg);
  }

  // Load one PDF and append its pages. Returns {pages:n} or {error:'…'}.
  async function loadOnePdf(file, base, srcId) {
    var bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch (e) {
      return { error: 'could not be read' };
    }
    // Magic-byte check: %PDF-
    if (!(bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 &&
          bytes[3] === 0x46 && bytes[4] === 0x2D)) {
      return { error: 'not a real PDF' };
    }
    var doc, loading, timer;
    try {
      // Timeout guard: a misconfigured worker (or a stalled CDN) must never
      // leave the UI stuck on "Loading PDF…" forever.
      loading = pdfjsLib.getDocument({
        data: bytes, isEvalSupported: false, enableXfa: false,
        cMapUrl: PDFJS + 'cmaps/', cMapPacked: true,
        standardFontDataUrl: PDFJS + 'standard_fonts/',
        wasmUrl: PDFJS + 'wasm/', iccUrl: PDFJS + 'iccs/'
      });
      var loadPromise = loading.promise;
      var timeoutPromise = new Promise(function (_, reject) {
        timer = setTimeout(function () {
          reject({ name: 'LoadTimeout', message: 'Timed out while loading the PDF.' });
        }, 30000);
      });
      doc = await Promise.race([loadPromise, timeoutPromise]);
    } catch (err) {
      if (loading) loading.destroy().catch(() => {});
      if (err && err.name === 'PasswordException') return { error: 'password-protected' };
      if (err && err.name === 'LoadTimeout') return { error: 'loading timed out' };
      return { error: 'corrupted or unreadable' };
    } finally {
      clearTimeout(timer);
    }
    const pages = [];
    try {
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const det = await autoDetect(page, page.rotate);
        const crop = initialCrop(page.getViewport({scale: 1}), det, page.rotate);
        const thumb = await renderThumb(page, crop.rot);
        pages.push({page, ...crop, blank: det.blank,
          parts: det.parts || [], extra: det.extra, multi: !!det.multi, reviewed: false, thumb, srcId, src: base});
      }
    } catch (err) {
      loading.destroy().catch(() => {});
      return {error: 'could not render all pages'};
    }
    state.loaders.push(loading);
    for (const page of pages) state.pages.push(page);
    return { pages: pages.length };
  }

  // ---------------- bbox auto-detect ----------------
  // Render at ~100 DPI offscreen, build a coarse ink grid, dilate it to bridge
  // small intra-block gaps (text line spacing, barcode quiet zones), then split
  // the page into connected components (blocks) separated by significant
  // whitespace. Blocks near the largest block (gap <= ~15% of page height)
  // are merged as sections of the same label (address + barcode + tracking);
  // a distant block (e.g. footer instructions) stays separate and raises the
  // "extra content" hint instead of being silently included or dropped.
  // Detection runs in canvas pixel space (y-down), in the page's rotated frame;
  // the rect is stored normalized 0..1 so it is resolution-independent.
  // Padding ~4pt, clamped to the page.
  async function autoDetect(page, rot) {
    const raw = page.getViewport({ scale: 1, rotation: rot });
    const scale = Math.min(100 / 72, 2400 / Math.max(raw.width, raw.height));
    var viewport = page.getViewport({ scale: scale, rotation: rot || 0 });
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: viewport }).promise;
    var W = canvas.width, H = canvas.height;
    var data = ctx.getImageData(0, 0, W, H).data;

    var TH = 240; // a pixel counts as "ink" if any channel is darker than this
    var CELL = 10; // coarse grid cell size, px at 100 DPI
    var gw = Math.ceil(W / CELL), gh = Math.ceil(H / CELL);
    var grid = new Uint8Array(gw * gh); // 1 = cell holds ink
    const ink = new Uint8Array(W * H);
    var inkTotal = 0;
    for (var y = 0; y < H; y++) {
      var rowOff = y * W, grow = (((y / CELL) | 0) * gw);
      for (var x = 0; x < W; x++) {
        var o = (rowOff + x) * 4;
        if (data[o] < TH || data[o + 1] < TH || data[o + 2] < TH) {
          inkTotal++;
          ink[y * W + x] = 1;
          grid[grow + ((x / CELL) | 0)] = 1;
        }
      }
    }

    var BLANK_INK_MAX = 200; // fewer ink px than this => blank page
    if (inkTotal < BLANK_INK_MAX) {
      return { x: 0.05, y: 0.05, w: 0.9, h: 0.9, blank: true, extra: false };
    }

    const frame = framedLabels(ink, W, H, scale * 72);
    if (frame) return frame;

    // Dilate (Chebyshev radius DIL cells) so intra-block gaps merge while
    // blocks separated by significant whitespace stay apart.
    var DIL = 2;
    var dg = new Uint8Array(gw * gh);
    for (var cy = 0; cy < gh; cy++) {
      for (var cx = 0; cx < gw; cx++) {
        if (!grid[cy * gw + cx]) continue;
        for (var dy = -DIL; dy <= DIL; dy++) {
          var ny = cy + dy;
          if (ny < 0 || ny >= gh) continue;
          var nrow = ny * gw;
          for (var dx = -DIL; dx <= DIL; dx++) {
            var nx = cx + dx;
            if (nx < 0 || nx >= gw) continue;
            dg[nrow + nx] = 1;
          }
        }
      }
    }

    // Connected components (4-connectivity) on the dilated grid.
    var comp = new Int32Array(gw * gh);
    for (var z = 0; z < comp.length; z++) comp[z] = -1;
    var boxes = [];
    var stack = [];
    for (var s = 0; s < gw * gh; s++) {
      if (!dg[s] || comp[s] !== -1) continue;
      var ci = boxes.length;
      var b = { minx: gw, miny: gh, maxx: -1, maxy: -1, cells: 0 };
      boxes.push(b);
      stack.length = 0;
      stack.push(s);
      comp[s] = ci;
      while (stack.length) {
        var c = stack.pop();
        var px = c % gw, py = (c / gw) | 0;
        b.cells++;
        if (px < b.minx) b.minx = px;
        if (px > b.maxx) b.maxx = px;
        if (py < b.miny) b.miny = py;
        if (py > b.maxy) b.maxy = py;
        if (px > 0 && dg[c - 1] && comp[c - 1] === -1) { comp[c - 1] = ci; stack.push(c - 1); }
        if (px < gw - 1 && dg[c + 1] && comp[c + 1] === -1) { comp[c + 1] = ci; stack.push(c + 1); }
        if (py > 0 && dg[c - gw] && comp[c - gw] === -1) { comp[c - gw] = ci; stack.push(c - gw); }
        if (py < gh - 1 && dg[c + gw] && comp[c + gw] === -1) { comp[c + gw] = ci; stack.push(c + gw); }
      }
    }

    // Drop noise specks; the rest are significant blocks, largest first.
    var sig = boxes.filter(function (bb) { return bb.cells >= 3; });
    if (!sig.length) {
      return { x: 0.05, y: 0.05, w: 0.9, h: 0.9, blank: true, extra: false };
    }
    sig.sort(function (a, bb) { return bb.cells - a.cells; });

    // Tight bbox from ORIGINAL (undilated) ink cells, for one component.
    function tightBox(topIdx) {
      var minX = W, minY = H, maxX = -1, maxY = -1;
      for (var yy = 0; yy < gh; yy++) {
        for (var xx = 0; xx < gw; xx++) {
          var gi = yy * gw + xx;
          if (comp[gi] === topIdx && grid[gi]) {
            var x0 = xx * CELL, y0 = yy * CELL;
            if (x0 < minX) minX = x0;
            if (y0 < minY) minY = y0;
            if (x0 + CELL - 1 > maxX) maxX = x0 + CELL - 1;
            if (y0 + CELL - 1 > maxY) maxY = y0 + CELL - 1;
          }
        }
      }
      if (maxX < 0) return null;
      return { x0: minX, y0: minY, x1: maxX, y1: maxY };
    }

    // Merge blocks that belong to the same label: seed with the largest block
    // and absorb any significant block whose edge-to-edge gap to the running
    // union is within GAP_MAX. Sections of one label (e.g. address block +
    // barcode block with whitespace between them) merge; a distant footer /
    // instructions block stays separate and keeps the "extra content" hint.
    var GAP_MAX = Math.max(60, H * 0.15); // px at 100 DPI
    var mergedIdx = [boxes.indexOf(sig[0])];
    var ub = tightBox(mergedIdx[0]);
    var changed = true;
    while (changed && ub) {
      changed = false;
      for (var i = 1; i < sig.length; i++) {
        var bi = boxes.indexOf(sig[i]);
        if (mergedIdx.indexOf(bi) !== -1) continue;
        var b = tightBox(bi);
        if (!b) continue;
        var dx = Math.max(ub.x0 - b.x1, b.x0 - ub.x1, 0);
        var dy = Math.max(ub.y0 - b.y1, b.y0 - ub.y1, 0);
        if (Math.sqrt(dx * dx + dy * dy) <= GAP_MAX) {
          mergedIdx.push(bi);
          if (b.x0 < ub.x0) ub.x0 = b.x0;
          if (b.y0 < ub.y0) ub.y0 = b.y0;
          if (b.x1 > ub.x1) ub.x1 = b.x1;
          if (b.y1 > ub.y1) ub.y1 = b.y1;
          changed = true;
        }
      }
    }
    if (!ub) return { x: 0.05, y: 0.05, w: 0.9, h: 0.9, blank: true, extra: false };
    var pad = 6; // px at 100 DPI ~= 4.3 pt
    var minX = Math.max(0, ub.x0 - pad);
    var minY = Math.max(0, ub.y0 - pad);
    var maxX = Math.min(W - 1, ub.x1 + pad);
    var maxY = Math.min(H - 1, ub.y1 + pad);
    return {
      x: minX / W,
      y: minY / H,
      w: (maxX - minX + 1) / W,
      h: (maxY - minY + 1) / H,
      blank: false,
      extra: sig.length > mergedIdx.length // some block(s) left out: genuinely separate content
    };
  }

  async function renderThumb(page, rot, highlight) {
    var base = page.getViewport({ scale: 1, rotation: rot || 0 });
    var scale = Math.min(150 / base.width, 400 / base.height);
    var viewport = page.getViewport({ scale: scale, rotation: rot || 0 });
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: viewport }).promise;
    if (highlight) {
      ctx.strokeStyle = '#1d4ed8';
      ctx.lineWidth = 3;
      ctx.strokeRect(highlight.x * canvas.width, highlight.y * canvas.height,
        highlight.w * canvas.width, highlight.h * canvas.height);
    }
    return canvas.toDataURL('image/jpeg', 0.72);
  }

  // ---------------- page list + preview ----------------
  function renderPageList() {
    var list = $('pageList');
    list.closest('.tool-layout').classList.toggle('single', state.pages.length === 1);
    // Applying the same rectangle to split siblings would duplicate labels.
    const split = state.pages.some(p => p.sheet);
    $('btnCopyAll').disabled = $('btnDetectAll').disabled = split;
    $('splitNote').hidden = !split;
    list.innerHTML = '';
    state.pages.forEach(function (p, idx) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'page-thumb' + (idx === state.current ? ' active' : '') + (p.blank ? ' blank' : '');
      var img = document.createElement('img');
      img.src = p.thumb;
      img.alt = 'Page ' + (idx + 1) + ' thumbnail';
      b.appendChild(img);
      var cap = document.createElement('div');
      cap.textContent = 'Page ' + (idx + 1);
      if (p.sheet) cap.append(' · label ' + p.part + '/' + p.sheet.parts.length);
      if (p.blank) {
        var tag = document.createElement('span');
        tag.className = 'blank-tag';
        tag.textContent = ' · blank';
        cap.appendChild(tag);
      }
      b.appendChild(cap);
      if (p.multi && !p.reviewed) {
        b.classList.add('review');
        cap.append(' · check sheet');
      }
      b.addEventListener('click', () => run(() => selectPage(idx)));
      list.appendChild(b);
    });
  }

  async function selectPage(i) {
    state.current = i;
    var p = state.pages[i];
    var wrap = $('previewWrap');
    var cssW = Math.min(680, Math.max(300, wrap.clientWidth || 680));
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    var v1 = p.page.getViewport({ scale: 1, rotation: p.rot });
    p.wPt = v1.width; p.hPt = v1.height;
    var scale = Math.min((cssW * dpr) / p.wPt, 4096 / p.hPt);
    var viewport = p.page.getViewport({ scale: scale, rotation: p.rot });
    var canvas = $('previewCanvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    canvas.style.aspectRatio = p.wPt + ' / ' + p.hPt;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    setStatus('Rendering page ' + (i + 1) + '\u2026');
    await p.page.render({ canvasContext: ctx, viewport: viewport }).promise;
    drawOverlay();
    var label = 'Page ' + (i + 1) + ' of ' + state.pages.length;
    if (p.rot) label += ' \u00b7 ' + p.rot + '\u00b0';
    if (p.autoTurned) label += ' · auto-turned';
    if (p.blank) label += ' \u00b7 blank';
    $('pageLabel').textContent = label;
    Array.prototype.forEach.call($('pageList').children, function (el, idx) {
      el.classList.toggle('active', idx === i);
    });
    updatePageHint();
    setStatus('');
  }

  function updatePageHint() {
    var el = $('pageHint');
    if (!el) return;
    var msg = '';
    if (state.pages.length) {
      var p = state.pages[state.current];
      $('btnSplit').hidden = !p.parts.length;
      $('btnSplit').textContent = 'Split into ' + p.parts.length + ' labels';
      $('btnUndoSplit').hidden = !p.sheet;
      $('reviewLabel').hidden = !p.multi;
      $('reviewCheck').checked = p.reviewed;
      if (p.multi) {
        msg = p.parts.length ?
          'Found ' + p.parts.length + ' frames. Check the count before splitting, or select one area and confirm below.' :
          'Multiple areas detected. Select one label and confirm below.';
      } else if (p.sheet) {
        msg = 'Label ' + p.part + ' of ' + p.sheet.parts.length + ' from this sheet. Check the blue box before printing.';
      } else if (p.blank) {
        msg = ($('skipBlank') && $('skipBlank').checked)
          ? 'Blank page detected \u2014 it will be skipped on export.'
          : 'Blank page detected \u2014 it will be exported as a blank page.';
      } else if (p.rect.w * p.wPt > p.rect.h * p.hPt * 1.15) {
        msg = 'This area is wider than it is tall. Rotate it to fill more of the label paper.';
      } else if (p.extra) {
        msg = 'Detected extra content outside the label \u2014 drag the blue box to adjust if needed.';
      }
    }
    el.textContent = msg;
    el.style.display = msg ? '' : 'none';
  }

  function drawOverlay() {
    var r = state.pages[state.current].rect;
    var o = $('cropOverlay');
    o.style.left = (r.x * 100) + '%';
    o.style.top = (r.y * 100) + '%';
    o.style.width = (r.w * 100) + '%';
    o.style.height = (r.h * 100) + '%';
    drawResult();
  }

  // Reuse the displayed page while dragging. Export still renders from the PDF.
  function drawResult() {
    const dst = $('resultCanvas');
    const p = state.pages[state.current];
    if (!dst || !p || !p.wPt) return;
    const src = $('previewCanvas');
    const r = p.rect;
    const fit = placement({width:p.wPt, height:p.hPt}, r, dst.width, dst.height);
    const ctx = dst.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, dst.width, dst.height);
    ctx.drawImage(src, r.x * src.width, r.y * src.height, r.w * src.width, r.h * src.height,
      fit.left, fit.top, fit.width, fit.height);
    $('resultTitle').textContent = 'Output · ' + ($('sizeSelect').value === '4x6' ? '4×6 in' : '100 × 150 mm');
    const advice = $('cropAdvice');
    const small = fit.width < dst.width * 0.8 || fit.height < dst.height * 0.8;
    advice.classList.toggle('attention', !p.blank && (small || (p.multi && !p.reviewed)));
    if (p.blank) advice.textContent = $('skipBlank').checked ? 'Skipped on export.' : 'Blank page included.';
    else if (p.multi && !p.reviewed) advice.textContent = 'Check the sheet before export.';
    else if (small) advice.textContent = r.w * p.wPt > r.h * p.hPt ?
      'Sideways label? Rotate it to use more of the paper.' :
      'Large margins. Check for a receipt or extra space inside the box.';
    else advice.textContent = 'Check all four edges and leave white space around the barcode.';
  }

  function clampRect(r) {
    r.w = Math.max(MIN_SIZE, Math.min(1, r.w));
    r.h = Math.max(MIN_SIZE, Math.min(1, r.h));
    r.x = Math.max(0, Math.min(1 - r.w, r.x));
    r.y = Math.max(0, Math.min(1 - r.h, r.y));
    return r;
  }

  // ---------------- overlay drag + resize ----------------
  function initOverlay() {
    var overlay = $('cropOverlay');
    var wrap = $('previewWrap');
    var drag = null; // {mode:'move'|'resize', corner, startX, startY, rect}

    function pos(e) {
      var b = wrap.getBoundingClientRect();
      return { x: (e.clientX - b.left) / b.width, y: (e.clientY - b.top) / b.height };
    }

    overlay.addEventListener('pointerdown', function (e) {
      if (!state.pages.length || !e.isPrimary) return;
      e.preventDefault();
      var r = state.pages[state.current].rect;
      var corner = e.target.getAttribute && e.target.getAttribute('data-corner');
      const page = state.pages[state.current];
      if (page.multi && page.reviewed) {
        page.reviewed = false;
        updatePageHint();
        renderPageList();
      }
      drag = {
        mode: corner ? 'resize' : 'move',
        corner: corner,
        startX: e.clientX, startY: e.clientY,
        rect: { x: r.x, y: r.y, w: r.w, h: r.h }
      };
      overlay.setPointerCapture && overlay.setPointerCapture(e.pointerId);
    });

    overlay.addEventListener('pointermove', function (e) {
      if (!drag || !e.isPrimary) return;
      var r = state.pages[state.current].rect;
      var b = wrap.getBoundingClientRect();
      if (drag.mode === 'move') {
        var dx = (e.clientX - drag.startX) / b.width;
        var dy = (e.clientY - drag.startY) / b.height;
        r.x = drag.rect.x + dx;
        r.y = drag.rect.y + dy;
        clampRect(r);
      } else {
        var p = pos(e);
        var s = drag.rect;
        var right = s.x + s.w, bottom = s.y + s.h;
        if (drag.corner.indexOf('w') !== -1 || drag.corner === 'nw' || drag.corner === 'sw') {
          var nx = Math.max(0, Math.min(p.x, right - MIN_SIZE));
          r.w = right - nx; r.x = nx;
        }
        if (drag.corner.indexOf('e') !== -1 || drag.corner === 'ne' || drag.corner === 'se') {
          r.w = Math.max(MIN_SIZE, Math.min(1 - s.x, p.x - s.x));
          r.x = s.x;
        }
        if (drag.corner === 'nw' || drag.corner === 'ne' || drag.corner === 'n') {
          var ny = Math.max(0, Math.min(p.y, bottom - MIN_SIZE));
          r.h = bottom - ny; r.y = ny;
        }
        if (drag.corner === 'sw' || drag.corner === 'se' || drag.corner === 's') {
          r.h = Math.max(MIN_SIZE, Math.min(1 - s.y, p.y - s.y));
          r.y = s.y;
        }
        clampRect(r);
      }
      drawOverlay();
    });

    function endDrag(e) {
      if (!drag || !e.isPrimary) return;
      const page = state.pages[state.current];
      if (page && e.type === 'pointerup' && ['x','y','w','h'].some(k => page.rect[k] !== drag.rect[k])) {
        track('crop_adjust', {action: drag.mode});
      }
      drag = null;
      if (page?.sheet) {
        const current = state.current;
        const img = $('pageList').children[current]?.querySelector('img');
        if (img) {
          const thumb = document.createElement('canvas');
          const src = $('previewCanvas');
          thumb.width = 150;
          thumb.height = Math.min(400, Math.round(150 * src.height / src.width));
          const ctx = thumb.getContext('2d');
          ctx.drawImage(src, 0, 0, thumb.width, thumb.height);
          ctx.strokeStyle = '#1d4ed8';
          ctx.lineWidth = 3;
          const r = page.rect;
          ctx.strokeRect(r.x*thumb.width, r.y*thumb.height, r.w*thumb.width, r.h*thumb.height);
          img.src = page.thumb = thumb.toDataURL('image/jpeg', 0.72);
        }
      }
      updatePageHint();
      drawResult();
    }
    overlay.addEventListener('pointerup', endDrag);
    overlay.addEventListener('pointercancel', endDrag);
  }

  // ---------------- output: build the PDF ----------------
  // Render the crop once, directly onto the final grid. Clipping is
  // essential: PDF.js would otherwise paint the receipt in the white bars.
  async function renderCrop(p, sz) {
    const base = p.page.getViewport({scale: 1, rotation: p.rot});
    const fit = placement(base, p.rect, sz.wPx, sz.hPx);
    const viewport = p.page.getViewport({scale: fit.scale, rotation: p.rot});
    const dst = document.createElement('canvas');
    dst.width = sz.wPx;
    dst.height = sz.hPx;
    try {
      const ctx = dst.getContext('2d', {alpha: false});
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, dst.width, dst.height);
      ctx.beginPath();
      ctx.rect(fit.left, fit.top, fit.width, fit.height);
      ctx.clip();
      await p.page.render({canvasContext: ctx, viewport, transform: fit.transform}).promise;
      const blob = await new Promise(resolve => dst.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('canvas render failed');
      return new Uint8Array(await blob.arrayBuffer());
    } finally {
      dst.width = dst.height = 0;
    }
  }

  async function buildOutputPdf(work, sz) {
    if (!work.length) throw new Error('all pages are blank');
    const out = await PDFLib.PDFDocument.create();
    for (let i = 0; i < work.length; i++) {
      setStatus('Building page ' + (i + 1) + ' of ' + work.length + '…');
      const png = await out.embedPng(await renderCrop(work[i], sz));
      const pg = out.addPage([sz.wPt, sz.hPt]);
      pg.drawImage(png, {x: 0, y: 0, width: sz.wPt, height: sz.hPt});
    }
    return out.save();
  }

  function onExport(id, task) {
    onAction(id, async () => {
      const pending = state.pages.findIndex(p => p.multi && !p.reviewed);
      if (pending >= 0) {
        await selectPage(pending);
        setStatus('Check page ' + (pending + 1) + ' before exporting. Split the sheet if available or confirm a single area.', true);
        return;
      }
      await task();
    });
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 8000);
  }

  function downloadBytes(bytes, filename) {
    downloadBlob(new Blob([bytes], { type: 'application/pdf' }), filename);
  }

  // ---------------- buttons ----------------
  let printFrame = null;
  function disposePrintFrame() {
    if (!printFrame) return;
    URL.revokeObjectURL(printFrame.src);
    printFrame.remove();
    printFrame = null;
  }

  function initButtons() {
    $('reviewCheck').addEventListener('change', () => {
      state.pages[state.current].reviewed = $('reviewCheck').checked;
      renderPageList();
      drawResult();
    });
    onAction('btnSplit', async () => {
      const sheet = state.pages[state.current];
      if (!sheet?.parts.length) return;
      const labels = [];
      const view = sheet.page.getViewport({scale:1, rotation:sheet.rot});
      // Prepare all previews before replacing the sheet. A failed render leaves it intact.
      for (const rect of sheet.parts) {
        const crop = initialCrop(view, rect, sheet.rot);
        const thumb = await renderThumb(sheet.page, crop.rot, crop.rect);
        labels.push({...sheet, ...crop, sheet, part:labels.length+1, thumb,
          parts:[], multi:false, reviewed:false, extra:false});
      }
      state.pages.splice(state.current, 1, ...labels);
      renderPageList();
      await selectPage(state.current);
      track('split_sheet', {pages:labels.length});
      setStatus('Created ' + labels.length + ' pages in reading order. Check each selection before printing.');
    });
    onAction('btnUndoSplit', async () => {
      const sheet = state.pages[state.current]?.sheet;
      if (!sheet) return;
      const first = state.pages.findIndex(p => p.sheet === sheet);
      state.pages.splice(first, sheet.parts.length, sheet);
      state.current = first;
      renderPageList();
      await selectPage(first);
      setStatus('Original sheet restored.');
    });
    onAction('btnDetectAll', async function () {
      if (!state.pages.length) return;
      setStatus('Re-detecting labels on all pages\u2026');
      for (var i = 0; i < state.pages.length; i++) {
        var p = state.pages[i];
        var det = await autoDetect(p.page, p.rot);
        p.rect = { x: det.x, y: det.y, w: det.w, h: det.h };
        p.blank = det.blank;
        p.extra = det.extra;
        p.multi = !!det.multi;
        p.parts = det.parts || [];
        p.reviewed = false;
      }
      renderPageList();
      drawOverlay();
      updatePageHint();
      setStatus('Auto-detect applied to all pages. Adjust any box by dragging.');
    });

    onAction('btnRotate', async function () {
      if (!state.pages.length) return;
      var p = state.pages[state.current];
      const angle = (p.rot + 90) % 360;
      setStatus('Rotating page ' + (state.current + 1) + '…');
      p.thumb = await renderThumb(p.page, angle, p.sheet ? turnClockwise(p.rect) : null);
      p.parts = readingOrder(p.parts.map(turnClockwise));
      p.rot = angle;
      track('crop_adjust', {action:'rotate'});
      p.autoTurned = false;
      p.rect = turnClockwise(p.rect);
      renderPageList();
      await selectPage(state.current);
      setStatus('Page rotated to ' + p.rot + '\u00b0. Adjust the crop box if needed.');
    });

    onAction('btnCopyAll', function () {
      if (!state.pages.length) return;
      var r = state.pages[state.current].rect;
      state.pages.forEach(function (p) {
        p.rect = { x: r.x, y: r.y, w: r.w, h: r.h };
        p.reviewed = false;
      });
      renderPageList();
      updatePageHint();
      track('crop_adjust', {action:'copy_all'});
      drawResult();
      setStatus('This page\u2019s crop box was copied to all pages.');
    });

    function exportError(action, reason) {
      track('export_error', {action, reason, size:outSize().shortName});
    }

    onExport('btnDownload', async function () {
      var btn = $('btnDownload');
      try {
        btn.disabled = true;
        var sz = outSize();
        var work = exportPages();
        var bytes = await buildOutputPdf(work, sz);
        var srcs = distinctSrcs();
        var fname = (srcs.length === 1 ? srcs[0].name : 'labels') + sz.fileSuffix;
        downloadBytes(bytes, fname);
        var n = work.length;
        track('download_single', { pages: n, files: srcs.length, size: sz.shortName });
        setStatus('Done \u2014 ' + fname + ' downloaded (' + n + ' page' + (n === 1 ? '' : 's') +
          '). Print it at 100% scale on ' + sz.paperName + ' paper.');
      } catch (e) {
        exportError('pdf', /blank/.test(e?.message || '') ? 'blank' : 'build');
        if (e && /blank/.test(e.message || '')) {
          setStatus('All pages are blank \u2014 nothing to export.', true);
        } else {
          setStatus('Something went wrong while building the PDF. Please try again.', true);
        }
      } finally {
        btn.disabled = false;
      }
    });

    // Batch ZIP: one cropped PDF per source file, zipped together.
    var zipBtn = $('btnZip');
    if (zipBtn) {
      onExport('btnZip', async function () {
        try {
          zipBtn.disabled = true;
          var sz = outSize();
          var work = exportPages();
          if (!work.length) throw new Error('all pages are blank');
          var groups = {}, order = [];
          work.forEach(function (p) {
            if (!groups[p.srcId]) { groups[p.srcId] = { name: p.src, pages: [] }; order.push(p.srcId); }
            groups[p.srcId].pages.push(p);
          });
          var zip = new JSZip();
          var nameCounts = Object.create(null);
          var usedNames = {};
          for (var gi = 0; gi < order.length; gi++) {
            var g = groups[order[gi]];
            var gbytes = await buildOutputPdf(g.pages, sz);
            // Output names must be unique across the WHOLE zip, not just per
            // source name: the 2nd "label.pdf" takes "label-2-4x6.pdf",
            // which a source literally named "label-2.pdf" would also claim.
            // Keep incrementing until the full candidate name is free.
            var n = (nameCounts[g.name] || 0) + 1;
            var candidate;
            do {
              candidate = g.name + (n > 1 ? '-' + n : '') + sz.fileSuffix;
              n++;
            } while (usedNames[candidate]);
            nameCounts[g.name] = n - 1;
            usedNames[candidate] = 1;
            zip.file(candidate, gbytes);
          }
          var blob = await zip.generateAsync({ type: 'blob' });
          var zname = 'labels' + sz.fileSuffix.replace(/\.pdf$/i, '.zip');
          downloadBlob(blob, zname);
          track('download_zip', { files: order.length, pages: work.length, size: sz.shortName });
          setStatus('Done \u2014 ' + zname + ' downloaded (' + order.length +
            ' cropped PDFs, ' + work.length + ' page' + (work.length === 1 ? '' : 's') + ' total).');
        } catch (e) {
          exportError('zip', /blank/.test(e?.message || '') ? 'blank' : 'build');
          if (e && /blank/.test(e.message || '')) {
            setStatus('All pages are blank \u2014 nothing to export.', true);
          } else {
            setStatus('Something went wrong while building the ZIP. Please try again.', true);
          }
        } finally {
          zipBtn.disabled = false;
        }
      });
    }


    onExport('btnPrint', async function () {
      var btn = $('btnPrint');
      try {
        btn.disabled = true;
        setStatus('Preparing print\u2026');
        const sz = outSize();
        const pages = exportPages();
        if (!pages.length) {
          exportError('print','blank');
          return setStatus('All pages are blank — nothing to print.', true);
        }
        track('print_request', {pages:pages.length, size:sz.shortName});
        const bytes = await buildOutputPdf(pages, sz);
        disposePrintFrame();
        const frame = document.createElement('iframe');
        printFrame = frame;
        frame.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0;';
        frame.setAttribute('title', 'Print preview');
        frame.onload = () => {
          if (frame !== printFrame) return;
          try {
            frame.contentWindow.focus();
            frame.contentWindow.print();
            setStatus('Print at 100% on ' + sz.paperName + ' paper. If no dialog appeared, download the PDF.');
          } catch (e) {
            exportError('print','dialog');
            setStatus('Print preview blocked. Download the PDF and print at 100% on ' + sz.paperName + ' paper.', true);
          }
        };
        frame.src = URL.createObjectURL(new Blob([bytes], {type: 'application/pdf'}));
        document.body.appendChild(frame);
      } catch (e) {
        exportError('print','build');
        setStatus('Could not prepare the print. Please try downloading the PDF.', true);
      } finally {
        btn.disabled = false;
      }
    });

    $('btnReset').addEventListener('click', resetAll);
  }

  // ---------------- export options ----------------
  function initExportOpts() {
    var sel = $('sizeSelect');
    function sync() {
      var sz = outSize();
      drawResult();
      $('outputHint').textContent = sz.hint;
      $('btnDownload').textContent = 'Download ' + sz.shortName + ' PDF';
    }
    sel.addEventListener('change', () => { sync(); setStatus(''); });
    $('skipBlank').addEventListener('change', () => {
      updatePageHint();
      drawResult();
      setStatus($('skipBlank').checked ? 'Blank pages will be skipped.' : 'Blank pages will be included.');
    });
    sync();
  }

  async function init() {
    // Install drop prevention immediately, including on failed CDN loads.
    $('dropZone').addEventListener('dragover', e => e.preventDefault());
    $('dropZone').addEventListener('drop', e => e.preventDefault());
    setStatus('Loading PDF tools…');
    try {
      pdfjsLib = await import(BUILD + 'pdf.min.mjs');
      pdfjsLib.GlobalWorkerOptions.workerSrc = BUILD + 'pdf.worker.min.mjs';
      if (!window.PDFLib) throw new Error('PDF writer unavailable');
      initIntake();
      initOverlay();
      initButtons();
      initExportOpts();
      $('browseBtn').disabled = false;
      setStatus('');
    } catch (error) {
      setStatus('Could not load the PDF tools. Check your connection and reload in a current browser.', true);
    }
  }
  init();
})();
