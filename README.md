# NewStefanMap — Live T Map

A phone-first reproduction (and upgrade) of Stefan's live MBTA map from the
Harvard FAS site, built to be used as a daily home-screen app without being a
burden.

It shows every Red, Orange, Blue, and Green line train — plus the Mattapan
trolley — moving in real time on a clean schematic, with tap-for-arrivals at any
station. A layer toggle switches between the subway, the full commuter-rail
network, or both overlaid. Everything runs client-side; there is no backend and
no build step.

![Live T Map](docs/preview.png)

## Features

- **Live trains** streamed from the official [MBTA v3 API](https://www.mbta.com/developers/v3-api),
  animating station-to-station. One request per refresh places every train.
- **Full schematic** of all four rapid-transit lines, the four Green Line
  branches (B/C/D/E), and the Mattapan trolley, drawn as crisp SVG.
- **Layer toggle** — Subway / Rail / Both. The commuter-rail network (all 12
  lines, ~140 stations) is projected onto the same schematic and anchored at the
  stations it shares with the subway. Switching reframes the map to the active
  layer and polls only that layer's trains. Your choice is remembered.
- **Tap a station** → live arrival predictions grouped by destination.
- **Tap a train** → destination, next stop, status, and crowding.
- **Pinch-zoom & pan**, with a recenter button. Minor station labels reveal as
  you zoom in; alternating label sides keep dense branches legible.
- **Dark, battery-friendly** theme designed for one-handed phone use.
- **Installable PWA** — add to home screen for a full-screen, offline-capable
  app. The map shell works offline; live data always comes from the network.
- **Polls pause when the tab is hidden**, so it won't drain data/battery in your
  pocket.

## Running it

It's a static site — serve the folder over HTTP (a service worker and ES modules
require `http://`/`https://`, not `file://`):

```bash
python3 -m http.server 8137
# then open http://localhost:8137/
```

Append `?mock` to the URL to run with simulated trains (useful offline / for
development): `http://localhost:8137/?mock`.

## Deploying

Push to any static host. For **GitHub Pages**, enable Pages on this repo
(Settings → Pages → deploy from branch) and open the published URL on your
phone, then "Add to Home Screen".

## MBTA API key (optional)

The app works with no key at the API's keyless rate (updates every 10s). Add a
free key under the ⚙︎ settings button to refresh every 5s. Get one at
[api-v3.mbta.com](https://api-v3.mbta.com/register). The key is stored only in
your browser's `localStorage` and sent only to the MBTA API.

## How trains are placed

Each vehicle from the API reports the stop it's at / heading to and its status
(`STOPPED_AT` / `INCOMING_AT` / `IN_TRANSIT_TO`). We resolve that stop to its
parent station and remember where each train last was, so it follows the
correct branch.

Between live updates, subway trains don't sit still: each in-transit train
*glides* along its segment at that segment's typical pace, using median
observed travel times baked into `src/traveltimes.js` (see below). The live
feed stays the source of truth — a glide is held short of the next station
until the API confirms arrival (a train running past its median *crawls*
asymptotically toward the platform rather than freezing), and any disagreement
between model and reality is applied as a correction that fades out over a
second rather than a visible jump.

Each refresh also *reconciles* the in-flight model instead of resetting it:
the event-timestamped flip to `INCOMING_AT` retimes the segment clock through
that checkpoint, and a train still `IN_TRANSIT_TO` after the model thinks it
should be arriving gets its clock stretched — corrections surface as smooth
speed changes (a late train decelerates; it never snaps backward). Every
reconciliation is logged to a ring buffer (`app.trains.corrections`, stats via
`app.trains.correctionStats()`; append `?debug` for per-poll summaries).

A train we haven't watched stop yet — right after opening the app, say — gets
its segment *inferred* from route topology plus its direction of travel, so
nearly every train is in motion from the first refresh. The app also compares
how trains are actually clocking each segment against the baked medians and
stretches or shrinks each line's glide pacing to match (a clamped EWMA pace
factor), so slow-zone days read honestly. Because honest inter-station motion
is slower than the eye registers at network zoom, state is made legible
instead: moving trains stream a flowing wake behind them, and trains confirmed
`STOPPED_AT` a platform pulse a glow in their line's colour — and only
genuinely unknowable segments (commuter rail, branch-merge ambiguities like
JFK/UMass northbound) fall back to stepped checkpoint placement.

## Travel-time data (TransitMatters)

The glide pacing comes from the [TransitMatters Data Dashboard](https://dashboard.transitmatters.org)
— median observed station-to-station run times over recent weekdays, fetched
**at build time** and committed as `src/traveltimes.js`. It is deliberately not
fetched at runtime: their API is CORS-locked to their own dashboard, run times
are stable week to week, and a static table puts zero load on a small
nonprofit's infrastructure. Regenerate occasionally (slow zones shift):

```bash
python scripts/gen-traveltimes.py   # rewrites src/traveltimes.js
```

Thanks to [TransitMatters](https://transitmatters.org/) for maintaining the
dashboard and its API. This project is not affiliated with or endorsed by
TransitMatters or the MBTA.

## Data integrity

Subway geometry lives in `src/data.js`, keyed by MBTA GTFS parent-station ids
(`place-*`). On load (against the live API) the app validates every id and logs
any mismatch to the console, so the schematic stays in sync if the MBTA renames
or adds stations.

## Commuter-rail geometry

The commuter-rail half is generated, not hand-drawn — it has ~140 stations
spanning ~60 miles. `scripts/gen-cr.py` pulls each line's real stop order and
coordinates from the GTFS API, fits them onto the subway diagram with a
least-squares similarity transform over every shared interchange (North/South
Station, Back Bay, Ruggles, Porter, JFK, …), then compresses the long outer
branches with a radial power law so they stay in frame and legible. Branch
topology (Providence/Stoughton, Newburyport/Rockport, …) comes from real trip
stop-sequences. The result is written to `src/cr-geometry.js` and imported by
`data.js`. Regenerate with:

```bash
python scripts/gen-cr.py   # rewrites src/cr-geometry.js
```

Because the subway schematic is only loosely geographic, the two layers can't
align perfectly everywhere; the commuter-rail lines are a schematic
approximation that reads best when zoomed in.

## Geography underlay

An optional underlay — rivers, harbour, ponds and green space — sits beneath
the diagram (toggle under ⚙︎ settings, Subway view only). It is **drawn, not
surveyed**: `scripts/make-basemap.mjs` holds about twenty shapes authored
directly in the diagram's own coordinate space.

That is a deliberate reversal. The first version derived the underlay from
OpenStreetMap and warped it onto the schematic — first with a moving-least-
squares fit, then with piecewise-affine rubber-sheeting over a triangulation of
the stations. The second warp was much better by every measure I had (8/9 on a
topology suite, collapsed rings down from 46 to 3), and still looked like
melted spaghetti, because the diagram is topological: downtown is inflated
~10×, the Green C branch is straightened, commuter rail is radially compressed.
Real coastlines pushed through that come out *correct relative to the stations*
and illegible to a human. The tests measured the first property and were blind
to the second. Every good transit map solves this the same way — the Tube map's
Thames is a drawn ribbon, not a survey.

Drawn does not mean unchecked. The generator validates every shape against real
station coordinates and refuses to write if a station would end up in the
water, distinguishing stations that may sit *inside* a shape (Science Park is
genuinely mid-river on the Charles River Dam) from those that may only hug a
shore (Aquarium and Maverick face each other across the harbour). That check
has caught real mistakes: North Quincy and Wollaston swallowed by the bay,
Boylston inside the Common, the Mystic running through Gilman Square.

```bash
node scripts/make-basemap.mjs        # validate + rewrite src/basemap.js
node scripts/make-basemap.mjs --dry  # validate only
node scripts/preview-basemap.mjs     # render docs/basemap-preview.svg
```

The shapes are drawn to the subway diagram's proportions, so the underlay hides
in the Rail and Both views: the commuter-rail layer is radially compressed onto
the same canvas, which parks Beverly Farms and West Hingham exactly where open
ocean belongs, and no single shape satisfies both layouts.

Nothing in the underlay is traced from survey data, so the note in the corner
says "geography stylised" — both the honest claim and a warning not to navigate
by it.

## Landmarks

Large landmarks — Fenway Park, TD Garden, the Prudential, the State House,
museums, the Aquarium — *are* derived from OpenStreetMap, by
`scripts/gen-landmarks.py`. That works where the water underlay didn't purely
because of scale: coastlines span many triangles of the station warp and smear,
while a building footprint sits inside one or two and transforms almost
affinely, so it still looks like itself.

Selection is the hard part, and raw footprint area is a bad proxy for
"landmark" — ranking by it put four suburban campuses above TD Garden. What
works is a blend: cap the area a shape can claim, weight by tag family, weight
by distance to the nearest station (you orient by what you can see from the
platform), and boost anything carrying a `wikidata`/`wikipedia` tag, which is
the best notability signal OSM offers. Loose tag families (`historic=building`,
`amenity=library`, any tall building) must clear that notability bar; specific
ones like `leisure=stadium` stand alone. Malls, hotels, schools, cemeteries and
the stations themselves are filtered out. The script prints its full pick list
so it can be eyeballed — curation is good, not perfect.

```bash
python scripts/gen-landmarks.py   # rewrites src/landmarks.js
```

Landmark names and geometry are © [OpenStreetMap](https://www.openstreetmap.org/copyright)
contributors (ODbL), and the app shows that attribution whenever they're on
screen. The superseded OSM *underlay* pipeline stays in
`scripts/gen-basemap.py`, which is also where the shared geographic toolkit
lives — the local projection, the OSM fetcher, and the triangulated warp that
`gen-landmarks.py` reuses.

## Project layout

| File | Purpose |
|------|---------|
| `index.html` / `styles.css` | App shell, layer toggle, and styling |
| `src/data.js`   | Subway geometry + line defs; merges in the CR layer |
| `src/cr-geometry.js` | Generated commuter-rail stations + line paths |
| `scripts/gen-cr.py`  | Regenerates `cr-geometry.js` from the GTFS API |
| `src/traveltimes.js` | Generated median segment travel times (glide pacing) |
| `scripts/gen-traveltimes.py` | Regenerates `traveltimes.js` from TransitMatters |
| `src/basemap.js` | Generated geography underlay (drawn, station-validated) |
| `scripts/make-basemap.mjs` | Authors + validates `basemap.js` |
| `scripts/preview-basemap.mjs` | Renders a standalone SVG of the map |
| `src/landmarks.js` | Generated landmark footprints + labels (from OSM) |
| `scripts/gen-landmarks.py` | Regenerates `landmarks.js`; ranks OSM landmarks |
| `scripts/gen-basemap.py` | Superseded underlay pipeline + shared warp toolkit |
| `scripts/check-basemap.py` | Topology tests for the old warped underlay |
| `scripts/serve.py` | Dev server (no-cache static hosting) |
| `src/api.js`    | MBTA v3 API client (vehicles, predictions, audit) |
| `src/render.js` | SVG map construction, layer modes, pan/zoom |
| `src/app.js`    | Live polling, train animation, tap + layer toggle |
| `sw.js` / `manifest.webmanifest` | PWA offline shell + install metadata |
