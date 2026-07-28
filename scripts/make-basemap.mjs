// Author the geography underlay directly in schematic space.
//
// Why authored and not derived: the diagram is topological, not geographic —
// downtown is inflated ~10x, the Green C branch is straightened, the commuter
// rail is radially compressed. Real OSM outlines pushed through that warp come
// out unreadable (see scripts/gen-basemap.py, kept for reference). Every good
// transit map solves this the same way: the Tube map's Thames is a drawn
// ribbon, not a survey. So these are a few simple shapes designed to read
// against THIS diagram.
//
// They're still checked, not eyeballed: every shape is validated against real
// station coordinates, so no station ends up in the water it shouldn't be.
//
//   node scripts/make-basemap.mjs        # validate + write src/basemap.js
//   node scripts/make-basemap.mjs --dry  # validate only
import { writeFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const { STATIONS, STATION_LAYERS, layerClass } = await import(
  pathToFileURL(resolve(here, '..', 'src', 'data.js')).href);

// These shapes are drawn to the subway diagram's proportions, and the app only
// renders them in that view — so only subway-visible stations are checked.
// The commuter-rail layer is radially compressed onto the same canvas, which
// parks Beverly Farms at x=1103 and West Hingham at x=1154, i.e. exactly where
// open ocean belongs; there is no shape that satisfies both layouts.
const CHECKED = Object.entries(STATIONS)
  .filter(([id]) => layerClass(STATION_LAYERS[id]) !== 'only-cr');

// --- Authored geometry ------------------------------------------------------
// The Charles, as a ribbon threading the gap between the Cambridge stations
// (north) and the Green B / downtown stations (south), through the Longfellow
// gap between Kendall and Charles/MGH, past Science Park (which really does
// sit on the dam, mid-river) and out to the harbour.
// Rivers, as ribbons along a centreline.
const RIVERS = [
  // The Charles: threads the gap between the Cambridge stations and the Green
  // B branch, through the Longfellow gap between Kendall and Charles/MGH, past
  // Science Park (really mid-river, on the dam) and out to the harbour.
  { name: 'Charles', width: 26, centre: [
    [40, 452], [150, 496], [250, 530], [325, 562], [381, 591],
    [432, 602], [470, 611], [506, 617], [548, 584], [588, 553], [624, 536]] },
  // The Mystic: north and east of the Green Line Extension, crossing the
  // Orange Line between Assembly and Sullivan exactly as it does in life,
  // then running east to meet the harbour by Charlestown.
  { name: 'Mystic', width: 15, centre: [
    [300, 300], [380, 270], [450, 300], [520, 350],
    [570, 390], [596, 410], [652, 428], [686, 470]] },
  // Chelsea Creek, dividing East Boston from Chelsea.
  { name: 'Chelsea Creek', width: 12, centre: [
    [690, 452], [750, 430], [800, 424], [845, 432]] },
  // The Neponset, which the Mattapan trolley runs alongside for its whole
  // length — so it shadows that line on the seaward side.
  { name: 'Neponset', width: 14, centre: [
    [446, 1842], [520, 1796], [580, 1700], [640, 1600], [692, 1530], [764, 1482]] },
];

// Ponds and reservoirs.
const PONDS = [
  { name: 'Fresh Pond', cx: 116, cy: 232, rx: 27, ry: 21, rot: -20 },
  { name: 'Mystic Lakes', cx: 330, cy: 188, rx: 32, ry: 17, rot: -28 },
  { name: 'Chestnut Hill Reservoir', cx: 70, cy: 700, rx: 25, ry: 21, rot: 0 },
  { name: 'Jamaica Pond', cx: 168, cy: 1332, rx: 22, ry: 27, rot: 12 },
];

// Larger bodies traced as outlines.
const SEAS = [
  // The harbour: river mouth, down the Boston shore, round the south tip, then
  // back up the East Boston shore. Aquarium and Maverick are only ~33 units
  // apart on this diagram, so the channel between them is genuinely narrow.
  { name: 'Harbour', ring: [
    [624, 524],
    [636, 578], [668, 632], [700, 686], [717, 730], [721, 790],
    [735, 880], [763, 960], [800, 1040], [836, 1112],
    [878, 1096], [854, 1004], [824, 908], [788, 818],
    [758, 758], [737, 712], [722, 658], [698, 598], [662, 536]] },
  // The open Atlantic, east of the whole Blue Line — Revere Beach through
  // Winthrop — meeting the harbour south of East Boston.
  { name: 'Atlantic', ring: [
    [970, 285], [1005, 190], [1135, 190], [1135, 800],
    [1000, 778], [900, 716], [820, 650], [806, 612],
    [834, 556], [868, 494], [902, 428], [938, 358]] },
  // Quincy Bay, east of the Braintree branch.
  { name: 'Quincy Bay', ring: [
    [905, 1188], [1135, 1150], [1135, 1625], [1050, 1620],
    [990, 1480], [945, 1330]] },
];

// The harbour: a channel from the river mouth, squeezing between the downtown
// waterfront and East Boston (Aquarium and Maverick are only ~33 units apart
// on this diagram, so it is genuinely narrow there), then opening south-east
// into the bay past South Boston and Dorchester.
// Green space. The Common and Garden sit north-west of the Park St -> Boylston
// leg, because the Green Line runs under Tremont St along the Common's eastern
// edge rather than through it; both stations stay just outside, on their real
// corners.
const PARKS = [
  { name: 'Boston Common', ring: [[442, 766], [410, 816], [372, 792], [404, 742]] },
  { name: 'Public Garden', ring: [[392, 818], [364, 858], [334, 836], [362, 796]] },
];
const PARK_BLOBS = [
  { name: 'Middlesex Fells', cx: 500, cy: 158, rx: 56, ry: 42, rot: -8 },
  { name: 'Back Bay Fens', cx: 272, cy: 1040, rx: 25, ry: 43, rot: -12 },
  { name: 'Franklin Park', cx: 572, cy: 1498, rx: 41, ry: 36, rot: 0 },
  { name: 'Arnold Arboretum', cx: 388, cy: 1622, rx: 34, ry: 30, rot: 20 },
  { name: 'Blue Hills', cx: 624, cy: 1782, rx: 58, ry: 40, rot: -10 },
  { name: 'Chestnut Hill Reservation', cx: 74, cy: 748, rx: 25, ry: 19, rot: 0 },
];
// The Emerald Necklace, linking Jamaica Pond to the Fens the way Olmsted
// intended — it also stitches the south-west of the diagram together.
const PARK_RIBBONS = [
  { name: 'Emerald Necklace', width: 15, centre: [
    [168, 1302], [190, 1230], [215, 1150], [245, 1080], [268, 1046]] },
];

// May sit *inside* a shape, because in reality it does.
const INSIDE_OK = new Set([
  'place-spmnl',  // Science Park — on the Charles River Dam, mid-river
]);
// Must stay on land, but is allowed to hug the shore — these are the genuinely
// waterfront/park-edge stations, so demanding clearance would be wrong.
const EDGE_OK = new Set([
  'place-north',  // North Station, a block off the Charles
  'place-aqucl',  // Aquarium, on the downtown waterfront
  'place-mvbcl',  // Maverick, facing it across the harbour
  'place-pktrm', 'place-boyls', 'place-armnl',  // ring the Common / Garden
]);
const MARGIN = 9;   // how much clear space every other station wants

// --- Helpers ----------------------------------------------------------------
const catmull = (pts, perSeg = 12) => {
  const out = [];
  const P = [pts[0], ...pts, pts[pts.length - 1]];
  for (let i = 1; i + 2 < P.length; i++) {
    const [p0, p1, p2, p3] = [P[i - 1], P[i], P[i + 1], P[i + 2]];
    for (let s = 0; s < perSeg; s++) {
      const t = s / perSeg, t2 = t * t, t3 = t2 * t;
      out.push([
        0.5 * ((2 * p1[0]) + (-p0[0] + p2[0]) * t
          + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2
          + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3),
        0.5 * ((2 * p1[1]) + (-p0[1] + p2[1]) * t
          + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2
          + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3),
      ]);
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
};

// Turn a centreline into a closed ribbon polygon of the given width.
const ribbon = (centre, width) => {
  const c = catmull(centre);
  const half = width / 2;
  const left = [], right = [];
  for (let i = 0; i < c.length; i++) {
    const a = c[Math.max(0, i - 1)], b = c[Math.min(c.length - 1, i + 1)];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const L = Math.hypot(dx, dy) || 1;
    const nx = -dy / L, ny = dx / L;
    left.push([c[i][0] + nx * half, c[i][1] + ny * half]);
    right.push([c[i][0] - nx * half, c[i][1] - ny * half]);
  }
  return [...left, ...right.reverse()];
};

// A soft rounded body — ponds, reservoirs, park land.
const blob = ({ cx, cy, rx, ry, rot = 0 }, n = 30) => {
  const t = (rot * Math.PI) / 180;
  const [c, s] = [Math.cos(t), Math.sin(t)];
  return Array.from({ length: n }, (_, i) => {
    const a = (2 * Math.PI * i) / n;
    const [x, y] = [rx * Math.cos(a), ry * Math.sin(a)];
    return [cx + x * c - y * s, cy + x * s + y * c];
  });
};

const inside = (pt, poly) => {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > pt[1]) !== (yj > pt[1])
      && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
};
const segDist = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
};
const ringDist = (p, poly) => Math.min(...poly.map((_, i) =>
  segDist(p, poly[i], poly[(i + 1) % poly.length])));

const toPath = (poly) =>
  'M' + poly.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join(' L') + ' Z';

// --- Validate ---------------------------------------------------------------
// Everything goes in `water` / `park` (drawn as individual fills). The `sea`
// slot renders as a single even-odd path, so overlapping bodies there would
// XOR each other into holes.
const shapes = [
  ...SEAS.map((s) => ({ label: s.name, kind: 'water', ring: catmull(s.ring, 8) })),
  ...RIVERS.map((r) => ({ label: r.name, kind: 'water', ring: ribbon(r.centre, r.width) })),
  ...PONDS.map((p) => ({ label: p.name, kind: 'water', ring: blob(p) })),
  ...PARKS.map((p) => ({ label: p.name, kind: 'park', ring: catmull(p.ring, 6) })),
  ...PARK_BLOBS.map((p) => ({ label: p.name, kind: 'park', ring: blob(p) })),
  ...PARK_RIBBONS.map((p) => ({ label: p.name, kind: 'park', ring: ribbon(p.centre, p.width) })),
];

let problems = 0;
for (const s of shapes) {
  const submerged = [], tight = [];
  for (const [id, st] of CHECKED) {
    if (INSIDE_OK.has(id)) continue;
    const p = [st.x, st.y];
    if (inside(p, s.ring)) submerged.push(`${st.name} (${id})`);
    else if (!EDGE_OK.has(id)) {
      const d = ringDist(p, s.ring);
      if (d < MARGIN) tight.push(`${st.name} ${d.toFixed(1)}`);
    }
  }
  const flag = submerged.length ? 'FAIL' : tight.length ? 'warn' : 'ok  ';
  console.log(`${flag} ${s.label.padEnd(15)} ${s.ring.length} pts`);
  if (submerged.length) { problems++; console.log(`       inside: ${submerged.join(', ')}`); }
  if (tight.length) console.log(`       close:  ${tight.join(', ')}`);
}

if (process.argv.includes('--dry')) process.exit(problems ? 1 : 0);
if (problems) {
  console.error('\nRefusing to write: a station would sit in the water.');
  process.exit(1);
}

// --- Emit -------------------------------------------------------------------
const pick = (kind) => shapes.filter((s) => s.kind === kind).map((s) => toPath(s.ring));
const body = `// AUTO-GENERATED by scripts/make-basemap.mjs — do not edit by hand.
//
// A deliberately stylised underlay, authored in schematic coordinates rather
// than derived from survey data. The diagram is topological (downtown is
// inflated, branches are straightened), so real coastlines warped into it read
// as noise; a drawn river reads as a river. Same choice the Tube map makes
// with the Thames. Shapes are validated against station positions by the
// generator, so nothing lands in the water that shouldn't.
//
// Regenerate:  node scripts/make-basemap.mjs

export const BASEMAP = {
  sea: [
${pick('sea').map((d) => `    '${d}',`).join('\n')}
  ],
  water: [
${pick('water').map((d) => `    '${d}',`).join('\n')}
  ],
  park: [
${pick('park').map((d) => `    '${d}',`).join('\n')}
  ],
  runway: [],
};
`;
writeFileSync(resolve(here, '..', 'src', 'basemap.js'), body);
console.log(`\nwrote src/basemap.js (${(body.length / 1024).toFixed(1)} KB)`);
