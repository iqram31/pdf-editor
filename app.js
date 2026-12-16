// PDF Editor — semua proses berjalan di browser. Tidak ada file yang dikirim ke server.
// Tampilan halaman: pdf.js. Penulisan PDF hasil edit: pdf-lib.
//
// Koordinat objek (item) disimpan dalam satuan "point" PDF (1/72 inci), relatif ke
// pojok kiri-atas halaman sebagaimana tampil (sudah termasuk rotasi). Di layar dikali zoom.

import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdfjs/pdf.worker.min.mjs';
const { PDFDocument, rgb, degrees, StandardFonts, LineCapStyle } = window.PDFLib;

// ---------------------------------------------------------------- konstanta

const FONTS = {
  helv:    { css: 'Arial, Helvetica, sans-serif',              baseline: 0.947, pdf: [StandardFonts.Helvetica, StandardFonts.HelveticaBold] },
  times:   { css: '"Times New Roman", Times, serif',           baseline: 0.937, pdf: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold] },
  courier: { css: '"Courier New", Courier, monospace',         baseline: 0.866, pdf: [StandardFonts.Courier, StandardFonts.CourierBold] },
};
const LINE_HEIGHT = 1.2;
const ZOOMS = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const HISTORY_LIMIT = 60;

const HINTS = {
  select: 'Klik objek untuk memilih, seret untuk memindah. Klik dua kali pada teks untuk mengedit. Delete untuk menghapus, panah untuk menggeser.',
  text: 'Klik di halaman untuk menambah teks. Klik teks yang sudah ada untuk mengeditnya.',
  whiteout: 'Seret untuk membuat kotak penutup (misalnya menutupi tulisan lama, lalu tulis teks baru di atasnya).',
  highlight: 'Seret di atas tulisan untuk memberi highlight.',
  draw: 'Tahan dan seret untuk mencoret / menggambar bebas.',
  place: 'Klik di halaman untuk menaruh gambar. Esc untuk batal.',
};

// ---------------------------------------------------------------- state

const state = {
  sources: [],   // { name, bytes: Uint8Array, doc: PDFDocumentProxy }
  pages: [],     // { id, src, index, pdfRot, baseW, baseH, rot, items: [] }
  zoom: 1,
  tool: 'select',
  selected: null,
  pending: null, // gambar yang menunggu ditaruh: { img, w, h }
  style: {
    font: 'helv', size: 16, bold: false, stroke: 3,
    textColor: '#000000', drawColor: '#d32f2f', boxColor: '#ffffff', hlColor: '#ffeb3b',
  },
};
const images = {};                // id -> { url, mime, w, h }
const history = { undo: [], redo: [] };
const pdfPageCache = new Map();   // "src:index" -> Promise<PDFPageProxy>
const canvasCache = new Map();    // page id -> canvas
let uid = 1;
const newId = (p = 'i') => p + (uid++).toString(36) + Date.now().toString(36).slice(-3);

// ---------------------------------------------------------------- helper DOM

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
function el(tag, cls, attrs = {}) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

let toastTimer;
function toast(msg, isError = false, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', isError);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

// ---------------------------------------------------------------- model helper

const pageById = (id) => state.pages.find((p) => p.id === id);
function findItem(id) {
  for (const p of state.pages) {
    const it = p.items.find((i) => i.id === id);
    if (it) return { page: p, item: it };
  }
  return null;
}
function dims(p) {
  return p.rot % 180 === 0 ? [p.baseW, p.baseH] : [p.baseH, p.baseW];
}
function getPdfPage(p) {
  const key = p.src + ':' + p.index;
  if (!pdfPageCache.has(key)) pdfPageCache.set(key, state.sources[p.src].doc.getPage(p.index + 1));
  return pdfPageCache.get(key);
}

// ---------------------------------------------------------------- history

function snapshot() {
  history.undo.push(structuredClone(state.pages));
  if (history.undo.length > HISTORY_LIMIT) history.undo.shift();
  history.redo = [];
  updateButtons();
}
function undo() {
  if (!history.undo.length) return;
  history.redo.push(structuredClone(state.pages));
  state.pages = history.undo.pop();
  state.selected = null;
  renderAll();
}
function redo() {
  if (!history.redo.length) return;
  history.undo.push(structuredClone(state.pages));
  state.pages = history.redo.pop();
  state.selected = null;
  renderAll();
}

// ---------------------------------------------------------------- buka file

function isPdf(bytes) {
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46; // %PDF
}

async function openPdfjs(bytes, name) {
  const task = pdfjsLib.getDocument({
    data: bytes.slice(), // pdf.js memindahkan buffer ke worker, jadi kirim salinan
    cMapUrl: './vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: './vendor/pdfjs/standard_fonts/',
  });
  task.onPassword = (update, reason) => {
    const pw = prompt(reason === 2 ? 'Password salah, coba lagi:' : `"${name}" dikunci. Masukkan password:`);
    if (pw === null) task.destroy(); else update(pw);
  };
  return task.promise;
}

async function loadFiles(files, append) {
  for (const file of files) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!isPdf(bytes)) { toast(`"${file.name}" bukan file PDF.`, true); continue; }
      const doc = await openPdfjs(bytes, file.name);

      if (!append) {
        for (const s of state.sources) s.doc.destroy();
        state.sources = []; state.pages = []; state.selected = null; state.pending = null;
        history.undo = []; history.redo = [];
        pdfPageCache.clear(); canvasCache.clear();
        state.zoom = 0; // dihitung ulang (fit lebar) setelah halaman dimuat
      } else {
        snapshot();
      }

      const src = state.sources.push({ name: file.name, bytes, doc }) - 1;
      for (let i = 0; i < doc.numPages; i++) {
        const pg = await doc.getPage(i + 1);
        pdfPageCache.set(src + ':' + i, Promise.resolve(pg));
        const vp = pg.getViewport({ scale: 1 });
        state.pages.push({ id: newId('p'), src, index: i, pdfRot: pg.rotate, baseW: vp.width, baseH: vp.height, rot: 0, items: [] });
      }
      if (!state.zoom) state.zoom = fitZoom();
      document.title = `${state.sources[0].name} — PDF Editor`;
      if (append) toast(`${doc.numPages} halaman dari "${file.name}" ditambahkan di akhir.`);
      append = true; // file berikutnya (kalau multi) digabung
    } catch (err) {
      if (err?.name === 'PasswordException' || /destroyed/i.test(err?.message)) continue;
      console.error(err);
      toast(`Gagal membuka "${file.name}": ${err.message || err}`, true, 4000);
    }
  }
  setTool('select');
  renderAll();
}

function fitZoom() {
  const avail = $('#viewer').clientWidth - 56;
  const maxW = Math.max(...state.pages.map((p) => dims(p)[0]), 1);
  return Math.max(0.3, Math.min(2, avail / maxW));
}

// ---------------------------------------------------------------- render halaman

const observer = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const p = pageById(e.target.dataset.id);
    if (p) renderCanvas(p, e.target);
  }
}, { root: $('#viewer'), rootMargin: '600px 0px' });

function renderAll() {
  const container = $('#pages');
  observer.disconnect();
  container.innerHTML = '';
  $('#empty').hidden = state.pages.length > 0;
  const z = state.zoom;

  state.pages.forEach((p, i) => {
    const wrap = el('div', 'page-wrap');
    const bar = el('div', 'page-bar');
    bar.innerHTML = `<span>Halaman ${i + 1} / ${state.pages.length}</span>
      <span class="btns">
        <button data-act="rotl" title="Putar ke kiri">⟲</button>
        <button data-act="rotr" title="Putar ke kanan">⟳</button>
        <button data-act="up" title="Pindah ke atas" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button data-act="down" title="Pindah ke bawah" ${i === state.pages.length - 1 ? 'disabled' : ''}>↓</button>
        <button data-act="del" class="del" title="Hapus halaman">🗑</button>
      </span>`;
    bar.dataset.id = p.id;

    const [w, h] = dims(p);
    const pageEl = el('div', 'page');
    pageEl.dataset.id = p.id;
    pageEl.style.width = w * z + 'px';
    pageEl.style.height = h * z + 'px';

    let canvas = canvasCache.get(p.id);
    if (!canvas) { canvas = el('canvas'); canvasCache.set(p.id, canvas); }
    const layer = el('div', 'layer t-' + state.tool);
    layer.dataset.id = p.id;
    pageEl.append(canvas, layer);
    wrap.append(bar, pageEl);
    container.append(wrap);
    renderItems(p);
    observer.observe(pageEl);
  });

  // buang canvas milik halaman yang sudah tidak ada
  for (const id of canvasCache.keys()) if (!pageById(id)) canvasCache.delete(id);
  updateButtons();
  updateProps();
}

async function renderCanvas(p, pageEl) {
  const canvas = canvasCache.get(p.id);
  const dpr = window.devicePixelRatio || 1;
  const key = `${state.zoom}|${p.rot}|${dpr}`;
  if (canvas.dataset.key === key) return;
  canvas.dataset.key = key;
  const pg = await getPdfPage(p);
  const vp = pg.getViewport({ scale: state.zoom * dpr, rotation: (p.pdfRot + p.rot) % 360 });
  if (canvas._task) canvas._task.cancel();
  // render ke canvas sementara dulu supaya tidak berkedip
  const off = document.createElement('canvas');
  off.width = Math.floor(vp.width);
  off.height = Math.floor(vp.height);
  const task = pg.render({ canvasContext: off.getContext('2d'), viewport: vp });
  canvas._task = task;
  try {
    await task.promise;
    canvas.width = off.width;
    canvas.height = off.height;
    canvas.getContext('2d').drawImage(off, 0, 0);
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException') console.error(err);
  } finally {
    if (canvas._task === task) canvas._task = null;
  }
}

function layerOf(p) { return document.querySelector(`.layer[data-id="${p.id}"]`); }

function renderItems(p) {
  const layer = layerOf(p);
  if (!layer) return;
  layer.innerHTML = '';
  for (const it of p.items) layer.append(itemEl(it));
  // ukur teks agar rotasi/seleksi tahu ukurannya
  for (const it of p.items) if (it.type === 'text') measureText(it);
}

function itemNode(id) { return document.querySelector(`.item[data-id="${id}"]`); }

function measureText(it) {
  const n = itemNode(it.id);
  if (!n) return;
  it.w = n.offsetWidth / state.zoom;
  it.h = n.offsetHeight / state.zoom;
}

function placeNode(n, it) {
  const z = state.zoom;
  n.style.left = it.x * z + 'px';
  n.style.top = it.y * z + 'px';
  if (it.type !== 'text') {
    n.style.width = it.w * z + 'px';
    n.style.height = it.h * z + 'px';
  }
}

function itemEl(it) {
  const z = state.zoom;
  const n = el('div', `item ${it.type}`);
  n.dataset.id = it.id;
  if (it.type === 'text') {
    n.textContent = it.text;
    Object.assign(n.style, {
      fontFamily: FONTS[it.font].css,
      fontSize: it.size * z + 'px',
      fontWeight: it.bold ? '700' : '400',
      color: it.color,
    });
    n.spellcheck = false;
  } else if (it.type === 'image') {
    const img = el('img', '', { alt: '', draggable: 'false' });
    img.src = images[it.img].url;
    n.append(img);
  } else if (it.type === 'rect') {
    n.style.background = it.color;
    n.style.opacity = it.opacity;
    if (it.opacity === 1 && it.color.toLowerCase() === '#ffffff') n.classList.add('white');
    if (it.opacity < 1) n.style.mixBlendMode = 'multiply';
  } else if (it.type === 'draw') {
    n.innerHTML = drawSvg(it);
  }
  placeNode(n, it);
  decorate(n, it);
  return n;
}

function drawSvg(it) {
  const pts = it.points.map(([x, y]) => `${x},${y}`).join(' ');
  return `<svg viewBox="0 0 ${it.w} ${it.h}" preserveAspectRatio="none">
    <polyline points="${pts}" fill="none" stroke="${it.color}" stroke-width="${it.width}"
      stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

// ---------------------------------------------------------------- seleksi & properti

function setSelected(id) {
  const prev = state.selected;
  state.selected = id;
  for (const sid of new Set([prev, id])) {
    if (!sid) continue;
    const f = findItem(sid);
    const n = itemNode(sid);
    if (f && n) decorate(n, f.item);
  }
  updateProps();
}

function decorate(n, it) {
  const sel = it.id === state.selected;
  n.classList.toggle('selected', sel);
  n.querySelector(':scope > .handle')?.remove();
  if (sel && (it.type === 'image' || it.type === 'rect')) n.append(el('div', 'handle'));
}

function selectedItem() {
  return state.selected ? findItem(state.selected)?.item : null;
}

// kunci warna di state.style yang sedang relevan
function colorKey(it = selectedItem()) {
  if (it) {
    if (it.type === 'text') return 'textColor';
    if (it.type === 'draw') return 'drawColor';
    if (it.type === 'rect') return it.opacity < 1 ? 'hlColor' : 'boxColor';
    return null;
  }
  return { text: 'textColor', draw: 'drawColor', whiteout: 'boxColor', highlight: 'hlColor' }[state.tool] || null;
}

function updateProps() {
  const it = selectedItem();
  const showText = it ? it.type === 'text' : state.tool === 'text';
  const showStroke = it ? it.type === 'draw' : state.tool === 'draw';
  const ck = colorKey(it);
  for (const n of $$('.prop')) {
    const f = n.dataset.for;
    n.hidden = !(f === 'text' ? showText : f === 'stroke' ? showStroke : f === 'color' ? !!ck : !!it);
  }
  const s = state.style;
  $('#propFont').value = it?.type === 'text' ? it.font : s.font;
  $('#propSize').value = it?.type === 'text' ? it.size : s.size;
  $('#propBold').classList.toggle('on', it?.type === 'text' ? it.bold : s.bold);
  $('#propStroke').value = it?.type === 'draw' ? it.width : s.stroke;
  if (ck) $('#propColor').value = it ? it.color : s[ck];
}

function applyProp(fn) {
  const f = state.selected && findItem(state.selected);
  if (f) {
    snapshot();
    fn(f.item);
    renderItems(f.page);
  }
}

// ---------------------------------------------------------------- tools

function setTool(tool) {
  if (tool === 'image') { $('#fileImage').click(); return; }
  if (tool === 'sign') { openSignDialog(); return; }
  if (tool !== 'place') state.pending = null;
  state.tool = tool;
  for (const b of $$('.tool')) b.classList.toggle('active', b.dataset.tool === tool);
  for (const l of $$('.layer')) l.className = 'layer t-' + tool;
  $('#hint').textContent = state.pages.length ? HINTS[tool] || '' : '';
  if (tool !== 'select' && tool !== 'text') setSelected(null);
  updateProps();
}

function startPlacing(imgId) {
  const im = images[imgId];
  const maxW = 220;
  const scale = Math.min(1, maxW / im.w);
  state.pending = { img: imgId, w: im.w * scale, h: im.h * scale };
  setTool('place');
  for (const b of $$('.tool')) b.classList.remove('active');
}

// ---------------------------------------------------------------- interaksi pointer

function localPt(e, layer) {
  const r = layer.getBoundingClientRect();
  return { x: (e.clientX - r.left) / state.zoom, y: (e.clientY - r.top) / state.zoom };
}

function drag(e, layer, onMove, onUp) {
  e.preventDefault();
  const move = (ev) => onMove(localPt(ev, layer), ev);
  const up = (ev) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    onUp?.(localPt(ev, layer), ev);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

function onPointerDown(e) {
  const layer = e.target.closest('.layer');
  if (!layer || e.button !== 0) return;
  const node = e.target.closest('.item');
  if (node?.isContentEditable) return; // sedang mengetik
  if (document.activeElement?.isContentEditable) document.activeElement.blur();

  const p = pageById(layer.dataset.id);
  const pt = localPt(e, layer);
  const tool = state.tool;
  const f = node && findItem(node.dataset.id);

  if (e.target.closest('.handle') && f) return startResize(e, layer, f, pt);
  if (f && tool === 'text' && f.item.type === 'text') {
    e.preventDefault();
    setSelected(f.item.id);
    snapshot();
    return editText(f.item.id);
  }
  if (f && (tool === 'select' || tool === 'text')) return startMove(e, layer, f, pt);

  switch (tool) {
    case 'select': setSelected(null); break;
    case 'text': e.preventDefault(); createText(p, pt); break;
    case 'whiteout':
    case 'highlight': startRect(e, layer, p, pt, tool); break;
    case 'draw': startDraw(e, layer, p, pt); break;
    case 'place': placePending(p, pt); break;
  }
}

function startMove(e, layer, { page, item }, start) {
  setSelected(item.id);
  const ox = item.x, oy = item.y;
  let moved = false;
  drag(e, layer, (pt) => {
    const dx = pt.x - start.x, dy = pt.y - start.y;
    if (!moved && Math.hypot(dx, dy) * state.zoom < 3) return;
    if (!moved) { snapshot(); moved = true; }
    item.x = ox + dx;
    item.y = oy + dy;
    placeNode(itemNode(item.id), item);
  });
}

function startResize(e, layer, { item }, start) {
  snapshot();
  const ow = item.w, oh = item.h, ratio = item.w / item.h;
  drag(e, layer, (pt, ev) => {
    let w = Math.max(5, ow + pt.x - start.x);
    let h = Math.max(5, oh + pt.y - start.y);
    if (item.type === 'image' && !ev.shiftKey) h = w / ratio; // Shift = bebas
    item.w = w; item.h = h;
    placeNode(itemNode(item.id), item);
  });
}

function createText(p, pt) {
  snapshot();
  const s = state.style;
  const it = {
    id: newId(), type: 'text', x: pt.x, y: pt.y - s.size * LINE_HEIGHT / 2,
    text: '', font: s.font, size: s.size, bold: s.bold, color: s.textColor,
  };
  p.items.push(it);
  state.selected = it.id;
  renderItems(p);
  editText(it.id);
}

function editText(id) {
  const n = itemNode(id);
  const { page, item } = findItem(id);
  try { n.contentEditable = 'plaintext-only'; } catch { n.contentEditable = 'true'; }
  if (n.contentEditable !== 'plaintext-only') n.contentEditable = 'true';
  n.focus();
  const sel = getSelection();
  sel.selectAllChildren(n);
  sel.collapseToEnd();

  const onInput = () => { item.text = n.innerText.replace(/\n$/, ''); measureText(item); };
  const onKey = (ev) => { if (ev.key === 'Escape') n.blur(); };
  n.addEventListener('input', onInput);
  n.addEventListener('keydown', onKey);
  n.addEventListener('blur', () => {
    n.removeEventListener('input', onInput);
    n.removeEventListener('keydown', onKey);
    item.text = n.innerText.replace(/\n$/, '');
    if (!item.text.trim()) {
      page.items = page.items.filter((i) => i !== item);
      if (state.selected === id) state.selected = null;
      // buang snapshot "kosong" agar undo tidak perlu dua kali
      const last = history.undo[history.undo.length - 1];
      if (last && JSON.stringify(last) === JSON.stringify(state.pages)) history.undo.pop();
      updateButtons();
    }
    renderItems(page);
    updateProps();
  }, { once: true });
}

function startRect(e, layer, p, start, tool) {
  const ghost = el('div', 'ghost box');
  layer.append(ghost);
  const box = (pt) => ({
    x: Math.min(start.x, pt.x), y: Math.min(start.y, pt.y),
    w: Math.abs(pt.x - start.x), h: Math.abs(pt.y - start.y),
  });
  drag(e, layer, (pt) => {
    const b = box(pt), z = state.zoom;
    Object.assign(ghost.style, { left: b.x * z + 'px', top: b.y * z + 'px', width: b.w * z + 'px', height: b.h * z + 'px' });
  }, (pt) => {
    ghost.remove();
    const b = box(pt);
    if (b.w < 3 || b.h < 3) return;
    snapshot();
    const hl = tool === 'highlight';
    const it = { id: newId(), type: 'rect', ...b, color: hl ? state.style.hlColor : state.style.boxColor, opacity: hl ? 0.4 : 1 };
    p.items.push(it);
    state.selected = it.id;
    renderItems(p);
    updateProps();
  });
}

function startDraw(e, layer, p, start) {
  const pts = [[start.x, start.y]];
  const width = state.style.stroke, color = state.style.drawColor;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ghost');
  Object.assign(svg.style, { left: 0, top: 0, width: '100%', height: '100%' });
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  line.setAttribute('fill', 'none');
  line.setAttribute('stroke', color);
  line.setAttribute('stroke-width', width * state.zoom);
  line.setAttribute('stroke-linecap', 'round');
  line.setAttribute('stroke-linejoin', 'round');
  svg.append(line);
  layer.append(svg);
  const redraw = () => line.setAttribute('points', pts.map(([x, y]) => `${x * state.zoom},${y * state.zoom}`).join(' '));
  redraw();
  drag(e, layer, (pt) => {
    const [lx, ly] = pts[pts.length - 1];
    if (Math.hypot(pt.x - lx, pt.y - ly) * state.zoom < 1.5) return;
    pts.push([pt.x, pt.y]);
    redraw();
  }, () => {
    svg.remove();
    if (pts.length === 1) pts.push([pts[0][0] + 0.01, pts[0][1]]);
    const pad = width / 2 + 1;
    const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
    const x = Math.min(...xs) - pad, y = Math.min(...ys) - pad;
    const w = Math.max(...xs) + pad - x, h = Math.max(...ys) + pad - y;
    snapshot();
    p.items.push({ id: newId(), type: 'draw', x, y, w, h, color, width, points: pts.map(([a, b]) => [a - x, b - y]) });
    renderItems(p);
  });
}

function placePending(p, pt) {
  const { img, w, h } = state.pending;
  snapshot();
  const it = { id: newId(), type: 'image', img, x: pt.x - w / 2, y: pt.y - h / 2, w, h };
  p.items.push(it);
  state.pending = null;
  state.selected = it.id;
  setTool('select');
  renderItems(p);
  updateProps();
}

function deleteSelected() {
  const f = state.selected && findItem(state.selected);
  if (!f) return;
  snapshot();
  f.page.items = f.page.items.filter((i) => i !== f.item);
  state.selected = null;
  renderItems(f.page);
  updateProps();
}

// ---------------------------------------------------------------- operasi halaman

function rotateItemsCW(p) {
  const H = dims(p)[1];
  for (const it of p.items) {
    if (it.type === 'text' || it.type === 'image') {
      // objek tetap tegak, hanya posisinya yang ikut berputar
      const w = it.w || 0, h = it.h || 0;
      const cx = it.x + w / 2, cy = it.y + h / 2;
      it.x = H - cy - w / 2;
      it.y = cx - h / 2;
    } else {
      const { x, y, w, h } = it;
      it.x = H - (y + h); it.y = x; it.w = h; it.h = w;
      if (it.points) it.points = it.points.map(([rx, ry]) => [h - ry, rx]);
    }
  }
}

function pageAction(id, act) {
  const i = state.pages.findIndex((p) => p.id === id);
  const p = state.pages[i];
  if (!p) return;
  snapshot();
  if (act === 'rotr' || act === 'rotl') {
    const times = act === 'rotr' ? 1 : 3;
    for (let k = 0; k < times; k++) { rotateItemsCW(p); p.rot = (p.rot + 90) % 360; }
  } else if (act === 'up' && i > 0) {
    [state.pages[i - 1], state.pages[i]] = [state.pages[i], state.pages[i - 1]];
  } else if (act === 'down' && i < state.pages.length - 1) {
    [state.pages[i + 1], state.pages[i]] = [state.pages[i], state.pages[i + 1]];
  } else if (act === 'del') {
    state.pages.splice(i, 1);
    toast('Halaman dihapus. Tekan Ctrl+Z untuk membatalkan.');
  }
  state.selected = null;
  renderAll();
}

// ---------------------------------------------------------------- zoom

function setZoom(z) {
  const v = $('#viewer');
  const cx = (v.scrollLeft + v.clientWidth / 2) / v.scrollWidth;
  const cy = (v.scrollTop + v.clientHeight / 2) / v.scrollHeight;
  state.zoom = Math.max(0.3, Math.min(4, z));
  renderAll();
  v.scrollLeft = cx * v.scrollWidth - v.clientWidth / 2;
  v.scrollTop = cy * v.scrollHeight - v.clientHeight / 2;
}
function zoomStep(dir) {
  const z = state.zoom;
  const next = dir > 0 ? ZOOMS.find((v) => v > z + 0.001) : [...ZOOMS].reverse().find((v) => v < z - 0.001);
  setZoom(next ?? z);
}

// ---------------------------------------------------------------- gambar & tanda tangan

function loadImageEl(url) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('Gambar tidak bisa dibaca'));
    img.src = url;
  });
}
function readAsDataURL(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(file);
  });
}

async function addImageFile(file) {
  if (!state.pages.length) return toast('Buka PDF dulu sebelum menambah gambar.', true);
  try {
    let url = await readAsDataURL(file);
    const img = await loadImageEl(url);
    let mime = file.type;
    if (mime !== 'image/png' && mime !== 'image/jpeg') {
      // format lain (webp, gif, svg, ...) diubah ke PNG agar bisa disimpan ke PDF
      const c = document.createElement('canvas');
      c.width = img.naturalWidth || 600;
      c.height = img.naturalHeight || 400;
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      url = c.toDataURL('image/png');
      mime = 'image/png';
    }
    const id = newId('img');
    images[id] = { url, mime, w: img.naturalWidth || 600, h: img.naturalHeight || 400 };
    startPlacing(id);
  } catch (err) {
    toast(err.message, true);
  }
}

const sign = { ctx: null, drawing: false, color: '#111111', dirty: false };

function openSignDialog() {
  if (!state.pages.length) return;
  const dlg = $('#signDialog');
  dlg.showModal();
  const c = $('#signCanvas');
  const dpr = window.devicePixelRatio || 1;
  c.width = c.clientWidth * dpr;
  c.height = c.clientHeight * dpr;
  sign.ctx = c.getContext('2d');
  sign.ctx.scale(dpr, dpr);
  sign.ctx.lineCap = 'round';
  sign.ctx.lineJoin = 'round';
  sign.dirty = false;
}

function setupSignature() {
  const c = $('#signCanvas');
  let last = null;
  const pos = (e) => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  c.addEventListener('pointerdown', (e) => {
    c.setPointerCapture(e.pointerId);
    sign.drawing = true;
    last = pos(e);
    const ctx = sign.ctx;
    ctx.fillStyle = sign.color;
    ctx.beginPath(); ctx.arc(last[0], last[1], 1.3, 0, Math.PI * 2); ctx.fill();
    sign.dirty = true;
  });
  c.addEventListener('pointermove', (e) => {
    if (!sign.drawing) return;
    const p = pos(e);
    const ctx = sign.ctx;
    const speed = Math.hypot(p[0] - last[0], p[1] - last[1]);
    ctx.strokeStyle = sign.color;
    ctx.lineWidth = Math.max(1.4, 3.2 - speed * 0.08); // garis lebih tipis saat cepat
    ctx.beginPath(); ctx.moveTo(...last); ctx.lineTo(...p); ctx.stroke();
    last = p;
  });
  const stop = () => { sign.drawing = false; };
  c.addEventListener('pointerup', stop);
  c.addEventListener('pointercancel', stop);

  $('#signClear').onclick = () => { sign.ctx.clearRect(0, 0, c.width, c.height); sign.dirty = false; };
  for (const s of $$('.swatch')) {
    s.onclick = () => {
      sign.color = s.dataset.color;
      $$('.swatch').forEach((x) => x.classList.toggle('active', x === s));
    };
  }
  $('#signUse').onclick = () => {
    if (!sign.dirty) return toast('Tanda tangan masih kosong.', true);
    const trimmed = trimCanvas(c);
    $('#signDialog').close();
    if (!trimmed) return;
    const id = newId('img');
    const dpr = window.devicePixelRatio || 1;
    images[id] = { url: trimmed.toDataURL('image/png'), mime: 'image/png', w: trimmed.width / dpr, h: trimmed.height / dpr };
    // ukuran awal tanda tangan sekitar 160pt lebar
    const scale = Math.min(1, 160 / images[id].w);
    state.pending = { img: id, w: images[id].w * scale, h: images[id].h * scale };
    setTool('place');
    for (const b of $$('.tool')) b.classList.remove('active');
  };
}

function trimCanvas(c) {
  const { width, height } = c;
  const data = c.getContext('2d').getImageData(0, 0, width, height).data;
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  const pad = 6;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
  x1 = Math.min(width - 1, x1 + pad); y1 = Math.min(height - 1, y1 + pad);
  const out = document.createElement('canvas');
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext('2d').drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}

// ---------------------------------------------------------------- export PDF

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

// Font standar PDF hanya mendukung karakter WinAnsi (Latin). Karakter lain diganti "?".
function safeText(font, s, cache) {
  let out = '';
  for (const ch of s) {
    if (!cache.has(ch)) {
      try { font.encodeText(ch); cache.set(ch, ch); } catch { cache.set(ch, '?'); }
    }
    out += cache.get(ch);
  }
  return out;
}

async function buildPdf() {
  const out = await PDFDocument.create();
  const srcDocs = [];
  for (const s of state.sources) {
    try {
      srcDocs.push(await PDFDocument.load(s.bytes, { updateMetadata: false }));
    } catch (err) {
      if (/encrypt/i.test(err.message)) {
        throw new Error(`"${s.name}" terenkripsi/berpassword. Buka dulu proteksinya, lalu coba lagi.`);
      }
      throw err;
    }
  }

  const fonts = {};
  const charCache = new Map();
  const getFont = async (name, bold) => {
    const k = name + (bold ? 'B' : '');
    if (!fonts[k]) { fonts[k] = await out.embedFont(FONTS[name].pdf[bold ? 1 : 0]); charCache.set(k, new Map()); }
    return [fonts[k], charCache.get(k)];
  };
  const embedded = {};
  const getImage = async (id) => {
    if (!embedded[id]) {
      const im = images[id];
      const bytes = await (await fetch(im.url)).arrayBuffer();
      embedded[id] = im.mime === 'image/jpeg' ? await out.embedJpg(bytes) : await out.embedPng(bytes);
    }
    return embedded[id];
  };

  for (const p of state.pages) {
    const [page] = await out.copyPages(srcDocs[p.src], [p.index]);
    out.addPage(page);
    const totalRot = (p.pdfRot + p.rot) % 360;
    page.setRotation(degrees(totalRot));
    if (!p.items.length) continue;

    // viewport pdf.js tahu cara mengubah koordinat layar -> koordinat PDF (termasuk rotasi & cropbox)
    const vp = (await getPdfPage(p)).getViewport({ scale: 1, rotation: totalRot });
    const toPdf = (x, y) => vp.convertToPdfPoint(x, y);
    const rotate = degrees(totalRot);

    for (const it of p.items) {
      if (it.type === 'rect') {
        const [ax, ay] = toPdf(it.x, it.y);
        const [bx, by] = toPdf(it.x + it.w, it.y + it.h);
        page.drawRectangle({
          x: Math.min(ax, bx), y: Math.min(ay, by),
          width: Math.abs(bx - ax), height: Math.abs(by - ay),
          color: hexToRgb(it.color), opacity: it.opacity,
          blendMode: it.opacity < 1 ? 'Multiply' : undefined,
        });
      } else if (it.type === 'text') {
        const [font, cache] = await getFont(it.font, it.bold);
        const lines = it.text.split('\n');
        lines.forEach((line, i) => {
          if (!line) return;
          const [x, y] = toPdf(it.x, it.y + it.size * (i * LINE_HEIGHT + FONTS[it.font].baseline));
          page.drawText(safeText(font, line, cache), { x, y, size: it.size, font, color: hexToRgb(it.color), rotate });
        });
      } else if (it.type === 'image') {
        const img = await getImage(it.img);
        const [x, y] = toPdf(it.x, it.y + it.h); // pojok kiri-bawah di layar
        page.drawImage(img, { x, y, width: it.w, height: it.h, rotate });
      } else if (it.type === 'draw') {
        const color = hexToRgb(it.color);
        const pts = it.points.map(([rx, ry]) => toPdf(it.x + rx, it.y + ry));
        for (let k = 1; k < pts.length; k++) {
          page.drawLine({
            start: { x: pts[k - 1][0], y: pts[k - 1][1] },
            end: { x: pts[k][0], y: pts[k][1] },
            thickness: it.width, color, lineCap: LineCapStyle.Round,
          });
        }
      }
    }
  }
  return out.save();
}

async function download() {
  if (!state.pages.length) return toast('Tidak ada halaman untuk disimpan.', true);
  document.activeElement?.blur();
  const btn = $('#btnDownload');
  btn.disabled = true;
  btn.textContent = 'Menyiapkan…';
  try {
    const bytes = await buildPdf();
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const a = el('a');
    a.href = URL.createObjectURL(blob);
    a.download = state.sources[0].name.replace(/\.pdf$/i, '') + '-edited.pdf';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    toast('PDF berhasil disimpan.');
  } catch (err) {
    console.error(err);
    toast('Gagal menyimpan: ' + (err.message || err), true, 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Download PDF';
  }
}

// ---------------------------------------------------------------- tombol & keyboard

function updateButtons() {
  const has = state.pages.length > 0;
  const loaded = state.sources.length > 0;
  $('#btnAppend').disabled = !loaded;
  $('#btnDownload').disabled = !has;
  $('#btnUndo').disabled = !history.undo.length;
  $('#btnRedo').disabled = !history.redo.length;
  for (const id of ['#btnZoomOut', '#btnZoomIn', '#btnZoomFit']) $(id).disabled = !has;
  $('#btnZoomFit').textContent = Math.round(state.zoom * 100) + '%';
  $('#toolbar').classList.toggle('disabled', !has);
  $('#hint').textContent = has ? (HINTS[state.tool] || '') : '';
}

function bindUI() {
  $('#btnOpen').onclick = $('#btnOpen2').onclick = () => $('#filePdf').click();
  $('#btnAppend').onclick = () => $('#fileAppend').click();
  $('#filePdf').onchange = (e) => { if (e.target.files.length) loadFiles([e.target.files[0]], false); e.target.value = ''; };
  $('#fileAppend').onchange = (e) => { if (e.target.files.length) loadFiles([...e.target.files], true); e.target.value = ''; };
  $('#fileImage').onchange = (e) => { if (e.target.files[0]) addImageFile(e.target.files[0]); e.target.value = ''; };
  $('#btnUndo').onclick = undo;
  $('#btnRedo').onclick = redo;
  $('#btnZoomIn').onclick = () => zoomStep(1);
  $('#btnZoomOut').onclick = () => zoomStep(-1);
  $('#btnZoomFit').onclick = () => setZoom(fitZoom());
  $('#btnDownload').onclick = download;
  $('#btnDelItem').onclick = deleteSelected;

  for (const b of $$('.tool')) b.onclick = () => setTool(b.dataset.tool);

  $('#propFont').onchange = (e) => { state.style.font = e.target.value; applyProp((it) => { it.font = e.target.value; }); };
  $('#propSize').onchange = (e) => {
    const v = Math.max(4, Math.min(200, Number(e.target.value) || 16));
    state.style.size = v;
    applyProp((it) => { it.size = v; });
  };
  $('#propBold').onclick = () => {
    const it = selectedItem();
    const v = !(it?.type === 'text' ? it.bold : state.style.bold);
    state.style.bold = v;
    applyProp((i) => { i.bold = v; });
    updateProps();
  };
  $('#propStroke').onchange = (e) => {
    const v = Number(e.target.value);
    state.style.stroke = v;
    applyProp((it) => {
      if (it.type !== 'draw') return;
      // perbesar kotak pembatas sesuai ketebalan baru
      const d = (v - it.width) / 2;
      it.x -= d; it.y -= d; it.w += 2 * d; it.h += 2 * d;
      it.points = it.points.map(([x, y]) => [x + d, y + d]);
      it.width = v;
    });
  };
  $('#propColor').onchange = (e) => {
    const k = colorKey();
    if (k) state.style[k] = e.target.value;
    applyProp((it) => { it.color = e.target.value; });
  };

  $('#pages').addEventListener('pointerdown', onPointerDown);
  $('#pages').addEventListener('dblclick', (e) => {
    const node = e.target.closest('.item.text');
    if (!node || node.isContentEditable || state.tool !== 'select') return;
    snapshot();
    editText(node.dataset.id);
  });
  $('#pages').addEventListener('click', (e) => {
    const b = e.target.closest('.page-bar button');
    if (b) pageAction(b.closest('.page-bar').dataset.id, b.dataset.act);
  });

  document.addEventListener('keydown', (e) => {
    const t = e.target;
    const typing = t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName);
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z' && !typing) { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if (mod && e.key.toLowerCase() === 'y' && !typing) { e.preventDefault(); redo(); return; }
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); if (state.pages.length) download(); return; }
    if (typing || mod || $('#signDialog').open) return;
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected(); return; }
    if (e.key === 'Escape') { setSelected(null); if (state.tool !== 'select') setTool('select'); return; }
    if (e.key.startsWith('Arrow') && state.selected) {
      e.preventDefault();
      const f = findItem(state.selected);
      const step = e.shiftKey ? 10 : 1;
      snapshot();
      if (e.key === 'ArrowLeft') f.item.x -= step;
      if (e.key === 'ArrowRight') f.item.x += step;
      if (e.key === 'ArrowUp') f.item.y -= step;
      if (e.key === 'ArrowDown') f.item.y += step;
      placeNode(itemNode(f.item.id), f.item);
      return;
    }
    const shortcuts = { v: 'select', t: 'text', w: 'whiteout', h: 'highlight', d: 'draw' };
    if (shortcuts[e.key.toLowerCase()] && state.pages.length) setTool(shortcuts[e.key.toLowerCase()]);
  });

  // drag & drop file
  let dragDepth = 0;
  const mask = $('#dropmask');
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; mask.classList.add('show'); } });
  window.addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; mask.classList.remove('show'); } });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    mask.classList.remove('show');
    const files = [...e.dataTransfer.files];
    const pdfs = files.filter((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
    const img = files.find((f) => f.type.startsWith('image/'));
    if (pdfs.length) loadFiles(pdfs, state.sources.length > 0);
    else if (img) addImageFile(img);
    else toast('Format file tidak didukung.', true);
  });

  window.addEventListener('beforeunload', (e) => {
    if (history.undo.length) { e.preventDefault(); e.returnValue = ''; }
  });

  setupSignature();
}

// ---------------------------------------------------------------- PWA (install & offline)

let installPrompt = null;
const isStandalone = () =>
  matchMedia('(display-mode: standalone)').matches ||
  matchMedia('(display-mode: window-controls-overlay)').matches ||
  navigator.standalone === true;

function showInstallBadges(show) {
  for (const n of $$('[data-install]')) n.hidden = !show;
}

function installSteps() {
  const ua = navigator.userAgent;
  const ios = /iphone|ipad|ipod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const android = /android/i.test(ua);
  const firefox = /firefox|fxios/i.test(ua);
  const safari = /safari/i.test(ua) && !/chrome|crios|chromium|edg|fxios|android/i.test(ua);

  if (ios) {
    return `<ol>
      <li>Buka halaman ini di <b>Safari</b>.</li>
      <li>Ketuk tombol <b>Bagikan</b> <kbd>⬆</kbd> di bawah layar.</li>
      <li>Pilih <b>Tambah ke Layar Utama</b> (<i>Add to Home Screen</i>).</li>
    </ol>`;
  }
  if (safari) {
    return `<ol><li>Di menu Safari, pilih <b>File → Tambahkan ke Dock</b> (<i>Add to Dock</i>).</li></ol>
      <p>Butuh macOS Sonoma (14) atau lebih baru.</p>`;
  }
  if (firefox && !android) {
    return `<p>Firefox di komputer belum mendukung install aplikasi web.
      Buka halaman ini di <b>Chrome</b> atau <b>Edge</b>, lalu klik badge <b>Install Aplikasi</b> lagi.</p>`;
  }
  if (android) {
    return `<ol>
      <li>Ketuk menu <kbd>⋮</kbd> di pojok kanan atas browser.</li>
      <li>Pilih <b>Install aplikasi</b> atau <b>Tambahkan ke layar utama</b>.</li>
    </ol>`;
  }
  return `<ol>
    <li>Klik ikon install <kbd>⊕</kbd> di ujung kanan kolom alamat, <i>atau</i></li>
    <li>Buka menu browser <kbd>⋮</kbd> → <b>Simpan dan bagikan / Aplikasi</b> → <b>Install PDF Editor</b>.</li>
  </ol>
  <p>Setelah diinstall, aplikasi muncul di menu Start / Launchpad dan bisa dipakai tanpa internet.</p>`;
}

async function onInstallClick() {
  if (installPrompt) {
    installPrompt.prompt();
    const { outcome } = await installPrompt.userChoice;
    installPrompt = null;
    if (outcome === 'accepted') showInstallBadges(false);
    return;
  }
  $('#installSteps').innerHTML = installSteps();
  $('#installDialog').showModal();
}

function setupPwa() {
  showInstallBadges(!isStandalone());
  for (const n of $$('button[data-install]')) n.onclick = onInstallClick;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // tampilkan lewat badge kita sendiri
    installPrompt = e;
    showInstallBadges(true);
  });
  window.addEventListener('appinstalled', () => {
    installPrompt = null;
    showInstallBadges(false);
    toast('Aplikasi terinstall. Cari "PDF Editor" di menu aplikasi kamu.');
  });
  matchMedia('(display-mode: standalone)').addEventListener('change', (e) => showInstallBadges(!e.matches));

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('Service worker gagal:', err));
  }

  // Saat aplikasi terinstall dipakai untuk membuka file PDF dari komputer ("Buka dengan")
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async (params) => {
      if (!params.files?.length) return;
      const files = await Promise.all(params.files.map((h) => h.getFile()));
      loadFiles(files, false);
    });
  }
}

bindUI();
setupPwa();
updateButtons();
updateProps();
