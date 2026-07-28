// App orchestration: live polling, train animation, and touch interactions.
import { STATIONS, COLORS, ROUTE_COLOR, ROUTE_LAYER, TRACKED_ROUTES, ROUTES_FOR, LINE_META, LINES,
  STATION_LAYERS, layerClass } from './data.js';
import { MapView } from './render.js';
import { MbtaApi } from './api.js';
import { TRAVEL_TIMES } from './traveltimes.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const $ = (sel) => document.querySelector(sel);
const lerp = (a, b, t) => a + (b - a) * t;

// --- Route topology helpers ------------------------------------------------
// Subway route id -> its ordered station paths. Path arrays run in
// direction_id 0 order (verified against the MBTA's canonical route patterns),
// which lets us reason about where a train came from without having watched it.
const ROUTE_PATHS = {};
for (const line of LINES) {
  if (line.layer !== 'subway') continue;
  for (const r of line.routes) (ROUTE_PATHS[r] ??= []).push(...line.paths);
}

// The station an in-transit train must have come from: its target's path
// neighbour opposite the direction of travel. Returns null when the answer
// isn't unique (JFK/UMass northbound could be either Red branch) — we refuse
// to guess rather than glide a train down the wrong branch.
function inferPrev(routeId, targetId, directionId) {
  if (directionId !== 0 && directionId !== 1) return null;
  const found = new Set();
  for (const path of ROUTE_PATHS[routeId] || []) {
    const i = path.indexOf(targetId);
    if (i < 0) continue;
    let n = directionId === 0 ? path[i - 1] : path[i + 1];
    // Terminal turnbacks announce the *next* trip's direction while still
    // approaching the terminus. A terminus has exactly one approach track, so
    // when the stated direction points off the end of the path, the sole
    // neighbour is the only possible origin.
    if (!n && (i === 0 || i === path.length - 1)) n = i === 0 ? path[1] : path[i - 1];
    if (n) found.add(n);
  }
  return found.size === 1 ? found.values().next().value : null;
}

function adjacentOnRoute(routeId, a, b) {
  for (const path of ROUTE_PATHS[routeId] || []) {
    const i = path.indexOf(a);
    if (i >= 0 && (path[i + 1] === b || path[i - 1] === b)) return true;
  }
  return false;
}

// Pacing for the few drawn-adjacent segments TransitMatters has no data for:
// the route's median segment time, so those trains still move instead of
// parking on a checkpoint.
const ROUTE_DEFAULT_SECS = {};
function routeDefaultSecs(routeId) {
  if (routeId in ROUTE_DEFAULT_SECS) return ROUTE_DEFAULT_SECS[routeId];
  const secs = [];
  for (const path of ROUTE_PATHS[routeId] || []) {
    for (let i = 0; i + 1 < path.length; i++) {
      for (const k of [`${path[i]}>${path[i + 1]}`, `${path[i + 1]}>${path[i]}`]) {
        if (TRAVEL_TIMES[k]) secs.push(TRAVEL_TIMES[k]);
      }
    }
  }
  secs.sort((a, b) => a - b);
  return (ROUTE_DEFAULT_SECS[routeId] = secs.length ? secs[secs.length >> 1] : null);
}

const MOCK = new URLSearchParams(location.search).has('mock');
// ?debug logs a correction-stats summary to the console after each poll that
// produced reconciliations — the raw ring buffer is app.trains.corrections.
const DEBUG = new URLSearchParams(location.search).has('debug');

// --- Train layer ----------------------------------------------------------
// Positioning model. Each train has a *base* position: either a fixed anchor
// (dwelling at a station, or the checkpoint fallback when we can't do better)
// or a *glide* — continuous progress along its current segment, paced by the
// median travel time for that station pair (baked into traveltimes.js from
// TransitMatters data). The MBTA feed stays the source of truth: status caps
// hold the glide short of arrival until the feed confirms it, and whenever
// truth disagrees with the screen, the difference becomes an *offset* that
// decays to zero — so corrections read as a nudge, never a teleport.
const OFFSET_MS = 900;       // how long a correction takes to fade out
const CHASE_RATE = 1.8;      // 1/s — how fast shown progress approaches the model
const CAP_TRANSIT = 0.90;    // model can't claim more than this until INCOMING/STOPPED
const CAP_INCOMING = 0.97;
const FLOOR_INCOMING = 0.80; // INCOMING_AT means "nearly there" — catch up if behind
// Past its cap a train doesn't park: it crawls asymptotically toward LIMIT_*,
// like easing the last metres into a platform. Honest arrival (1.0) still
// requires a confirmed STOPPED_AT.
const LIMIT_TRANSIT = 0.985;
const LIMIT_INCOMING = 0.995;
const OVERDUE_TAU = 75000;     // ms — crawl time-constant while merely overdue
const OVERDUE_TAU_INC = 30000; // ms — faster when the feed says it's close
// Live pace learning: EWMA of (observed / median) per route, so today's slow
// zones and congestion stretch the glides instead of stranding them at caps.
const PACE_ALPHA = 0.15;
const PACE_TRAIN_ALPHA = 0.35; // per-train factor adapts faster (fewer samples)
const PACE_MIN = 0.75, PACE_MAX = 1.6;
// Closed-loop correction: each refresh is compared against the in-flight model
// and the *model clock* is retimed, so the error shows up as smooth speed
// changes instead of a hop at every poll.
const INC_P = 0.84;         // modeled progress at the moment a train turns INCOMING
const BOUND_TRANSIT = 0.88; // still plain IN_TRANSIT => the model can't be past this
const RETIME_MIN = 0.5, RETIME_MAX = 2.5; // seg-clock adjustment bounds vs base

class TrainLayer {
  constructor(gTrains, onTap, { timeScale = 1, debug = false } = {}) {
    this.g = gTrains;
    this.onTap = onTap;
    this.timeScale = timeScale; // mock mode compresses time so glides are visible
    this.debug = debug;
    this.trains = new Map(); // id -> rec (see _create)
    this._pace = new Map();  // routeId -> EWMA pace factor (see _paceSample)
    this.corrections = [];   // ring buffer of model-vs-feed reconciliations
    this._animating = false;
    this._ensureGlowDefs();
  }

  // One radial gradient per line colour, shared by every train's dwell glow.
  _ensureGlowDefs() {
    const svg = this.g.ownerSVGElement;
    if (!svg || svg.querySelector('#train-glow-defs')) return;
    const defs = document.createElementNS(SVG_NS, 'defs');
    defs.id = 'train-glow-defs';
    for (const [key, color] of Object.entries(COLORS)) {
      const grad = document.createElementNS(SVG_NS, 'radialGradient');
      grad.id = `glow-${key}`;
      for (const [offset, opacity] of [['0%', '0.6'], ['55%', '0.25'], ['100%', '0']]) {
        const stop = document.createElementNS(SVG_NS, 'stop');
        stop.setAttribute('offset', offset);
        stop.setAttribute('stop-color', color);
        stop.setAttribute('stop-opacity', opacity);
        grad.appendChild(stop);
      }
      defs.appendChild(grad);
    }
    svg.appendChild(defs);
  }

  update(vehicles) {
    const seen = new Set();
    for (const v of vehicles) {
      seen.add(v.id);
      const station = STATIONS[v.stationId];
      if (!station) continue;
      let rec = this.trains.get(v.id);
      if (rec && rec.data && rec.data.routeId !== v.routeId) {
        // Same id, different route → different colour/layer. Rebuild the marker
        // so it doesn't keep its old look. (Only the mock reuses ids across
        // layers; real vehicle ids are unique, so this is a no-op live.)
        rec.el.remove();
        this.trains.delete(v.id);
        rec = null;
      }
      if (!rec) {
        rec = this._create(v, { x: station.x, y: station.y });
        this.trains.set(v.id, rec);
      }
      rec.data = v;
      if (v.status === 'STOPPED_AT') {
        if (rec.seg && rec.seg.toId === v.stationId) {
          const arr = Date.parse(v.updatedAt || '') || Date.now();
          this._logCorrection(rec, v, 'arrival', 1 - rec.seg.p,
            (arr - (rec.seg.t0 + rec.seg.dur)) / 1000);
        }
        this._learnPace(rec, v);
        this._setStatic(rec, station.x, station.y);
        rec.el.classList.add('is-dwelling'); // line-coloured glow pulse via CSS
        rec.el.classList.remove('is-moving');
        rec.lastStationId = v.stationId;
      } else {
        rec.el.classList.remove('is-dwelling');
        this._advance(rec, v, station);
        // Wake only while actually gliding — a static fallback with a flowing
        // wake would claim motion we aren't showing.
        rec.el.classList.toggle('is-moving', !!rec.seg);
      }
    }
    // Remove trains that dropped out of the feed.
    for (const [id, rec] of this.trains) {
      if (!seen.has(id)) { rec.el.remove(); this.trains.delete(id); }
    }
    if (this.debug && this.corrections.length !== this._lastLogN) {
      this._lastLogN = this.corrections.length;
      console.info('[T Map] corrections', this.correctionStats());
    }
    this._tick();
  }

  // In-transit handling. Preference order for the segment's origin station:
  // (1) the station we actually watched this train stop at, when it's a sane
  // neighbour of the target; (2) inferred from route topology + direction (the
  // train was mid-segment when we first saw it, or we missed a stop). Only
  // with no unique answer — branch-merge ambiguity, commuter rail — do we fall
  // back to the static checkpoint placement.
  _advance(rec, v, station) {
    const prev = rec.lastStationId;
    let fromId = null, est = false;
    if (prev && prev !== v.stationId && STATIONS[prev] &&
        (TRAVEL_TIMES[`${prev}>${v.stationId}`] || adjacentOnRoute(v.routeId, prev, v.stationId))) {
      fromId = prev;
    } else {
      const inf = inferPrev(v.routeId, v.stationId, v.directionId);
      if (inf && STATIONS[inf]) { fromId = inf; est = true; }
    }
    const secs = fromId
      ? (TRAVEL_TIMES[`${fromId}>${v.stationId}`] || routeDefaultSecs(v.routeId)) : null;
    if (!secs) {
      const from = prev && STATIONS[prev] && prev !== v.stationId ? STATIONS[prev] : station;
      const frac = v.status === 'INCOMING_AT' ? 0.82 : 0.45;
      this._setStatic(rec, lerp(from.x, station.x, frac), lerp(from.y, station.y, frac));
      return;
    }
    if (rec.seg && rec.seg.fromId === fromId && rec.seg.toId === v.stationId) {
      // Same segment, fresh feed data: reconcile the model with it.
      this._reconcile(rec, v);
      rec.segStatus = v.status;
      return;
    }
    {
      const now = Date.now();
      const A = STATIONS[fromId];
      const baseDur = secs * 1000 * this.timeScale;
      const dur = baseDur * this._paceFactor(rec, v.routeId);
      let t0, p0 = 0;
      if (est) {
        // Never watched it depart, so place it at a plausible point mid-segment
        // (nearly there if the feed already says INCOMING) and glide onward;
        // the offset fade absorbs the initial correction.
        const frac = v.status === 'INCOMING_AT' ? 0.8 : 0.45;
        t0 = now - frac * dur;
        p0 = frac;
      } else {
        // Watched departure: anchor the clock to the vehicle's updated_at — on
        // the poll where the status flipped, that is ≈ the actual departure
        // time. Bounded to 20s back so a stale timestamp can't fast-forward it.
        const upd = Date.parse(v.updatedAt || '') || now;
        t0 = Math.min(now, Math.max(upd, now - 20000));
      }
      this._rebase(rec, lerp(A.x, station.x, p0), lerp(A.y, station.y, p0));
      rec.anchor = null;
      rec.seg = { fromId, toId: v.stationId, t0, dur, baseDur, est,
        p: p0 }; // shown progress; chases the model, never runs backwards
      // Point along the segment. Screen-space, not the API's compass bearing:
      // the schematic is distorted, so a real-world heading wouldn't line up
      // with the on-screen motion. Compass angle (0 = up, cw); SVG y grows down.
      rec.bearing = Math.atan2(station.x - A.x, -(station.y - A.y)) * 180 / Math.PI;
    }
    rec.segStatus = v.status;
  }

  // Closed-loop reconciliation: fresh feed data about the segment we're
  // already gliding retunes the *model clock*, so error surfaces as smooth
  // speed change rather than a per-poll hop. Two facts the feed can give us:
  _reconcile(rec, v) {
    const seg = rec.seg;
    const now = Date.now();
    const evt = Math.min(now, Math.max(Date.parse(v.updatedAt || '') || now, now - 20000));
    const wasIncoming = rec.segStatus === 'INCOMING_AT';
    if (v.status === 'INCOMING_AT' && !wasIncoming) {
      // (1) The flip to INCOMING is an event-timestamped checkpoint: the train
      // reached "nearly there" (~INC_P) at `evt`. Retime so the model passes
      // through that point — an early train speeds up, a modeled-fast train
      // effectively slows, and the eventual arrival residual shrinks.
      this._retime(rec, v, 'incoming-sync', evt, INC_P);
      if (!seg.est && seg.baseDur) {
        // A mid-segment checkpoint is also a pace sample — doubles how fast
        // the pace factors learn vs waiting for full completions.
        const sample = (evt - seg.t0) / (INC_P * seg.baseDur);
        if (sample > 0.3 && sample < 3) this._paceSample(rec, v.routeId, sample);
      }
    } else if (v.status === 'IN_TRANSIT_TO' && (now - seg.t0) / seg.dur > BOUND_TRANSIT) {
      // (2) Still plain IN_TRANSIT while the model claims nearly-arrived: the
      // train is slower than modeled. Stretch the clock — on screen this reads
      // as deceleration, the honest version of "falling back", since a train
      // never actually reverses.
      this._retime(rec, v, 'stretch', now, BOUND_TRANSIT);
    }
  }

  // Rescale the segment clock so modeled progress at `evt` equals `targetP`,
  // bounded so one bad timestamp can't produce an absurd speed.
  _retime(rec, v, kind, evt, targetP) {
    const seg = rec.seg;
    const before = (evt - seg.t0) / seg.dur;
    const newDur = Math.max(seg.baseDur * RETIME_MIN,
      Math.min(seg.baseDur * RETIME_MAX, (evt - seg.t0) / targetP));
    if (Math.abs(newDur - seg.dur) < 1) return;
    seg.dur = newDur;
    this._logCorrection(rec, v, kind, targetP - before,
      ((targetP - before) * seg.dur) / 1000);
  }

  // How trains are actually clocking vs the baked medians. Every sample feeds
  // a per-route EWMA (shared context: slow zones, weather) and a faster
  // per-train EWMA (this train's driver, this train's crowding); glide
  // durations blend the two. Only event-timestamped observations qualify.
  _learnPace(rec, v) {
    const seg = rec.seg;
    if (!seg || seg.est || seg.toId !== v.stationId || !seg.baseDur) return;
    const arr = Date.parse(v.updatedAt || '') || Date.now();
    const actual = arr - seg.t0;
    if (actual < seg.baseDur * 0.4 || actual > seg.baseDur * 3) return; // junk guard
    this._paceSample(rec, v.routeId, actual / seg.baseDur);
  }
  _paceSample(rec, routeId, sample) {
    const clamp = (x) => Math.max(PACE_MIN, Math.min(PACE_MAX, x));
    const cur = this._pace.get(routeId);
    this._pace.set(routeId,
      clamp(cur === undefined ? sample : cur + PACE_ALPHA * (sample - cur)));
    rec.pace = clamp(rec.pace === undefined ? sample
      : rec.pace + PACE_TRAIN_ALPHA * (sample - rec.pace));
  }
  _paceFactor(rec, routeId) {
    const route = this._pace.get(routeId) ?? 1;
    return (route + (rec.pace ?? route)) / 2;
  }

  // Telemetry: every model-vs-feed reconciliation, ring-buffered. deltaP > 0
  // means the feed was ahead of the model (the old "always jumps forward");
  // negative stretches are the "running late" cases worth correlating with
  // MBTA alerts someday.
  _logCorrection(rec, v, kind, deltaP, deltaSec) {
    const seg = rec.seg;
    this.corrections.push({
      t: Date.now(), id: v.id, route: v.routeId, kind,
      seg: seg ? `${seg.fromId.slice(6)}>${seg.toId.slice(6)}` : null,
      deltaP: +deltaP.toFixed(3), deltaSec: +deltaSec.toFixed(1),
    });
    if (this.corrections.length > 400) this.corrections.shift();
  }
  correctionStats() {
    const by = {};
    for (const e of this.corrections) {
      const b = (by[e.kind] ||= { n: 0, sumAbsP: 0, forward: 0 });
      b.n++; b.sumAbsP += Math.abs(e.deltaP); if (e.deltaP > 0) b.forward++;
    }
    for (const k in by) {
      by[k].meanAbsP = +(by[k].sumAbsP / by[k].n).toFixed(3);
      delete by[k].sumAbsP;
    }
    return { total: this.corrections.length, byKind: by };
  }

  // Park the marker at a fixed point (dwell or checkpoint fallback).
  _setStatic(rec, x, y) {
    rec.seg = null;
    if (rec.anchor && rec.anchor.x === x && rec.anchor.y === y) return;
    const dx = x - rec.cur.x, dy = y - rec.cur.y;
    if (dx || dy) rec.bearing = Math.atan2(dx, -dy) * 180 / Math.PI;
    this._rebase(rec, x, y);
    rec.anchor = { x, y };
  }

  // The base position is about to move to (bx, by): bank the on-screen
  // discrepancy as an offset that fades over OFFSET_MS, keeping motion smooth.
  _rebase(rec, bx, by) {
    const dx = rec.cur.x - bx, dy = rec.cur.y - by;
    if (Math.abs(dx) < 0.1 && Math.abs(dy) < 0.1) { rec.off = null; return; }
    rec.off = { dx, dy, t0: performance.now() };
  }

  _create(v, pos) {
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', `train train-${ROUTE_COLOR[v.routeId] || 'red'}`);
    g.dataset.id = v.id;
    // A forward-pointing triangle (rotated to the train's heading) reads far
    // more clearly against the line strokes than a dot, and shows direction on
    // its own. A slightly larger dark triangle sits behind as a halo so the
    // marker separates from the coloured line it rides on.
    const color = COLORS[ROUTE_COLOR[v.routeId] || 'red'];
    // Dwell glow: a soft line-coloured bloom that pulses while the train is
    // confirmed stopped (radial-gradient fill from _ensureGlowDefs — cheap,
    // no SVG filters). Hidden while moving.
    const glow = document.createElementNS(SVG_NS, 'circle');
    glow.setAttribute('class', 'train-glow');
    glow.setAttribute('r', '16');
    glow.setAttribute('fill', `url(#glow-${ROUTE_COLOR[v.routeId] || 'red'})`);
    // A flowing dashed wake streams behind moving trains (CSS-animated). Real
    // inter-station motion is ~1 SVG unit/s — honest but below what the eye
    // reads as "moving" at network zoom — so the wake carries that signal
    // without touching the truthful position.
    const wake = document.createElementNS(SVG_NS, 'path');
    wake.setAttribute('class', 'train-wake');
    wake.setAttribute('d', 'M0,10 L0,25');
    wake.setAttribute('stroke', color);
    const halo = document.createElementNS(SVG_NS, 'path');
    halo.setAttribute('class', 'train-halo');
    halo.setAttribute('d', 'M0,-13 L10.5,8.5 L-10.5,8.5 Z');
    const body = document.createElementNS(SVG_NS, 'path');
    body.setAttribute('class', 'train-body');
    body.setAttribute('d', 'M0,-10 L8,7 L-8,7 Z');
    body.setAttribute('fill', color);
    // Tag with its layer so the CSS mode class hides it when that layer is off.
    g.classList.add(ROUTE_LAYER[v.routeId] === 'cr' ? 'only-cr' : 'only-sub');
    g.appendChild(glow); g.appendChild(wake); g.appendChild(halo); g.appendChild(body);
    this.g.appendChild(g);
    const rec = { el: g, cur: { ...pos }, anchor: { ...pos }, seg: null,
      segStatus: null, off: null, bearing: v.bearing, lastStationId: v.stationId,
      data: v };
    this._render(rec);
    return rec;
  }

  _render(rec) {
    const b = typeof rec.bearing === 'number' ? ` rotate(${rec.bearing})` : '';
    rec.el.setAttribute('transform', `translate(${rec.cur.x.toFixed(1)} ${rec.cur.y.toFixed(1)})${b}`);
  }

  _tick() {
    if (this._animating) return;
    this._animating = true;
    this._lastT = performance.now();
    const step = () => {
      const now = performance.now();
      const dt = Math.min(0.1, (now - this._lastT) / 1000);
      this._lastT = now;
      const epoch = Date.now();
      let active = false;
      for (const rec of this.trains.values()) {
        let bx, by;
        if (rec.seg) {
          active = true;
          const seg = rec.seg;
          const A = STATIONS[seg.fromId], B = STATIONS[seg.toId];
          // Model progress from the wall clock, limited by what the feed has
          // confirmed; shown progress chases it so floor-jumps stay smooth.
          const inc = rec.segStatus === 'INCOMING_AT';
          const cap = inc ? CAP_INCOMING : CAP_TRANSIT;
          const elapsed = epoch - seg.t0;
          let raw = elapsed / seg.dur;
          if (raw > cap) {
            // Overdue for this status: crawl toward the limit instead of
            // parking, so the icon never freezes mid-segment.
            const limit = inc ? LIMIT_INCOMING : LIMIT_TRANSIT;
            const tau = (inc ? OVERDUE_TAU_INC : OVERDUE_TAU) * this.timeScale;
            const over = elapsed - cap * seg.dur;
            raw = cap + (limit - cap) * (1 - Math.exp(-over / tau));
          }
          raw = Math.max(0, raw);
          if (inc && raw < FLOOR_INCOMING) raw = FLOOR_INCOMING;
          if (raw > seg.p) seg.p += (raw - seg.p) * (1 - Math.exp(-dt * CHASE_RATE));
          bx = lerp(A.x, B.x, seg.p);
          by = lerp(A.y, B.y, seg.p);
        } else {
          bx = rec.anchor.x; by = rec.anchor.y;
        }
        if (rec.off) {
          const t = (now - rec.off.t0) / OFFSET_MS;
          if (t < 1) {
            const k = (1 - t) ** 3; // cubic fade: fast early, gentle landing
            bx += rec.off.dx * k; by += rec.off.dy * k;
            active = true;
          } else rec.off = null;
        }
        if (bx !== rec.cur.x || by !== rec.cur.y) {
          rec.cur.x = bx; rec.cur.y = by;
          this._render(rec);
        }
      }
      if (active) requestAnimationFrame(step);
      else this._animating = false;
    };
    requestAnimationFrame(step);
  }

  highlight(id) {
    for (const rec of this.trains.values()) rec.el.classList.toggle('is-active', rec.data?.id === id);
  }
  clearHighlight() { for (const rec of this.trains.values()) rec.el.classList.remove('is-active'); }
  get(id) { return this.trains.get(id)?.data; }
}

// --- App ------------------------------------------------------------------
class App {
  constructor() {
    this.api = new MbtaApi(localStorage.getItem('mbta_api_key') || '');
    this.mode = localStorage.getItem('tmap_mode') || 'subway';
    if (!ROUTES_FOR[this.mode]) this.mode = 'subway';
    this.basemapOn = localStorage.getItem('tmap_basemap') !== 'off';
    this.map = new MapView($('#map'), this.mode);
    this._applyBasemap();
    // Mock mode compresses glide time ~12× so segment glides are visible in a
    // short demo session; live mode runs them at real pace.
    this.trains = new TrainLayer(this.map.gTrains, (id) => this.showTrain(id),
      { timeScale: MOCK ? 1 / 12 : 1, debug: DEBUG });
    this.lastUpdated = 0;
    this._pollTimer = null;
    this._abort = null;
    this._sheetTimer = null;
    this._bindUI();
    this._buildLegend();
    this._syncLayerToggle();
    this._startClock();
    if (MOCK) this._startMock(); else { this.startPolling(); this._auditData(); }
    this._registerSW();
  }

  // Switch layer: subway | cr | both. Reframes the map, swaps the legend, and
  // repoints polling (or the mock) at just that layer's routes.
  setMode(mode) {
    if (mode === this.mode || !ROUTES_FOR[mode]) return;
    this.mode = mode;
    localStorage.setItem('tmap_mode', mode);
    this.map.setMode(mode);
    this._applyBasemap();
    this._buildLegend();
    this._syncLayerToggle();
    this.closeSheet();
    if (MOCK) this._restartMock();
    else this.startPolling();
  }

  // Geography underlay on/off. The OSM attribution is tied to it: the licence
  // requires the credit wherever that geometry is displayed, so they toggle
  // together and never drift apart.
  setBasemap(on) {
    this.basemapOn = on;
    localStorage.setItem('tmap_basemap', on ? 'on' : 'off');
    this._applyBasemap();
  }
  _applyBasemap() {
    // The underlay is drawn to the subway diagram's proportions, so it only
    // renders there; the note tracks whether it's actually on screen.
    this.map.setBasemapVisible(this.basemapOn);
    $('#map').classList.toggle('no-basemap', !(this.basemapOn && this.mode === 'subway'));
  }

  _syncLayerToggle() {
    for (const b of document.querySelectorAll('#layer-toggle [data-mode]'))
      b.classList.toggle('is-active', b.dataset.mode === this.mode);
  }

  // Dev integrity check: flag any schematic station id the live API rejects.
  async _auditData() {
    try {
      const known = new Set(Object.keys(STATIONS));
      const { missing, liveCount } = await this.api.auditStations(TRACKED_ROUTES, known);
      if (missing.length) console.warn('[T Map] station ids not in MBTA API:', missing);
      else console.info(`[T Map] all ${known.size} station ids validated (${liveCount} live stops).`);
    } catch { /* offline — skip silently */ }
  }

  _bindUI() {
    // Unified tap handling. The SVG captures the pointer during drags, so
    // e.target is unreliable — hit-test by coordinate instead, and treat a tap
    // as a press that barely moved.
    let downPt = null;
    this.map.svg.addEventListener('pointerdown', (e) => {
      downPt = { x: e.clientX, y: e.clientY, t: performance.now() };
    });
    this.map.svg.addEventListener('pointerup', (e) => {
      if (!downPt) return;
      const dist = Math.hypot(e.clientX - downPt.x, e.clientY - downPt.y);
      const dt = performance.now() - downPt.t;
      downPt = null;
      if (dist > 8 || dt > 700) return; // a drag or long-press, not a tap
      const hits = this._hitTest(e.clientX, e.clientY);
      if (!hits.length) this.closeSheet();
      // A clear winner (dead-on one target, nothing else close) opens straight
      // away — the chooser is for genuine ambiguity, not every tap.
      else if (hits.length === 1 || (hits[0].d < 10 && hits[1].d - hits[0].d > 14))
        this._openHit(hits[0]);
      else this.showPicker(hits);
    });
    // Delegated once (the sheet's innerHTML is replaced constantly, so
    // per-render listeners would pile up).
    $('#sheet-body').addEventListener('click', (e) => {
      const row = e.target.closest('.pick-row');
      if (row) this._openHit({ kind: row.dataset.kind, id: row.dataset.id });
    });
    $('#layer-toggle').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (btn) this.setMode(btn.dataset.mode);
    });
    $('#recenter').addEventListener('click', () => this.map.resetFit());
    $('#refresh').addEventListener('click', () => this.poll(true));
    $('#settings-btn').addEventListener('click', () => this._openSettings());
    $('#sheet-close').addEventListener('click', () => this.closeSheet());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this._stopPolling();
      else if (!MOCK) this.startPolling();
    });
  }

  // --- Tap resolution -----------------------------------------------------
  // Everything within a fingertip of the tap, nearest first. Geometric rather
  // than DOM hit-testing: elementFromPoint only ever returns the topmost node,
  // so a train painted over another train — or over a station — left the ones
  // underneath permanently unreachable.
  _hitTest(clientX, clientY) {
    const pt = this.map.screenToSvg(clientX, clientY);
    const rect = this.map.container.getBoundingClientRect();
    // Markers are sized in SVG units (so they shrink as you zoom out) while a
    // fingertip stays ~18 CSS px, so grow the radius as you zoom out — but cap
    // it well under the typical station gap (~74 units). Uncapped, a fully
    // zoomed-out tap swept in ~62 units and every tap hit a station.
    const perPx = this.map.vb.w / Math.max(rect.width, 1);
    const r = Math.max(14, Math.min(30, 18 * perPx));
    const hits = [];
    for (const rec of this.trains.trains.values()) {
      const layer = ROUTE_LAYER[rec.data.routeId];
      if (this.mode !== 'both' && layer !== this.mode) continue;
      const d = Math.hypot(rec.cur.x - pt.x, rec.cur.y - pt.y);
      if (d <= r) hits.push({ kind: 'train', id: rec.data.id, d, data: rec.data });
    }
    for (const st of Object.values(STATIONS)) {
      const lc = layerClass(STATION_LAYERS[st.id]);
      if (lc === 'only-cr' && this.mode === 'subway') continue;
      if (lc === 'only-sub' && this.mode === 'cr') continue;
      const d = Math.hypot(st.x - pt.x, st.y - pt.y);
      if (d <= r) hits.push({ kind: 'station', id: st.id, d });
    }
    return hits.sort((a, b) => a.d - b.d);
  }

  _openHit(h) {
    if (h.kind === 'train') this.showTrain(h.id);
    else this.showStation(h.id);
  }

  // Several targets under one fingertip: list them rather than guess. Trains
  // come first (they move, so they're the harder thing to re-acquire).
  showPicker(hits) {
    this._activeStation = null;
    clearInterval(this._sheetTimer);
    this.trains.clearHighlight();
    for (const elm of Object.values(this.map.stationEls)) elm.classList.remove('is-active');
    // Distance order drives the clear-winner rule, but for the list itself put
    // trains first: a station stays put, a moving train is the harder target
    // to re-acquire if you pick wrong.
    const shown = [...hits]
      .sort((a, b) => (a.kind === b.kind ? a.d - b.d : a.kind === 'train' ? -1 : 1))
      .slice(0, 8);
    const nTrain = shown.filter((h) => h.kind === 'train').length;
    const nStation = shown.length - nTrain;
    const parts = [];
    if (nTrain) parts.push(`${nTrain} train${nTrain > 1 ? 's' : ''}`);
    if (nStation) parts.push(`${nStation} station${nStation > 1 ? 's' : ''}`);
    const rows = shown.map((h) => {
      if (h.kind === 'station') {
        return `<button class="pick-row" data-kind="station" data-id="${h.id}">
          <span class="pick-badge pick-badge--station">●</span>
          <span class="pick-main"><b>${STATIONS[h.id].name}</b><i>Station</i></span>
        </button>`;
      }
      const v = h.data;
      const color = COLORS[ROUTE_COLOR[v.routeId] || 'red'];
      const status = { STOPPED_AT: 'Stopped at', INCOMING_AT: 'Arriving at',
        IN_TRANSIT_TO: 'In transit to' }[v.status] || 'Near';
      const where = STATIONS[v.stationId]?.name || '—';
      return `<button class="pick-row" data-kind="train" data-id="${v.id}">
        <span class="pick-badge" style="background:${color}">${routeShort(v.routeId)}</span>
        <span class="pick-main"><b>${v.headsign || 'Train'}</b><i>${status} ${where}</i></span>
      </button>`;
    }).join('');
    this._openSheet(`
      <div class="sheet-head"><div><h2>${parts.join(' · ')}</h2>
      <p class="sheet-sub">Tap to choose</p></div></div>
      <div class="pick-list">${rows}</div>
    `);
  }

  _buildLegend() {
    const wrap = $('#legend');
    wrap.innerHTML = '';
    for (const m of LINE_META) {
      if (this.mode !== 'both' && m.layer !== this.mode) continue;
      const item = document.createElement('span');
      item.className = 'legend-item';
      item.innerHTML = `<i style="background:${m.color}"></i>${m.label.replace(' Line', '')}`;
      wrap.appendChild(item);
    }
  }

  // --- Polling ------------------------------------------------------------
  get interval() { return this.api.apiKey ? 5000 : 10000; }

  startPolling() {
    this._stopPolling();
    this.poll(true);
  }
  _stopPolling() {
    if (this._pollTimer) clearTimeout(this._pollTimer);
    this._pollTimer = null;
    this._abort?.abort();
  }

  async poll(immediate = false) {
    if (this._pollTimer) { clearTimeout(this._pollTimer); this._pollTimer = null; }
    this._abort?.abort();
    this._abort = new AbortController();
    this._setStatus('loading');
    try {
      const vehicles = await this.api.vehicles(ROUTES_FOR[this.mode], this._abort.signal);
      this.trains.update(vehicles);
      this.lastUpdated = Date.now();
      this._setStatus('live', vehicles.length);
      this._backoff = 0;
    } catch (err) {
      if (err.name === 'AbortError') return;
      this._setStatus('error');
      this._backoff = Math.min((this._backoff || 0) + 1, 5);
    }
    const wait = this.interval * (1 + (this._backoff || 0));
    this._pollTimer = setTimeout(() => this.poll(), wait);
  }

  _setStatus(state, count) {
    const dot = $('#status-dot'), txt = $('#status-text');
    dot.className = `status-dot status-${state}`;
    if (state === 'live') { this._trainCount = count; this._renderClock(); }
    else if (state === 'loading') txt.dataset.state = 'loading';
    else if (state === 'error') txt.textContent = 'Reconnecting…';
  }

  _startClock() { setInterval(() => this._renderClock(), 1000); }
  _renderClock() {
    const txt = $('#status-text');
    if (!this.lastUpdated) { txt.textContent = MOCK ? 'Demo mode' : 'Connecting…'; return; }
    const secs = Math.round((Date.now() - this.lastUpdated) / 1000);
    const ago = secs < 2 ? 'just now' : secs < 60 ? `${secs}s ago` : `${Math.floor(secs / 60)}m ago`;
    txt.textContent = `${this._trainCount ?? 0} trains · ${ago}`;
  }

  // --- Station sheet ------------------------------------------------------
  async showStation(id) {
    const st = STATIONS[id];
    if (!st) return;
    this.trains.clearHighlight();
    this._activeStation = id;
    this.map.stationEls[id]?.classList.add('is-active');
    for (const [sid, elm] of Object.entries(this.map.stationEls))
      elm.classList.toggle('is-active', sid === id);

    this._openSheet(`
      <div class="sheet-head">
        <div><h2>${st.name}</h2><p class="sheet-sub">Live arrivals</p></div>
      </div>
      <div id="pred-list" class="pred-list"><div class="loading-row">Loading arrivals…</div></div>
    `);
    this._loadPredictions(id);
    clearInterval(this._sheetTimer);
    this._sheetTimer = setInterval(() => this._loadPredictions(id), 15000);
  }

  async _loadPredictions(id) {
    if (this._activeStation !== id) return;
    try {
      const preds = MOCK ? mockPredictions() : await this.api.predictions(id);
      if (this._activeStation !== id) return;
      this._renderPredictions(preds);
    } catch (e) {
      const list = $('#pred-list');
      if (list) list.innerHTML = '<div class="loading-row">Couldn’t load arrivals.</div>';
    }
  }

  _renderPredictions(preds) {
    const list = $('#pred-list');
    if (!list) return;
    if (!preds.length) { list.innerHTML = '<div class="loading-row">No upcoming arrivals.</div>'; return; }
    // Group by direction+destination, keep soonest few.
    const groups = new Map();
    for (const p of preds) {
      const key = `${p.routeId}|${p.directionId}|${p.headsign}`;
      if (!groups.has(key)) groups.set(key, { p, times: [] });
      if (groups.get(key).times.length < 3) groups.get(key).times.push(p.seconds);
    }
    const rows = [...groups.values()].sort((a, b) => a.times[0] - b.times[0]).slice(0, 8);
    list.innerHTML = rows.map(({ p, times }) => `
      <div class="pred-row">
        <span class="pred-badge" style="background:${p.color};color:${p.textColor}">${routeShort(p.routeId)}</span>
        <span class="pred-dest">${p.headsign || p.directionName || '—'}</span>
        <span class="pred-times">${times.map(fmtEta).join('<span class="dot">·</span>')}</span>
      </div>`).join('');
  }

  // --- Train sheet --------------------------------------------------------
  showTrain(id) {
    const v = this.trains.get(id);
    if (!v) return;
    this._activeStation = null;
    for (const elm of Object.values(this.map.stationEls)) elm.classList.remove('is-active');
    this.trains.highlight(id);
    clearInterval(this._sheetTimer);
    const station = STATIONS[v.stationId];
    const statusText = {
      STOPPED_AT: 'Stopped at', INCOMING_AT: 'Arriving at', IN_TRANSIT_TO: 'In transit to',
    }[v.status] || 'Near';
    const color = COLORS[ROUTE_COLOR[v.routeId] || 'red'];
    this._openSheet(`
      <div class="sheet-head">
        <span class="pred-badge" style="background:${color};color:#fff">${routeShort(v.routeId)}</span>
        <div><h2>${v.headsign || 'Train'}</h2>
        <p class="sheet-sub">${statusText} ${station ? station.name : '—'}</p></div>
      </div>
      <div class="train-meta">
        <div><span>Train</span><b>${v.label}</b></div>
        ${v.occupancy ? `<div><span>Crowding</span><b>${occText(v.occupancy)}</b></div>` : ''}
      </div>
    `);
  }

  // --- Sheet plumbing -----------------------------------------------------
  _openSheet(html) {
    const sheet = $('#sheet');
    $('#sheet-body').innerHTML = html;
    sheet.classList.add('open');
  }
  closeSheet() {
    $('#sheet').classList.remove('open');
    this._activeStation = null;
    clearInterval(this._sheetTimer);
    this.trains.clearHighlight();
    for (const elm of Object.values(this.map.stationEls)) elm.classList.remove('is-active');
  }

  // --- Settings -----------------------------------------------------------
  _openSettings() {
    const cur = this.api.apiKey || '';
    this._openSheet(`
      <div class="sheet-head"><div><h2>Settings</h2>
      <p class="sheet-sub">Optional MBTA API key raises the refresh rate.</p></div></div>
      <label class="field field-row">
        <span>Show geography</span>
        <input id="basemap-toggle" type="checkbox" ${this.basemapOn ? 'checked' : ''}>
      </label>
      <p class="hint">Rivers, harbour, and green space, drawn to fit the diagram rather
      than surveyed — orientation without clutter. Shown in the Subway view.</p>
      <label class="field">
        <span>MBTA API key</span>
        <input id="api-key" type="text" placeholder="paste key (optional)" value="${cur}">
      </label>
      <p class="hint">Get a free key at <b>api-v3.mbta.com</b>. Stored only on this device.
      Without one, updates every 10s; with one, every 5s.</p>
      <p class="hint">Between updates, trains glide at each segment's typical pace, using
      median travel times derived from the <b>TransitMatters Data Dashboard</b>
      (dashboard.transitmatters.org). Live MBTA data remains the source of truth
      for where trains actually are.</p>
      <button id="save-key" class="btn-primary">Save</button>
    `);
    $('#basemap-toggle').addEventListener('change', (e) => this.setBasemap(e.target.checked));
    $('#save-key').addEventListener('click', () => {
      const key = $('#api-key').value.trim();
      if (key) localStorage.setItem('mbta_api_key', key);
      else localStorage.removeItem('mbta_api_key');
      this.api.apiKey = key;
      this.closeSheet();
      if (!MOCK) this.startPolling();
    });
  }

  _registerSW() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  // --- Mock mode (offline visual testing) ---------------------------------
  _startMock() {
    this._mockState = mockVehicles(ROUTES_FOR[this.mode]);
    const tick = () => {
      mockStep(this._mockState);
      this.trains.update(this._mockState.vehicles);
      this.lastUpdated = Date.now();
      this._setStatus('live', this._mockState.vehicles.length);
    };
    this._mockTick = tick;
    tick();
    if (!this._mockTimer) this._mockTimer = setInterval(() => this._mockTick(), 2500);
  }
  // Re-seed walkers for the newly-active layer; stale trains drop on next tick.
  _restartMock() {
    this._mockState = mockVehicles(ROUTES_FOR[this.mode]);
    this._mockTick();
  }
}

// --- Formatting helpers ---------------------------------------------------
function routeShort(routeId) {
  if (!routeId) return '';
  if (routeId.startsWith('Green')) return routeId.split('-')[1] || 'G';
  if (routeId === 'Mattapan') return 'M';
  if (routeId.startsWith('CR-')) return 'CR';
  return routeId[0];
}
function fmtEta(seconds) {
  if (seconds <= 30) return '<b>Boarding</b>';
  const m = Math.round(seconds / 60);
  return m <= 0 ? '<b>Arr</b>' : `<b>${m}</b> min`;
}
function occText(o) {
  return {
    MANY_SEATS_AVAILABLE: 'Not crowded', FEW_SEATS_AVAILABLE: 'Some room',
    STANDING_ROOM_ONLY: 'Standing room', CRUSHED_STANDING_ROOM_ONLY: 'Very full',
    FULL: 'Full',
  }[o] || o.toLowerCase().replace(/_/g, ' ');
}

// --- Mock data generator (only used with ?mock) ---------------------------
function mockVehicles(routes) {
  return { routes: new Set(routes), vehicles: [], seq: 0 };
}
function mockStep(state) {
  // Walk a handful of trains along real station sequences for visual testing,
  // restricted to the lines whose routes are active in the current layer.
  const paths = LINES
    .filter((l) => l.routes.some((r) => state.routes.has(r)))
    .flatMap((l) => l.paths.map((p) => ({ route: l.routes[0], p })));
  if (!paths.length) { state.vehicles = []; return; }
  if (!state.walkers) {
    state.walkers = [];
    for (let i = 0; i < 40; i++) {
      const pk = paths[i % paths.length];
      state.walkers.push({ id: 'm' + i, route: pk.route, path: pk.p,
        idx: Math.floor(Math.random() * pk.p.length), dir: Math.random() > 0.5 ? 1 : -1,
        phase: 0 });
    }
  }
  state.vehicles = state.walkers.map((w) => {
    w.phase += 1;
    let status = 'IN_TRANSIT_TO';
    if (w.phase % 3 === 0) {
      status = 'STOPPED_AT';
      w.idx += w.dir;
      if (w.idx >= w.path.length - 1 || w.idx <= 0) w.dir *= -1;
      w.idx = Math.max(0, Math.min(w.path.length - 1, w.idx));
    } else if (w.phase % 3 === 2) status = 'INCOMING_AT';
    const target = w.path[Math.max(0, Math.min(w.path.length - 1, w.idx + (status === 'STOPPED_AT' ? 0 : w.dir)))];
    return { id: w.id, routeId: w.route, stationId: target, status,
      directionId: w.dir > 0 ? 0 : 1, bearing: w.dir > 0 ? 135 : 315,
      label: '15' + w.id.slice(1), headsign: STATIONS[w.path[w.dir > 0 ? w.path.length - 1 : 0]]?.name || '',
      occupancy: 'FEW_SEATS_AVAILABLE' };
  });
}
function mockPredictions() {
  const dests = ['Alewife', 'Ashmont', 'Oak Grove', 'Forest Hills', 'Bowdoin'];
  return dests.slice(0, 3).map((d, i) => ({
    routeId: ['Red', 'Orange', 'Blue'][i], color: [COLORS.red, COLORS.orange, COLORS.blue][i],
    textColor: '#fff', headsign: d, directionName: 'Inbound', directionId: i % 2,
    seconds: 60 * (i + 1) + 40, status: null,
  }));
}

// Module evaluation can finish before OR after DOMContentLoaded depending on
// how fast the import graph loads (the event already fired = listener never
// runs, app silently never boots). Check readyState instead of trusting the
// race.
const boot = () => { window.app = new App(); };
if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', boot);
else boot();
