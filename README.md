# NewStefanMap — Live T Map

A phone-first reproduction (and upgrade) of Stefan's live MBTA map from the
Harvard FAS site, built to be used as a daily home-screen app without being a
burden.

It shows every Red, Orange, Blue, and Green line train — plus the Mattapan
trolley — moving in real time on a clean schematic, with tap-for-arrivals at any
station. Everything runs client-side; there is no backend and no build step.

![Live T Map](docs/preview.png)

## Features

- **Live trains** streamed from the official [MBTA v3 API](https://www.mbta.com/developers/v3-api),
  animating station-to-station. One request per refresh places every train.
- **Full schematic** of all four rapid-transit lines, the four Green Line
  branches (B/C/D/E), and the Mattapan trolley, drawn as crisp SVG.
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
parent station, then position the train dot at — or interpolated toward — that
station's node, remembering where each train last was so it follows the correct
branch. Dots then tween smoothly to each new position.

## Data integrity

Station geometry lives in `src/data.js`, keyed by MBTA GTFS parent-station ids
(`place-*`). On load (against the live API) the app validates every id and logs
any mismatch to the console, so the schematic stays in sync if the MBTA renames
or adds stations.

## Project layout

| File | Purpose |
|------|---------|
| `index.html` / `styles.css` | App shell and styling |
| `src/data.js`   | Schematic geometry, station ids, line definitions |
| `src/api.js`    | MBTA v3 API client (vehicles, predictions, audit) |
| `src/render.js` | SVG map construction + pan/zoom |
| `src/app.js`    | Live polling, train animation, tap interactions |
| `sw.js` / `manifest.webmanifest` | PWA offline shell + install metadata |
