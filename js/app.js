'use strict';
const APP_VERSION = 3; // bump with ?v= in index.html on every release so phones fetch fresh files
(() => {
  const $ = id => document.getElementById(id);
  // Print sizes in inches (short side x long side). The long side follows the photo's orientation.
  const SIZES = [
    [6, 6], [8, 8], [8, 10], [9, 12], [11, 14], [12, 12], [12, 16], [16, 20], [18, 24],
    [20, 20], [24, 36], [30, 40], [36, 48], [40, 60], [48, 72],
  ];
  const DEFAULT_SIZE = '16x20';
  const label = ([s, l]) => (s === 48 && l === 72) ? '48 × 72 in (4 × 6 ft poster)'
    : (l >= 36 ? `${s} × ${l} in (${+(s / 12).toFixed(1)} × ${+(l / 12).toFixed(1)} ft)` : `${s} × ${l} in`);
  const DETAIL_NAMES = { 1: 'Very low', 2: 'Low', 3: 'Medium', 4: 'High', 5: 'Very high' };

  let LIB = null, paintsById = {};
  let source = null;        // { rgba, w, h, url, name }
  let result = null;        // last worker result
  let urls = {};            // blob URLs for current views
  let view = 'preview';
  let photo = null;         // loaded <img> of the original
  let worker = null, debounce = 0;

  // ---------- library ----------
  fetch('data/library.json?v=' + APP_VERSION).then(r => r.json()).then(lib => {
    LIB = lib;
    lib.paints.forEach(p => { paintsById[p.id] = p; });
    $('libCount').textContent = lib.colors.length;
    $('baseCount').textContent = lib.paints.length;
    const grid = $('lib');
    lib.colors.forEach(c => {
      const s = document.createElement('span');
      s.style.background = c.hex; s.title = '#' + c.id;
      s.onclick = () => {
        grid.querySelectorAll('.sel').forEach(e => e.classList.remove('sel'));
        s.classList.add('sel');
        $('libPick').innerHTML = `<b>Color ${c.id}</b> (${c.hex}): ${recipeText(c.recipe)}`;
      };
      grid.appendChild(s);
    });
    if (photo) prepare();
  });

  function recipeText(recipe) {
    if (recipe.length === 1) return `${paintsById[recipe[0][0]].name}, straight from the tube`;
    return recipe.map(([id, n]) => `${n} part${n > 1 ? 's' : ''} ${paintsById[id].name}`).join(' + ');
  }

  // ---------- upload ----------
  const drop = $('drop');
  $('file').addEventListener('change', e => e.target.files[0] && load(e.target.files[0]));
  ['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) load(f); });

  function load(file) {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      if (photo) URL.revokeObjectURL(photo.src);
      photo = img;
      $('controls').hidden = false; $('viewer').hidden = false;
      drop.classList.add('compact');
      drop.querySelector('.drop-big').textContent = 'Choose a different photo';
      prepare(file.name.replace(/\.[^.]+$/, '') || 'swatch');
    };
    img.onerror = () => alert("That file couldn't be opened as an image.");
    img.src = url;
  }

  // Crop the photo (centered) to the print size's shape and scale it to the working resolution.
  function prepare(name) {
    if (!photo) return;
    const [s, l] = $('size').value.split('x').map(Number);
    const iw = photo.naturalWidth, ih = photo.naturalHeight;
    const landscape = iw > ih;
    const wIn = landscape ? l : s, hIn = landscape ? s : l;
    const target = wIn / hIn;
    let cw = iw, ch = ih;
    if (iw / ih > target) cw = ih * target; else ch = iw / target;
    const longPx = Math.min(2400, Math.max(900, Math.round(Math.max(wIn, hIn) * 50)));
    const w = wIn >= hIn ? longPx : Math.round(longPx * target);
    const h = wIn >= hIn ? Math.round(longPx / target) : longPx;
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
    ctx.drawImage(photo, (iw - cw) / 2, (ih - ch) / 2, cw, ch, 0, 0, w, h);
    source = { rgba: ctx.getImageData(0, 0, w, h).data, w, h, wIn, hIn,
      url: cv.toDataURL('image/jpeg', 0.9), name: name || (source && source.name) || 'swatch' };
    $('sizeVal').textContent = `${wIn} × ${hIn} in`;
    const big = Math.max(wIn, hIn) > 11;
    $('printHint').textContent = big
      ? `At ${wIn} × ${hIn} in, take the pattern PDF to a print shop (FedEx Office, Staples, etc.). "Print at home" makes a scaled-down proof.`
      : 'This size fits on letter paper, so "Print at home" works. The PDF prints at exact size.';
    run();
  }

  // ---------- controls ----------
  const sizeSel = $('size');
  SIZES.forEach(sz => {
    const o = document.createElement('option');
    o.value = sz.join('x'); o.textContent = label(sz);
    if (o.value === DEFAULT_SIZE) o.selected = true;
    sizeSel.appendChild(o);
  });
  sizeSel.addEventListener('change', () => prepare());
  const colors = $('colors'), detail = $('detail');
  const sync = () => { $('colorsVal').textContent = colors.value; $('detailVal').textContent = DETAIL_NAMES[detail.value]; };
  [colors, detail].forEach(el => el.addEventListener('input', () => {
    sync(); clearTimeout(debounce); debounce = setTimeout(run, 350);
  }));
  sync();

  document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
    view = b.dataset.view; show();
  }));

  // ---------- conversion ----------
  function run() {
    if (!source || !LIB) return;
    if (worker) worker.terminate();
    worker = new Worker('js/worker.js?v=' + APP_VERSION);
    busy(true, 'Starting…', 2);
    worker.onmessage = e => {
      const m = e.data;
      if (m.type === 'progress') return busy(true, m.step + '…', m.pct);
      if (m.type === 'error') { busy(false); alert('Something went wrong: ' + m.message); return; }
      worker.terminate(); worker = null;
      result = m;
      Object.values(urls).forEach(u => URL.revokeObjectURL(u));
      urls = {
        pattern: URL.createObjectURL(new Blob([m.pattern], { type: 'image/svg+xml' })),
        preview: URL.createObjectURL(new Blob([m.preview], { type: 'image/svg+xml' })),
      };
      busy(false); show(); renderKey();
    };
    worker.postMessage({
      rgba: source.rgba, w: source.w, h: source.h,
      library: LIB.colors, nColors: +colors.value, detail: +detail.value,
      wIn: source.wIn, hIn: source.hIn,
    });
  }

  function busy(on, text, pct) {
    $('busy').hidden = !on;
    if (text) $('busyText').textContent = text;
    if (pct != null) $('barFill').style.width = pct + '%';
  }

  function show() {
    const img = $('viewImg');
    if (view === 'original' && source) img.src = source.url;
    else if (urls[view]) img.src = urls[view];
    if (result) $('stats').textContent = (view === 'preview' ? `What it looks like painted with these ${result.palette.length} colors. ` : '')
      + `${result.regions} areas to paint · ${result.palette.length} colors · ${result.wIn} × ${result.hIn} in`;
  }

  function renderKey() {
    const ol = $('key'); ol.innerHTML = '';
    const used = new Set();
    result.palette.forEach(p => {
      const c = LIB.colors[p.lib];
      c.recipe.forEach(([id]) => used.add(id));
      const li = document.createElement('li');
      li.innerHTML = `<span class="n">${p.number}</span><span class="sw" style="background:${c.hex}"></span>
        <span><span class="rec">${recipeText(c.recipe)}</span><br><span class="amt">${amount(p.share)} · library color ${c.id}</span></span>`;
      ol.appendChild(li);
    });
    $('paintsUsed').textContent = LIB.paints.filter(p => used.has(p.id)).map(p => p.name).join(', ');
    $('calibNote').hidden = !!LIB.calibrated;
    $('keyCard').hidden = false;
  }
  const amount = s => s < 0.01 ? 'under 1% of the painting' : `about ${Math.round(s * 100)}% of the painting`;

  // ---------- outputs ----------
  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  $('dlPattern').onclick = () => result && download(new Blob([result.patternPrint], { type: 'image/svg+xml' }), `${fileBase()}-pattern.svg`);
  const fileBase = () => `${source.name}-${result.wIn}x${result.hIn}`;

  // ---------- PDFs ----------
  let pdfLibs = null;
  function loadPdfLibs() {
    if (!pdfLibs) pdfLibs = ['vendor/jspdf.umd.min.js?v=' + APP_VERSION, 'vendor/svg2pdf.umd.min.js?v=' + APP_VERSION].reduce((p, src) => p.then(() => new Promise((ok, bad) => {
      const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = bad; document.head.appendChild(s);
    })), Promise.resolve());
    return pdfLibs;
  }
  async function withBusy(text, fn) {
    busy(true, text, 50);
    await new Promise(r => setTimeout(r, 30));
    try { await fn(); } catch (e) { alert('Could not make the PDF: ' + e.message); }
    busy(false);
  }

  $('dlPdf').onclick = () => result && withBusy('Making the PDF…', async () => {
    await loadPdfLibs();
    const { jsPDF } = window.jspdf;
    const { wIn, hIn } = result;
    const doc = new jsPDF({ unit: 'in', format: [wIn, hIn], orientation: wIn > hIn ? 'landscape' : 'portrait', compress: true });
    const holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-99999px;top:0;width:10px;height:10px;overflow:hidden';
    holder.innerHTML = result.pattern;
    document.body.appendChild(holder);
    try { await doc.svg(holder.firstElementChild, { x: 0, y: 0, width: wIn, height: hIn }); }
    finally { holder.remove(); }
    doc.save(`${fileBase()}-pattern.pdf`);
  });

  $('dlKey').onclick = () => result && withBusy('Making the color key…', async () => {
    await loadPdfLibs();
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'pt', format: 'letter' });
    const W = 612, H = 792, M = 40;
    // painted preview thumbnail
    const png = await svgToPng(urls.preview, 600);
    const tw = 170, th = tw * result.h / result.w;
    doc.addImage(png, 'PNG', W - M - tw, M, tw, Math.min(th, 220));
    doc.setFont('helvetica', 'bold'); doc.setFontSize(20); doc.text('Swatch color key', M, M + 16);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.setTextColor(80);
    const intro = `${result.wIn} × ${result.hIn} in · ${result.palette.length} colors · ${result.regions} areas. Mix each color by the parts listed ` +
      `(e.g. 2 parts + 1 part). The % is roughly how much of the painting uses that color, so you can mix enough in one batch.` +
      (LIB.calibrated ? '' : ' Recipes are estimates from a temporary library: test-mix a small amount first.');
    let y = M + 34;
    const introLines = doc.splitTextToSize(intro, W - 2 * M - tw - 16);
    doc.text(introLines, M, y); y += introLines.length * 12 + 6;
    doc.setFont('helvetica', 'bold'); doc.text('Paints needed:', M, y);
    doc.setFont('helvetica', 'normal');
    const pl = doc.splitTextToSize($('paintsUsed').textContent, W - 2 * M - tw - 16 - 70);
    doc.text(pl, M + 70, y); y += pl.length * 12;
    y = Math.max(y + 14, M + Math.min(th, 220) + 16);
    doc.setTextColor(20);
    result.palette.forEach(p => {
      const c = LIB.colors[p.lib];
      const lines = doc.splitTextToSize(recipeText(c.recipe), W - 2 * M - 120);
      const rh = Math.max(22, lines.length * 12 + 8);
      if (y + rh > H - M) { doc.addPage(); y = M; }
      doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.text(String(p.number), M + 12, y + rh / 2 + 4, { align: 'center' });
      const [r, g, b] = [1, 3, 5].map(i => parseInt(c.hex.slice(i, i + 2), 16));
      doc.setFillColor(r, g, b); doc.setDrawColor(150); doc.rect(M + 28, y + 3, 34, rh - 6, 'FD');
      doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.text(lines, M + 72, y + rh / 2 + 4 - (lines.length - 1) * 6);
      doc.setTextColor(110); doc.text(`${Math.max(1, Math.round(p.share * 100))}%`, W - M, y + rh / 2 + 4, { align: 'right' }); doc.setTextColor(20);
      doc.setDrawColor(220); doc.line(M, y + rh, W - M, y + rh);
      y += rh;
    });
    doc.save(`${fileBase()}-color-key.pdf`);
  });

  function svgToPng(url, width) {
    return new Promise(ok => {
      const img = new Image();
      img.onload = () => {
        const cv = document.createElement('canvas');
        cv.width = width; cv.height = Math.round(width * result.h / result.w);
        cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
        ok(cv.toDataURL('image/png'));
      };
      img.src = url;
    });
  }

  $('dlPreview').onclick = () => {
    if (!result) return;
    const img = new Image();
    img.onload = () => {
      const s = Math.min(2, 4000 / Math.max(result.w, result.h)), cv = document.createElement('canvas');
      cv.width = result.w * s; cv.height = result.h * s;
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      cv.toBlob(b => download(b, `${fileBase()}-painted.png`), 'image/png');
    };
    img.src = urls.preview;
  };

  $('openFull').onclick = () => {
    const u = view === 'original' ? photo && photo.src : urls[view];
    if (u) window.open(u, '_blank');
  };

  $('printBtn').onclick = () => {
    if (!result) return;
    const landscape = result.w > result.h;
    let st = document.getElementById('pageStyle');
    if (!st) { st = document.createElement('style'); st.id = 'pageStyle'; document.head.appendChild(st); }
    st.textContent = `@page { size: ${landscape ? 'landscape' : 'portrait'}; }`;
    const rows = result.palette.map(p => {
      const c = LIB.colors[p.lib];
      return `<tr><td class="n">${p.number}</td><td class="sw"><i style="background:${c.hex}"></i></td>
        <td>${recipeText(c.recipe)}</td><td class="amt">${Math.max(1, Math.round(p.share * 100))}%</td></tr>`;
    }).join('');
    const pr = $('print');
    pr.innerHTML = `
      <div class="pg pg-art"><img src="${urls.pattern}" alt=""></div>
      <div class="pg pk">
        <div class="head"><div>
        <h2>Swatch color key</h2>
        <p>${result.palette.length} colors · ${result.regions} areas. Mix each color by the parts listed (for example, 2 parts + 1 part).
        The % column is roughly how much of the painting uses that color, so you can mix enough in one batch.
        ${LIB.calibrated ? '' : 'Recipes are estimates from a temporary library: test-mix a small amount first.'}</p>
        <p><b>Paints needed:</b> ${$('paintsUsed').textContent}</p>
        </div><img class="mini" src="${urls.preview}" alt=""></div>
        <table>${rows}</table>
      </div>`;
    const imgs = [...pr.querySelectorAll('img')];
    Promise.all(imgs.map(i => i.complete ? 1 : new Promise(r => { i.onload = i.onerror = r; }))).then(() => window.print());
  };
})();
