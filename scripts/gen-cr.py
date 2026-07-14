#!/usr/bin/env python3
"""Generate the commuter-rail schematic geometry (src/cr-geometry.js) from the
live MBTA GTFS via the v3 API.

Why generated, not hand-drawn: the commuter rail has ~140 stations spanning ~60
miles. We pull each line's real stop order and coordinates, then project them
into the existing subway schematic's abstract coordinate space so the two layers
line up at every station they share (North/South Station, Back Bay, Ruggles,
Forest Hills, Porter, JFK, Quincy Center, Braintree, Malden, Oak Grove).

Pipeline:
  1. Fetch every type-2 (commuter rail) route and its stops (ordered along the
     route by the API; CR stops are themselves place-* parent stations).
  2. Convert lat/lon to a local plane; compress radially about downtown with an
     order-preserving power law so Worcester/Providence pull into frame.
  3. Fit a least-squares similarity transform (rotation+uniform scale+shift)
     from the shared stations' compressed plane coords onto their known subway
     coords, so CR embeds into the subway's frame with minimal distortion.
  4. Rebuild connectivity from the real stop sequence, re-rooting branch starts
     at genuine geographic jumps, and emit branch polylines.

Responses are cached under CACHE_DIR so re-runs (layout tuning) don't refetch.

Env knobs:  RK (compression scale, default 1.6)  P (compression power, 0.72)
Run:  python scripts/gen-cr.py
"""
import json, math, time, urllib.request, urllib.parse, urllib.error, os, sys

BASE = "https://api-v3.mbta.com"
CACHE_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "cr-cache")
CACHE_DIR = os.environ.get("CR_CACHE", CACHE_DIR)

def get(path, params, slug):
    os.makedirs(CACHE_DIR, exist_ok=True)
    cf = os.path.join(CACHE_DIR, slug + ".json")
    if os.path.exists(cf):
        with open(cf, encoding="utf-8") as f:
            return json.load(f)
    url = f"{BASE}{path}?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(url, headers={"Accept": "application/vnd.api+json"})
    for attempt in range(6):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                data = json.load(r)
            break
        except urllib.error.HTTPError as e:
            if e.code == 429 and attempt < 5:
                print(f"    429 rate-limited, waiting 20s…", file=sys.stderr)
                time.sleep(20)
                continue
            raise
    with open(cf, "w", encoding="utf-8") as f:
        json.dump(data, f)
    return data

# Subway coords (from src/data.js) for every station shared with the CR network.
# Used as anchors for the least-squares fit AND kept verbatim in the output so
# the two layers meet exactly at their interchange stations.
SUBWAY = {
    "place-north": (546, 610), "place-sstat": (636, 860),
    "place-bbsta": (552, 1032), "place-rugg": (524, 1180),
    "place-forhl": (464, 1550), "place-portr": (236, 298),
    "place-jfk": (762, 1108), "place-qnctr": (924, 1360),
    "place-brntn": (988, 1524), "place-mlmnl": (596, 224),
    "place-ogmnl": (596, 150),
}
# Foxboro event service duplicates the Franklin line plus a rare spur; skip it.
EXCLUDE = {"CR-Foxboro"}

def fetch_lines():
    routes = get("/routes", {"filter[type]": "2", "fields[route]": "long_name,color,sort_order"}, "routes")
    routes = sorted(routes["data"], key=lambda r: r["attributes"].get("sort_order", 0))
    lines = []
    for r in routes:
        rid = r["id"]
        if rid in EXCLUDE:
            continue
        stops = get("/stops", {"filter[route]": rid, "fields[stop]": "name,latitude,longitude"},
                    "stops-" + rid)
        seq = [{"id": d["id"], "name": d["attributes"]["name"],
                "lat": d["attributes"]["latitude"], "lon": d["attributes"]["longitude"]}
               for d in stops["data"] if d["attributes"].get("latitude") is not None]
        # Real branch topology: distinct trip stop-sequences (direction 0).
        sched = get("/schedules", {
            "filter[route]": rid, "filter[direction_id]": "0",
            "include": "stop", "sort": "stop_sequence",
            "fields[schedule]": "stop_sequence",
        }, "sched-" + rid)
        parent = {}
        for inc in sched.get("included", []):
            if inc["type"] == "stop":
                p = inc.get("relationships", {}).get("parent_station", {}).get("data")
                parent[inc["id"]] = p["id"] if p else inc["id"]
        trips = {}
        for s in sched["data"]:
            tid = s["relationships"]["trip"]["data"]["id"]
            sid = s["relationships"]["stop"]["data"]["id"]
            trips.setdefault(tid, []).append((s["attributes"]["stop_sequence"], parent.get(sid, sid)))
        seqs = set()
        for tid, arr in trips.items():
            arr.sort()
            seqs.add(tuple(x[1] for x in arr))
        lines.append({"route": rid, "name": r["attributes"]["long_name"].replace(" Line", ""),
                      "stops": seq, "seqs": [list(s) for s in seqs]})
        print(f"  {rid:16} {len(seq):3} stops, {len(trips):3} trips  ({lines[-1]['name']})", file=sys.stderr)
    return lines

def lsq_similarity(pairs):
    """Complex least-squares similarity: find a,b minimizing Σ|a·g+b − t|²."""
    n = len(pairs)
    gs = [complex(*g) for g, _ in pairs]
    ts = [complex(*t) for _, t in pairs]
    gbar = sum(gs) / n
    tbar = sum(ts) / n
    num = sum((t - tbar) * (g - gbar).conjugate() for g, t in zip(gs, ts))
    den = sum(abs(g - gbar) ** 2 for g in gs)
    a = num / den
    b = tbar - a * gbar
    return a, b

def main():
    print("Loading commuter-rail routes + stops (cached under %s)…" % CACHE_DIR, file=sys.stderr)
    lines = fetch_lines()

    geo = {}   # id -> (lat, lon, name)
    for ln in lines:
        for s in ln["stops"]:
            geo[s["id"]] = (s["lat"], s["lon"], s["name"])

    # lat/lon -> local plane (equirectangular about mid latitude).
    lat0 = sum(v[0] for v in geo.values()) / len(geo)
    kx = math.cos(math.radians(lat0))
    plane = {i: (lo * kx, -la) for i, (la, lo, _n) in geo.items()}
    anchors = [i for i in SUBWAY if i in plane]

    # 1) Geographic similarity fit (no compression): shared anchors -> subway.
    a, b = lsq_similarity([(plane[i], SUBWAY[i]) for i in anchors])
    raw = {i: a * complex(*p) + b for i, p in plane.items()}

    # 2) Compress radially in the *subway* coordinate space about downtown, so
    # the outer termini pull into frame while the inner network stays geographic.
    # A power law (not a saturating tanh) is used deliberately: it keeps spacing
    # between successive outer stations non-zero, so long branches (Fitchburg,
    # Providence) stay legible instead of collapsing into a tangle at the rim.
    cx = sum(SUBWAY[i][0] for i in anchors) / len(anchors)
    cy = sum(SUBWAY[i][1] for i in anchors) / len(anchors)
    R0 = float(os.environ.get("R0", "380"))     # kept undistorted within this radius
    POW = float(os.environ.get("POW", "0.5"))   # <1 compresses beyond R0, keeps order
    def place(i):
        if i in SUBWAY:
            return SUBWAY[i]                 # pin interchanges exactly
        z = raw[i]; vx = z.real - cx; vy = z.imag - cy; r = math.hypot(vx, vy)
        if r < 1e-9:
            return (cx, cy)
        rp = r if r <= R0 else R0 * (r / R0) ** POW
        return (round(cx + vx / r * rp, 1), round(cy + vy / r * rp, 1))
    coord = {i: place(i) for i in geo}

    # Connectivity from real trip topology: for each distinct terminus, take the
    # longest (all-stops local) trip reaching it; drop sequences whose stop-set
    # is contained in another's (express/partial variants). Overlapping trunks
    # are the same colour, so drawing each branch in full is invisible on shared
    # track. Orient every path to start at the downtown terminal.
    DOWNTOWN = {"place-north", "place-sstat"}
    def build_paths(line):
        # Restrict every trip to this route's own stations — through-running
        # trips otherwise drag in other lines' destinations.
        allowed = {s["id"] for s in line["stops"]}
        seqs = []
        for raw_seq in line["seqs"]:
            s = [x for x in raw_seq if x in allowed]
            s = [x for k, x in enumerate(s) if k == 0 or x != s[k - 1]]  # drop repeats
            if len(s) < 2:
                continue
            if s[0] not in DOWNTOWN and s[-1] in DOWNTOWN:
                s.reverse()
            seqs.append(s)
        # One path per terminus: the longest (all-stops local) sequence there.
        by_term = {}
        for s in seqs:
            t = s[-1]
            if t not in by_term or len(s) > len(by_term[t]):
                by_term[t] = s
        kept = list(by_term.values())
        # Drop a branch whose stop-set is contained in another's (partials).
        sets = [set(s) for s in kept]
        keep = [s for i, s in enumerate(kept)
                if not any(j != i and sets[i] < sets[j] for j in range(len(kept)))]
        # Coverage: stub any station no trip covered onto its nearest neighbour.
        covered = set().union(*[set(s) for s in keep]) if keep else set()
        for sid in allowed - covered:
            near = min(covered, key=lambda j: math.dist(coord[sid], coord[j]))
            keep.append([near, sid])
            covered.add(sid)
            print(f"    ! {line['route']} {geo[sid][2]} uncovered by trips; stub to {geo[near][2]}", file=sys.stderr)
        return keep or [[s["id"] for s in line["stops"]]]

    # --- Emit JS module.
    out = ["// AUTO-GENERATED by scripts/gen-cr.py — do not edit by hand.",
           "// MBTA commuter-rail schematic, projected onto the subway diagram's",
           "// coordinate space and fitted to every shared interchange station.",
           "// Regenerate:  python scripts/gen-cr.py",
           "",
           "// Stations shared with the subway (defined in data.js) are omitted here;",
           "// only CR-only stations are listed. Coords are in the subway's space.",
           "export const CR_STATIONS = {"]
    for i in sorted(geo):
        if i in SUBWAY:
            continue
        x, y = coord[i]
        nm = geo[i][2].replace("\\", "\\\\").replace("'", "\\'")
        out.append(f"  '{i}': {{ name: '{nm}', x: {x}, y: {y} }},")
    out += ["};", "",
            "// One entry per commuter-rail line. `paths` are branch polylines of",
            "// place-* ids; `route` is the API route id feeding live trains.",
            "export const CR_LINES = ["]
    for ln in lines:
        paths = build_paths(ln)
        pj = ",\n      ".join("[" + ", ".join(f"'{i}'" for i in p) + "]" for p in paths)
        out.append(f"  {{ id: '{ln['route'].lower()}', route: '{ln['route']}', name: '{ln['name']}',")
        out.append(f"    paths: [\n      {pj},\n    ] }},")
    out += ["];", "",
            "export const CR_ROUTES = [" + ", ".join(f"'{ln['route']}'" for ln in lines) + "];",
            ""]

    dst = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "src", "cr-geometry.js"))
    with open(dst, "w", encoding="utf-8") as f:
        f.write("\n".join(out))

    xs = [coord[i][0] for i in geo]; ys = [coord[i][1] for i in geo]
    print(f"\nWrote {dst}  (R0={R0}, POW={POW})", file=sys.stderr)
    print(f"  {len(geo)} CR stations, {len(lines)} lines", file=sys.stderr)
    print(f"  x {min(xs):.0f}..{max(xs):.0f}   y {min(ys):.0f}..{max(ys):.0f}"
          f"   (subway x 24..988, y 150..1806)", file=sys.stderr)
    # Branch diagnostics.
    for ln in lines:
        ps = build_paths(ln)
        term = [geo[p[-1]][2] for p in ps]
        print(f"  {ln['route']:16} {len(ps)} branch(es) -> {term}", file=sys.stderr)

if __name__ == "__main__":
    main()
