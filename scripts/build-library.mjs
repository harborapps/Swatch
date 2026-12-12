// Builds data/library.json: ~500 well-spread colors, each with a simple mixing recipe
// made from the base paints in data/paints.json. Mixing is predicted with
// Kubelka-Munk (spectral.js). Run: npm i spectral.js && node scripts/build-library.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const spectral = require('spectral.js');

const root = new URL('..', import.meta.url);
const cfg = JSON.parse(readFileSync(new URL('data/paints.json', root)));
const TARGET = Number(process.argv[2] || 500);

const paints = cfg.paints.map(p => {
  const c = new spectral.Color(p.hex);
  c.tintingStrength = p.strength ?? 1;
  return { ...p, color: c };
});
const byId = Object.fromEntries(paints.map(p => [p.id, p]));
const white = byId.W, black = byId.K;

// parts: [[id, parts], ...] -> predicted color
function mixParts(parts) {
  if (parts.length === 1) return byId[parts[0][0]].color;
  // spectral.js weights concentration by factor^2, so pass sqrt(parts)
  return spectral.mix(...parts.map(([id, n]) => [byId[id].color, Math.sqrt(n)]));
}

const candidates = [];
const seen = new Set();
function add(parts) {
  parts = parts.filter(([, n]) => n > 0);
  const g = parts.reduce((a, [, n]) => gcd(a, n), 0);
  parts = parts.map(([id, n]) => [id, n / g]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const key = parts.map(p => p.join(':')).join(',');
  if (seen.has(key)) return;
  seen.add(key);
  const total = parts.reduce((a, [, n]) => a + n, 0);
  if (total > 12) return;
  const c = mixParts(parts);
  const hex = c.toString();
  const lab = new spectral.Color(hex).OKLab;
  candidates.push({ parts, hex, lab, cost: parts.length * 1 + total * 0.04 });
}
function gcd(a, b) { return b ? gcd(b, a % b) : a; }

const nonWhite = paints.filter(p => p.id !== 'W');
const ratios = [[1, 0], [3, 1], [2, 1], [1, 1], [1, 2], [1, 3]];
const tints = [0, 1, 2, 4, 8]; // parts of white per (a+b) unit group
for (const p of paints) add([[p.id, 1]]);
for (let i = 0; i < nonWhite.length; i++) {
  for (let j = i; j < nonWhite.length; j++) {
    const A = nonWhite[i], B = nonWhite[j];
    for (const [ra, rb] of (i === j ? [[1, 0]] : ratios)) {
      for (const tw of tints) {
        const scale = tw === 0 ? 1 : (ra + rb);
        add([[A.id, ra], [B.id, rb], ['W', tw === 0 ? 0 : Math.max(1, Math.round(tw * (ra + rb) / scale))]]);
        if (tw) add([[A.id, ra * 2], [B.id, rb * 2], ['W', tw]]); // lighter steps
      }
      // slight shade with black for deep tones (only single paints and 1:1-ish mixes)
      if (A.id !== 'K' && B.id !== 'K' && ra + rb <= 3) add([[A.id, ra * 4], [B.id, rb * 4], ['K', 1]]);
    }
  }
}
console.log('candidates', candidates.length);

// Greedy farthest-point selection in OKLab, penalizing complex recipes.
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const chosen = [];
const minD = new Float64Array(candidates.length).fill(Infinity);
function choose(idx) {
  chosen.push(candidates[idx]);
  const l = candidates[idx].lab;
  for (let i = 0; i < candidates.length; i++) minD[i] = Math.min(minD[i], dist(l, candidates[i].lab));
}
paints.forEach(p => choose(candidates.findIndex(c => c.parts.length === 1 && c.parts[0][0] === p.id)));
while (chosen.length < TARGET) {
  let best = -1, bestScore = -Infinity;
  for (let i = 0; i < candidates.length; i++) {
    const s = minD[i] - 0.004 * candidates[i].cost;
    if (s > bestScore) { bestScore = s; best = i; }
  }
  if (minD[best] < 0.004) break;
  choose(best);
}

chosen.sort((a, b) => b.lab[0] - a.lab[0]);
const library = {
  generated: new Date().toISOString().slice(0, 10),
  line: cfg.line,
  calibrated: cfg.calibrated,
  paints: cfg.paints.map(({ id, name, hex }) => ({ id, name, hex })),
  colors: chosen.map((c, i) => ({ id: i + 1, hex: c.hex, recipe: c.parts })),
};
writeFileSync(new URL('data/library.json', root), JSON.stringify(library));
const counts = [1, 2, 3].map(n => chosen.filter(c => c.parts.length === n).length);
console.log('chosen', chosen.length, 'by #paints', counts);
