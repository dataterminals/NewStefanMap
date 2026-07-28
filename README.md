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

## Geographic underlay (OpenStreetMap)

An optional basemap — water, walkable parks, Logan's runways — sits beneath
the diagram (toggle under ⚙︎ settings). The schematic is deliberately
non-geographic, so `scripts/gen-basemap.py` *warps geography to the diagram*:
it triangulates the ~260 stations and maps each triangle by the affine its
three corners define (rubber-sheeting). That's exact at every station and
strictly local, which matters because downtown stations sit ~200 m apart in
reality but ~80 units apart on the diagram — a distortion no smooth global fit
can absorb. An earlier moving-least-squares warp is still available via
`WARP=mls`, but it smeared geometry badly enough that 46 rings collapsed into
slivers, and every hand-placed correction dragged its neighbours off
(whack-a-mole); the triangulated warp drops that to 3 and needs almost no
hand-tuning. Regenerate and verify with:

```bash
python scripts/gen-basemap.py     # rewrites src/basemap.js (responses cached)
python scripts/check-basemap.py   # topological sanity: crossings + dry checks
```

One known soft spot (8/9 in check-basemap.py): the Charles grazes the
Harvard–Central track. No station sits between Harvard and the river, so a
single large triangle governs that gap; a lone corrective pin measurably made
it worse, and fixing it properly needs a run of pins along the Cambridge
riverbank.

Two of these checks assert *adjacency* rather than crossing, because the data
disproved the stronger claim: Science Park sits on the Charles River Dam (the
crossing finder reports no water on the real line to North Station), and the
Green Line runs under Tremont St along the Common's edge rather than through
it.

Basemap data © [OpenStreetMap](https://www.openstreetmap.org/copyright)
contributors (ODbL). The app displays the required attribution whenever the
underlay is visible.

## Project layout

| File | Purpose |
|------|---------|
| `index.html` / `styles.css` | App shell, layer toggle, and styling |
| `src/data.js`   | Subway geometry + line defs; merges in the CR layer |
| `src/cr-geometry.js` | Generated commuter-rail stations + line paths |
| `scripts/gen-cr.py`  | Regenerates `cr-geometry.js` from the GTFS API |
| `src/traveltimes.js` | Generated median segment travel times (glide pacing) |
| `scripts/gen-traveltimes.py` | Regenerates `traveltimes.js` from TransitMatters |
| `src/basemap.js` | Generated OSM underlay, warped to the schematic |
| `scripts/gen-basemap.py` | Regenerates `basemap.js` (OSM + MLS warp) |
| `scripts/check-basemap.py` | Topological sanity tests for the underlay |
| `scripts/serve.py` | Dev server (no-cache static hosting) |
| `src/api.js`    | MBTA v3 API client (vehicles, predictions, audit) |
| `src/render.js` | SVG map construction, layer modes, pan/zoom |
| `src/app.js`    | Live polling, train animation, tap + layer toggle |
| `sw.js` / `manifest.webmanifest` | PWA offline shell + install metadata |
