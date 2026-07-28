#!/usr/bin/env python3
"""Generate src/basemap.js — a minimal geographic underlay (water, parks,
Logan's runways) warped to fit the schematic.

The schematic is deliberately non-geographic (downtown inflated, branches
straightened, commuter rail radially compressed), so real-world geometry can't
be dropped underneath with a simple transform. Instead we *warp geography to
the diagram*: every station is a control point (real position -> schematic
position) and each map vertex is displaced by a moving-least-squares affine
deformation over those points. Near stations — the only places riders anchor
to — alignment is exact; between them the map bends smoothly.

Sources:
  * OpenStreetMap via the Overpass API (coastline, water, parks, runways).
    OSM data is ODbL — the app must show "(c) OpenStreetMap contributors".
  * MBTA v3 API for station latitude/longitude.
  * src/data.js + src/cr-geometry.js for schematic coordinates.

The sea is assembled from natural=coastline ways (OSM has no ocean polygons):
stitch ways into chains, clip to the working bbox, then close each chain along
the bbox boundary. OSM's convention is land on the LEFT of a coastline way's
direction, so in a y-up plane the closure walks the boundary clockwise.

Like the other generators here, this is polite to its sources: identifying
User-Agent, disk-cached responses, one Overpass query, and backoff on 429/504.

Run:  python scripts/gen-basemap.py
"""
import json, math, os, re, ssl, subprocess, sys, time
import urllib.error, urllib.parse, urllib.request

UA = "NewStefanMap/gen-basemap (+https://github.com/dataterminals/NewStefanMap)"
OVERPASS = "https://overpass-api.de/api/interpreter"
MBTA = "https://api-v3.mbta.com"
ROOT = os.path.join(os.path.dirname(__file__), "..")
CACHE_DIR = os.environ.get("BM_CACHE", os.path.join(ROOT, "..", "bm-cache"))
OUT = os.path.join(ROOT, "src", "basemap.js")

# Working bbox (south, west, north, east): the subway network plus ~a Rt-128
# belt of margin. The commuter-rail view extends far beyond; the underlay just
# fades out there rather than fetching half of eastern Massachusetts.
BBOX = (42.18, -71.30, 42.46, -70.92)

MIN_WATER_KM2 = 0.02
MIN_PARK_KM2 = 0.06

# Hand-placed pins for geometry the stations alone can't disambiguate — river
# details riders treat as ground truth. Each maps a real-world point to a
# schematic point; the h-softened MLS blends them smoothly with the stations.
VIRTUAL_CONTROLS = [
    # (real point, schematic point, weight). Weight >1 because one pin must
    # out-pull the several stations blended within the softening radius.
    # Mid-crossing geography -> midpoint of the schematic segment that crosses
    # there. Weights only matter to the MLS warp; the piecewise-affine warp
    # honours every control exactly.
    ((42.3613, -71.0786), (381, 591), 10.0),   # Longfellow: Red, Kendall-Charles/MGH
    ((42.3665, -71.0646), (528, 613), 8.0),    # dam: Green, Science Park-North Station
    ((42.3480, -71.0565), (663, 900), 8.0),    # Fort Point Channel: Red, South Sta-Broadway
]
# Known soft spot: the Charles grazes the Harvard-Central track (see
# check-basemap.py). No station sits between Harvard and the river, so one
# large triangle governs that gap. Pinning a single river point doesn't fix it
# — the rest of the long polygon still lands by triangulation, and a lone pin
# measurably made it worse (2 offending rings became 4). Fixing it properly
# needs a run of pins along the Cambridge riverbank.

# Crossings whose pins are *derived* rather than hand-typed: the generator
# finds where the real line between two stations enters and leaves the water
# and pins those points onto the matching fractions of the schematic segment.
# Reserved for the one crossing a mid-water hint can't hold — the harbour,
# where dense downtown stations otherwise drag the coastline ~50 units west of
# Aquarium. Applying this to every crossing over-constrains the fit and makes
# the map worse overall, which is why the rest stay hand-hinted above.
WATER_CROSSINGS = [
    ("place-aqucl", "place-mvbcl"),   # Blue under the harbour
]
CROSSING_WEIGHT = 30.0
SIMPLIFY_M = {"ocean": 30.0, "water": 25.0, "park": 40.0, "runway": 10.0}


# --- fetching --------------------------------------------------------------
def fetch(url, slug, data=None):
    os.makedirs(CACHE_DIR, exist_ok=True)
    cf = os.path.join(CACHE_DIR, slug + ".json")
    if os.path.exists(cf):
        with open(cf, encoding="utf-8") as f:
            return json.load(f)
    req = urllib.request.Request(
        url, data=data.encode() if data else None,
        headers={"Accept": "application/json", "User-Agent": UA})
    use_curl = False
    for attempt in range(5):
        try:
            if use_curl:
                # Python's OpenSSL trust chain can disagree with the OS's
                # (observed against overpass-api.de). Delegate to curl, which
                # verifies via the Windows/system store — verification stays ON;
                # never work around SSL errors by disabling verification.
                cmd = ["curl", "-sS", "--fail", "-m", "240", "-A", UA, url]
                if data:
                    cmd += ["--data-raw", data]
                out = json.loads(subprocess.run(
                    cmd, capture_output=True, check=True).stdout)
            else:
                with urllib.request.urlopen(req, timeout=240) as r:
                    out = json.load(r)
            break
        except urllib.error.URLError as e:
            if isinstance(getattr(e, "reason", None), ssl.SSLCertVerificationError):
                print("  python SSL trust failed; retrying via curl (OS trust store)",
                      file=sys.stderr)
                use_curl = True
                continue
            if isinstance(e, urllib.error.HTTPError) and \
                    e.code in (429, 500, 502, 503, 504) and attempt < 4:
                wait = 30 * (attempt + 1)
                print(f"  HTTP {e.code}, waiting {wait}s…", file=sys.stderr)
                time.sleep(wait)
                continue
            raise
        except subprocess.CalledProcessError as e:
            if attempt < 4:
                wait = 30 * (attempt + 1)
                print(f"  curl failed ({e.returncode}), waiting {wait}s…", file=sys.stderr)
                time.sleep(wait)
                continue
            raise
    with open(cf, "w", encoding="utf-8") as f:
        json.dump(out, f)
    return out


def overpass_data():
    s, w, n, e = BBOX
    bb = f"({s},{w},{n},{e})"
    q = f"""[out:json][timeout:180];
(
  way["natural"="coastline"]{bb};
  way["natural"="water"]{bb};
  relation["natural"="water"]{bb};
  way["waterway"="riverbank"]{bb};
  relation["waterway"="riverbank"]{bb};
  way["leisure"~"^(park|garden|nature_reserve)$"]{bb};
  relation["leisure"~"^(park|garden|nature_reserve)$"]{bb};
  way["aeroway"="runway"]{bb};
);
(._;>;);
out body;"""
    return fetch(OVERPASS, "overpass-basemap", data="data=" + urllib.parse.quote(q))


def station_latlon():
    # location_type=1 is "parent station" — the same ids the schematic uses.
    # (Combining it with filter[route_type] returns nothing, so we fetch all
    # parents and let the id match against the schematic do the filtering.)
    out, offset = {}, 0
    while True:
        q = urllib.parse.urlencode({
            "filter[location_type]": "1", "fields[stop]": "latitude,longitude",
            "page[limit]": "500", "page[offset]": str(offset),
        })
        d = fetch(f"{MBTA}/stops?{q}", f"mbta-stops-{offset}")
        rows = d.get("data", [])
        for s in rows:
            lat, lon = s["attributes"].get("latitude"), s["attributes"].get("longitude")
            if lat is not None and lon is not None:
                out[s["id"]] = (lat, lon)
        if len(rows) < 500:
            return out
        offset += 500


def schematic_coords():
    """(all station id -> (x, y), subway-only id set) from the geometry files."""
    out = {}
    src = open(os.path.join(ROOT, "src", "data.js"), encoding="utf-8").read()
    for m in re.finditer(
            r"s\('(place-[^']+)',\s*(?:'[^']*'|\"[^\"]*\")\s*,\s*(-?[\d.]+),\s*(-?[\d.]+)\)", src):
        out[m.group(1)] = (float(m.group(2)), float(m.group(3)))
    subway_ids = set(out)
    cr = open(os.path.join(ROOT, "src", "cr-geometry.js"), encoding="utf-8").read()
    for m in re.finditer(
            r"'(place-[^']+)':\s*\{\s*name:\s*(?:'[^']*'|\"[^\"]*\")\s*,\s*x:\s*(-?[\d.]+),\s*y:\s*(-?[\d.]+)", cr):
        out.setdefault(m.group(1), (float(m.group(2)), float(m.group(3))))
    return out, subway_ids


# --- geometry --------------------------------------------------------------
# Local plane: x = metres east, y = metres NORTH (y-up; flipped only at warp).
LAT0, LON0 = 42.33, -71.08


def to_plane(lat, lon):
    return ((lon - LON0) * math.cos(math.radians(LAT0)) * 111320.0,
            (lat - LAT0) * 110540.0)


# Post-warp sanity. The deformation is non-uniform, so a shape can come out
# collapsed into a sliver (a few OSM stream polygons ended up as hairlines
# lying right across the Red Line at Harvard — invisible, but they still read
# as "water"). Filter on area ALONE: "too small to see" is honest, whereas
# thinness is not, because half of Boston's real landmarks are long and thin
# (the Charles, its riverside reservations, Belle Isle Marsh). Compactness is
# still computed, but only for the report.
MIN_WARPED_AREA = 10.0    # schematic units^2; stations sit ~74 units apart


def poly_area_units(pts):
    a = 0.0
    for i in range(len(pts) - 1):
        a += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1]
    return abs(a) / 2


def poly_perimeter_units(pts):
    return sum(math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1])
               for i in range(len(pts) - 1))


def ring_area_km2(pts):
    a = 0.0
    for i in range(len(pts) - 1):
        a += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1]
    return abs(a) / 2 / 1e6


def densify(pts, max_seg=300.0):
    """Insert points so no edge exceeds max_seg metres. The warp only moves
    vertices — a kilometres-long simplified edge would render as a straight
    chord slashing across curved warp-space (the harbor came out as angular
    shards). Densified edges bend with the field."""
    out = [pts[0]]
    for a, b in zip(pts, pts[1:]):
        d = math.hypot(b[0] - a[0], b[1] - a[1])
        for k in range(1, int(d // max_seg) + 1):
            t = k * max_seg / d
            out.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
        out.append(b)
    return out


def simplify(pts, tol):
    """Iterative Douglas-Peucker."""
    if len(pts) < 3:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        i0, i1 = stack.pop()
        ax, ay = pts[i0]; bx, by = pts[i1]
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy
        best, bi = -1.0, -1
        for i in range(i0 + 1, i1):
            px, py = pts[i]
            if L2 == 0:
                d2 = (px - ax) ** 2 + (py - ay) ** 2
            else:
                t = ((px - ax) * dx + (py - ay) * dy) / L2
                t = max(0.0, min(1.0, t))
                d2 = (px - (ax + t * dx)) ** 2 + (py - (ay + t * dy)) ** 2
            if d2 > best:
                best, bi = d2, i
        if best > tol * tol:
            keep[bi] = True
            stack.append((i0, bi)); stack.append((bi, i1))
    return [p for p, k in zip(pts, keep) if k]


def clip_poly(pts, rect):
    """Sutherland-Hodgman polygon clip to an axis-aligned rect."""
    minx, miny, maxx, maxy = rect
    def clip_edge(poly, inside, cross):
        out = []
        for i in range(len(poly)):
            cur, prev = poly[i], poly[i - 1]
            cin, pin = inside(cur), inside(prev)
            if cin != pin:
                out.append(cross(prev, cur))
            if cin:
                out.append(cur)
        return out
    def xat(p, q, x):
        t = (x - p[0]) / (q[0] - p[0]); return (x, p[1] + t * (q[1] - p[1]))
    def yat(p, q, y):
        t = (y - p[1]) / (q[1] - p[1]); return (p[0] + t * (q[0] - p[0]), y)
    poly = pts[:-1] if pts[0] == pts[-1] else pts[:]
    for inside, cross in [
        (lambda p: p[0] >= minx, lambda p, q: xat(p, q, minx)),
        (lambda p: p[0] <= maxx, lambda p, q: xat(p, q, maxx)),
        (lambda p: p[1] >= miny, lambda p, q: yat(p, q, miny)),
        (lambda p: p[1] <= maxy, lambda p, q: yat(p, q, maxy)),
    ]:
        poly = clip_edge(poly, inside, cross)
        if not poly:
            return []
    return poly + [poly[0]]


def clip_line(pts, rect):
    """Clip a polyline to a rect; returns sub-chains with exact edge points."""
    minx, miny, maxx, maxy = rect
    def inside(p): return minx <= p[0] <= maxx and miny <= p[1] <= maxy
    def cross_pts(p, q):
        """Intersections of segment p-q with rect border, ordered from p."""
        hits = []
        dx, dy = q[0] - p[0], q[1] - p[1]
        for t in sorted(
                ([(minx - p[0]) / dx] if dx else []) +
                ([(maxx - p[0]) / dx] if dx else []) +
                ([(miny - p[1]) / dy] if dy else []) +
                ([(maxy - p[1]) / dy] if dy else [])):
            if 0 < t < 1:
                x, y = p[0] + t * dx, p[1] + t * dy
                if minx - 1e-7 <= x <= maxx + 1e-7 and miny - 1e-7 <= y <= maxy + 1e-7:
                    hits.append((min(max(x, minx), maxx), min(max(y, miny), maxy)))
        return hits
    chains, cur = [], []
    for i, p in enumerate(pts):
        if inside(p):
            if not cur and i > 0:
                cur.extend(cross_pts(pts[i - 1], p))
            cur.append(p)
        else:
            if cur:
                cur.extend(cross_pts(pts[i - 1], p))
                chains.append(cur); cur = []
            elif i > 0:
                hits = cross_pts(pts[i - 1], p)
                if len(hits) >= 2:
                    chains.append(hits)
    if cur:
        chains.append(cur)
    return [c for c in chains if len(c) >= 2]


# --- OSM assembly ----------------------------------------------------------
def stitch(way_node_lists):
    """Join way node-id sequences that share endpoints into chains."""
    ways = [list(w) for w in way_node_lists if len(w) >= 2]
    by_start = {}
    for w in ways:
        by_start.setdefault(w[0], []).append(w)
    chains, used = [], set()
    for w in ways:
        wid = id(w)
        if wid in used:
            continue
        used.add(wid)
        chain = list(w)
        while chain[0] != chain[-1]:
            nxt = next((c for c in by_start.get(chain[-1], []) if id(c) not in used), None)
            if not nxt:
                break
            used.add(id(nxt))
            chain.extend(nxt[1:])
        chains.append(chain)
    return chains


def assemble_rings(member_ways):
    """Stitch relation member ways into closed rings (reversing as needed)."""
    ways = [list(w) for w in member_ways if len(w) >= 2]
    rings, used = [], set()
    for i, w in enumerate(ways):
        if i in used:
            continue
        used.add(i)
        ring = list(w)
        while ring[0] != ring[-1]:
            for j, c in enumerate(ways):
                if j in used:
                    continue
                if c[0] == ring[-1]:
                    ring.extend(c[1:]); used.add(j); break
                if c[-1] == ring[-1]:
                    ring.extend(list(reversed(c))[1:]); used.add(j); break
            else:
                break
        if ring[0] == ring[-1] and len(ring) >= 4:
            rings.append(ring)
    return rings


def close_coastline(chains, rect):
    """Close clipped open coastline chains along the bbox boundary. OSM draws
    coastline with land on the LEFT of travel direction, so enclosing the sea
    means walking the boundary clockwise (in this y-up plane) from each chain's
    exit to the next chain's entry, inserting any bbox corners passed."""
    minx, miny, maxx, maxy = rect
    W, H = maxx - minx, maxy - miny
    perim = 2 * (W + H)
    def t_of(p):
        """Clockwise boundary parameter, 0 at the NW corner."""
        x, y = p
        if abs(y - maxy) < 1e-6:  return x - minx                 # top, W->E
        if abs(x - maxx) < 1e-6:  return W + (maxy - y)           # right, N->S
        if abs(y - miny) < 1e-6:  return W + H + (maxx - x)       # bottom, E->W
        return W + H + W + (y - miny)                             # left, S->N
    corners = [(W, (maxx, maxy)), (W + H, (maxx, miny)),
               (W + H + W, (minx, miny)), (W + H + W + H, (minx, maxy))]
    polys, used = [], set()
    for start in range(len(chains)):
        if start in used:
            continue
        poly, cur = [], start
        while True:
            used.add(cur)
            poly.extend(chains[cur])
            te = t_of(chains[cur][-1])
            gap, nxt = min((((t_of(chains[i][0]) - te) % perim), i)
                           for i in range(len(chains))
                           if i == start or i not in used)
            passed = [((ct - te) % perim, cp) for ct, cp in corners
                      if (ct - te) % perim < gap]
            poly.extend(cp for _, cp in sorted(passed))
            if nxt == start:
                poly.append(poly[0])
                polys.append(poly)
                break
            cur = nxt
    return polys


# --- warp ------------------------------------------------------------------
def seg_intersect_t(a, b, c, d):
    """Fraction along a->b where it crosses segment c->d, or None."""
    d1 = (b[0] - a[0], b[1] - a[1])
    d2 = (d[0] - c[0], d[1] - c[1])
    den = d1[0] * d2[1] - d1[1] * d2[0]
    if abs(den) < 1e-12:
        return None
    t = ((c[0] - a[0]) * d2[1] - (c[1] - a[1]) * d2[0]) / den
    u = ((c[0] - a[0]) * d1[1] - (c[1] - a[1]) * d1[0]) / den
    return t if 0 <= t <= 1 and 0 <= u <= 1 else None


def crossing_pins(a_plane, b_plane, a_schem, b_schem, edges):
    """Pins putting water across a schematic segment: find where the real line
    first enters and last leaves the water, and map those to the same
    fractions of the drawn segment."""
    ts = []
    for c, d in edges:
        t = seg_intersect_t(a_plane, b_plane, c, d)
        if t is not None:
            ts.append(t)
    if not ts:
        return []
    out = []
    for t in (min(ts), max(ts)):
        src = (a_plane[0] + t * (b_plane[0] - a_plane[0]),
               a_plane[1] + t * (b_plane[1] - a_plane[1]))
        dst = (a_schem[0] + t * (b_schem[0] - a_schem[0]),
               a_schem[1] + t * (b_schem[1] - a_schem[1]))
        out.append((src, dst))
    return out


def delaunay_triangles(pts):
    """Bowyer-Watson Delaunay triangulation. Returns index triples."""
    n = len(pts)
    minx = min(p[0] for p in pts); maxx = max(p[0] for p in pts)
    miny = min(p[1] for p in pts); maxy = max(p[1] for p in pts)
    dmax = max(maxx - minx, maxy - miny) * 10 or 1.0
    cx, cy = (minx + maxx) / 2, (miny + maxy) / 2
    work = list(pts) + [(cx - dmax, cy - dmax), (cx + dmax, cy - dmax), (cx, cy + dmax)]
    tris = [(n, n + 1, n + 2)]

    def circum(t):
        (ax, ay), (bx, by), (cx_, cy_) = work[t[0]], work[t[1]], work[t[2]]
        d = 2 * (ax * (by - cy_) + bx * (cy_ - ay) + cx_ * (ay - by))
        if abs(d) < 1e-12:
            return None
        ux = ((ax*ax + ay*ay) * (by - cy_) + (bx*bx + by*by) * (cy_ - ay)
              + (cx_*cx_ + cy_*cy_) * (ay - by)) / d
        uy = ((ax*ax + ay*ay) * (cx_ - bx) + (bx*bx + by*by) * (ax - cx_)
              + (cx_*cx_ + cy_*cy_) * (bx - ax)) / d
        return ux, uy, (ux - ax) ** 2 + (uy - ay) ** 2

    for i in range(n):
        px, py = work[i]
        bad, good = [], []
        for t in tris:
            c = circum(t)
            if c and (px - c[0]) ** 2 + (py - c[1]) ** 2 < c[2] - 1e-9:
                bad.append(t)
            else:
                good.append(t)
        edges = {}
        for t in bad:
            for e in ((t[0], t[1]), (t[1], t[2]), (t[2], t[0])):
                k = (min(e), max(e))
                edges[k] = edges.get(k, 0) + 1
        tris = good + [(a, b, i) for (a, b), cnt in edges.items() if cnt == 1]
    return [t for t in tris if all(v < n for v in t)]


def solve3(m, v):
    """Gaussian elimination for a 3x3 system."""
    a = [row[:] + [v[i]] for i, row in enumerate(m)]
    for c in range(3):
        p = max(range(c, 3), key=lambda r: abs(a[r][c]))
        if abs(a[p][c]) < 1e-12:
            return None
        a[c], a[p] = a[p], a[c]
        for r in range(3):
            if r == c:
                continue
            f = a[r][c] / a[c][c]
            for k in range(c, 4):
                a[r][k] -= f * a[c][k]
    return [a[i][3] / a[i][i] for i in range(3)]


def global_affine(src, dst):
    """Least-squares affine mapping src -> dst over all controls."""
    sxx = sxy = sx = syy = sy = s1 = 0.0
    for (x, y) in src:
        sxx += x * x; sxy += x * y; sx += x
        syy += y * y; sy += y; s1 += 1
    m = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, s1]]
    out = []
    for k in (0, 1):
        bx = by = bc = 0.0
        for (x, y), q in zip(src, dst):
            bx += x * q[k]; by += y * q[k]; bc += q[k]
        sol = solve3(m, [bx, by, bc])
        out.append(sol or [1.0 if k == 0 else 0.0, 0.0 if k == 0 else 1.0, 0.0])
    return lambda x, y: (out[0][0] * x + out[0][1] * y + out[0][2],
                         out[1][0] * x + out[1][1] * y + out[1][2])


def piecewise_affine_warp(controls_src, controls_dst):
    """Rubber-sheet the plane through the control points: triangulate them and
    map each triangle by the affine transform its three corners define.

    Unlike a smooth global fit, this is EXACT at every control point and
    strictly local — a station or pin only affects the triangles it touches,
    so correcting one crossing can't drag a neighbouring one off. That matters
    here because the schematic is wildly non-conformal (downtown stations sit
    ~200 m apart in reality but ~80 units apart on the diagram), which no
    smooth warp can satisfy everywhere at once.
    """
    # Ring the controls with "ghost" points whose destinations come from a
    # global least-squares affine, so the triangulated hull always covers the
    # working area. This is defensive, not a bug fix: today the commuter-rail
    # stations already stretch the hull past the bbox, so the out-of-hull path
    # below is never taken (adding the ring left the output byte-identical).
    # It matters if the bbox ever grows or the CR layer goes away, because
    # that fallback picks a triangle by proximity and is discontinuous —
    # adjacent vertices would grab different affines and the coast would spike.
    controls_src = list(controls_src)
    controls_dst = list(controls_dst)
    ga = global_affine(controls_src, controls_dst)
    xs = [p[0] for p in controls_src]; ys = [p[1] for p in controls_src]
    cx, cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
    rad = max(max(xs) - min(xs), max(ys) - min(ys)) * 1.6
    for i in range(24):
        a = 2 * math.pi * i / 24
        g = (cx + rad * math.cos(a), cy + rad * math.sin(a))
        controls_src.append(g)
        controls_dst.append(ga(*g))

    tris = delaunay_triangles(controls_src)
    cells = []
    for t in tris:
        (x1, y1), (x2, y2), (x3, y3) = (controls_src[i] for i in t)
        det = (y2 - y3) * (x1 - x3) + (x3 - x2) * (y1 - y3)
        if abs(det) < 1e-9:
            continue
        cx = (x1 + x2 + x3) / 3, (y1 + y2 + y3) / 3
        cells.append((t, det, (x1, y1), (x2, y2), (x3, y3), cx))

    def bary(cell, x, y):
        _t, det, (x1, y1), (x2, y2), (x3, y3), _c = cell
        l1 = ((y2 - y3) * (x - x3) + (x3 - x2) * (y - y3)) / det
        l2 = ((y3 - y1) * (x - x3) + (x1 - x3) * (y - y3)) / det
        return l1, l2, 1 - l1 - l2

    def apply(cell, l):
        t = cell[0]
        d1, d2, d3 = (controls_dst[i] for i in t)
        return (l[0] * d1[0] + l[1] * d2[0] + l[2] * d3[0],
                l[0] * d1[1] + l[1] * d2[1] + l[2] * d3[1])

    def f(x, y):
        for cell in cells:
            l = bary(cell, x, y)
            if l[0] >= -1e-9 and l[1] >= -1e-9 and l[2] >= -1e-9:
                return apply(cell, l)
        # Outside the station hull (harbour islands, the far commuter belt):
        # extend the nearest triangle's affine rather than leaving a hole.
        best = min(cells, key=lambda c: (c[5][0] - x) ** 2 + (c[5][1] - y) ** 2)
        return apply(best, bary(best, x, y))

    f.triangle_count = len(cells)
    return f


def mls_warp(controls_src, controls_dst, control_w=None):
    """Moving-least-squares affine deformation (Schaefer et al. 2006). The
    per-vertex affine fit maps the y-up metres plane straight into y-down
    schematic space — the flip is just part of the learned transform."""
    n = len(controls_src)
    mult = control_w or [1.0] * n
    def f(x, y):
        # 1/(d^4 + h^4): the exponent and the softening radius both matter.
        # Quartic falloff keeps the warp local (with 1/d^2 the whole inflated
        # southern network dragged downtown geometry off its stations), while
        # h ~ 700 m stops any single station from totally dominating geometry
        # right next to it — station-adjacent shapes (Boston Common touches
        # Park St AND Boylston) otherwise collapse onto the station points.
        H4 = 700.0 ** 4
        ws = [mult[i] / ((( (x - controls_src[i][0]) ** 2 +
                            (y - controls_src[i][1]) ** 2 )) ** 2 + H4)
              for i in range(n)]
        sw = sum(ws)
        cx = sum(w * p[0] for w, p in zip(ws, controls_src)) / sw
        cy = sum(w * p[1] for w, p in zip(ws, controls_src)) / sw
        qx = sum(w * q[0] for w, q in zip(ws, controls_dst)) / sw
        qy = sum(w * q[1] for w, q in zip(ws, controls_dst)) / sw
        a11 = a12 = a22 = 0.0
        b11 = b12 = b21 = b22 = 0.0
        for i in range(n):
            w = ws[i]
            hx, hy = controls_src[i][0] - cx, controls_src[i][1] - cy
            gx, gy = controls_dst[i][0] - qx, controls_dst[i][1] - qy
            a11 += w * hx * hx; a12 += w * hx * hy; a22 += w * hy * hy
            b11 += w * hx * gx; b12 += w * hx * gy
            b21 += w * hy * gx; b22 += w * hy * gy
        det = a11 * a22 - a12 * a12
        if abs(det) < 1e-9:
            return qx, qy
        m11 = (a22 * b11 - a12 * b21) / det
        m12 = (a22 * b12 - a12 * b22) / det
        m21 = (a11 * b21 - a12 * b11) / det
        m22 = (a11 * b22 - a12 * b12) / det
        vx, vy = x - cx, y - cy
        return qx + vx * m11 + vy * m21, qy + vx * m12 + vy * m22
    return f


# --- main ------------------------------------------------------------------
def main():
    print("Fetching inputs…")
    osm = overpass_data()
    latlon = station_latlon()
    schem, subway_ids = schematic_coords()

    controls_src, controls_dst = [], []
    subway_geo = []  # metres-plane positions of subway stations, for relevance tests
    for sid, (x, y) in schem.items():
        if sid in latlon:
            p = to_plane(*latlon[sid])
            controls_src.append(p)
            controls_dst.append((x, y))
            if sid in subway_ids:
                subway_geo.append(p)
    control_w = [1.0] * len(controls_src)
    for latlon_pt, schem_pt, wt in VIRTUAL_CONTROLS:
        controls_src.append(to_plane(*latlon_pt))
        controls_dst.append(schem_pt)
        control_w.append(wt)
    print(f"  {len(controls_src)} control stations, "
          f"{len(osm.get('elements', []))} OSM elements")

    nodes, ways, rels = {}, {}, []
    for el in osm["elements"]:
        if el["type"] == "node":
            nodes[el["id"]] = to_plane(el["lat"], el["lon"])
        elif el["type"] == "way":
            ways[el["id"]] = el
        elif el["type"] == "relation":
            rels.append(el)

    s, w_, n_, e_ = BBOX
    r0 = to_plane(s, w_); r1 = to_plane(n_, e_)
    rect = (min(r0[0], r1[0]), min(r0[1], r1[1]),
            max(r0[0], r1[0]), max(r0[1], r1[1]))

    def way_pts(wid):
        return [nodes[nid] for nid in ways[wid]["nodes"] if nid in nodes]

    def tag(el, k):
        return (el.get("tags") or {}).get(k)

    # Coastline -> ocean polygons + island rings.
    coast_ids = [w["id"] for w in ways.values() if tag(w, "natural") == "coastline"]
    id_seqs = stitch([ways[i]["nodes"] for i in coast_ids])
    open_chains, island_rings = [], []
    for seq in id_seqs:
        pts = [nodes[nid] for nid in seq if nid in nodes]
        if len(pts) < 2:
            continue
        if pts[0] == pts[-1]:
            island_rings.append(clip_poly(pts, rect) or [])
        else:
            open_chains.extend(clip_line(pts, rect))
    island_rings = [r for r in island_rings if len(r) >= 4]
    ocean_polys = close_coastline(open_chains, rect)
    print(f"  coastline: {len(ocean_polys)} sea polys, {len(island_rings)} islands")

    # Rings carry an OSM label from here on, so the distortion report can name
    # whatever it drops instead of printing anonymous coordinates.
    def name_of(el, prefix):
        return tag(el, "name") or f"{prefix}{el['id']}"

    # Inland water: standalone closed ways + multipolygon relations.
    water_rings = []
    seen_way_ids = set()
    for r in rels:
        if tag(r, "natural") == "water" or tag(r, "waterway") == "riverbank":
            member_ids = [m["ref"] for m in r["members"]
                          if m["type"] == "way" and m.get("role") in ("outer", "")
                          and m["ref"] in ways]
            seen_way_ids.update(member_ids)
            for ring_ids in assemble_rings([ways[i]["nodes"] for i in member_ids]):
                pts = [nodes[nid] for nid in ring_ids if nid in nodes]
                if len(pts) >= 4:
                    water_rings.append((name_of(r, "rel"), pts))
    for w in ways.values():
        if w["id"] in seen_way_ids:
            continue
        if tag(w, "natural") == "water" or tag(w, "waterway") == "riverbank":
            pts = way_pts(w["id"])
            if len(pts) >= 4 and pts[0] == pts[-1]:
                water_rings.append((name_of(w, "way"), pts))

    # Parks, same assembly path.
    park_rings = []
    seen_way_ids = set()
    for r in rels:
        if tag(r, "leisure") in ("park", "garden", "nature_reserve"):
            member_ids = [m["ref"] for m in r["members"]
                          if m["type"] == "way" and m.get("role") in ("outer", "")
                          and m["ref"] in ways]
            seen_way_ids.update(member_ids)
            for ring_ids in assemble_rings([ways[i]["nodes"] for i in member_ids]):
                pts = [nodes[nid] for nid in ring_ids if nid in nodes]
                if len(pts) >= 4:
                    park_rings.append((name_of(r, "rel"), pts))
    for w in ways.values():
        if w["id"] in seen_way_ids:
            continue
        if tag(w, "leisure") in ("park", "garden", "nature_reserve"):
            pts = way_pts(w["id"])
            if len(pts) >= 4 and pts[0] == pts[-1]:
                park_rings.append((name_of(w, "way"), pts))

    runways = [(name_of(w, "way"), way_pts(w["id"]))
               for w in ways.values() if tag(w, "aeroway") == "runway"]

    # Clip, filter, simplify — still in metres, still y-up.
    def prep(rings, min_km2, tol):
        out = []
        for label, r in rings:
            r = clip_poly(r, rect)
            if len(r) >= 4 and ring_area_km2(r) >= min_km2:
                srr = simplify(r, tol)
                if len(srr) >= 4:
                    out.append((label, srr))
        return out

    ocean_polys = [("sea", simplify(p, SIMPLIFY_M["ocean"])) for p in ocean_polys]
    island_rings = prep([("island", r) for r in island_rings], 0.01, SIMPLIFY_M["ocean"])
    water_rings = prep(water_rings, MIN_WATER_KM2, SIMPLIFY_M["water"])
    runways = [(lbl, simplify(r, SIMPLIFY_M["runway"])) for lbl, r in runways if len(r) >= 2]

    # Park selection is "what T riders see", not "what is biggest": anything
    # sizeable within walking distance (~2.5 km) of a subway station makes the
    # cut (Boston Common beats a distant state reserve), then the largest
    # remaining landmarks fill out the commuter-rail view, capped overall.
    def near_subway(ring):
        cx = sum(p[0] for p in ring) / len(ring)
        cy = sum(p[1] for p in ring) / len(ring)
        return any((cx - sx) ** 2 + (cy - sy) ** 2 < 2500.0 ** 2
                   for sx, sy in subway_geo)
    # Every walkable park above the size floor stays (small polygons are cheap
    # and they're the ones riders orient by); only distant landmarks are capped.
    all_parks = prep(park_rings, MIN_PARK_KM2, SIMPLIFY_M["park"])
    core = [t for t in all_parks if near_subway(t[1])]
    rest = sorted((t for t in all_parks if not near_subway(t[1])),
                  key=lambda t: ring_area_km2(t[1]), reverse=True)[:10]
    park_rings = core + rest

    # Derive the water-crossing pins from the coastline + water geometry.
    edges = []
    for cid in coast_ids:
        seq = [nodes[n] for n in ways[cid]["nodes"] if n in nodes]
        edges += list(zip(seq, seq[1:]))
    for _lbl, r in water_rings:
        edges += list(zip(r, r[1:]))
    added = 0
    for a_id, b_id in WATER_CROSSINGS:
        if a_id not in latlon or b_id not in latlon:
            print(f"  ! crossing {a_id}->{b_id}: station not in the API", file=sys.stderr)
            continue
        pins = crossing_pins(to_plane(*latlon[a_id]), to_plane(*latlon[b_id]),
                             schem[a_id], schem[b_id], edges)
        if not pins:
            print(f"  ! crossing {a_id}->{b_id}: no water found on the real line",
                  file=sys.stderr)
            continue
        for src, dst in pins:
            controls_src.append(src)
            controls_dst.append(dst)
            control_w.append(CROSSING_WEIGHT)
            added += 1
    print(f"  {added} derived crossing pins from {len(WATER_CROSSINGS)} crossings")

    # Controls must be unique points for the triangulation (a pin can land on
    # top of a station); later duplicates win, so a pin overrides.
    uniq = {}
    for p, q in zip(controls_src, controls_dst):
        uniq[(round(p[0], 1), round(p[1], 1))] = (p, q)
    controls_src = [v[0] for v in uniq.values()]
    controls_dst = [v[1] for v in uniq.values()]

    print("Warping…")
    if os.environ.get("WARP", "affine") == "mls":
        warp = mls_warp(controls_src, controls_dst, control_w)
        print(f"  moving-least-squares over {len(controls_src)} controls")
    else:
        warp = piecewise_affine_warp(controls_src, controls_dst)
        print(f"  piecewise affine over {len(controls_src)} controls, "
              f"{warp.triangle_count} triangles")

    emitted = set()  # OSM sometimes double-tags the same ring (way + relation)
    dropped, kept = [], []

    def path_of(rings, closed=True, kind=""):
        ds = []
        for label, r in rings:
            pts = [warp(x, y) for x, y in densify(r)]
            if closed:
                a = poly_area_units(pts)
                per = poly_perimeter_units(pts)
                compact = (4 * math.pi * a / (per * per)) if per else 0.0
                if a < MIN_WARPED_AREA:
                    dropped.append((kind, label, round(a, 1), round(compact, 4)))
                    continue
                kept.append((kind, label, round(a, 1), round(compact, 4)))
            d = "M" + " L".join(f"{x:.1f} {y:.1f}" for x, y in pts)
            d += " Z" if closed else ""
            if d not in emitted:
                emitted.add(d)
                ds.append(d)
        return ds

    # `sea` renders as ONE evenodd path so island rings punch holes in the
    # ocean; inland `water` renders as individual paths so overlapping river
    # polygons just overdraw instead of XOR-ing each other away.
    sea_ds = path_of(ocean_polys, kind="sea") + path_of(island_rings, kind="island")
    water_ds = path_of(water_rings, kind="water")
    park_ds = path_of(park_rings, kind="park")
    runway_ds = path_of(runways, closed=False, kind="runway")

    if dropped:
        print(f"  dropped {len(dropped)} degenerate ring(s) after warping "
              f"(collapsed or hairline):")
        for kind, label, a, c in sorted(dropped, key=lambda t: -t[2])[:12]:
            print(f"    {kind:6s} {label[:38]:38s} area={a:7.1f} compactness={c}")
    thin = sorted((k for k in kept if k[3] < 0.05), key=lambda t: t[3])[:5]
    if thin:
        print("  least-compact survivors (smearing candidates):")
        for kind, label, a, c in thin:
            print(f"    {kind:6s} {label[:38]:38s} area={a:7.1f} compactness={c}")

    total_pts = sum(d.count("L") + 1 for d in sea_ds + water_ds + park_ds + runway_ds)
    print(f"  sea {len(sea_ds)} rings, water {len(water_ds)} paths, "
          f"parks {len(park_ds)}, runways {len(runway_ds)}; {total_pts} vertices")

    lines = [
        "// AUTO-GENERATED by scripts/gen-basemap.py — do not edit by hand.",
        "// Minimal geographic underlay (water / parks / runways), warped onto the",
        "// schematic via a moving-least-squares fit through every station.",
        "// Geometry (c) OpenStreetMap contributors, ODbL — the app must display",
        "// attribution while this layer is visible. https://www.openstreetmap.org/copyright",
        "// Regenerate:  python scripts/gen-basemap.py",
        "",
        "export const BASEMAP = {",
        "  sea: [",
        *[f"    '{d}'," for d in sea_ds],
        "  ],",
        "  water: [",
        *[f"    '{d}'," for d in water_ds],
        "  ],",
        "  park: [",
        *[f"    '{d}'," for d in park_ds],
        "  ],",
        "  runway: [",
        *[f"    '{d}'," for d in runway_ds],
        "  ],",
        "};",
        "",
    ]
    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines))
    print(f"Wrote {OUT} ({os.path.getsize(OUT) // 1024} KB)")


if __name__ == "__main__":
    main()
