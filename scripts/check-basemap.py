#!/usr/bin/env python3
"""Structural sanity tests for the generated basemap (src/basemap.js).

The underlay's contract is topological, not pixel-perfect: the lines must
cross water where riders know they cross water, stay dry where they're dry,
and the Common must sit against Park St-Boylston. Run after every
gen-basemap.py tweak; each test names the real-world fact it encodes.

Run:  python scripts/check-basemap.py     (exit code = number of failures)
"""
import os, re, sys

SRC = os.path.join(os.path.dirname(__file__), "..", "src", "basemap.js")

# Schematic station coords (from src/data.js) used as test anchors.
S = {
    "knncl": (352, 532), "chmnl": (410, 650), "ccmnl": (578, 520),
    "north": (546, 610), "spmnl": (510, 616), "aqucl": (712, 726),
    "mvbcl": (744, 714), "sstat": (636, 860), "brdwy": (690, 940),
    "pktrm": (452, 772), "boyls": (420, 822), "harsq": (274, 372),
    "cntsq": (312, 446), "portr": (236, 298), "davis": (198, 224),
}


def blocks():
    src = open(SRC, encoding="utf-8").read()
    def block(name):
        return re.findall(r"'(M[^']+)'", src.split(name + ": [")[1].split("],")[0])
    def pts(d):
        return [tuple(map(float, m.split()))
                for m in re.findall(r"(-?[\d.]+ -?[\d.]+)", d)]
    water = [pts(p) for p in block("water")] + [pts(p) for p in block("sea")]
    park = [pts(p) for p in block("park")]
    return water, park


def seg_x(a, b, c, d):
    def ccw(p, q, r):
        return (r[1] - p[1]) * (q[0] - p[0]) > (q[1] - p[1]) * (r[0] - p[0])
    return ccw(a, c, d) != ccw(b, c, d) and ccw(a, b, c) != ccw(a, b, d)


def inside(pt, poly):
    x, y = pt
    j, c = len(poly) - 1, False
    for i in range(len(poly)):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi) + xi):
            c = not c
        j = i
    return c


def crosses(a, b, rings):
    mid = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
    for r in rings:
        if inside(mid, r):
            return True
        for i in range(len(r)):
            if seg_x(a, b, r[i], r[(i + 1) % len(r)]):
                return True
    return False


def main():
    water, park = blocks()
    tests = [
        # (description, actual, expected)
        ("Red crosses the Charles (Kendall->Charles/MGH, Longfellow)",
         crosses(S["knncl"], S["chmnl"], water), True),
        ("Orange crosses the Charles (Community College->North Station)",
         crosses(S["ccmnl"], S["north"], water), True),
        ("Green crosses the Charles (Science Park->North Station)",
         crosses(S["spmnl"], S["north"], water), True),
        ("Blue crosses the harbor (Aquarium->Maverick)",
         crosses(S["aqucl"], S["mvbcl"], water), True),
        ("Red crosses Fort Point Channel (South Station->Broadway)",
         crosses(S["sstat"], S["brdwy"], water), True),
        ("Park St->Boylston runs along a park (Boston Common)",
         crosses(S["pktrm"], S["boyls"], park), True),
        ("Harvard->Central stays dry", crosses(S["harsq"], S["cntsq"], water), False),
        ("Porter->Davis stays dry", crosses(S["portr"], S["davis"], water), False),
        ("Harvard->Porter stays dry", crosses(S["harsq"], S["portr"], water), False),
    ]
    fails = 0
    for label, got, want in tests:
        ok = got == want
        fails += not ok
        print(("PASS" if ok else "FAIL"), label)
    print(f"{len(tests) - fails}/{len(tests)} passed")
    sys.exit(fails)


if __name__ == "__main__":
    main()
