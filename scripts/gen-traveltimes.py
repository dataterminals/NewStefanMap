#!/usr/bin/env python3
"""Generate src/traveltimes.js — median inter-station travel times for the
train glide animation — from the TransitMatters Data Dashboard API.

Why build-time, not runtime: TransitMatters' API is CORS-locked to their own
dashboard, and inter-station run times barely change week to week. Baking a
static table means zero runtime load on a small nonprofit's infrastructure and
no network dependency in the app. Re-run occasionally (slow zones shift the
numbers) — responses are disk-cached, so a re-run within the same day is free.

Pipeline:
  1. MBTA v3 API: canonical route patterns for every subway route give the
     ordered *platform* (child stop) sequence per direction, with parent ids.
     Consecutive platforms => the directed adjacent pairs trains actually run.
  2. TransitMatters aggregate travel-times API: one request per platform pair
     over the last ~3 weeks; keep recent non-holiday weekdays, take the median
     of daily medians. (Medians, not means: one stalled train skews a mean.)
  3. Collapse platform pairs to parent-station pairs (Green's trunk has one
     platform set per branch) and emit a JS module keyed "from>to".

Etiquette notes, since this script leans on other people's servers: it sends a
User-Agent identifying the project so a misbehaving run can be traced to us,
caches every response on disk, sleeps between requests, and backs off on 429s.

Run:  python scripts/gen-traveltimes.py
"""
import json, os, statistics, sys, time, urllib.error, urllib.parse, urllib.request
from datetime import date, timedelta

MBTA_BASE = "https://api-v3.mbta.com"
TM_BASE = "https://dashboard-api.labs.transitmatters.org"
UA = "NewStefanMap/gen-traveltimes (+https://github.com/dataterminals/NewStefanMap)"

CACHE_DIR = os.environ.get(
    "TT_CACHE", os.path.join(os.path.dirname(__file__), "..", "..", "tt-cache"))
OUT = os.path.join(os.path.dirname(__file__), "..", "src", "traveltimes.js")

ROUTES = ["Red", "Mattapan", "Orange", "Blue", "Green-B", "Green-C", "Green-D", "Green-E"]

# Sanity bounds: adjacent rapid-transit segments run ~40s–10min. Anything
# outside is a data problem worth eyeballing, not baking.
MIN_SANE, MAX_SANE = 15, 1200


def get_json(url, slug):
    os.makedirs(CACHE_DIR, exist_ok=True)
    cf = os.path.join(CACHE_DIR, slug + ".json")
    if os.path.exists(cf):
        with open(cf, encoding="utf-8") as f:
            return json.load(f)
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": UA})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                data = json.load(r)
            break
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503) and attempt < 4:
                wait = 5 * (attempt + 1)
                print(f"    HTTP {e.code}, waiting {wait}s…", file=sys.stderr)
                time.sleep(wait)
                continue
            raise
    time.sleep(0.15)  # only on cache misses: don't hammer
    with open(cf, "w", encoding="utf-8") as f:
        json.dump(data, f)
    return data


def platform_pairs():
    """Directed adjacent platform pairs across all canonical patterns.

    Returns {(from_platform, to_platform): (from_parent, to_parent)} plus a
    parent id -> display name map (platform names are the station names).
    """
    pairs, names = {}, {}
    for route in ROUTES:
        q = urllib.parse.urlencode({
            "filter[route]": route,
            "filter[canonical]": "true",
            "include": "representative_trip.stops",
            "fields[route_pattern]": "direction_id",
            "fields[stop]": "name",
        })
        d = get_json(f"{MBTA_BASE}/route_patterns?{q}", f"rp-{route}")
        parent = {}
        for inc in d.get("included", []):
            if inc["type"] == "stop":
                pid = (inc.get("relationships", {}).get("parent_station", {})
                       .get("data") or {}).get("id") or inc["id"]
                parent[inc["id"]] = pid
                names[pid] = inc["attributes"].get("name", pid)
        for inc in d.get("included", []):
            if inc["type"] != "trip":
                continue
            seq = [s["id"] for s in (inc.get("relationships", {}).get("stops", {})
                                     .get("data") or [])]
            for a, b in zip(seq, seq[1:]):
                pa, pb = parent.get(a, a), parent.get(b, b)
                if pa != pb:
                    pairs[(a, b)] = (pa, pb)
        print(f"  {route}: {len(pairs)} cumulative platform pairs")
    return pairs, names


def fetch_median(fp, tp, start, end):
    """Median of daily median travel times for one platform pair, or None."""
    q = urllib.parse.urlencode({
        "from_stop": fp, "to_stop": tp,
        "start_date": start.isoformat(), "end_date": end.isoformat(),
    })
    rows = get_json(f"{TM_BASE}/api/aggregate/traveltimes?{q}",
                    f"tt-{fp}-{tp}-{end.isoformat()}")
    if not isinstance(rows, list):
        return None
    days = [r for r in rows
            if r.get("peak") == "all" and not r.get("weekend") and not r.get("holiday")
            and r.get("50%") is not None]
    days.sort(key=lambda r: r.get("service_date", ""))
    solid = [r for r in days if r.get("count", 0) >= 20][-5:] or \
            [r for r in days if r.get("count", 0) >= 5][-5:]
    if not solid:
        return None
    med = statistics.median(r["50%"] for r in solid)
    n = sum(r.get("count", 0) for r in solid)
    return round(med), n, len(solid)


def main():
    end = date.today() - timedelta(days=2)   # TM ingestion lags ~a day
    start = end - timedelta(days=20)
    print(f"Adjacent pairs from canonical patterns ({', '.join(ROUTES)}):")
    pairs, names = platform_pairs()
    # "->" not "→": Windows consoles often run cp1252, which can't print the arrow.
    print(f"{len(pairs)} platform pairs; querying TransitMatters "
          f"{start} -> {end} (cache: {os.path.abspath(CACHE_DIR)})")

    by_parent = {}   # "from>to" -> list of (median, count)
    missing = []
    for i, ((fp, tp), (pa, pb)) in enumerate(sorted(pairs.items()), 1):
        res = fetch_median(fp, tp, start, end)
        if i % 25 == 0:
            print(f"  …{i}/{len(pairs)}")
        if res is None:
            missing.append((fp, tp, pa, pb))
            continue
        med, n, ndays = res
        if not (MIN_SANE <= med <= MAX_SANE):
            print(f"  ! insane median {med}s for {pa}>{pb} ({fp}>{tp}) — skipping",
                  file=sys.stderr)
            missing.append((fp, tp, pa, pb))
            continue
        by_parent.setdefault(f"{pa}>{pb}", []).append((med, n))

    table = {}
    for key, vals in by_parent.items():
        table[key] = round(statistics.median(m for m, _ in vals))

    if missing:
        print(f"\n{len(missing)} pairs had no usable data (will fall back to "
              f"default pacing in the app):")
        for fp, tp, pa, pb in missing:
            print(f"  {pa}>{pb}  (platforms {fp}>{tp})")

    lines = [
        "// GENERATED FILE — do not edit by hand.",
        "// Regenerate with:  python scripts/gen-traveltimes.py",
        "//",
        "// Median observed travel times (seconds) between adjacent stations, keyed",
        '// "fromParent>toParent" (directed). Derived from the TransitMatters Data',
        "// Dashboard (https://dashboard.transitmatters.org) — medians of daily",
        f"// medians over recent weekdays ending {end.isoformat()}. Used to pace the",
        "// glide animation between live vehicle updates; the MBTA feed remains the",
        "// source of truth for where trains actually are.",
        "",
        f"export const TT_GENERATED = '{end.isoformat()}';",
        "",
        "export const TRAVEL_TIMES = {",
    ]
    for key in sorted(table):
        pa, pb = key.split(">")
        n = sum(c for _, c in by_parent[key])
        lines.append(f"  '{key}': {table[key]}, "
                     f"// {names.get(pa, pa)} → {names.get(pb, pb)} (n={n})")
    lines.append("};")
    lines.append("")
    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines))
    print(f"\nWrote {OUT}: {len(table)} directed segments "
          f"({len(missing)} missing).")


if __name__ == "__main__":
    main()
