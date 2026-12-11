'use strict';
/* ==========================================================================
   FirmaPDF · todo se procesa en el navegador (pdf.js para ver, pdf-lib para firmar)
   Módulos: utilidades · SigProc · PdfViewer · Historial · Editor · Exportador · UI
   Las coordenadas de las firmas se guardan en puntos PDF (independientes del zoom).
   ========================================================================== */
(() => {
  /* ---------- Utilidades ---------- */
  const $ = (s, r = document) => r.querySelector(s);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const maxW = dims => Math.max(...dims.map(d => d.w));
  const uid = () => Math.random().toString(36).slice(2, 10);
  const mk = (tag, cls = '', text = '') => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
  const fmtSize = b => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';

  const CFG = { minScale: 0.25, maxScale: 4, maxPdfMB: 100, maxImgMB: 15, sigMaxDim: 1400, minSigPt: 20, ver: '3.11.174' };

  const Toast = {
    show(msg, type = 'info', ms = 4500) {
      const t = mk('div', 'toast ' + type, msg); $('#toasts').append(t);
      requestAnimationFrame(() => t.classList.add('in'));
      setTimeout(() => { t.classList.remove('in'); setTimeout(() => t.remove(), 300); }, ms);
    }
  };
  const busy = (on, msg = 'Procesando…') => { $('#busyMsg').textContent = msg; $('#busy').classList.toggle('on', on); };

  if (!window.pdfjsLib || !window.PDFLib) {
    Toast.show('No se pudieron cargar las librerías (pdf.js / pdf-lib). Revisa tu conexión a internet y recarga.', 'error', 12000);
    return;
  }
  const workerUrl = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${CFG.ver}/pdf.worker.min.js`;
  // Worker vía Blob: evita el bloqueo de workers cross-origin (también funciona abriendo el HTML con file://)
  pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([`importScripts("${workerUrl}");`], { type: 'text/javascript' }));
  const PDFJS_OPTS = {
    cMapUrl: `https://cdn.jsdelivr.net/npm/pdfjs-dist@${CFG.ver}/cmaps/`, cMapPacked: true,
    standardFontDataUrl: `https://cdn.jsdelivr.net/npm/pdfjs-dist@${CFG.ver}/standard_fonts/`
  };

  /* ---------- Estado ---------- */
  const S = {
    bytes: null, name: '', size: 0, doc: null, pages: [], dims: [],
    scale: 1, current: 1,
    sigs: new Map(), cache: null,              // firmas registradas {id -> {url, ratio}}
    raw: null, proc: null, procUrl: '',        // imagen original y firma procesada
    opts: { threshold: 30, sharpen: 35, ink: 'original' },
    placements: [], selectedId: null,          // {id,page,sigId,x,y,w,h,rot} en puntos PDF
    defaults: { widthPct: 25, rot: 0 },
    dragSig: false, result: null, resultDoc: null
  };
  const sel = () => S.placements.find(p => p.id === S.selectedId) || null;
  const getP = id => S.placements.find(p => p.id === id);

  /* ======================================================================
     Procesado de firma: quita fondo, limpia y afina los trazos
     ====================================================================== */
  const INK = { original: null, black: [18, 18, 24], blue: [20, 52, 170] };
  const smooth = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
  function boxBlur(src, w, h) {
    const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x; tmp[i] = (src[x > 0 ? i - 1 : i] + src[i] + src[x < w - 1 ? i + 1 : i]) / 3;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x; out[i] = (tmp[y > 0 ? i - w : i] + tmp[i] + tmp[y < h - 1 ? i + w : i]) / 3;
    }
    return out;
  }
  const SigProc = {
    process(img, { threshold, sharpen, ink }) {
      const sc = Math.min(1, CFG.sigMaxDim / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * sc)), h = Math.max(1, Math.round(img.naturalHeight * sc));
      const c = mk('canvas'); c.width = w; c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); ctx.drawImage(img, 0, 0, w, h);
      const im = ctx.getImageData(0, 0, w, h), d = im.data, n = w * h;

      // 1) Color del fondo (percentil alto por canal)
      const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
      for (let i = 0; i < n; i++) { hist[0][d[i * 4]]++; hist[1][d[i * 4 + 1]]++; hist[2][d[i * 4 + 2]]++; }
      const bg = hist.map(hs => { let acc = 0, v = 255; for (; v > 0; v--) { acc += hs[v]; if (acc >= n * 0.15) break; } return Math.max(v, 110); });

      // 2) Opacidad según cuánto se oscurece cada pixel respecto al fondo
      const a0 = new Float32Array(n), a1 = new Float32Array(n);
      const lo = threshold / 100 * 0.45, hi = lo + 0.35;
      for (let i = 0; i < n; i++) {
        const r = Math.min(1, d[i * 4] / bg[0]), g = Math.min(1, d[i * 4 + 1] / bg[1]), b = Math.min(1, d[i * 4 + 2] / bg[2]);
        a0[i] = 1 - Math.min(r, g, b);
        a1[i] = smooth(lo, hi, a0[i]);
      }

      // 3) Nitidez ligera (unsharp mask sobre el canal alfa)
      const s = sharpen / 100; let af = a1;
      if (s > 0) {
        const bl = boxBlur(a1, w, h), amt = s * 1.5, gain = 1 + s * 0.4;
        af = new Float32Array(n);
        for (let i = 0; i < n; i++) af[i] = clamp((a1[i] + amt * (a1[i] - bl[i])) * gain, 0, 1);
      }

      // 4) Color de tinta + recorte al área con trazos
      const col = INK[ink]; let minX = w, minY = h, maxX = -1, maxY = -1;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x, o = i * 4, a = af[i];
        if (a > 0.04) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
        if (col) { d[o] = col[0]; d[o + 1] = col[1]; d[o + 2] = col[2]; }
        else {
          const k = a0[i];
          if (k > 0.02) for (let ch = 0; ch < 3; ch++) d[o + ch] = clamp((d[o + ch] - bg[ch] * (1 - k)) / k, 0, 255);
          else { d[o] = d[o + 1] = d[o + 2] = 20; }
        }
        d[o + 3] = Math.round(a * 255);
      }
      if (maxX < 0) return null;
      ctx.putImageData(im, 0, 0);
      const pad = Math.round(Math.max(w, h) * 0.01) + 2;
      minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad); maxX = Math.min(w - 1, maxX + pad); maxY = Math.min(h - 1, maxY + pad);
      const cw = maxX - minX + 1, ch = maxY - minY + 1;
      const out = mk('canvas'); out.width = cw; out.height = ch;
      out.getContext('2d').drawImage(c, minX, minY, cw, ch, 0, 0, cw, ch);
      return out;
    }
  };

  /* ======================================================================
     Visor de PDF (páginas con render perezoso). Se reutiliza en la vista previa.
     ====================================================================== */
  class PdfViewer {
    constructor(box, scroller, { layers = false } = {}) {
      Object.assign(this, { box, scroller, layers, pages: [], dims: [], els: [], layerEls: [], st: [], scale: 1, io: null });
    }
    show(pages, dims, scale) { this.pages = pages; this.dims = dims; this.build(scale); }
    clear() {
      this.st.forEach(s => s.task && s.task.cancel());
      if (this.io) this.io.disconnect();
      this.box.replaceChildren(); this.els = []; this.layerEls = []; this.st = [];
    }
    destroy() { this.clear(); this.pages = []; this.dims = []; }
    build(scale) {
      this.clear(); this.scale = scale;
      // ancho mínimo explícito: centra páginas pequeñas y permite scroll horizontal con zoom alto
      this.box.style.minWidth = maxW(this.dims) * scale + 2 * (parseFloat(getComputedStyle(this.box).paddingLeft) || 0) + 'px';
      this.io = new IntersectionObserver(es => es.forEach(en => {
        const i = +en.target.dataset.i; en.isIntersecting ? this.render(i) : this.release(i);
      }), { root: this.scroller, rootMargin: '900px 0px' });
      this.dims.forEach((d, i) => {
        const p = mk('div', 'page'); p.dataset.i = i; p.dataset.n = `${i + 1}`;
        p.style.width = d.w * scale + 'px'; p.style.height = d.h * scale + 'px';
        const cv = mk('canvas'); p.append(cv);
        let layer = null; if (this.layers) { layer = mk('div', 'sig-layer'); p.append(layer); }
        this.box.append(p); this.els.push(p); this.layerEls.push(layer);
        this.st.push({ canvas: cv, done: false, busy: false, task: null });
        this.io.observe(p);
      });
    }
    async render(i) {
      const st = this.st[i]; if (!st || st.done || st.busy) return;
      st.busy = true; const page = this.pages[i], scale = this.scale;
      try {
        const dpr = Math.min(window.devicePixelRatio || 1, 2), vp = page.getViewport({ scale: scale * dpr });
        st.canvas.width = Math.floor(vp.width); st.canvas.height = Math.floor(vp.height);
        st.task = page.render({ canvasContext: st.canvas.getContext('2d'), viewport: vp });
        await st.task.promise; st.done = true;
      } catch (e) { if (!e || e.name !== 'RenderingCancelledException') console.error(e); }
      finally { st.busy = false; st.task = null; }
    }
    release(i) {
      const st = this.st[i]; if (!st) return;
      if (st.task) st.task.cancel();
      if (st.done) { st.canvas.width = st.canvas.height = 0; st.done = false; }
    }
    currentPage() {
      const r = this.scroller.getBoundingClientRect(), line = r.top + r.height * 0.4; let best = 0, bd = Infinity;
      this.els.forEach((p, i) => { const b = p.getBoundingClientRect(); const d = line < b.top ? b.top - line : line > b.bottom ? line - b.bottom : 0; if (d < bd) { bd = d; best = i; } });
      return best + 1;
    }
  }
  const main = new PdfViewer($('#pages'), $('#viewer'), { layers: true });
  const prev = new PdfViewer($('#previewPages'), $('#previewScroll'));

  /* ======================================================================
     Historial (deshacer / rehacer) sobre la lista de firmas colocadas
     ====================================================================== */
  const History = {
    undo: [], redo: [], present: '[]',
    snap: () => JSON.stringify(S.placements),
    reset() { this.undo = []; this.redo = []; this.present = this.snap(); },
    commit() {
      const now = this.snap(); if (now === this.present) { UI.update(); return; }
      this.undo.push(this.present); if (this.undo.length > 100) this.undo.shift();
      this.redo = []; this.present = now; UI.update();
    },
    apply(snap) {
      this.present = snap; S.placements = JSON.parse(snap);
      if (!sel()) S.selectedId = null;
      Editor.render(); UI.update();
    },
    doUndo() { if (!this.undo.length) return; this.redo.push(this.present); this.apply(this.undo.pop()); },
    doRedo() { if (!this.redo.length) return; this.undo.push(this.present); this.apply(this.redo.pop()); }
  };

  /* ======================================================================
     Editor de firmas sobre las páginas (arrastrar, redimensionar, eliminar)
     ====================================================================== */
  const Editor = {
    render() {
      main.layerEls.forEach(l => l && l.replaceChildren());
      S.placements.forEach(p => { const l = main.layerEls[p.page - 1]; if (l) l.append(this.build(p)); });
      UI.update();
    },
    style(n, p) {
      const k = S.scale;
      Object.assign(n.style, { left: p.x * k + 'px', top: p.y * k + 'px', width: p.w * k + 'px', height: p.h * k + 'px', transform: `rotate(${p.rot}deg)` });
    },
    build(p) {
      const n = mk('div', 'sig' + (p.id === S.selectedId ? ' selected' : '')); n.dataset.id = p.id;
      const img = new Image(); img.src = S.sigs.get(p.sigId).url; img.draggable = false; n.append(img);
      ['nw', 'ne', 'sw', 'se'].forEach(c => { const h = mk('span', 'handle ' + c); h.dataset.corner = c; n.append(h); });
      const del = mk('button', 'sig-del', '✕'); del.title = 'Eliminar firma';
      del.addEventListener('click', e => { e.stopPropagation(); this.remove(p.id); });
      n.append(del); this.style(n, p);
      n.addEventListener('pointerdown', e => this.down(e));
      return n;
    },
    select(id) {
      S.selectedId = id;
      document.querySelectorAll('.sig').forEach(n => n.classList.toggle('selected', n.dataset.id === id));
      UI.syncAdjust(); UI.update();
    },
    fit(p) {
      const d = S.dims[p.page - 1], r = p.h / p.w;
      if (p.w > d.w) { p.w = d.w; p.h = p.w * r; } if (p.h > d.h) { p.h = d.h; p.w = p.h / r; }
      p.x = clamp(p.x, 0, d.w - p.w); p.y = clamp(p.y, 0, d.h - p.h);
    },
    add(page, cx, cy) {
      const id = UI.ensureSig(); if (!id) return Toast.show('Primero sube tu firma.', 'warn');
      const d = S.dims[page - 1], sig = S.sigs.get(id);
      if (cx == null) { const c = this.viewCenter(page); cx = c.x; cy = c.y; }
      const w = d.w * S.defaults.widthPct / 100, h = w * sig.ratio;
      const p = { id: uid(), page, sigId: id, x: cx - w / 2, y: cy - h / 2, w, h, rot: S.defaults.rot };
      this.fit(p); S.placements.push(p); S.selectedId = p.id;
      this.render(); UI.syncAdjust(); History.commit();
    },
    viewCenter(page) {
      const k = S.scale, vr = $('#viewer').getBoundingClientRect(), pr = main.els[page - 1].getBoundingClientRect();
      return { x: (clamp(vr.left + vr.width / 2, pr.left, pr.right) - pr.left) / k, y: (clamp(vr.top + vr.height / 2, pr.top, pr.bottom) - pr.top) / k };
    },
    remove(id) { S.placements = S.placements.filter(p => p.id !== id); if (S.selectedId === id) S.selectedId = null; this.render(); UI.syncAdjust(); History.commit(); },

    drag: null,
    down(e) {
      if (e.target.classList.contains('sig-del') || (e.pointerType === 'mouse' && e.button !== 0)) return;
      const node = e.currentTarget, p = getP(node.dataset.id); if (!p) return;
      e.preventDefault(); e.stopPropagation(); this.select(p.id);
      node.setPointerCapture(e.pointerId);
      this.drag = { mode: e.target.dataset.corner ? 'resize' : 'move', corner: e.target.dataset.corner, id: p.id, node, sx: e.clientX, sy: e.clientY, orig: { ...p }, moved: false, pid: e.pointerId };
      node.onpointermove = ev => this.move(ev); node.onpointerup = node.onpointercancel = ev => this.up(ev);
    },
    move(e) {
      const D = this.drag; if (!D || e.pointerId !== D.pid) return;
      const k = S.scale, dx = (e.clientX - D.sx) / k, dy = (e.clientY - D.sy) / k, p = getP(D.id), o = D.orig;
      if (Math.abs(dx) + Math.abs(dy) > 0.5) D.moved = true;
      if (D.mode === 'move') { p.x = o.x + dx; p.y = o.y + dy; }
      else this.resize(p, o, dx, dy, D.corner);
      this.style(D.node, p); if (D.mode === 'resize') UI.syncAdjust();
    },
    // Redimensiona desde una esquina manteniendo proporción y la esquina opuesta fija (también con rotación)
    resize(p, o, dx, dy, corner) {
      const sx = corner.includes('e') ? 1 : -1, sy = corner.includes('s') ? 1 : -1, t = o.rot * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
      const lx = dx * c + dy * s, ly = -dx * s + dy * c, ratio = o.h / o.w, d = S.dims[o.page - 1];
      const w1 = o.w + sx * lx, w2 = (o.h + sy * ly) / ratio;
      let w = Math.abs(w1 - o.w) >= Math.abs(w2 - o.w) ? w1 : w2;
      w = clamp(w, CFG.minSigPt, Math.min(d.w, d.h / ratio)); const h = w * ratio;
      const cx = o.x + o.w / 2, cy = o.y + o.h / 2, ax = -sx * o.w / 2, ay = -sy * o.h / 2;
      const awx = cx + ax * c - ay * s, awy = cy + ax * s + ay * c, nax = -sx * w / 2, nay = -sy * h / 2;
      const ncx = awx - (nax * c - nay * s), ncy = awy - (nax * s + nay * c);
      p.w = w; p.h = h; p.x = ncx - w / 2; p.y = ncy - h / 2;
    },
    up(e) {
      const D = this.drag; if (!D || e.pointerId !== D.pid) return;
      const p = getP(D.id); D.node.onpointermove = D.node.onpointerup = D.node.onpointercancel = null; this.drag = null;
      if (D.mode === 'move' && D.moved) { // ¿cayó sobre otra página?
        const r = D.node.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const idx = main.els.findIndex(pe => { const b = pe.getBoundingClientRect(); return cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom; });
        if (idx >= 0 && idx + 1 !== p.page) {
          const b = main.els[idx].getBoundingClientRect(); p.page = idx + 1;
          p.x = (cx - b.left) / S.scale - p.w / 2; p.y = (cy - b.top) / S.scale - p.h / 2;
        }
      }
      this.fit(p); this.render(); UI.syncAdjust(); History.commit();
    }
  };

  /* ======================================================================
     Exportador: aplica las firmas con pdf-lib sobre una copia del original
     ====================================================================== */
  async function buildSignedPdf() {
    const { PDFDocument, degrees } = PDFLib;
    const out = await PDFDocument.load(S.bytes.slice(0), { ignoreEncryption: true, updateMetadata: false });
    const pdfPages = out.getPages(), embedded = new Map();
    for (const p of S.placements) {
      if (!embedded.has(p.sigId)) {
        const buf = await (await fetch(S.sigs.get(p.sigId).url)).arrayBuffer();
        embedded.set(p.sigId, await out.embedPng(buf));
      }
      const pg = S.pages[p.page - 1], vp = pg.getViewport({ scale: 1 }), R = ((pg.rotate % 360) + 360) % 360;
      const [ux, uy] = vp.convertToPdfPoint(p.x + p.w / 2, p.y + p.h / 2);   // centro en el espacio del PDF
      const phi = (-p.rot + R) * Math.PI / 180, hw = p.w / 2, hh = p.h / 2;  // giro antihorario en espacio PDF
      pdfPages[p.page - 1].drawImage(embedded.get(p.sigId), {
        x: ux + (-hw * Math.cos(phi) + hh * Math.sin(phi)), y: uy + (-hw * Math.sin(phi) - hh * Math.cos(phi)),
        width: p.w, height: p.h, rotate: degrees(phi * 180 / Math.PI)
      });
    }
    return await out.save();
  }

  /* ======================================================================
     Carga de archivos y validaciones
     ====================================================================== */
  const errMsg = e => {
    const n = e && e.name;
    if (n === 'PasswordException') return 'El PDF está protegido con contraseña. Quita la protección y vuelve a intentarlo.';
    if (n === 'InvalidPDFException' || n === 'FormatError') return 'El archivo está dañado o no es un PDF válido.';
    return (e && e.message) || 'Error desconocido.';
  };

  async function loadPdf(file) {
    if (!file) return;
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') return Toast.show('Archivo no compatible: selecciona un PDF.', 'error');
    if (file.size > CFG.maxPdfMB * 1048576) return Toast.show(`El PDF supera ${CFG.maxPdfMB} MB.`, 'error');
    if (!(await file.slice(0, 1024).text()).includes('%PDF-')) return Toast.show('Archivo no compatible: no parece un PDF real.', 'error');
    if (S.placements.length && S.doc && !confirm('Se perderán las firmas colocadas en el documento actual. ¿Continuar?')) return;
    busy(true, 'Abriendo documento…');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const doc = await pdfjsLib.getDocument({ data: bytes.slice(0), ...PDFJS_OPTS }).promise;
      const pages = [], dims = [];
      for (let i = 1; i <= doc.numPages; i++) { const pg = await doc.getPage(i), vp = pg.getViewport({ scale: 1 }); pages.push(pg); dims.push({ w: vp.width, h: vp.height }); }
      if (S.doc) S.doc.destroy();
      Object.assign(S, { bytes, name: file.name, size: file.size, doc, pages, dims, current: 1, placements: [], selectedId: null });
      document.body.classList.add('has-doc'); History.reset();
      $('#docName').textContent = file.name; $('#docMeta').textContent = `${doc.numPages} pág. · ${fmtSize(file.size)}`; $('#docInfo').hidden = false;
      $('#pdfDrop').hidden = true;
      S.scale = clamp(($('#viewer').clientWidth - 64) / maxW(dims), CFG.minScale, 1.6);
      main.show(pages, dims, S.scale); $('#viewer').scrollTop = 0;
      Editor.render(); UI.syncAdjust(); UI.zoomLabel(); UI.update();
      Toast.show('Documento cargado. Ahora sube tu firma.', 'success');
    } catch (e) { console.error(e); Toast.show('No se pudo abrir el PDF: ' + errMsg(e), 'error', 7000); }
    finally { busy(false); }
  }

  const loadImage = url => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('No se pudo leer la imagen.')); i.src = url; });
  async function loadSignature(file) {
    if (!file) return;
    if (!/\.(png|jpe?g)$/i.test(file.name) && !/^image\/(png|jpeg)$/.test(file.type)) return Toast.show('Formato no compatible: usa PNG, JPG o JPEG.', 'error');
    if (file.size > CFG.maxImgMB * 1048576) return Toast.show(`La imagen supera ${CFG.maxImgMB} MB.`, 'error');
    const h = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    const okPng = h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47, okJpg = h[0] === 0xff && h[1] === 0xd8;
    if (!okPng && !okJpg) return Toast.show('El archivo no es una imagen PNG/JPG válida.', 'error');
    const url = URL.createObjectURL(file);
    try { S.raw = await loadImage(url); } catch (e) { return Toast.show(e.message, 'error'); } finally { URL.revokeObjectURL(url); }
    UI.process();
    if (!S.proc) Toast.show('No se detectaron trazos en la imagen.', 'warn');
  }

  /* ======================================================================
     Interfaz
     ====================================================================== */
  const UI = {
    raf: 0,
    queueProcess() { cancelAnimationFrame(this.raf); this.raf = requestAnimationFrame(() => this.process()); },
    process() {
      if (!S.raw) return;
      const c = SigProc.process(S.raw, S.opts);
      $('#sigWarn').hidden = !!c;
      if (!c) { S.proc = null; S.procUrl = ''; this.update(); return; }
      S.proc = c; S.procUrl = c.toDataURL('image/png'); $('#sigPreviewImg').src = S.procUrl; this.update();
    },
    ensureSig() {
      if (!S.proc) return null;
      if (S.cache && S.cache.url === S.procUrl) return S.cache.id;
      const id = uid(); S.sigs.set(id, { url: S.procUrl, ratio: S.proc.height / S.proc.width }); S.cache = { url: S.procUrl, id }; return id;
    },
    zoomLabel() { $('#zoomLabel').textContent = Math.round(S.scale * 100) + '%'; },
    syncAdjust() {
      const p = sel(), size = p ? p.w / S.dims[p.page - 1].w * 100 : S.defaults.widthPct, rot = p ? p.rot : S.defaults.rot;
      $('#rngSize').value = Math.round(size); $('#valSize').textContent = Math.round(size) + '%';
      $('#rngRot').value = Math.round(rot); $('#valRot').textContent = Math.round(rot) + '°';
      $('#adjustLabel').textContent = p ? `Firma seleccionada · página ${p.page}` : 'Valores para nuevas firmas';
    },
    update() {
      const doc = !!S.doc, n = S.placements.length, p = sel();
      $('#btnUndo').disabled = !History.undo.length; $('#btnRedo').disabled = !History.redo.length;
      ['btnPrev', 'btnNext', 'pageInput', 'btnZoomIn', 'btnZoomOut', 'btnFit', 'btnReset'].forEach(id => $('#' + id).disabled = !doc);
      $('#btnConfirm').disabled = !doc || !n;
      $('#btnAddSig').disabled = !(doc && S.proc); $('#btnAddSig').textContent = `Añadir a la página ${S.current}`;
      $('#btnClearAll').disabled = !n; $('#sigCount').textContent = n;
      $('#btnDeleteSig').disabled = !p; $('#btnReplaceSig').disabled = !(p && S.proc);
      $('#sigPanel').hidden = !S.raw; $('#sigDrop').hidden = !!S.raw;
      $('#pageTotal').textContent = doc ? S.dims.length : 0; $('#pageInput').max = S.dims.length || 1;
      if (document.activeElement !== $('#pageInput')) $('#pageInput').value = S.current;
    }
  };

  function setScale(ns) {
    ns = clamp(ns, CFG.minScale, CFG.maxScale); if (!S.doc || Math.abs(ns - S.scale) < 0.001) return;
    const v = $('#viewer'), ry = v.scrollTop / Math.max(1, v.scrollHeight), rx = v.scrollLeft / Math.max(1, v.scrollWidth);
    S.scale = ns; main.build(ns); Editor.render();
    v.scrollTop = ry * v.scrollHeight; v.scrollLeft = rx * v.scrollWidth; UI.zoomLabel();
  }
  const fitWidth = () => setScale(($('#viewer').clientWidth - 64) / maxW(S.dims));
  function goTo(n) { if (!S.doc) return; n = clamp(Math.round(n) || 1, 1, S.dims.length); S.current = n; main.els[n - 1].scrollIntoView({ behavior: 'smooth', block: 'start' }); UI.update(); }

  /* ---------- Confirmar, vista previa y descarga ---------- */
  async function confirmSign() {
    if (!S.doc) return;
    if (!S.placements.length) return Toast.show('Añade al menos una firma antes de confirmar.', 'warn');
    busy(true, 'Aplicando firmas…');
    try {
      S.result = await buildSignedPdf();
      const doc = await pdfjsLib.getDocument({ data: S.result.slice(0), ...PDFJS_OPTS }).promise;
      const pages = [], dims = [];
      for (let i = 1; i <= doc.numPages; i++) { const pg = await doc.getPage(i), vp = pg.getViewport({ scale: 1 }); pages.push(pg); dims.push({ w: vp.width, h: vp.height }); }
      if (S.resultDoc) S.resultDoc.destroy(); S.resultDoc = doc;
      $('#modal').classList.add('on'); $('#modal').setAttribute('aria-hidden', 'false');
      const sc = clamp(($('#previewScroll').clientWidth - 48) / maxW(dims), 0.3, 1.4);
      prev.show(pages, dims, sc); $('#previewScroll').scrollTop = 0;
    } catch (e) { console.error(e); Toast.show('No se pudo generar el PDF firmado: ' + errMsg(e), 'error', 7000); }
    finally { busy(false); }
  }
  function closeModal() { $('#modal').classList.remove('on'); $('#modal').setAttribute('aria-hidden', 'true'); setTimeout(() => { prev.destroy(); if (S.resultDoc) { S.resultDoc.destroy(); S.resultDoc = null; } }, 300); }
  function download() {
    if (!S.result) return;
    const a = mk('a'); a.href = URL.createObjectURL(new Blob([S.result], { type: 'application/pdf' }));
    a.download = S.name.replace(/\.pdf$/i, '') + '-firmado.pdf'; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000); Toast.show('PDF firmado descargado. El original no se modificó.', 'success');
  }
  function resetAll() {
    if (S.placements.length && !confirm('Se descartarán las firmas colocadas. ¿Cargar otro documento?')) return;
    main.destroy(); if (S.doc) S.doc.destroy();
    Object.assign(S, { bytes: null, name: '', doc: null, pages: [], dims: [], placements: [], selectedId: null, current: 1, scale: 1, result: null });
    History.reset(); document.body.classList.remove('has-doc');
    $('#docInfo').hidden = true; $('#pdfDrop').hidden = false; UI.zoomLabel(); UI.syncAdjust(); UI.update();
  }

  /* ---------- Enlaces de eventos ---------- */
  function setupDrop(zone, input, handler) {
    input.addEventListener('change', () => { handler(input.files[0]); input.value = ''; });
    zone.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    ['dragenter', 'dragover'].forEach(t => zone.addEventListener(t, e => { e.preventDefault(); zone.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(t => zone.addEventListener(t, () => zone.classList.remove('over')));
    zone.addEventListener('drop', e => { e.preventDefault(); handler(e.dataTransfer.files[0]); });
  }
  setupDrop($('#pdfDrop'), $('#pdfInput'), loadPdf);
  setupDrop($('#pdfDrop2'), $('#pdfInput2'), loadPdf);
  setupDrop($('#sigDrop'), $('#sigInput'), loadSignature);
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', e => { if (!e.target.closest || !e.target.closest('.drop,#pages')) e.preventDefault(); });

  $('#btnUndo').onclick = () => History.doUndo();
  $('#btnRedo').onclick = () => History.doRedo();
  $('#btnPrev').onclick = () => goTo(S.current - 1);
  $('#btnNext').onclick = () => goTo(S.current + 1);
  $('#pageInput').onchange = e => goTo(+e.target.value);
  $('#btnZoomIn').onclick = () => setScale(S.scale * 1.2);
  $('#btnZoomOut').onclick = () => setScale(S.scale / 1.2);
  $('#btnFit').onclick = fitWidth;
  $('#btnReset').onclick = resetAll;
  $('#btnConfirm').onclick = confirmSign;
  $('#btnBack').onclick = $('#btnCloseModal').onclick = closeModal;
  $('#btnDownload').onclick = download;
  $('#modal').addEventListener('pointerdown', e => { if (e.target.id === 'modal') closeModal(); });

  $('#btnAddSig').onclick = () => Editor.add(S.current);
  $('#btnChangeSig').onclick = () => $('#sigInput').click();
  $('#btnRemoveSig').onclick = () => { S.raw = null; S.proc = null; S.procUrl = ''; UI.update(); };
  $('#optThreshold').oninput = e => { S.opts.threshold = +e.target.value; $('#valThr').textContent = e.target.value; UI.queueProcess(); };
  $('#optSharpen').oninput = e => { S.opts.sharpen = +e.target.value; $('#valSharp').textContent = e.target.value; UI.queueProcess(); };
  document.querySelectorAll('input[name=ink]').forEach(r => r.onchange = () => { S.opts.ink = r.value; UI.queueProcess(); });
  $('#sigPreviewImg').addEventListener('dragstart', e => { S.dragSig = true; e.dataTransfer.setData('text/plain', 'firma'); e.dataTransfer.effectAllowed = 'copy'; });
  $('#sigPreviewImg').addEventListener('dragend', () => { S.dragSig = false; });

  // Tamaño / orientación: actúan sobre la firma seleccionada o sobre los valores por defecto
  $('#rngSize').oninput = e => {
    const v = +e.target.value, p = sel();
    if (p) { const cx = p.x + p.w / 2, cy = p.y + p.h / 2, r = p.h / p.w; p.w = S.dims[p.page - 1].w * v / 100; p.h = p.w * r; p.x = cx - p.w / 2; p.y = cy - p.h / 2; Editor.fit(p); const n = document.querySelector(`.sig[data-id="${p.id}"]`); if (n) Editor.style(n, p); }
    else S.defaults.widthPct = v;
    $('#valSize').textContent = v + '%';
  };
  $('#rngRot').oninput = e => {
    const v = +e.target.value, p = sel();
    if (p) { p.rot = v; const n = document.querySelector(`.sig[data-id="${p.id}"]`); if (n) Editor.style(n, p); } else S.defaults.rot = v;
    $('#valRot').textContent = v + '°';
  };
  $('#rngSize').onchange = $('#rngRot').onchange = () => History.commit();

  $('#btnReplaceSig').onclick = () => {
    const p = sel(), id = UI.ensureSig(); if (!p || !id) return;
    const cx = p.x + p.w / 2, cy = p.y + p.h / 2; p.sigId = id; p.h = p.w * S.sigs.get(id).ratio; p.x = cx - p.w / 2; p.y = cy - p.h / 2;
    Editor.fit(p); Editor.render(); History.commit(); Toast.show('Firma reemplazada.', 'success', 2500);
  };
  $('#btnDeleteSig').onclick = () => { if (S.selectedId) Editor.remove(S.selectedId); };
  $('#btnClearAll').onclick = () => {
    const n = S.placements.length; if (!n) return;
    S.placements = []; S.selectedId = null; Editor.render(); UI.syncAdjust(); History.commit();
    Toast.show(`Se eliminaron ${n} firma(s). Puedes deshacer con Ctrl+Z.`, 'info');
  };

  // Soltar la firma (arrastrada desde el panel) sobre una página
  const pagesBox = $('#pages');
  pagesBox.addEventListener('dragover', e => { if (S.dragSig) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  pagesBox.addEventListener('drop', e => {
    if (!S.dragSig) return; e.preventDefault(); S.dragSig = false;
    const pe = e.target.closest('.page'); if (!pe) return;
    const r = pe.getBoundingClientRect(); Editor.add(+pe.dataset.i + 1, (e.clientX - r.left) / S.scale, (e.clientY - r.top) / S.scale);
  });

  // Visor: página actual, zoom con Ctrl+rueda, deseleccionar
  const viewer = $('#viewer'); let scrollRaf = 0, pending = null;
  viewer.addEventListener('scroll', () => {
    cancelAnimationFrame(scrollRaf);
    scrollRaf = requestAnimationFrame(() => { if (!S.doc) return; const c = main.currentPage(); if (c !== S.current) { S.current = c; UI.update(); } });
  });
  viewer.addEventListener('wheel', e => {
    if (!(e.ctrlKey || e.metaKey) || !S.doc) return; e.preventDefault();
    pending = (pending || S.scale) * (e.deltaY < 0 ? 1.1 : 1 / 1.1);
    clearTimeout(viewer._t); viewer._t = setTimeout(() => { setScale(pending); pending = null; }, 60);
  }, { passive: false });
  viewer.addEventListener('pointerdown', e => { if (!e.target.closest('.sig') && S.selectedId) Editor.select(null); });

  // Atajos de teclado
  document.addEventListener('keydown', e => {
    if (e.target.matches && e.target.matches('input[type=number],input[type=text]')) return;
    if ($('#modal').classList.contains('on')) { if (e.key === 'Escape') closeModal(); return; }
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? History.doRedo() : History.doUndo(); }
    else if (mod && k === 'y') { e.preventDefault(); History.doRedo(); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && S.selectedId) { e.preventDefault(); Editor.remove(S.selectedId); }
    else if (e.key === 'Escape') Editor.select(null);
    else if (S.selectedId && e.key.startsWith('Arrow') && !e.target.matches('input')) {
      e.preventDefault(); const p = sel(), st = e.shiftKey ? 10 : 1;
      p.x += e.key === 'ArrowRight' ? st : e.key === 'ArrowLeft' ? -st : 0; p.y += e.key === 'ArrowDown' ? st : e.key === 'ArrowUp' ? -st : 0;
      Editor.fit(p); const n = document.querySelector(`.sig[data-id="${p.id}"]`); if (n) Editor.style(n, p);
      clearTimeout(Editor._nt); Editor._nt = setTimeout(() => History.commit(), 400);
    }
  });

  UI.update(); UI.syncAdjust();
  window.__firma = { S, buildSignedPdf };   // útil para depurar desde la consola
})();
