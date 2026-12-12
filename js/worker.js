// Swatch conversion worker: photo -> paint-by-numbers regions, outlines and labels.
'use strict';

// ---------- color math (sRGB -> OKLab) ----------
const LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function oklab(r, g, b, out, o) {
  r = LIN[r]; g = LIN[g]; b = LIN[b];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  out[o] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  out[o + 1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  out[o + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
}
const hexToRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));

// Settings per detail level (1 = simplest, 5 = most detail), in real printed inches.
// minIn2: smallest paintable area; narrowIn: thinnest paintable strip (half-width).
const DETAIL = {
  1: { minIn2: 0.20, narrowIn: 0.060, blur: 2, mode: 3 },
  2: { minIn2: 0.12, narrowIn: 0.050, blur: 2, mode: 2 },
  3: { minIn2: 0.07, narrowIn: 0.040, blur: 1, mode: 2 },
  4: { minIn2: 0.04, narrowIn: 0.032, blur: 1, mode: 1 },
  5: { minIn2: 0.022, narrowIn: 0.024, blur: 0, mode: 1 },
};

const progress = (step, pct) => postMessage({ type: 'progress', step, pct });

onmessage = e => {
  try {
    const out = convert(e.data);
    postMessage({ type: 'done', ...out });
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.stack || err) });
  }
};

function convert({ rgba, w, h, library, nColors, detail, wIn, hIn }) {
  const N = w * h;
  const cfg = DETAIL[detail] || DETAIL[3];
  const ppi = w / wIn;                       // working pixels per printed inch
  const longIn = Math.max(wIn, hIn);
  const big = Math.sqrt(Math.max(1, longIn / 24)); // posters are seen from farther away
  const minArea = Math.max(12, Math.round(cfg.minIn2 * big * ppi * ppi));
  const narrowPx = Math.max(1.1, cfg.narrowIn * Math.sqrt(big) * ppi);
  const pt = ppi / 72;                       // pixels per printed point

  progress('Smoothing photo', 5);
  let rgb = new Uint8ClampedArray(N * 3);
  for (let i = 0; i < N; i++) {
    const a = rgba[i * 4 + 3] / 255; // flatten transparency onto white
    rgb[i * 3] = rgba[i * 4] * a + 255 * (1 - a);
    rgb[i * 3 + 1] = rgba[i * 4 + 1] * a + 255 * (1 - a);
    rgb[i * 3 + 2] = rgba[i * 4 + 2] * a + 255 * (1 - a);
  }
  for (let p = 0; p < cfg.blur; p++) rgb = boxBlur(rgb, w, h);

  const lab = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) oklab(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2], lab, i * 3);

  const libLab = new Float32Array(library.length * 3);
  library.forEach((c, i) => { const [r, g, b] = hexToRgb(c.hex); oklab(r, g, b, libLab, i * 3); });

  progress('Choosing paint colors', 15);
  const pal = choosePalette(lab, N, libLab, library.length, nColors);
  const k = pal.length;
  const palLab = new Float32Array(k * 3);
  pal.forEach((li, i) => { palLab[i * 3] = libLab[li * 3]; palLab[i * 3 + 1] = libLab[li * 3 + 1]; palLab[i * 3 + 2] = libLab[li * 3 + 2]; });

  progress('Painting regions', 30);
  let col = new Uint8Array(N);
  for (let i = 0; i < N; i++) col[i] = nearest(lab, i * 3, palLab, k);

  for (let p = 0; p < cfg.mode; p++) col = modeFilter(col, w, h, k);

  progress('Merging tiny areas', 45);
  mergeSmall(col, w, h, minArea, k, palLab);
  mergeNarrow(col, w, h, narrowPx, k, palLab, minArea * 8);
  mergeSmall(col, w, h, minArea, k, palLab);

  progress('Tracing outlines', 65);
  const { comp: F, n: nF, sizes } = components(col, w, h);
  const dist = distanceMap(F, w, h);
  const labels = new Array(nF);
  for (let i = 0; i < N; i++) {
    const f = F[i];
    if (!labels[f] || dist[i] > labels[f].d) labels[f] = { d: dist[i], x: i % w, y: (i / w) | 0 };
  }
  const facetColor = new Uint8Array(nF);
  for (let i = 0; i < N; i++) facetColor[F[i]] = col[i];

  const facetPaths = trace(F, nF, w, h);

  progress('Building pattern', 85);
  // Number colors by library order (light to dark); drop any color no facet uses.
  const used = new Float64Array(k);
  for (let f = 0; f < nF; f++) used[facetColor[f]] += sizes[f];
  const order = [...Array(k).keys()].filter(i => used[i] > 0).sort((a, b) => pal[a] - pal[b]);
  const num = new Int32Array(k).fill(-1);
  order.forEach((ci, n) => { num[ci] = n + 1; });

  const palette = order.map(ci => ({ number: num[ci], lib: pal[ci], share: used[ci] / N }));

  const sw = Math.max(0.5, 0.8 * pt);      // ~0.8pt printed line
  const fontMin = 5.5 * pt, fontMax = 16 * pt;
  const dims = `viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"`;
  const inch = `viewBox="0 0 ${w} ${h}" width="${wIn}in" height="${hIn}in"`;
  let preview = `<svg xmlns="http://www.w3.org/2000/svg" ${dims}><rect width="${w}" height="${h}" fill="#fff"/>`;
  const byColor = order.map(() => []);
  for (let f = 0; f < nF; f++) byColor[num[facetColor[f]] - 1].push(facetPaths[f]);
  order.forEach((ci, n) => {
    const hex = library[pal[ci]].hex;
    preview += `<path fill="${hex}" stroke="${hex}" stroke-width="${sw}" stroke-linejoin="round" fill-rule="evenodd" d="${byColor[n].join('')}"/>`;
  });
  preview += '</svg>';

  let body = `<rect width="${w}" height="${h}" fill="#fff"/>`;
  body += `<path fill="none" stroke="#8a8a8a" stroke-width="${sw.toFixed(2)}" stroke-linejoin="round" d="${facetPaths.join('')}"/>`;
  body += `<rect x="${sw / 2}" y="${sw / 2}" width="${w - sw}" height="${h - sw}" fill="none" stroke="#8a8a8a" stroke-width="${sw.toFixed(2)}"/>`;
  body += `<g font-family="Helvetica,Arial,sans-serif" fill="#6a6a6a" text-anchor="middle">`;
  for (let f = 0; f < nF; f++) {
    const L = labels[f];
    const n = num[facetColor[f]];
    const digits = n > 9 ? 2 : 1;
    const fs = Math.max(fontMin, Math.min(fontMax, L.d * (digits > 1 ? 1.05 : 1.4)));
    body += `<text x="${L.x + 0.5}" y="${(L.y + 0.5 + fs * 0.35).toFixed(1)}" font-size="${fs.toFixed(1)}">${n}</text>`;
  }
  body += '</g>';
  const pattern = `<svg xmlns="http://www.w3.org/2000/svg" ${dims}>${body}</svg>`;
  const patternPrint = `<svg xmlns="http://www.w3.org/2000/svg" ${inch}>${body}</svg>`;

  progress('Done', 100);
  return { w, h, wIn, hIn, palette, regions: nF, preview, pattern, patternPrint };
}

// ---------- palette ----------
function nearest(src, o, pal, k) {
  let best = 0, bd = Infinity;
  const a = src[o], b = src[o + 1], c = src[o + 2];
  for (let j = 0; j < k; j++) {
    const dl = a - pal[j * 3], da = b - pal[j * 3 + 1], db = c - pal[j * 3 + 2];
    const d = dl * dl + da * da + db * db;
    if (d < bd) { bd = d; best = j; }
  }
  return best;
}

function choosePalette(lab, N, libLab, nLib, k) {
  // Sample pixels, k-means++ in OKLab, then snap each center to a distinct library color.
  const S = Math.min(N, 40000);
  const step = N / S;
  const smp = new Float32Array(S * 3);
  for (let i = 0; i < S; i++) { const p = Math.floor(i * step) * 3; smp[i * 3] = lab[p]; smp[i * 3 + 1] = lab[p + 1]; smp[i * 3 + 2] = lab[p + 2]; }

  let rnd = 12345; const rand = () => ((rnd = (rnd * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const cen = new Float32Array(k * 3);
  const d2 = new Float64Array(S).fill(Infinity);
  let first = Math.floor(rand() * S);
  cen.set(smp.subarray(first * 3, first * 3 + 3), 0);
  for (let c = 1; c < k; c++) {
    let sum = 0;
    for (let i = 0; i < S; i++) {
      const dl = smp[i * 3] - cen[(c - 1) * 3], da = smp[i * 3 + 1] - cen[(c - 1) * 3 + 1], db = smp[i * 3 + 2] - cen[(c - 1) * 3 + 2];
      d2[i] = Math.min(d2[i], dl * dl + da * da + db * db); sum += d2[i];
    }
    let r = rand() * sum, pick = 0;
    for (let i = 0; i < S; i++) { r -= d2[i]; if (r <= 0) { pick = i; break; } }
    cen.set(smp.subarray(pick * 3, pick * 3 + 3), c * 3);
  }
  const asg = new Int32Array(S);
  const lloyd = iters => {
    for (let it = 0; it < iters; it++) {
      const acc = new Float64Array(k * 4);
      for (let i = 0; i < S; i++) {
        const j = nearest(smp, i * 3, cen, k); asg[i] = j;
        acc[j * 4] += smp[i * 3]; acc[j * 4 + 1] += smp[i * 3 + 1]; acc[j * 4 + 2] += smp[i * 3 + 2]; acc[j * 4 + 3]++;
      }
      for (let j = 0; j < k; j++) if (acc[j * 4 + 3]) for (let t = 0; t < 3; t++) cen[j * 3 + t] = acc[j * 4 + t] / acc[j * 4 + 3];
    }
  };
  lloyd(10);

  let pal = [];
  for (let round = 0; round < 4; round++) {
    const counts = new Int32Array(k);
    for (let i = 0; i < S; i++) counts[nearest(smp, i * 3, cen, k)]++;
    const order = [...Array(k).keys()].sort((a, b) => counts[b] - counts[a]);
    const taken = new Set();
    pal = new Array(k);
    for (const j of order) {
      let best = -1, bd = Infinity;
      for (let L = 0; L < nLib; L++) {
        if (taken.has(L)) continue;
        const dl = cen[j * 3] - libLab[L * 3], da = cen[j * 3 + 1] - libLab[L * 3 + 1], db = cen[j * 3 + 2] - libLab[L * 3 + 2];
        const d = dl * dl + da * da + db * db;
        if (d < bd) { bd = d; best = L; }
      }
      taken.add(best); pal[j] = best;
    }
    // move centers to snapped colors and refine once more
    for (let j = 0; j < k; j++) for (let t = 0; t < 3; t++) cen[j * 3 + t] = libLab[pal[j] * 3 + t];
    if (round < 3) lloyd(2);
  }
  return pal;
}

// ---------- image filters ----------
function boxBlur(src, w, h) {
  const out = new Uint8ClampedArray(src.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy; if (yy < 0 || yy >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx; if (xx < 0 || xx >= w) continue;
        const p = (yy * w + xx) * 3; r += src[p]; g += src[p + 1]; b += src[p + 2]; n++;
      }
    }
    const o = (y * w + x) * 3; out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n;
  }
  return out;
}

function modeFilter(col, w, h, k) {
  const out = new Uint8Array(col.length);
  const cnt = new Int32Array(k);
  const touched = new Int32Array(9);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let nt = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy; if (yy < 0 || yy >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx; if (xx < 0 || xx >= w) continue;
        const c = col[yy * w + xx]; if (!cnt[c]) touched[nt++] = c; cnt[c]++;
      }
    }
    const self = col[y * w + x];
    let best = self, bc = cnt[self];
    for (let t = 0; t < nt; t++) { const c = touched[t]; if (cnt[c] > bc) { bc = cnt[c]; best = c; } cnt[c] = 0; }
    out[y * w + x] = best;
  }
  return out;
}

// ---------- regions ----------
function components(col, w, h) {
  const N = w * h;
  const comp = new Int32Array(N).fill(-1);
  const stack = new Int32Array(N);
  const sizes = [];
  let n = 0;
  for (let s = 0; s < N; s++) {
    if (comp[s] !== -1) continue;
    const c = col[s]; let sp = 0, size = 0;
    stack[sp++] = s; comp[s] = n;
    while (sp) {
      const p = stack[--sp]; size++;
      const x = p % w;
      if (x > 0 && comp[p - 1] === -1 && col[p - 1] === c) { comp[p - 1] = n; stack[sp++] = p - 1; }
      if (x < w - 1 && comp[p + 1] === -1 && col[p + 1] === c) { comp[p + 1] = n; stack[sp++] = p + 1; }
      if (p >= w && comp[p - w] === -1 && col[p - w] === c) { comp[p - w] = n; stack[sp++] = p - w; }
      if (p < N - w && comp[p + w] === -1 && col[p + w] === c) { comp[p + w] = n; stack[sp++] = p + w; }
    }
    sizes.push(size); n++;
  }
  return { comp, n, sizes };
}

function pixelLists(comp, n, N) {
  const start = new Int32Array(n + 1);
  for (let i = 0; i < N; i++) start[comp[i] + 1]++;
  for (let i = 0; i < n; i++) start[i + 1] += start[i];
  const fill = start.slice(0, n);
  const list = new Int32Array(N);
  for (let i = 0; i < N; i++) list[fill[comp[i]]++] = i;
  return { start, list };
}

function recolorFacet(f, comp, col, w, h, start, list, k, palLab, cnt) {
  const N = w * h;
  const self = col[list[start[f]]];
  const touched = [];
  for (let t = start[f]; t < start[f + 1]; t++) {
    const p = list[t], x = p % w;
    const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p >= w ? p - w : -1, p < N - w ? p + w : -1];
    for (const q of nb) {
      if (q < 0 || comp[q] === f) continue;
      const c = col[q]; if (c === self) continue;
      if (!cnt[c]) touched.push(c); cnt[c]++;
    }
  }
  if (!touched.length) return false;
  let best = -1, score = -Infinity;
  for (const c of touched) {
    const dl = palLab[self * 3] - palLab[c * 3], da = palLab[self * 3 + 1] - palLab[c * 3 + 1], db = palLab[self * 3 + 2] - palLab[c * 3 + 2];
    const s = cnt[c] - 40 * Math.sqrt(dl * dl + da * da + db * db); // long shared border, similar color
    if (s > score) { score = s; best = c; }
    cnt[c] = 0;
  }
  for (let t = start[f]; t < start[f + 1]; t++) col[list[t]] = best;
  return true;
}

function mergeSmall(col, w, h, minSize, k, palLab) {
  const N = w * h, cnt = new Int32Array(k);
  for (let iter = 0; iter < 10; iter++) {
    const { comp, n, sizes } = components(col, w, h);
    const small = [];
    for (let f = 0; f < n; f++) if (sizes[f] < minSize) small.push(f);
    if (!small.length) return;
    small.sort((a, b) => sizes[a] - sizes[b]);
    const { start, list } = pixelLists(comp, n, N);
    let changed = false;
    for (const f of small) changed = recolorFacet(f, comp, col, w, h, start, list, k, palLab, cnt) || changed;
    if (!changed) return;
  }
}

function mergeNarrow(col, w, h, thr, k, palLab, maxSize) {
  const N = w * h, cnt = new Int32Array(k);
  const { comp, n, sizes } = components(col, w, h);
  const dist = distanceMap(comp, w, h);
  const maxD = new Float32Array(n);
  for (let i = 0; i < N; i++) if (dist[i] > maxD[comp[i]]) maxD[comp[i]] = dist[i];
  const { start, list } = pixelLists(comp, n, N);
  const thin = [];
  for (let f = 0; f < n; f++) if (maxD[f] < thr && sizes[f] < maxSize) thin.push(f);
  thin.sort((a, b) => sizes[a] - sizes[b]);
  for (const f of thin) recolorFacet(f, comp, col, w, h, start, list, k, palLab, cnt);
}

// Chamfer distance from each pixel to the edge of its own region (edge pixels = 1).
function distanceMap(F, w, h) {
  const N = w * h, d = new Float32Array(N);
  const D = 1.41421356;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x, f = F[p];
    const edge = x === 0 || y === 0 || x === w - 1 || y === h - 1 ||
      F[p - 1] !== f || F[p + 1] !== f || F[p - w] !== f || F[p + w] !== f;
    d[p] = edge ? 1 : 1e9;
  }
  for (let y = 1; y < h; y++) for (let x = 1; x < w - 1; x++) {
    const p = y * w + x, f = F[p]; let v = d[p];
    if (F[p - 1] === f && d[p - 1] + 1 < v) v = d[p - 1] + 1;
    if (F[p - w] === f && d[p - w] + 1 < v) v = d[p - w] + 1;
    if (F[p - w - 1] === f && d[p - w - 1] + D < v) v = d[p - w - 1] + D;
    if (F[p - w + 1] === f && d[p - w + 1] + D < v) v = d[p - w + 1] + D;
    d[p] = v;
  }
  for (let y = h - 2; y >= 0; y--) for (let x = w - 2; x >= 1; x--) {
    const p = y * w + x, f = F[p]; let v = d[p];
    if (F[p + 1] === f && d[p + 1] + 1 < v) v = d[p + 1] + 1;
    if (F[p + w] === f && d[p + w] + 1 < v) v = d[p + w] + 1;
    if (F[p + w + 1] === f && d[p + w + 1] + D < v) v = d[p + w + 1] + D;
    if (F[p + w - 1] === f && d[p + w - 1] + D < v) v = d[p + w - 1] + D;
    d[p] = v;
  }
  return d;
}

// ---------- outline tracing ----------
// Traces every region's boundary along pixel edges, splits it at junctions (where 3+ regions
// meet) and smooths each shared stretch the same way from both sides, so neighbors stay watertight.
function trace(F, nF, w, h) {
  const W1 = w + 1;
  const px = (x, y) => (x < 0 || y < 0 || x >= w || y >= h) ? -1 : F[y * w + x];
  const junction = new Uint8Array(W1 * (h + 1));
  for (let y = 0; y <= h; y++) for (let x = 0; x <= w; x++) {
    const a = px(x - 1, y - 1), b = px(x, y - 1), c = px(x - 1, y), d = px(x, y);
    const ins = [a, b, c, d].filter(v => v >= 0);
    const distinct = new Set(ins).size;
    let j = false;
    if (ins.length === 1) j = true;
    else if (ins.length === 2) j = distinct >= 2;
    else if (ins.length === 4) j = distinct >= 3 || (distinct === 2 && a === d && b === c);
    junction[y * W1 + x] = j ? 1 : 0;
  }

  // collect directed boundary edges per facet (region on the right, y down)
  const counts = new Int32Array(nF + 1);
  const forEachEdge = cb => {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x, f = F[p];
      if (y === 0 || F[p - w] !== f) cb(f, y * W1 + x, y * W1 + x + 1, 0);
      if (x === w - 1 || F[p + 1] !== f) cb(f, y * W1 + x + 1, (y + 1) * W1 + x + 1, 1);
      if (y === h - 1 || F[p + w] !== f) cb(f, (y + 1) * W1 + x + 1, (y + 1) * W1 + x, 2);
      if (x === 0 || F[p - 1] !== f) cb(f, (y + 1) * W1 + x, y * W1 + x, 3);
    }
  };
  forEachEdge(f => counts[f + 1]++);
  for (let i = 0; i < nF; i++) counts[i + 1] += counts[i];
  const E = counts[nF];
  const eFrom = new Int32Array(E), eTo = new Int32Array(E), eDir = new Uint8Array(E);
  const fill = counts.slice(0, nF);
  forEachEdge((f, a, b, d) => { const i = fill[f]++; eFrom[i] = a; eTo[i] = b; eDir[i] = d; });

  const used = new Uint8Array(E);
  const paths = new Array(nF);
  for (let f = 0; f < nF; f++) {
    const s = counts[f], t = counts[f + 1];
    const out = new Map();
    for (let i = s; i < t; i++) { const l = out.get(eFrom[i]); if (l) l.push(i); else out.set(eFrom[i], [i]); }
    let d = '';
    for (let i = s; i < t; i++) {
      if (used[i]) continue;
      const loop = []; let cur = i;
      while (true) {
        used[cur] = 1; loop.push(eFrom[cur]);
        const v = eTo[cur];
        if (v === eFrom[i]) break;
        const cand = out.get(v).filter(e => !used[e]);
        if (!cand.length) break;
        let next = cand[0];
        if (cand.length > 1) next = cand.find(e => eDir[e] === (eDir[cur] + 1) % 4) ?? cand[0];
        cur = next;
      }
      d += loopPath(loop, junction, W1);
    }
    paths[f] = d;
  }
  return paths;
}

function loopPath(loop, junction, W1) {
  const n = loop.length;
  const P = loop.map(v => [v % W1, (v / W1) | 0]);
  const J = loop.map(v => junction[v] === 1);
  const firstJ = J.indexOf(true);
  let pts;
  if (firstJ === -1) {
    pts = smoothClosed(midpoints(P, true));
  } else {
    pts = [];
    // walk from first junction around the loop, cutting chains at each junction
    let chain = [P[firstJ]];
    for (let s = 1; s <= n; s++) {
      const idx = (firstJ + s) % n;
      chain.push(P[idx]);
      if (J[idx]) {
        const sm = smoothOpen(chain);
        for (let q = 0; q < sm.length - 1; q++) pts.push(sm[q]);
        chain = [P[idx]];
      }
    }
  }
  let d = 'M' + fmt(pts[0]);
  for (let q = 1; q < pts.length; q++) d += 'L' + fmt(pts[q]);
  return d + 'Z';
}
const fmt = p => (Math.round(p[0] * 10) / 10) + ' ' + (Math.round(p[1] * 10) / 10);

// Replace pixel-edge corners with edge midpoints so 1px staircases become straight diagonals.
function midpoints(chain, closed) {
  const out = [];
  const m = closed ? chain.length : chain.length - 1;
  if (!closed) out.push(chain[0]);
  for (let i = 0; i < m; i++) {
    const a = chain[i], b = chain[(i + 1) % chain.length];
    out.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  }
  if (!closed) out.push(chain[chain.length - 1]);
  return out;
}
function dropCollinear(p, closed) {
  if (p.length < 3) return p;
  const out = [];
  const n = p.length;
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) { out.push(p[i]); continue; }
    const a = p[(i - 1 + n) % n], b = p[i], c = p[(i + 1) % n];
    const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cr) > 1e-6) out.push(b);
  }
  return out.length >= (closed ? 3 : 2) ? out : p;
}
function chaikin(p, closed) {
  const out = [];
  const n = p.length;
  if (!closed) out.push(p[0]);
  const m = closed ? n : n - 1;
  for (let i = 0; i < m; i++) {
    const a = p[i], b = p[(i + 1) % n];
    out.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]]);
    out.push([0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
  }
  if (!closed) out.push(p[n - 1]);
  return out;
}
// Douglas-Peucker simplification (endpoints kept), symmetric for reversed input.
function simplify(p, tol) {
  if (p.length < 3) return p;
  const keep = new Uint8Array(p.length); keep[0] = keep[p.length - 1] = 1;
  const st = [[0, p.length - 1]];
  while (st.length) {
    const [a, b] = st.pop();
    const [ax, ay] = p[a], [bx, by] = p[b];
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
    let md = -1, mi = -1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((p[i][0] - ax) * dy - (p[i][1] - ay) * dx) / L;
      if (d > md) { md = d; mi = i; }
    }
    if (md > tol) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  return p.filter((_, i) => keep[i]);
}
function smoothOpen(chain) {
  let p = simplify(dropCollinear(midpoints(chain, false), false), 0.4);
  if (p.length > 2) p = simplify(chaikin(chaikin(p, false), false), 0.12);
  return p;
}
function smoothClosed(p) {
  p = dropCollinear(p, true);
  if (p.length > 8) { // split ring in two halves so simplify keeps its shape
    const h = p.length >> 1;
    const a = simplify(p.slice(0, h + 1), 0.4), b = simplify(p.slice(h).concat([p[0]]), 0.4);
    p = a.slice(0, -1).concat(b.slice(0, -1));
  }
  p = chaikin(chaikin(p, true), true);
  const h = p.length >> 1;
  const a = simplify(p.slice(0, h + 1), 0.12), b = simplify(p.slice(h).concat([p[0]]), 0.12);
  return a.slice(0, -1).concat(b.slice(0, -1));
}
