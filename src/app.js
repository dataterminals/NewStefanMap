// App orchestration: live polling, train animation, and touch interactions.
import { STATIONS, COLORS, ROUTE_COLOR, ROUTE_LAYER, TRACKED_ROUTES, ROUTES_FOR, LINE_META, LINES } from './data.js';
import { MapView } from './render.js';
import { MbtaApi } from './api.js';
import { TRAVEL_TIMES } from './traveltimes.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const $ = (sel) => document.querySelector(sel);
const lerp = (a, b, t) => a + (b - a) * t;

const MOCK = new URLSearchParams(location.search).has('mock');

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
const CAP_TRANSIT = 0.90;    // glide parks here until the feed says INCOMING/STOPPED
const CAP_INCOMING = 0.97;
const FLOOR_INCOMING = 0.80; // INCOMING_AT means "nearly there" — catch up if behind

class TrainLayer {
  constructor(gTrains, onTap, { timeScale = 1 } = {}) {
    this.g = gTrains;
    this.onTap = onTap;
    this.timeScale = timeScale; // mock mode compresses time so glides are visible
    this.trains = new Map(); // id -> rec (see _create)
    this._animating = false;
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
        this._setStatic(rec, station.x, station.y);
        rec.lastStationId = v.stationId;
      } else {
        this._advance(rec, v, station);
      }
    }
    // Remove trains that dropped out of the feed.
    for (const [id, rec] of this.trains) {
      if (!seen.has(id)) { rec.el.remove(); this.trains.delete(id); }
    }
    this._tick();
  }

  // In-transit handling: glide when we know the segment (a previous station and
  // a baked travel time), else the static 45% / 82% checkpoint placement.
  _advance(rec, v, station) {
    const prev = rec.lastStationId;
    const secs = prev && prev !== v.stationId && STATIONS[prev]
      ? TRAVEL_TIMES[`${prev}>${v.stationId}`] : null;
    if (!secs) {
      const from = prev && STATIONS[prev] && prev !== v.stationId ? STATIONS[prev] : station;
      const frac = v.status === 'INCOMING_AT' ? 0.82 : 0.45;
      this._setStatic(rec, lerp(from.x, station.x, frac), lerp(from.y, station.y, frac));
      return;
    }
    if (!rec.seg || rec.seg.fromId !== prev || rec.seg.toId !== v.stationId) {
      // New segment. Anchor its clock to the vehicle's updated_at: on the poll
      // where the status flipped, that is ≈ the actual departure time. Bounded
      // to 20s in the past so a stale timestamp can't fast-forward the train.
      const now = Date.now();
      const upd = Date.parse(v.updatedAt || '') || now;
      const A = STATIONS[prev];
      this._rebase(rec, A.x, A.y);
      rec.anchor = null;
      rec.seg = {
        fromId: prev, toId: v.stationId,
        t0: Math.min(now, Math.max(upd, now - 20000)),
        dur: secs * 1000 * this.timeScale,
        p: 0, // shown progress; chases the model, never runs backwards
      };
      // Point along the segment. Screen-space, not the API's compass bearing:
      // the schematic is distorted, so a real-world heading wouldn't line up
      // with the on-screen motion. Compass angle (0 = up, cw); SVG y grows down.
      rec.bearing = Math.atan2(station.x - A.x, -(station.y - A.y)) * 180 / Math.PI;
    }
    rec.segStatus = v.status;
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
    const halo = document.createElementNS(SVG_NS, 'path');
    halo.setAttribute('class', 'train-halo');
    halo.setAttribute('d', 'M0,-13 L10.5,8.5 L-10.5,8.5 Z');
    const body = document.createElementNS(SVG_NS, 'path');
    body.setAttribute('class', 'train-body');
    body.setAttribute('d', 'M0,-10 L8,7 L-8,7 Z');
    body.setAttribute('fill', color);
    // Tag with its layer so the CSS mode class hides it when that layer is off.
    g.classList.add(ROUTE_LAYER[v.routeId] === 'cr' ? 'only-cr' : 'only-sub');
    g.appendChild(halo); g.appendChild(body);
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
          // Model progress from the wall clock, clamped by what the feed has
          // confirmed; shown progress chases it so floor-jumps stay smooth.
          let raw = (epoch - seg.t0) / seg.dur;
          const inc = rec.segStatus === 'INCOMING_AT';
          raw = Math.max(0, Math.min(raw, inc ? CAP_INCOMING : CAP_TRANSIT));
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
    this.map = new MapView($('#map'), this.mode);
    // Mock mode compresses glide time ~12× so segment glides are visible in a
    // short demo session; live mode runs them at real pace.
    this.trains = new TrainLayer(this.map.gTrains, (id) => this.showTrain(id),
      { timeScale: MOCK ? 1 / 12 : 1 });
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
    this._buildLegend();
    this._syncLayerToggle();
    this.closeSheet();
    if (MOCK) this._restartMock();
    else this.startPolling();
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
      const elem = document.elementFromPoint(e.clientX, e.clientY);
      const train = elem?.closest?.('.train');
      if (train) { this.showTrain(train.dataset.id); return; }
      const st = elem?.closest?.('.station');
      if (st) { this.showStation(st.dataset.id); return; }
      this.closeSheet();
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

window.addEventListener('DOMContentLoaded', () => { window.app = new App(); });
