/* ==========================================================================
   SizeShrink — Image Compress / Resize / Convert
   Sab processing browser ke andar hoti hai (Canvas API). Koi upload nahi.
   ========================================================================== */

'use strict';

/* --------------------------------------------------------------------------
   Helpers
   -------------------------------------------------------------------------- */

const $ = (sel, root = document) => root.querySelector(sel);

const KB = 1024;
const MB = KB * 1024;
const MAX_SIDE = 12000;            // ek side ki maximum pixels
const MAX_PIXELS = 100_000_000;    // ~100 MP se zyada canvas par nahi banayenge

const MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < KB) return `${Math.round(bytes)} B`;

  const kb = bytes / KB;
  if (kb < KB) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;

  const mb = kb / KB;
  return `${mb < 10 ? mb.toFixed(2) : mb.toFixed(1)} MB`;
}

function extLabel(name) {
  const match = /\.([a-z0-9]+)$/i.exec(name || '');
  return match ? match[1].slice(0, 4).toUpperCase() : 'IMG';
}

/* WebP support check (purane browsers ke liye) */
const SUPPORTS_WEBP = (() => {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    return canvas.toDataURL('image/webp').startsWith('data:image/webp');
  } catch (_) {
    return false;
  }
})();

/* --------------------------------------------------------------------------
   DOM refs
   -------------------------------------------------------------------------- */

const els = {
  page: $('#page'),
  dropzone: $('#dropzone'),
  fileInput: $('#fileInput'),
  workspace: $('#workspace'),
  format: $('#format'),
  quality: $('#quality'),
  qualityOut: $('#qualityOut'),
  qualityHint: $('#qualityHint'),
  percent: $('#percent'),
  percentOut: $('#percentOut'),
  widthInput: $('#widthInput'),
  heightInput: $('#heightInput'),
  lockRatio: $('#lockRatio'),
  targetEnable: $('#targetEnable'),
  targetValue: $('#targetValue'),
  targetUnit: $('#targetUnit'),
  downloadAll: $('#downloadAll'),
  clearAll: $('#clearAll'),
  results: $('#results'),
  summary: $('#summary'),
  cardTemplate: $('#cardTemplate'),
};

/* --------------------------------------------------------------------------
   State
   -------------------------------------------------------------------------- */

const state = {
  items: [],      // { id, file, name, bitmap, width, height, result, previewUrl, resultUrl, el, ... }
  token: 0,       // stale job cancellation ke liye
};

let processTimer = 0;
let addQueue = Promise.resolve();

/* --------------------------------------------------------------------------
   Image decode
   -------------------------------------------------------------------------- */

async function decodeImage(file) {
  if ('createImageBitmap' in window) {
    try {
      return await createImageBitmap(file);
    } catch (_) {
      /* fallback to <img> */
    }
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('decode failed'));
    };
    img.src = url;
  });
}

/* --------------------------------------------------------------------------
   Canvas drawing
   -------------------------------------------------------------------------- */

/**
 * Image ko target size par draw karta hai.
 * Bade downscale ke liye step-by-step (halving) karte hain taaki result smooth rahe.
 */
function drawResized(source, targetW, targetH, background) {
  let current = source;
  let curW = source.width;
  let curH = source.height;

  while (curW >= targetW * 2 && curH >= targetH * 2) {
    const nextW = Math.max(targetW, Math.round(curW / 2));
    const nextH = Math.max(targetH, Math.round(curH / 2));

    const step = document.createElement('canvas');
    step.width = nextW;
    step.height = nextH;

    const stepCtx = step.getContext('2d');
    stepCtx.imageSmoothingEnabled = true;
    stepCtx.imageSmoothingQuality = 'high';
    stepCtx.drawImage(current, 0, 0, nextW, nextH);

    current = step;
    curW = nextW;
    curH = nextH;
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;

  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  // JPG me transparency nahi hoti, isliye white background bhar dete hain
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, targetW, targetH);
  }

  ctx.drawImage(current, 0, 0, targetW, targetH);
  return canvas;
}

function toBlob(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error(`${(MIME_EXT[mime] || mime).toUpperCase()} me save nahi ho paya.`))),
      mime,
      quality
    );
  });
}

/* --------------------------------------------------------------------------
   Settings
   -------------------------------------------------------------------------- */

function getResizeMode() {
  const checked = document.querySelector('input[name="resizeMode"]:checked');
  return checked ? checked.value : 'original';
}

function readSettings() {
  const targetValue = Math.max(1, Number(els.targetValue.value) || 200);
  const unit = els.targetUnit.value === 'MB' ? MB : KB;

  return {
    format: els.format.value,
    quality: Number(els.quality.value) / 100,
    resizeMode: getResizeMode(),
    percent: Math.max(1, Number(els.percent.value) || 100),
    width: Math.max(0, Math.floor(Number(els.widthInput.value) || 0)),
    height: Math.max(0, Math.floor(Number(els.heightInput.value) || 0)),
    lockRatio: els.lockRatio.checked,
    targetEnabled: els.targetEnable.checked,
    targetBytes: Math.round(targetValue * unit),
  };
}

function updateResizePanels() {
  const mode = getResizeMode();
  document.querySelectorAll('.resize-panel').forEach((panel) => {
    panel.hidden = panel.dataset.mode !== mode;
  });
}

function updateQualityUI() {
  const isPng = els.format.value === 'image/png';
  els.quality.disabled = isPng;
  els.qualityHint.textContent = isPng
    ? 'PNG lossless hai — quality slider ka asar nahi padta.'
    : 'JPG / WebP ke liye. Zyada quality = better look, badi file.';
}

/* --------------------------------------------------------------------------
   Output calculation
   -------------------------------------------------------------------------- */

function resolveMime(choice, originalType) {
  if (choice === 'image/webp' && !SUPPORTS_WEBP) return 'image/jpeg';
  if (choice !== 'auto') return choice;

  if (originalType === 'image/jpeg' || originalType === 'image/png' || originalType === 'image/webp') {
    return originalType;
  }
  // GIF / BMP / SVG etc. ke liye PNG
  return 'image/png';
}

function computeDimensions(origW, origH, settings) {
  let w = origW;
  let h = origH;

  if (settings.resizeMode === 'percent') {
    const factor = settings.percent / 100;
    w = Math.round(origW * factor);
    h = Math.round(origH * factor);
  } else if (settings.resizeMode === 'exact') {
    if (settings.lockRatio) {
      if (settings.width > 0) {
        w = settings.width;
        h = Math.round((w * origH) / origW);
      } else if (settings.height > 0) {
        h = settings.height;
        w = Math.round((h * origW) / origH);
      }
    } else {
      if (settings.width > 0) w = settings.width;
      if (settings.height > 0) h = settings.height;
    }
  }

  w = Math.max(1, Math.min(MAX_SIDE, Math.round(w)));
  h = Math.max(1, Math.min(MAX_SIDE, Math.round(h)));
  return { w, h };
}

/* --------------------------------------------------------------------------
   Target-size encoding
   -------------------------------------------------------------------------- */

/**
 * PNG lossless hai, isliye target size sirf dimensions chhota karke hit hota hai.
 * Binary search se sabse badi scale dhoondte hain jo target ke andar aa jaye.
 */
async function shrinkPngToTarget(source, baseW, baseH, targetBytes) {
  let lo = 0.04;
  let hi = 1;
  let best = null;

  for (let i = 0; i < 9; i++) {
    const mid = (lo + hi) / 2;
    const w = Math.max(1, Math.round(baseW * mid));
    const h = Math.max(1, Math.round(baseH * mid));
    const blob = await toBlob(drawResized(source, w, h), 'image/png');

    if (blob.size <= targetBytes) {
      best = { blob, w, h, quality: null };
      lo = mid;
    } else {
      hi = mid;
    }
  }

  if (best) return best;

  const w = Math.max(1, Math.round(baseW * 0.04));
  const h = Math.max(1, Math.round(baseH * 0.04));
  return {
    blob: await toBlob(drawResized(source, w, h), 'image/png'),
    w,
    h,
    quality: null,
    missed: true,
  };
}

/**
 * JPG / WebP: pehle quality ghatakar target hit karte hain.
 * Agar minimum quality par bhi file badi rahe, to dimensions 25% kam karke retry.
 */
async function shrinkLossyToTarget(source, mime, baseW, baseH, targetBytes, maxQuality) {
  const qMax = Math.max(0.05, Math.min(1, maxQuality));
  const bg = mime === 'image/jpeg' ? '#ffffff' : null;

  let scale = 1;
  let fallback = null;

  for (let round = 0; round < 8; round++) {
    const w = Math.max(1, Math.round(baseW * scale));
    const h = Math.max(1, Math.round(baseH * scale));
    const canvas = drawResized(source, w, h, bg);

    const top = await toBlob(canvas, mime, qMax);
    if (top.size <= targetBytes) return { blob: top, w, h, quality: qMax };

    let lo = 0.04;
    let hi = qMax;
    let best = null;

    for (let i = 0; i < 9; i++) {
      const mid = (lo + hi) / 2;
      const blob = await toBlob(canvas, mime, mid);
      if (blob.size <= targetBytes) {
        best = { blob, w, h, quality: mid };
        lo = mid;
      } else {
        hi = mid;
      }
    }

    if (best) return best;

    fallback = { blob: await toBlob(canvas, mime, 0.04), w, h, quality: 0.04, missed: true };
    scale *= 0.75;
  }

  return fallback;
}

async function encodeToTarget(source, mime, baseW, baseH, targetBytes, maxQuality) {
  if (mime === 'image/png') {
    return shrinkPngToTarget(source, baseW, baseH, targetBytes);
  }
  return shrinkLossyToTarget(source, mime, baseW, baseH, targetBytes, maxQuality);
}

/* --------------------------------------------------------------------------
   Card rendering
   -------------------------------------------------------------------------- */

function createCard(item) {
  const node = els.cardTemplate.content.firstElementChild.cloneNode(true);

  item.el = {
    root: node,
    thumb: $('.thumb', node),
    img: $('.thumb img', node),
    badge: $('.format-badge', node),
    name: $('.filename', node),
    dims: $('.dims', node),
    oldSize: $('.size-old', node),
    newSize: $('.size-new', node),
    delta: $('.delta', node),
    meter: $('.meter span', node),
    note: $('.card-note', node),
    download: $('.download-btn', node),
    remove: $('.remove-btn', node),
  };

  node.dataset.id = item.id;
  item.el.name.textContent = item.name;
  item.el.name.title = item.name;
  item.el.img.alt = item.name;
  item.el.badge.textContent = extLabel(item.name);
  item.el.oldSize.textContent = formatBytes(item.file.size);
  item.el.newSize.textContent = '…';
  item.el.dims.textContent = 'Decode ho raha hai…';
  item.el.note.textContent = 'Taiyari ho rahi hai…';
  item.el.meter.style.width = '0%';
  node.classList.add('is-processing');

  item.el.remove.addEventListener('click', () => removeItem(item));
  attachTilt(node);

  els.results.appendChild(node);
}

function paintResult(item, result, mime, settings) {
  const { el } = item;

  if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
  item.resultUrl = URL.createObjectURL(result.blob);
  item.result = { ...result, mime };
  item.status = 'done';

  el.root.classList.remove('is-processing', 'is-error');
  el.img.src = item.resultUrl;
  el.badge.textContent = (MIME_EXT[mime] || 'IMG').toUpperCase();
  el.dims.textContent = `${item.width} × ${item.height} → ${result.w} × ${result.h} px`;

  const before = item.file.size;
  const after = result.blob.size;

  el.oldSize.textContent = formatBytes(before);
  el.newSize.textContent = formatBytes(after);

  const diff = before > 0 ? Math.round((1 - after / before) * 100) : 0;
  el.delta.className =
    'delta ' + (diff > 0 ? 'delta--down' : diff < 0 ? 'delta--up' : 'delta--same');
  el.delta.textContent =
    diff === 0 ? 'same' : `${Math.abs(diff)}% ${diff > 0 ? 'kam' : 'zyada'}`;

  el.meter.style.width = `${Math.max(3, Math.min(100, Math.round((after / Math.max(1, before)) * 100)))}%`;

  /* Notes */
  const notes = [];

  if (settings.targetEnabled) {
    if (result.missed) {
      notes.push(`Target ${formatBytes(settings.targetBytes)} nahi mila — sabse chhota possible size dikhaya gaya hai.`);
    } else {
      notes.push(`🎯 Target ${formatBytes(settings.targetBytes)} ke andar.`);
    }
  }

  if (mime === 'image/png') {
    notes.push('PNG lossless hai (transparency bani rahti hai).');
  } else if (typeof result.quality === 'number') {
    notes.push(`Quality ${Math.round(result.quality * 100)}%`);
  }

  if (after > before) {
    notes.push('Size badh gaya — upscale ya lossless format ki wajah se.');
  }

  el.note.textContent = notes.join(' • ');
  el.note.hidden = notes.length === 0;

  /* Download */
  el.download.href = item.resultUrl;
  el.download.download = outputName(item, result, mime);
  el.download.hidden = false;
}

function setCardError(item, message) {
  item.status = 'error';
  if (!item.el) return;

  const { el } = item;
  el.root.classList.remove('is-processing');
  el.root.classList.add('is-error');
  el.note.hidden = false;
  el.note.textContent = message;
  el.newSize.textContent = '—';
  el.delta.className = 'delta';
  el.delta.textContent = '';
  el.dims.textContent = '';
  el.download.hidden = true;
}

function outputName(item, result, mime) {
  const base = (item.name || 'image').replace(/\.[^.]+$/, '').trim() || 'image';
  return `${base}-${result.w}x${result.h}.${MIME_EXT[mime] || 'img'}`;
}

/* --------------------------------------------------------------------------
   Processing pipeline
   -------------------------------------------------------------------------- */

async function processItem(item, token, settings) {
  try {
    const mime = resolveMime(settings.format, item.file.type);
    const { w, h } = computeDimensions(item.width, item.height, settings);

    if (w * h > MAX_PIXELS) {
      throw new Error('Output dimensions bahut badi hain (100 MP se zyada).');
    }

    let result;

    if (settings.targetEnabled) {
      result = await encodeToTarget(item.bitmap, mime, w, h, settings.targetBytes, settings.quality);
      if (!result || !result.blob) throw new Error('Target size ke liye encode nahi ho paya.');
    } else {
      const canvas = drawResized(item.bitmap, w, h, mime === 'image/jpeg' ? '#ffffff' : null);
      const blob = await toBlob(canvas, mime, settings.quality);
      result = { blob, w, h, quality: settings.quality };
    }

    if (token !== state.token || item.removed) return;
    paintResult(item, result, mime, settings);
  } catch (err) {
    if (token !== state.token || item.removed) return;
    setCardError(item, err && err.message ? err.message : 'Kuch galat ho gaya. Dobara try karein.');
  }
}

async function processAll() {
  window.clearTimeout(processTimer);

  if (!state.items.length) {
    updateSummary();
    return;
  }

  const settings = readSettings();
  const token = ++state.token;

  els.summary.textContent = 'Process ho raha hai…';
  els.downloadAll.disabled = true;

  for (const item of state.items) {
    if (token !== state.token) return;
    if (!item.bitmap || item.removed) continue;

    item.status = 'processing';
    item.el.root.classList.add('is-processing');
    item.el.root.classList.remove('is-error');
    item.el.note.hidden = false;
    item.el.note.textContent = 'Process ho raha hai…';

    await processItem(item, token, settings);
  }

  if (token === state.token) updateSummary();
}

function scheduleProcess(delay = 350) {
  window.clearTimeout(processTimer);
  processTimer = window.setTimeout(processAll, delay);
}

/* --------------------------------------------------------------------------
   Summary / add / remove
   -------------------------------------------------------------------------- */

function updateSummary() {
  const count = state.items.length;

  if (!count) {
    els.summary.textContent = '';
    els.downloadAll.disabled = true;
    return;
  }

  const done = state.items.filter((item) => item.result);
  let text = `${count} image${count === 1 ? '' : 's'}`;

  if (done.length) {
    const before = done.reduce((sum, item) => sum + item.file.size, 0);
    const after = done.reduce((sum, item) => sum + item.result.blob.size, 0);
    const saved = before > 0 ? Math.round((1 - after / before) * 100) : 0;

    text += ` • ${formatBytes(before)} → ${formatBytes(after)}`;
    if (saved > 0) text += ` • ${saved}% kam`;
    else if (saved < 0) text += ` • ${Math.abs(saved)}% zyada`;
  }

  els.summary.textContent = text;
  els.downloadAll.disabled = done.length === 0;
}

async function addFiles(files) {
  for (const file of files) {
    const item = {
      id: Math.random().toString(36).slice(2, 9),
      file,
      name: file.name || `pasted-image-${Date.now()}.png`,
      status: 'loading',
      bitmap: null,
      width: 0,
      height: 0,
      result: null,
      previewUrl: null,
      resultUrl: null,
      el: null,
      removed: false,
    };

    state.items.push(item);
    els.workspace.hidden = false;
    els.page.classList.add('has-files');
    createCard(item);

    try {
      const bitmap = await decodeImage(file);
      if (!bitmap.width || !bitmap.height) throw new Error('empty');

      item.bitmap = bitmap;
      item.width = bitmap.width;
      item.height = bitmap.height;
    } catch (_) {
      setCardError(item, 'Ye image open nahi ho payi. File corrupt ho sakti hai.');
      continue;
    }

    item.previewUrl = URL.createObjectURL(file);
    item.el.img.src = item.previewUrl;
    item.el.dims.textContent = `${item.width} × ${item.height} px • ${extLabel(item.name)}`;
    item.el.note.textContent = 'Settings apply ho rahi hain…';
  }

  const first = state.items.find((item) => item.bitmap);

  if (first) {
    if (!els.widthInput.value) els.widthInput.value = first.width;
    if (!els.heightInput.value) els.heightInput.value = first.height;
  }

  if (state.items.some((item) => item.bitmap)) {
    processAll();
  } else {
    updateSummary();
  }
}

function handleFiles(fileList) {
  const files = Array.from(fileList || []).filter((file) => file && file.type.startsWith('image/'));

  if (!files.length) {
    if (fileList && fileList.length) {
      alert('Sirf image files support hoti hain (JPG, PNG, WebP, GIF, BMP).');
    }
    return addQueue;
  }

  // Ek ke baad ek add karein taaki RAM overload na ho
  addQueue = addQueue.then(() => addFiles(files));
  return addQueue;
}

function removeItem(item) {
  item.removed = true;
  state.token++; // chal rahi purani job cancel

  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
  if (item.bitmap && typeof item.bitmap.close === 'function') item.bitmap.close();

  if (item.el) item.el.root.remove();
  state.items = state.items.filter((entry) => entry !== item);

  if (!state.items.length) {
    els.workspace.hidden = true;
    els.page.classList.remove('has-files');
    els.summary.textContent = '';
    els.downloadAll.disabled = true;
  } else {
    updateSummary();
    scheduleProcess(150);
  }
}

function clearAll() {
  state.token++; // chal rahi job cancel

  for (const item of state.items) {
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
    if (item.bitmap && typeof item.bitmap.close === 'function') item.bitmap.close();
  }

  state.items = [];
  els.results.innerHTML = '';
  els.workspace.hidden = true;
  els.page.classList.remove('has-files');
  els.summary.textContent = '';
  els.downloadAll.disabled = true;
  els.fileInput.value = '';
}

async function downloadAll() {
  const done = state.items.filter((item) => item.resultUrl && item.el && !item.removed);

  for (const item of done) {
    const link = document.createElement('a');
    link.href = item.resultUrl;
    link.download = item.el.download.download;
    document.body.appendChild(link);
    link.click();
    link.remove();
    await sleep(400); // browser ko ek-ek download process karne ka time
  }
}

/* --------------------------------------------------------------------------
   3D effects
   -------------------------------------------------------------------------- */

const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)');
const FINE_POINTER = window.matchMedia('(pointer: fine)');

/** Result card par mouse ke saath halka 3D tilt + glare */
function attachTilt(card) {
  if (REDUCED_MOTION.matches || !FINE_POINTER.matches) return;

  const maxTilt = 6;

  card.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return;

    const rect = card.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const px = (event.clientX - rect.left) / rect.width;
    const py = (event.clientY - rect.top) / rect.height;

    card.style.setProperty('--ry', `${((px - 0.5) * 2 * maxTilt).toFixed(2)}deg`);
    card.style.setProperty('--rx', `${((0.5 - py) * 2 * maxTilt).toFixed(2)}deg`);
    card.style.setProperty('--mx', `${(px * 100).toFixed(1)}%`);
    card.style.setProperty('--my', `${(py * 100).toFixed(1)}%`);
  });

  card.addEventListener('pointerleave', () => {
    card.style.setProperty('--rx', '0deg');
    card.style.setProperty('--ry', '0deg');
  });
}

/** Background me floating 3D cubes banata hai */
function initScene() {
  const scene = document.getElementById('scene');
  if (!scene || REDUCED_MOTION.matches) return;

  const cubes = [
    { left: '5%', top: '122px', size: 76, dur: '30s', delay: '-2s', spin: '0s', op: 0.55 },
    { left: '90%', top: '215px', size: 48, dur: '38s', delay: '-9s', spin: '-12s', op: 0.5 },
    { left: '3%', top: '66%', size: 38, dur: '34s', delay: '-15s', spin: '-6s', op: 0.38 },
    { left: '93%', top: '71%', size: 60, dur: '44s', delay: '-5s', spin: '-20s', op: 0.45 },
  ];

  for (const cfg of cubes) {
    const wrap = document.createElement('div');
    wrap.className = 'cube-wrap';
    wrap.style.cssText = [
      `left:${cfg.left}`,
      `top:${cfg.top}`,
      `--s:${cfg.size}px`,
      `--dur:${cfg.dur}`,
      `--delay:${cfg.delay}`,
      `--spin-delay:${cfg.spin}`,
      `--op:${cfg.op}`,
    ].join(';');

    const cube = document.createElement('div');
    cube.className = 'cube';

    for (let i = 0; i < 6; i++) {
      const face = document.createElement('div');
      face.className = 'face';
      cube.appendChild(face);
    }

    wrap.appendChild(cube);
    scene.appendChild(wrap);
  }
}

/* --------------------------------------------------------------------------
   Event wiring
   -------------------------------------------------------------------------- */

els.dropzone.addEventListener('click', (event) => {
  if (event.target === els.fileInput) return; // recursion guard
  els.fileInput.click();
});

els.dropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    els.fileInput.click();
  }
});

els.fileInput.addEventListener('change', () => {
  handleFiles(els.fileInput.files);
  els.fileInput.value = '';
});

/* Drag & drop poore page par kaam kare */
let dragDepth = 0;

function isFileDrag(event) {
  return !!event.dataTransfer && Array.from(event.dataTransfer.types).includes('Files');
}

document.addEventListener('dragenter', (event) => {
  if (!isFileDrag(event)) return;
  dragDepth++;
  els.dropzone.classList.add('is-drag');
});

document.addEventListener('dragover', (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});

document.addEventListener('dragleave', (event) => {
  if (!isFileDrag(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) els.dropzone.classList.remove('is-drag');
});

document.addEventListener('drop', (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  dragDepth = 0;
  els.dropzone.classList.remove('is-drag');

  if (event.dataTransfer.files && event.dataTransfer.files.length) {
    handleFiles(event.dataTransfer.files);
  }
});

/* Ctrl + V */
document.addEventListener('paste', (event) => {
  const pasted = Array.from((event.clipboardData && event.clipboardData.files) || []);
  const images = pasted.filter((file) => file.type.startsWith('image/'));

  if (images.length) {
    event.preventDefault();
    handleFiles(images);
  }
});

/* Settings */

els.format.addEventListener('change', () => {
  updateQualityUI();
  scheduleProcess(0);
});

els.quality.addEventListener('input', () => {
  els.qualityOut.textContent = `${els.quality.value}%`;
});

els.quality.addEventListener('change', () => scheduleProcess(0));

document.querySelectorAll('input[name="resizeMode"]').forEach((radio) => {
  radio.addEventListener('change', () => {
    updateResizePanels();
    scheduleProcess(0);
  });
});

els.percent.addEventListener('input', () => {
  els.percentOut.textContent = `${els.percent.value}%`;
});

els.percent.addEventListener('change', () => scheduleProcess(0));

els.widthInput.addEventListener('input', () => {
  if (els.lockRatio.checked) {
    const first = state.items.find((item) => item.bitmap);
    const width = Number(els.widthInput.value);
    if (first && width > 0) {
      els.heightInput.value = Math.max(1, Math.round((width * first.height) / first.width));
    }
  }
  scheduleProcess(500);
});

els.heightInput.addEventListener('input', () => {
  if (els.lockRatio.checked) {
    const first = state.items.find((item) => item.bitmap);
    const height = Number(els.heightInput.value);
    if (first && height > 0) {
      els.widthInput.value = Math.max(1, Math.round((height * first.width) / first.height));
    }
  }
  scheduleProcess(500);
});

els.lockRatio.addEventListener('change', () => {
  if (els.lockRatio.checked) {
    els.widthInput.dispatchEvent(new Event('input'));
  }
});

els.targetEnable.addEventListener('change', () => {
  const enabled = els.targetEnable.checked;
  els.targetValue.disabled = !enabled;
  els.targetUnit.disabled = !enabled;
  scheduleProcess(0);
});

els.targetValue.addEventListener('input', () => scheduleProcess(600));
els.targetUnit.addEventListener('change', () => scheduleProcess(0));

els.downloadAll.addEventListener('click', downloadAll);
els.clearAll.addEventListener('click', clearAll);

/* --------------------------------------------------------------------------
   Init
   -------------------------------------------------------------------------- */

if (!SUPPORTS_WEBP) {
  const option = els.format.querySelector('option[value="image/webp"]');
  if (option) {
    option.disabled = true;
    option.textContent = 'WebP — is browser me nahi';
  }
}

updateResizePanels();
updateQualityUI();
initScene();
