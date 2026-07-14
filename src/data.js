// MBTA rapid-transit schematic geometry & metadata.
//
// This file is the single source of truth for the diagram. Everything else is
// data-driven from it. Coordinates live in an abstract 0..1000 (x) space and an
// unbounded y; the SVG viewBox is derived from the station bounds at load time.
//
// Station ids are the MBTA GTFS *parent station* ids ("place-*"). Live vehicle
// data reports child platform stops; we resolve those to parents at runtime and
// look them up here, so these ids must match the API. A dev-time self-check
// (see api.js `auditStations`) flags any id the live API doesn't recognise.

// The commuter-rail half of the network (stations + line paths) is generated
// from the live GTFS by scripts/gen-cr.py, projected into this same coordinate
// space, and merged below — so everything downstream stays layer-agnostic.
import { CR_STATIONS, CR_LINES, CR_ROUTES } from './cr-geometry.js';

export const COLORS = {
  red: '#DA291C',
  orange: '#ED8B00',
  blue: '#003DA5',
  green: '#00843D',
  silver: '#7C878E',
  commuter: '#C264B0', // MBTA commuter-rail purple (#80276C), brightened for dark bg
};

// Which API route ids feed each drawn line. Used to bucket live vehicles.
export const ROUTE_COLOR = {
  Red: 'red',
  Mattapan: 'red',
  Orange: 'orange',
  Blue: 'blue',
  'Green-B': 'green',
  'Green-C': 'green',
  'Green-D': 'green',
  'Green-E': 'green',
};
for (const r of CR_ROUTES) ROUTE_COLOR[r] = 'commuter';

// Which drawn layer each API route belongs to, and the route ids we poll per
// layer. Kept split so we only ask the API for the trains a layer needs.
export const SUBWAY_ROUTES = ['Red', 'Mattapan', 'Orange', 'Blue', 'Green-B', 'Green-C', 'Green-D', 'Green-E'];
export const CR_ROUTE_IDS = CR_ROUTES;
export const ROUTE_LAYER = {};
for (const r of SUBWAY_ROUTES) ROUTE_LAYER[r] = 'subway';
for (const r of CR_ROUTES) ROUTE_LAYER[r] = 'cr';
export const ROUTES_FOR = { subway: SUBWAY_ROUTES, cr: CR_ROUTE_IDS, both: [...SUBWAY_ROUTES, ...CR_ROUTE_IDS] };

// --- Stations -------------------------------------------------------------
// s(id, name, x, y). Kept terse so the whole network is scannable.
const S = {};
function s(id, name, x, y) { S[id] = { id, name, x, y }; return id; }

// Red Line — trunk (Alewife -> JFK/UMass), running NW to downtown.
s('place-alfcl', 'Alewife', 160, 150);
s('place-davis', 'Davis', 198, 224);
s('place-portr', 'Porter', 236, 298);
s('place-harsq', 'Harvard', 274, 372);
s('place-cntsq', 'Central', 312, 446);
s('place-knncl', 'Kendall/MIT', 352, 532);
s('place-chmnl', 'Charles/MGH', 410, 650);
s('place-pktrm', 'Park Street', 452, 772);
s('place-dwnxg', 'Downtown Crossing', 566, 812);
s('place-sstat', 'South Station', 636, 860);
s('place-brdwy', 'Broadway', 690, 940);
s('place-andrw', 'Andrew', 726, 1022);
s('place-jfk',   'JFK/UMass', 762, 1108);
// Red — Ashmont branch
s('place-shmnl', 'Savin Hill', 726, 1196);
s('place-fldcr', 'Fields Corner', 726, 1276);
s('place-smmnl', 'Shawmut', 726, 1356);
s('place-asmnl', 'Ashmont', 726, 1436);
// Red — Braintree branch
s('place-nqncy', 'North Quincy', 860, 1196);
s('place-wlsta', 'Wollaston', 892, 1278);
s('place-qnctr', 'Quincy Center', 924, 1360);
s('place-qamnl', 'Quincy Adams', 956, 1442);
s('place-brntn', 'Braintree', 988, 1524);
// Mattapan trolley (Ashmont -> Mattapan)
s('place-cedgr', 'Cedar Grove', 668, 1500);
s('place-butlr', 'Butler', 636, 1560);
s('place-miltt', 'Milton', 604, 1616);
s('place-cenav', 'Central Avenue', 572, 1668);
s('place-valrd', 'Valley Road', 540, 1716);
s('place-capst', 'Capen Street', 508, 1760);
s('place-matt',  'Mattapan', 470, 1806);

// Orange Line (Oak Grove -> Forest Hills), the near-vertical spine.
s('place-ogmnl', 'Oak Grove', 596, 150);
s('place-mlmnl', 'Malden Center', 596, 224);
s('place-welln', 'Wellington', 596, 298);
s('place-astao', 'Assembly', 596, 372);
s('place-sull',  'Sullivan Square', 596, 446);
s('place-ccmnl', 'Community College', 578, 520);
s('place-north', 'North Station', 546, 610);
s('place-haecl', 'Haymarket', 588, 668);
s('place-state', 'State', 648, 716);
// (Downtown Crossing shared with Red, defined above)
s('place-chncl', 'Chinatown', 604, 884);
s('place-tumnl', 'Tufts Medical Center', 584, 958);
s('place-bbsta', 'Back Bay', 552, 1032);
s('place-masta', 'Massachusetts Avenue', 536, 1106);
s('place-rugg',  'Ruggles', 524, 1180);
s('place-rcmnl', 'Roxbury Crossing', 512, 1254);
s('place-jaksn', 'Jackson Square', 500, 1328);
s('place-sbmnl', 'Stony Brook', 488, 1402);
s('place-grnst', 'Green Street', 476, 1476);
s('place-forhl', 'Forest Hills', 464, 1550);

// Blue Line (Wonderland -> Bowdoin), arriving from the NE.
s('place-wondl', 'Wonderland', 946, 300);
s('place-rbmnl', 'Revere Beach', 912, 366);
s('place-bmmnl', 'Beachmont', 878, 432);
s('place-sdmnl', 'Suffolk Downs', 844, 498);
s('place-orhte', 'Orient Heights', 810, 560);
s('place-wimnl', 'Wood Island', 784, 616);
s('place-aport', 'Airport', 762, 668);
s('place-mvbcl', 'Maverick', 744, 714);
s('place-aqucl', 'Aquarium', 712, 726);
// State shared (Orange)
s('place-gover', 'Government Center', 512, 716);
s('place-bomnl', 'Bowdoin', 432, 700);

// Green Line — northern GLX legs.
// E leg (Medford/Tufts) and D leg (Union Square) join at Lechmere.
s('place-mdftf', 'Medford/Tufts', 392, 300);
s('place-balsq', 'Ball Square', 406, 350);
s('place-mgngl', 'Magoun Square', 420, 398);
s('place-gilmn', 'Gilman Square', 434, 446);
s('place-esomr', 'East Somerville', 448, 494);
s('place-unsqu', 'Union Square', 408, 540);
s('place-lech',  'Lechmere', 470, 584);
s('place-spmnl', 'Science Park', 510, 616);
// (North Station, Haymarket, Government Center, Park Street shared)
s('place-boyls', 'Boylston', 420, 822);
s('place-armnl', 'Arlington', 388, 868);
s('place-coecl', 'Copley', 356, 912);
// Green E leg south (Copley -> Heath Street)
s('place-prmnl', 'Prudential', 352, 962);
s('place-symcl', 'Symphony', 336, 1010);
s('place-nuniv', 'Northeastern University', 320, 1058);
s('place-mfa',   'Museum of Fine Arts', 304, 1106);
s('place-lngmd', 'Longwood Medical Area', 288, 1154);
s('place-brmnl', 'Brigham Circle', 272, 1202);
s('place-fenwd', 'Fenwood Road', 256, 1246);
s('place-mispk', 'Mission Park', 240, 1288);
s('place-rvrwy', 'Riverway', 224, 1330);
s('place-bckhl', 'Back of the Hill', 208, 1372);
s('place-hsmnl', 'Heath Street', 192, 1414);
// Green B/C/D shared: Copley -> Hynes -> Kenmore
s('place-hymnl', 'Hynes Convention Center', 320, 902);
s('place-kencl', 'Kenmore', 264, 918);
// Green D branch (Kenmore -> Riverside), fanning SW.
s('place-fenwy', 'Fenway', 224, 972);
s('place-longw', 'Longwood', 200, 1016);
s('place-bvmnl', 'Brookline Village', 180, 1060);
s('place-brkhl', 'Brookline Hills', 160, 1104);
s('place-bcnfd', 'Beaconsfield', 140, 1148);
s('place-rsmnl', 'Reservoir', 120, 1192);
s('place-chhil', 'Chestnut Hill', 100, 1236);
s('place-newto', 'Newton Centre', 84, 1280);
s('place-newtn', 'Newton Highlands', 68, 1324);
s('place-eliot', 'Eliot', 54, 1366);
s('place-waban', 'Waban', 42, 1408);
s('place-woodl', 'Woodland', 32, 1450);
s('place-river', 'Riverside', 24, 1492);
// Green C branch (Kenmore -> Cleveland Circle), flat W along Beacon St.
s('place-smary', "St. Mary's Street", 246, 911);
s('place-hwsst', 'Hawes Street', 227, 904);
s('place-kntst', 'Kent Street', 209, 897);
s('place-stpul', 'St. Paul Street', 190, 890);
s('place-cool',  'Coolidge Corner', 172, 884);
s('place-sumav', 'Summit Avenue', 153, 877);
s('place-bndhl', 'Brandon Hall', 135, 870);
s('place-fbkst', 'Fairbanks Street', 116, 863);
s('place-bcnwa', 'Washington Square', 98, 856);
s('place-tapst', 'Tappan Street', 79, 849);
s('place-denrd', 'Dean Road', 61, 842);
s('place-engav', 'Englewood Avenue', 42, 835);
s('place-clmnl', 'Cleveland Circle', 24, 828);
// Green B branch (Kenmore -> Boston College), climbing NW along Comm Ave.
s('place-bland', 'Blandford Street', 251, 895);
s('place-buest', 'Boston University East', 238, 872);
s('place-bucen', 'Boston University Central', 226, 849);
s('place-amory', 'Amory Street', 213, 826);
s('place-babck', 'Babcock Street', 200, 802);
s('place-brico', 'Packards Corner', 188, 779);
s('place-harvd', 'Harvard Avenue', 175, 756);
s('place-grigg', 'Griggs Street', 162, 733);
s('place-alsgr', 'Allston Street', 150, 710);
s('place-wrnst', 'Warren Street', 137, 687);
s('place-wascm', 'Washington Street', 124, 664);
s('place-sthld', 'Sutherland Road', 111, 641);
s('place-chswk', 'Chiswick Road', 99, 618);
s('place-chill', 'Chestnut Hill Avenue', 86, 595);
s('place-sougr', 'South Street', 73, 571);
s('place-lake',  'Boston College', 60, 548);

// Merge in the generated commuter-rail stations. Shared interchanges (North
// Station, Back Bay, …) are omitted from CR_STATIONS, so they keep the subway
// coords defined above and the two layers meet exactly there.
for (const [id, st] of Object.entries(CR_STATIONS)) {
  if (!S[id]) S[id] = { id, name: st.name, x: st.x, y: st.y };
}

export const STATIONS = S;

// --- Lines ----------------------------------------------------------------
// Each entry is one drawn poly-path. Green is expressed as four full branch
// paths that overlap on the shared trunk (same colour, so overlap is invisible).
// `routes` lists the API route ids whose vehicles ride this colour.
const RED_TRUNK = [
  'place-alfcl','place-davis','place-portr','place-harsq','place-cntsq',
  'place-knncl','place-chmnl','place-pktrm','place-dwnxg','place-sstat',
  'place-brdwy','place-andrw','place-jfk',
];
const GREEN_TRUNK = [
  'place-north','place-haecl','place-gover','place-pktrm','place-boyls',
  'place-armnl','place-coecl',
];
const GREEN_NORTH_E = ['place-mdftf','place-balsq','place-mgngl','place-gilmn','place-esomr','place-lech','place-spmnl','place-north'];
const GREEN_NORTH_D = ['place-unsqu','place-lech','place-spmnl','place-north'];
const GREEN_BCD = ['place-coecl','place-hymnl','place-kencl'];

const SUBWAY_LINE_DEFS = [
  {
    id: 'red', color: 'red', routes: ['Red'],
    paths: [
      [...RED_TRUNK, 'place-shmnl','place-fldcr','place-smmnl','place-asmnl'],
      [...RED_TRUNK, 'place-nqncy','place-wlsta','place-qnctr','place-qamnl','place-brntn'],
    ],
  },
  {
    id: 'mattapan', color: 'red', routes: ['Mattapan'], dashed: true,
    paths: [['place-asmnl','place-cedgr','place-butlr','place-miltt','place-cenav','place-valrd','place-capst','place-matt']],
  },
  {
    id: 'orange', color: 'orange', routes: ['Orange'],
    paths: [[
      'place-ogmnl','place-mlmnl','place-welln','place-astao','place-sull','place-ccmnl',
      'place-north','place-haecl','place-state','place-dwnxg','place-chncl','place-tumnl',
      'place-bbsta','place-masta','place-rugg','place-rcmnl','place-jaksn','place-sbmnl',
      'place-grnst','place-forhl',
    ]],
  },
  {
    id: 'blue', color: 'blue', routes: ['Blue'],
    paths: [[
      'place-wondl','place-rbmnl','place-bmmnl','place-sdmnl','place-orhte','place-wimnl',
      'place-aport','place-mvbcl','place-aqucl','place-state','place-gover','place-bomnl',
    ]],
  },
  {
    id: 'green-e', color: 'green', routes: ['Green-E'],
    paths: [[
      ...GREEN_NORTH_E, ...GREEN_TRUNK.slice(1),
      'place-prmnl','place-symcl','place-nuniv','place-mfa','place-lngmd','place-brmnl',
      'place-fenwd','place-mispk','place-rvrwy','place-bckhl','place-hsmnl',
    ]],
  },
  {
    id: 'green-d', color: 'green', routes: ['Green-D'],
    paths: [[
      ...GREEN_NORTH_D, ...GREEN_TRUNK.slice(1), ...GREEN_BCD.slice(1),
      'place-fenwy','place-longw','place-bvmnl','place-brkhl','place-bcnfd','place-rsmnl',
      'place-chhil','place-newto','place-newtn','place-eliot','place-waban','place-woodl','place-river',
    ]],
  },
  {
    id: 'green-c', color: 'green', routes: ['Green-C'],
    paths: [[
      ...GREEN_TRUNK, ...GREEN_BCD.slice(1),
      'place-smary','place-hwsst','place-kntst','place-stpul','place-cool','place-sumav',
      'place-bndhl','place-fbkst','place-bcnwa','place-tapst','place-denrd','place-engav','place-clmnl',
    ]],
  },
  {
    id: 'green-b', color: 'green', routes: ['Green-B'],
    paths: [[
      ...GREEN_TRUNK, ...GREEN_BCD.slice(1),
      'place-bland','place-buest','place-bucen','place-amory','place-babck','place-brico',
      'place-harvd','place-grigg','place-alsgr','place-wrnst','place-wascm','place-sthld',
      'place-chswk','place-chill','place-sougr','place-lake',
    ]],
  },
];

// Generated commuter-rail lines, adapted to the same shape as the subway lines.
const CR_LINE_DEFS = CR_LINES.map((l) => ({
  id: l.id, color: 'commuter', layer: 'cr', routes: [l.route],
  name: l.name, paths: l.paths,
}));

// The full draw list. Commuter rail is listed first so it renders *beneath* the
// denser, higher-priority subway. Each line carries the layer it belongs to.
export const LINES = [
  ...CR_LINE_DEFS,
  ...SUBWAY_LINE_DEFS.map((l) => ({ ...l, layer: 'subway' })),
];

// Human labels for the legend / route badges, tagged by layer.
export const LINE_META = [
  { key: 'red', label: 'Red Line', color: COLORS.red, layer: 'subway' },
  { key: 'orange', label: 'Orange Line', color: COLORS.orange, layer: 'subway' },
  { key: 'green', label: 'Green Line', color: COLORS.green, layer: 'subway' },
  { key: 'blue', label: 'Blue Line', color: COLORS.blue, layer: 'subway' },
  { key: 'commuter', label: 'Commuter Rail', color: COLORS.commuter, layer: 'cr' },
];

// Derived: how many distinct *subway* colours touch each station (>=2 =>
// transfer, drawn as a larger interchange dot). Commuter rail is deliberately
// excluded so the subway-only view looks exactly as it did before the CR layer
// existed — a station served only by a (possibly hidden) CR line shouldn't
// suddenly render as a transfer.
export const TRANSFERS = (() => {
  const byStation = {};
  for (const line of LINES) {
    if (line.layer === 'cr') continue;
    for (const path of line.paths) {
      for (const id of path) {
        (byStation[id] ||= new Set()).add(line.color);
      }
    }
  }
  const out = {};
  for (const [id, set] of Object.entries(byStation)) out[id] = set.size;
  return out;
})();

// Which layer(s) each station belongs to, derived from the lines that touch it.
// Drives per-station show/hide when toggling layers: a station shown only in
// one layer is tagged 'only-sub' / 'only-cr'; shared interchanges get neither
// and are always visible. Same idea for each line stroke (see LINE_LAYER_CLASS).
export const STATION_LAYERS = (() => {
  const m = {};
  for (const line of LINES) {
    for (const path of line.paths) {
      for (const id of path) (m[id] ||= new Set()).add(line.layer);
    }
  }
  return m;
})();

// '' (shared, always shown) | 'only-sub' | 'only-cr'. Undefined layers => shared.
export function layerClass(layers) {
  if (!layers || layers.size !== 1) return '';
  return layers.has('cr') ? 'only-cr' : 'only-sub';
}

// Route ids validated by the dev-time station audit (subway only — CR ids are
// generated straight from the API, so they're valid by construction).
export const TRACKED_ROUTES = SUBWAY_ROUTES;
