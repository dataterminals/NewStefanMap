// Render a standalone SVG of the map (geography underlay + lines + stations)
// so the warp can be eyeballed without booting the app.
//   node scripts/preview-basemap.mjs [out.svg] [subway|both]
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = (f) => pathToFileURL(resolve(here, '..', 'src', f)).href;
const { STATIONS, LINES, COLORS, TRANSFERS, STATION_LAYERS, layerClass } = await import(src('data.js'));
const { BASEMAP } = await import(src('basemap.js'));
const { LANDMARKS } = await import(src('landmarks.js'));

const out = process.argv[2] || resolve(here, '..', 'docs', 'basemap-preview.svg');
const mode = process.argv[3] || 'subway';

const visible = (id) => {
  if (mode === 'both') return true;
  const lc = layerClass(STATION_LAYERS[id]);
  return lc === '' || lc === (mode === 'cr' ? 'only-cr' : 'only-sub');
};
const ids = Object.keys(STATIONS).filter(visible);
const xs = ids.map((i) => STATIONS[i].x), ys = ids.map((i) => STATIONS[i].y);
const pad = 60;
const [minX, minY] = [Math.min(...xs) - pad, Math.min(...ys) - pad];
const [maxX, maxY] = [Math.max(...xs) + pad, Math.max(...ys) + pad];
const W = maxX - minX, H = maxY - minY;

const parts = [];
parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX} ${minY} ${W} ${H}" width="${Math.round(W)}" height="${Math.round(H)}">`);
parts.push(`<rect x="${minX}" y="${minY}" width="${W}" height="${H}" fill="#0a0e14"/>`);
parts.push(`<path fill="#10233a" fill-rule="evenodd" d="${BASEMAP.sea.join(' ')}"/>`);
for (const d of BASEMAP.water) parts.push(`<path fill="#10233a" d="${d}"/>`);
for (const d of BASEMAP.park) parts.push(`<path fill="#12291d" d="${d}"/>`);
for (const d of BASEMAP.runway) parts.push(`<path fill="none" stroke="#1c2634" stroke-width="2.5" d="${d}"/>`);

for (const lm of LANDMARKS) {
  const big = ['stadium', 'museum', 'monument'].includes(lm.kind);
  parts.push(`<path fill="${big ? '#26303f' : '#1c2432'}" d="${lm.d}"/>`);
}

for (const line of LINES) {
  if (mode !== 'both' && line.layer !== mode) continue;
  for (const path of line.paths) {
    const pts = path.filter((id) => STATIONS[id]);
    if (pts.length < 2) continue;
    const d = pts.map((id, i) => `${i ? 'L' : 'M'}${STATIONS[id].x} ${STATIONS[id].y}`).join(' ');
    parts.push(`<path d="${d}" fill="none" stroke="${COLORS[line.color]}" stroke-width="5.5" `
      + `stroke-linejoin="round" stroke-linecap="round" opacity="${line.layer === 'cr' ? 0.75 : 1}"/>`);
  }
}
// Mirror the app's default view: only major labels, and drop any that would
// collide. The app measures real text; here we estimate from character count,
// which is close enough to keep the preview representative.
const placed = [];
for (const lm of LANDMARKS.filter((l) => l.major)) {
  const fs = 9.5;
  const w = lm.name.length * fs * 0.52, h = fs * 1.1;
  const box = { x: lm.x - w / 2, y: lm.y - h / 2, w, h };
  const clash = placed.some((o) => box.x < o.x + o.w && box.x + box.w > o.x
    && box.y < o.y + o.h && box.y + box.h > o.y);
  if (clash) continue;
  placed.push(box);
  const esc = lm.name.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  parts.push(`<text x="${lm.x}" y="${lm.y}" text-anchor="middle" `
    + `dominant-baseline="middle" font-family="system-ui, sans-serif" `
    + `font-size="${fs}" font-weight="600" fill="#93a0b4" `
    + `paint-order="stroke" stroke="rgba(10,14,20,.85)" stroke-width="2.5" `
    + `stroke-linejoin="round">${esc}</text>`);
}

for (const id of ids) {
  const st = STATIONS[id];
  const big = (TRANSFERS[id] || 0) >= 2;
  parts.push(`<circle cx="${st.x}" cy="${st.y}" r="${big ? 5.5 : 3.2}" fill="#0a0e14" `
    + `stroke="#e8edf5" stroke-width="${big ? 2.2 : 1.6}"/>`);
}
parts.push('</svg>');
writeFileSync(out, parts.join('\n'));
console.log(`wrote ${out} (${BASEMAP.sea.length} sea, ${BASEMAP.water.length} water, `
  + `${BASEMAP.park.length} park, ${BASEMAP.runway.length} runway paths)`);
