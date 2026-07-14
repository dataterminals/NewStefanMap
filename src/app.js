// App orchestration: live polling, train animation, and touch interactions.
import { STATIONS, COLORS, ROUTE_COLOR, ROUTE_LAYER, TRACKED_ROUTES, ROUTES_FOR, LINE_META, LINES } from './data.js';
import { MapView } from './render.js';
import { MbtaApi } from './api.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const $ = (sel) => document.querySelector(sel);
const lerp = (a, b, t) => a + (b - a) * t;
const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

const MOCK = new URLSearchParams(location.search).has('mock');

// --- Train layer ----------------------------------------------------------
class TrainLayer {
  constructor(gTrains, onTap) {
    this.g = gTrains;
    this.onTap = onTap;
    this.trains = new Map(); // id -> {el, cur, from, to, t0, dur, lastStationId, data}
    this._animating = false;
  }

  _place(v) {
    const station = STATIONS[v.stationId];
    if (!station) return null;
    const rec = this.trains.get(v.id);
    let pos;
    if (v.status === 'STOPPED_AT') {
      pos = { x: station.x, y: station.y };
    } else {
      // Between the previous station we saw this train at and its target.
      const prevId = rec?.lastStationId;
      const prev = prevId && STATIONS[prevId] && prevId !== v.stationId
        ? STATIONS[prevId] : station;
      const frac = v.status === 'INCOMING_AT' ? 0.82 : 0.45;
      pos = { x: lerp(prev.x, station.x, frac), y: lerp(prev.y, station.y, frac) };
    }
    return pos;
  }

  update(vehicles) {
    const seen = new Set();
    for (const v of vehicles) {
      seen.add(v.id);
      const pos = this._place(v);
      if (!pos) continue;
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
        rec = this._create(v, pos);
        this.trains.set(v.id, rec);
      }
      rec.data = v;
      if (v.status === 'STOPPED_AT') rec.lastStationId = v.stationId;
      this._retarget(rec, pos);
    }
    // Remove trains that dropped out of the feed.
    for (const [id, rec] of this.trains) {
      if (!seen.has(id)) { rec.el.remove(); this.trains.delete(id); }
    }
    this._tick();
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
    return { el: g, cur: { ...pos }, from: { ...pos }, to: { ...pos },
      t0: 0, dur: 0, bearing: v.bearing, lastStationId: v.stationId };
  }

  _retarget(rec, pos) {
    if (pos.x === rec.to.x && pos.y === rec.to.y) return;
    rec.from = { ...rec.cur };
    rec.to = { ...pos };
    rec.t0 = performance.now();
    rec.dur = 1100;
    // Point the triangle the way the dot is visibly travelling: the on-screen
    // vector from where it is now to where it's heading. We use this actual
    // motion rather than the API's real-world bearing because the schematic is
    // distorted, so a compass heading wouldn't line up with the movement.
    // Compass angle (0 = up, clockwise); SVG y grows downward. Keep the last
    // heading if it didn't actually move.
    const dx = rec.to.x - rec.from.x, dy = rec.to.y - rec.from.y;
    if (dx || dy) rec.bearing = Math.atan2(dx, -dy) * 180 / Math.PI;
  }

  _render(rec) {
    const b = typeof rec.bearing === 'number' ? ` rotate(${rec.bearing})` : '';
    rec.el.setAttribute('transform', `translate(${rec.cur.x.toFixed(1)} ${rec.cur.y.toFixed(1)})${b}`);
  }

  _tick() {
    if (this._animating) return;
    this._animating = true;
    const step = () => {
      const now = performance.now();
      let active = false;
      for (const rec of this.trains.values()) {
        if (rec.dur > 0) {
          const t = Math.min(1, (now - rec.t0) / rec.dur);
          const e = easeInOut(t);
          rec.cur.x = lerp(rec.from.x, rec.to.x, e);
          rec.cur.y = lerp(rec.from.y, rec.to.y, e);
          if (t >= 1) rec.dur = 0; else active = true;
        }
        this._render(rec);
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
    this.trains = new TrainLayer(this.map.gTrains, (id) => this.showTrain(id));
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
