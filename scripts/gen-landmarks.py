#!/usr/bin/env python3
"""Generate src/landmarks.js — the big buildings and places a T rider orients
by — from OpenStreetMap.

Why this CAN be derived from survey data when the water underlay could not:
scale. The basemap failed because coastlines and rivers span many triangles of
the station warp, so a non-uniform deformation smears them. A building
footprint sits inside one or two triangles, so it transforms almost affinely
and comes out looking like itself. Points and small shapes are safe; long thin
geography is not.

Selection is editorial, then measured. We ask OSM only for high-signal tags
(stadiums, museums, universities, hospitals, monuments, terminals, tall
buildings), score what comes back by footprint area with a boost for the kinds
riders actually navigate by, and keep the top few dozen above a size floor. The
script prints everything it picked so the list can be eyeballed.

Geometry and names are (c) OpenStreetMap contributors, ODbL — the app must show
attribution while these are on screen.

Run:  python scripts/gen-landmarks.py
"""
import importlib.util, json, math, os, re, sys, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "src", "landmarks.js")

# gen-basemap.py's own underlay pipeline is superseded, but it remains the home
# of the shared geographic toolkit: the local projection, the OSM fetcher, and
# the triangulated station warp. Reuse those rather than duplicate them.
_spec = importlib.util.spec_from_file_location("gb", os.path.join(HERE, "gen-basemap.py"))
gb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gb)

BBOX = (42.30, -71.20, 42.42, -70.98)   # the dense core; outer branches have few landmarks
MIN_AREA_M2 = 2500.0
MAX_LANDMARKS = 28
MAJOR_COUNT = 8         # labelled at every zoom; the rest reveal when zoomed in
# Which landmark is worth a permanent label is a different question from which
# is worth drawing: a hospital campus is large and useful context, but you
# don't tell a stranger "get off near the hospital" the way you say "by
# Fenway". Applied only to pick the always-labelled set.
MAJOR_PRIORITY = {"stadium": 3.0, "museum": 3.0, "civic": 2.5, "monument": 2.0,
                  "tower": 2.0, "terminal": 1.5, "campus": 0.5, "hospital": 0.4}
# Raw footprint area is a terrible proxy for "landmark": ranking by it put four
# sprawling suburban campuses above TD Garden and the Museum of Science. Cap
# the area a shape can claim, take its square root, and weight by how close it
# is to a station — a rider orients by what they can see from the platform.
AREA_CAP_M2 = 60_000.0
NEAR_SCALE_M = 400.0    # halves the score at ~400 m from the nearest station
MAX_STATION_M = 1200.0  # further than this and it is no use for orientation
DEDUPE_M = 220.0        # OSM often carries the same campus under several names

# What each tag family is worth, relative to raw footprint area. A monument is
# tiny but unmissable; a hospital is huge but rarely a destination you navigate
# by, so the weights pull against pure size.
# (kind, weight, always, tag pairs). `always` means the tag is specific enough
# to stand on its own; everything else must additionally be notable (below),
# because the loose families — historic=building, amenity=library, any tagged
# building — otherwise fill the map with schools, hotels and YMCAs.
KINDS = [
    ("monument",  9.0, True,  [("historic", "monument"), ("historic", "memorial")]),
    ("museum",    6.0, True,  [("tourism", "museum"), ("tourism", "aquarium"),
                               ("tourism", "gallery"), ("building", "museum")]),
    ("stadium",   5.0, True,  [("leisure", "stadium"), ("building", "stadium")]),
    ("civic",     4.5, True,  [("amenity", "townhall"), ("amenity", "theatre"),
                               ("amenity", "conference_centre"),
                               ("amenity", "arts_centre")]),
    ("terminal",  2.5, True,  [("aeroway", "terminal")]),
    ("monument",  7.0, False, [("historic", "building"), ("historic", "church"),
                               ("historic", "castle"), ("historic", "tower")]),
    ("civic",     4.0, False, [("amenity", "library"), ("amenity", "place_of_worship"),
                               ("building", "civic"), ("building", "public"),
                               ("building", "government"), ("building", "cathedral"),
                               ("building", "church"), ("building", "chapel")]),
    ("campus",    1.6, False, [("amenity", "university"), ("amenity", "college"),
                               ("building", "university")]),
    ("hospital",  1.2, False, [("amenity", "hospital"), ("building", "hospital")]),
]
# A wikidata/wikipedia tag is the best notability signal OSM offers: somebody
# thought the place worth an encyclopaedia entry. It cleanly separates Faneuil
# Hall from an equally large office block.
NOTABLE_BOOST = 2.5
# Stronger still: a heritage listing (the National Register, in the US) or an
# explicit visitor-attraction tag. This is what separates Fenway Park from an
# equally large and equally wikidata'd university football field.
HERITAGE_BOOST = 2.2
# A venue standing inside a university campus is a campus facility, however
# big and well-tagged: Alumni Stadium and Nickerson Field are stadiums by every
# tag Fenway has, and the thing that actually distinguishes them is that they
# sit inside Boston College and BU. Structural, so no name lists needed.
CAMPUS_FACILITY_PENALTY = 0.2
MIN_TOWER_HEIGHT_M = 80.0   # otherwise every tagged apartment block qualifies


def overpass():
    s, w, n, e = BBOX
    bb = f"({s},{w},{n},{e})"
    q = f"""[out:json][timeout:180];
(
  way["leisure"="stadium"]["name"]{bb};
  relation["leisure"="stadium"]["name"]{bb};
  way["tourism"~"^(museum|aquarium|gallery|attraction)$"]["name"]{bb};
  relation["tourism"~"^(museum|aquarium|gallery|attraction)$"]["name"]{bb};
  way["historic"~"^(monument|memorial|building|church|castle|tower)$"]["name"]{bb};
  relation["historic"~"^(monument|memorial|building|church|castle|tower)$"]["name"]{bb};
  way["building"]["name"]["wikidata"]{bb};
  relation["building"]["name"]["wikidata"]{bb};
  way["building"~"^(public|government|church|chapel|cathedral|civic|temple)$"]["name"]{bb};
  way["aeroway"="terminal"]["name"]{bb};
  way["amenity"~"^(university|college|hospital|theatre|townhall|arts_centre|conference_centre|library)$"]["name"]{bb};
  relation["amenity"~"^(university|college|hospital|theatre|townhall|arts_centre|conference_centre)$"]["name"]{bb};
  way["building"~"^(stadium|cathedral|university|hospital|museum|civic)$"]["name"]{bb};
  way["building"]["name"]["height"]{bb};
);
(._;>;);
out body;"""
    return gb.fetch(gb.OVERPASS, "overpass-landmarks", data="data=" + urllib.parse.quote(q))


# Things that are tagged like landmarks but are not ones a rider needs: the
# stations themselves (already labelled on the map), green space (the authored
# underlay already draws it), and burial grounds, of which central Boston has
# a remarkable number.
def excluded(tags):
    if tags.get("railway") or tags.get("public_transport"):
        return True
    if tags.get("building") in ("train_station", "transportation"):
        return True
    if tags.get("amenity") in ("bus_station", "grave_yard"):
        return True
    if tags.get("landuse") == "cemetery" or tags.get("historic") == "cemetery":
        return True
    if tags.get("leisure") in ("park", "garden", "nature_reserve", "pitch"):
        return True
    # Malls, hotels and schools are well-tagged and often carry a wikidata
    # entry, which sneaks them past the notability test without being anything
    # a rider navigates by.
    if tags.get("shop") or tags.get("tourism") == "hotel" or tags.get("amenity") == "school":
        return True
    return False


def notable(tags):
    return "wikidata" in tags or "wikipedia" in tags


def heritage(tags):
    return ("heritage" in tags or "ref:nrhp" in tags
            or tags.get("tourism") == "attraction")


def height_m(tags):
    m = re.match(r"\s*([\d.]+)", str(tags.get("height", "")))
    return float(m.group(1)) if m else 0.0


def classify(tags):
    """(kind, weight) for a landmark worth drawing, else (None, 0)."""
    for kind, weight, always, pairs in KINDS:
        if any(tags.get(k) == v for k, v in pairs):
            return (kind, weight) if (always or notable(tags)) else (None, 0.0)
    # Any other building qualifies only by being a genuine tower, or by being
    # notable enough for an encyclopaedia entry.
    if tags.get("building") and (height_m(tags) >= MIN_TOWER_HEIGHT_M or notable(tags)):
        return "tower", 3.5
    return None, 0.0


def main():
    print("Fetching landmarks…")
    data = overpass()
    els = data["elements"]
    nodes = {e["id"]: gb.to_plane(e["lat"], e["lon"]) for e in els if e["type"] == "node"}
    ways = {e["id"]: e for e in els if e["type"] == "way"}
    print(f"  {len(els)} elements")

    latlon = gb.station_latlon()
    schem, subway_ids = gb.schematic_coords()
    csrc, cdst, subway_plane = [], [], []
    for sid, xy in schem.items():
        if sid in latlon:
            p = gb.to_plane(*latlon[sid])
            csrc.append(p)
            cdst.append(xy)
            if sid in subway_ids:
                subway_plane.append(p)
    warp = gb.piecewise_affine_warp(csrc, cdst)
    print(f"  warping over {len(csrc)} stations")

    # Station names, so a landmark never just restates a label already drawn.
    src = open(os.path.join(HERE, "..", "src", "data.js"), encoding="utf-8").read()
    station_names = set(re.findall(r"s\('place-[^']+',\s*'([^']+)'", src))
    station_names |= set(re.findall(r"name:\s*'([^']+)'", open(
        os.path.join(HERE, "..", "src", "cr-geometry.js"), encoding="utf-8").read()))

    def station_dist(pt):
        return min(math.hypot(pt[0] - sx, pt[1] - sy) for sx, sy in subway_plane)

    def ring_of(el):
        if el["type"] == "way":
            return [nodes[n] for n in el["nodes"] if n in nodes]
        member_ids = [m["ref"] for m in el.get("members", [])
                      if m["type"] == "way" and m.get("role") in ("outer", "") and m["ref"] in ways]
        for r in gb.assemble_rings([ways[i]["nodes"] for i in member_ids]):
            pts = [nodes[n] for n in r if n in nodes]
            if len(pts) >= 4:
                return pts
        return []

    def in_poly(pt, poly):
        x, y = pt
        hit = False
        j = len(poly) - 1
        for i in range(len(poly)):
            xi, yi = poly[i]
            xj, yj = poly[j]
            if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
                hit = not hit
            j = i
        return hit

    campus_polys = []
    for el in els:
        if el["type"] == "node":
            continue
        t = el.get("tags") or {}
        if t.get("amenity") in ("university", "college") or t.get("building") == "university":
            pts = ring_of(el)
            if len(pts) >= 4 and gb.ring_area_km2(pts) * 1e6 > 20_000:
                campus_polys.append(pts)
    print(f"  {len(campus_polys)} campus polygons for facility demotion")

    picks = {}
    for el in els:
        if el["type"] == "node":
            continue
        tags = el.get("tags") or {}
        name = tags.get("name")
        if not name or excluded(tags) or name in station_names:
            continue
        kind, weight = classify(tags)
        if not kind:
            continue
        pts = ring_of(el)
        if len(pts) < 4:
            continue
        area = gb.ring_area_km2(pts) * 1e6
        if area < MIN_AREA_M2:
            continue
        cx = sum(q[0] for q in pts) / len(pts)
        cy = sum(q[1] for q in pts) / len(pts)
        near = station_dist((cx, cy))
        if near > MAX_STATION_M:
            continue
        score = (weight * math.sqrt(min(area, AREA_CAP_M2))
                 / (1.0 + near / NEAR_SCALE_M))
        if notable(tags):
            score *= NOTABLE_BOOST
        if heritage(tags):
            score *= HERITAGE_BOOST
        if kind != "campus" and any(in_poly((cx, cy), poly) for poly in campus_polys):
            score *= CAMPUS_FACILITY_PENALTY
        prev = picks.get(name)
        if prev is None or score > prev["score"]:
            picks[name] = {"name": name, "kind": kind, "score": score,
                           "area": area, "pts": pts, "c": (cx, cy), "near": near}

    # OSM carries the same campus under several names ("Boston College",
    # "Boston College Chestnut Hill Campus", …) — collapse anything sharing a
    # location, keeping the strongest, then the shortest name.
    deduped = []
    for p in sorted(picks.values(), key=lambda p: (-p["score"], len(p["name"]))):
        if any(math.hypot(p["c"][0] - q["c"][0], p["c"][1] - q["c"][1]) < DEDUPE_M
               for q in deduped):
            continue
        deduped.append(p)
    ranked = deduped[:MAX_LANDMARKS]
    print(f"  {len(picks)} candidates -> {len(deduped)} after dedupe "
          f"-> keeping {len(ranked)}")

    majors = {id(p) for p in sorted(
        ranked, key=lambda p: -p["score"] * MAJOR_PRIORITY.get(p["kind"], 1.0)
    )[:MAJOR_COUNT]}

    out = []
    for i, p in enumerate(ranked):
        w = [warp(x, y) for x, y in gb.simplify(p["pts"], 12.0)]
        if len(w) < 4:
            continue
        cx = sum(q[0] for q in w) / len(w)
        cy = sum(q[1] for q in w) / len(w)
        d = "M" + " L".join(f"{x:.1f} {y:.1f}" for x, y in w) + " Z"
        out.append({"name": p["name"], "kind": p["kind"], "major": id(p) in majors,
                    "x": round(cx, 1), "y": round(cy, 1), "d": d,
                    "m2": int(p["area"])})

    # Trim to something that fits on a phone screen at label size.
    for r in out:
        n = r["name"]
        if len(n) > 26:
            cut = n[:26].rsplit(" ", 1)[0]
            r["name"] = (cut if len(cut) >= 12 else n[:24]).rstrip(" ,&-") + "…"

    out.sort(key=lambda r: (not r["major"], r["name"]))
    for r in out:
        print(f"    {'*' if r['major'] else ' '} {r['kind']:9s} {r['name'][:42]:42s} "
              f"{r['m2']:>8,d} m2  ({r['x']:.0f},{r['y']:.0f})")

    lines = [
        "// AUTO-GENERATED by scripts/gen-landmarks.py — do not edit by hand.",
        "//",
        "// Large landmarks, positioned by warping their real footprints through a",
        "// triangulation of the stations. Unlike coastlines, a building is small",
        "// enough to sit inside one or two triangles, so it warps almost affinely",
        "// and still looks like itself.",
        "//",
        "// Names and geometry (c) OpenStreetMap contributors, ODbL. The app shows",
        "// attribution whenever these are visible.",
        "// https://www.openstreetmap.org/copyright",
        "//",
        "// Regenerate:  python scripts/gen-landmarks.py",
        "",
        "export const LANDMARKS = [",
    ]
    for r in out:
        nm = r["name"].replace("\\", "\\\\").replace("'", "\\'")
        lines.append(f"  {{ name: '{nm}', kind: '{r['kind']}', major: "
                     f"{'true' if r['major'] else 'false'}, "
                     f"x: {r['x']}, y: {r['y']}, d: '{r['d']}' }},")
    lines += ["];", ""]
    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines))
    print(f"\nWrote {OUT} ({os.path.getsize(OUT) // 1024} KB, {len(out)} landmarks)")


if __name__ == "__main__":
    main()
