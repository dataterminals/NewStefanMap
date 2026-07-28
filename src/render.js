// Builds the static SVG diagram and owns pan/zoom (via viewBox manipulation).
import { STATIONS, LINES, TRANSFERS, COLORS, STATION_LAYERS, layerClass } from './data.js';
import { BASEMAP } from './basemap.js';
import { LANDMARKS } from './landmarks.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const el = (name, attrs = {}) => {
  const n = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
};

export class MapView {
  constructor(container, mode = 'subway') {
    this.container = container;
    this.mode = mode;
    this._fitted = false;
    this._bounds = this._computeBounds(mode);
    this._build();
    this._initViewBox();
    this._bindGestures();
    // The container is often still 0-height at construction (layout not settled),
    // which would collapse the viewBox. Observe it: fit once it has a real size,
    // then just track aspect on later resizes so the user's zoom is preserved.
    const ro = new ResizeObserver(() => {
      if (this.container.getBoundingClientRect().height < 1) return;
      if (!this._fitted) this._fitCentered(); else this._applyViewBox();
    });
    ro.observe(this.container);
    window.addEventListener('resize', () => this._applyViewBox());
  }

  // Ids of stations visible in a given layer mode.
  _visibleStationIds(mode) {
    if (mode === 'both') return Object.keys(STATIONS);
    return Object.keys(STATIONS).filter((id) => {
      const l = STATION_LAYERS[id];
      return l && l.has(mode);
    });
  }

  // Bounds fit only the stations shown in the active layer mode, so toggling
  // reframes to just that network (subway is tight; both zooms out for CR).
  _computeBounds(mode = this.mode) {
    const ids = this._visibleStationIds(mode);
    const xs = ids.map((id) => STATIONS[id].x);
    const ys = ids.map((id) => STATIONS[id].y);
    const padX = 135, padY = 80; // room for terminus labels at the edges
    return {
      minX: Math.min(...xs) - padX, minY: Math.min(...ys) - padY,
      maxX: Math.max(...xs) + padX, maxY: Math.max(...ys) + padY,
    };
  }

  _build() {
    const b = this._bounds;
    const svg = el('svg', {
      class: `map mode-${this.mode}`,
      xmlns: SVG_NS,
      preserveAspectRatio: 'xMidYMid meet',
    });
    svg.setAttribute('viewBox', `${b.minX} ${b.minY} ${b.maxX - b.minX} ${b.maxY - b.minY}`);

    // Layer order: basemap, landmark footprints, line strokes, landmark
    // labels, station markers, station labels, trains. Landmark shapes sit
    // under the lines (they're context, not content) but their labels sit
    // above, or the line strokes would cut through the text.
    const gBase = this._buildBasemap();
    const gLandmarks = el('g', { class: 'landmarks', 'aria-hidden': 'true' });
    const gLandmarkLabels = el('g', { class: 'landmarks landmark-labels', 'aria-hidden': 'true' });
    this._buildLandmarks(gLandmarks, gLandmarkLabels);
    const gLines = el('g', { class: 'lines' });
    const gStations = el('g', { class: 'stations' });
    const gLabels = el('g', { class: 'labels' });
    const gTrains = el('g', { class: 'trains' });

    // Line strokes — each path drawn as a rounded polyline. Missing station ids
    // (should never happen, but keeps a bad generated path from crashing the
    // whole map) are skipped with a warning.
    for (const line of LINES) {
      const layerCls = line.layer === 'cr' ? 'only-cr' : 'only-sub';
      for (const path of line.paths) {
        const pts = path.filter((id) => {
          if (STATIONS[id]) return true;
          console.warn(`[T Map] line ${line.id}: unknown station ${id}`);
          return false;
        });
        if (pts.length < 2) continue;
        const d = pts.map((id, i) => {
          const st = STATIONS[id];
          return `${i === 0 ? 'M' : 'L'}${st.x} ${st.y}`;
        }).join(' ');
        gLines.appendChild(el('path', {
          d,
          class: `line-stroke line-${line.color} ${layerCls}${line.dashed ? ' line-dashed' : ''}`,
          fill: 'none',
          stroke: COLORS[line.color],
        }));
      }
    }

    // Stations + labels.
    const majors = this._majorStations();
    this._labelSide = this._computeLabelSides();
    this.stationEls = {};
    for (const st of Object.values(STATIONS)) {
      const isTransfer = (TRANSFERS[st.id] || 0) >= 2;
      const lc = layerClass(STATION_LAYERS[st.id]);
      const crOnly = lc === 'only-cr';
      const g = el('g', { class: `station${lc ? ' ' + lc : ''}${crOnly ? ' station-cr' : ''}`,
        'data-id': st.id, tabindex: '0', role: 'button', 'aria-label': st.name });
      // Generous invisible hit target for touch.
      g.appendChild(el('circle', { cx: st.x, cy: st.y, r: 16, class: 'station-hit' }));
      g.appendChild(el('circle', {
        cx: st.x, cy: st.y, r: isTransfer ? 7 : 4.5,
        class: `station-dot${isTransfer ? ' station-transfer' : ''}`,
      }));
      gStations.appendChild(g);
      this.stationEls[st.id] = g;

      const label = this._makeLabel(st, majors.has(st.id));
      if (lc) label.classList.add(lc);
      gLabels.appendChild(label);
    }

    svg.appendChild(gBase);
    svg.appendChild(gLandmarks);
    svg.appendChild(gLines);
    svg.appendChild(gLandmarkLabels);
    svg.appendChild(gStations);
    svg.appendChild(gLabels);
    svg.appendChild(gTrains);
    this.svg = svg;
    this.gTrains = gTrains;
    this.gBase = gBase;
    this.gLandmarkLabels = gLandmarkLabels;
    this.gStationLabels = gLabels;
    this.container.appendChild(svg);
    // Synchronous, not rAF: getBBox forces the layout it needs, and rAF never
    // fires while the tab is in the background — which would leave a
    // backgrounded load showing overlapping labels until the first zoom.
    this._cullLandmarkLabels();
  }

  // Drop any landmark label that would collide with a station label or with a
  // higher-ranked landmark. Tiering by zoom thins the set, but only measuring
  // the laid-out text can promise they never actually overlap — and station
  // labels always win, because they're the map's content rather than context.
  _cullLandmarkLabels() {
    if (!this.gLandmarkLabels) return;
    const pad = 1.5;
    const boxes = [];
    const overlaps = (b) => boxes.some((o) =>
      b.x - pad < o.x + o.width && b.x + b.width + pad > o.x &&
      b.y - pad < o.y + o.height && b.y + b.height + pad > o.y);
    const visible = (t) => getComputedStyle(t).display !== 'none';

    for (const t of this.gStationLabels.querySelectorAll('text')) {
      if (visible(t)) boxes.push(t.getBBox());
    }
    // Majors first so they win ties against lower-ranked neighbours.
    const labels = [...this.gLandmarkLabels.querySelectorAll('text')]
      .sort((a, b) => b.classList.contains('lm-label--major')
        - a.classList.contains('lm-label--major'));
    for (const t of labels) {
      t.classList.remove('lm-collide');
      if (!visible(t)) continue;
      const box = t.getBBox();
      if (overlaps(box)) t.classList.add('lm-collide');
      else boxes.push(box);
    }
  }

  // Geographic underlay: water, parks, and Logan's runways, pre-warped onto
  // this coordinate space by scripts/gen-basemap.py. Purely for orientation —
  // it never intercepts pointer events (see .basemap in styles.css), so taps
  // still fall through to stations and trains.
  _buildBasemap() {
    const g = el('g', { class: 'basemap', 'aria-hidden': 'true' });
    // Sea + islands as one even-odd path, so islands punch holes in the ocean.
    if (BASEMAP.sea?.length) {
      g.appendChild(el('path', { class: 'bm-water', 'fill-rule': 'evenodd',
        d: BASEMAP.sea.join(' ') }));
    }
    for (const [cls, list] of [['bm-water', BASEMAP.water], ['bm-park', BASEMAP.park]]) {
      for (const d of list || []) g.appendChild(el('path', { class: cls, d }));
    }
    for (const d of BASEMAP.runway || []) g.appendChild(el('path', { class: 'bm-runway', d }));
    return g;
  }

  // Large landmarks, warped from OSM footprints. Drawn as a shape plus a
  // label; the label sits just below the footprint. Only the top-ranked
  // handful are labelled at every zoom — the rest reveal when zoomed in, the
  // same way minor station labels do, so downtown doesn't turn into soup.
  _buildLandmarks(gShapes, gLabels) {
    for (const lm of LANDMARKS) {
      gShapes.appendChild(el('path', { class: `lm-shape lm-${lm.kind}`, d: lm.d }));
      const t = el('text', {
        x: lm.x, y: lm.y,
        class: `lm-label${lm.major ? ' lm-label--major' : ' lm-label--minor'}`,
        'text-anchor': 'middle', 'dominant-baseline': 'middle',
      });
      t.textContent = lm.name;
      gLabels.appendChild(t);
    }
  }

  setBasemapVisible(on) {
    this.svg.classList.toggle('no-basemap', !on);
  }

  // Alternate label sides along each branch so adjacent labels don't stack.
  _computeLabelSides() {
    const side = {};
    for (const line of LINES) {
      for (const path of line.paths) {
        let k = 0;
        for (const id of path) {
          if ((TRANSFERS[id] || 0) >= 2) continue; // majors get their own logic
          if (side[id] === undefined) side[id] = (k % 2 === 0) ? 1 : -1;
          k++;
        }
      }
    }
    return side;
  }

  _majorStations() {
    const majors = new Set();
    for (const line of LINES) {
      for (const path of line.paths) {
        majors.add(path[0]);
        majors.add(path[path.length - 1]);
      }
    }
    for (const [id, n] of Object.entries(TRANSFERS)) if (n >= 2) majors.add(id);
    return majors;
  }

  // Place a label offset to the "outer" side of the line at that station.
  _makeLabel(st, isMajor) {
    const off = this._labelOffset(st, isMajor);
    const t = el('text', {
      x: st.x + off.dx, y: st.y + off.dy,
      class: `label ${isMajor ? 'label--major' : 'label--minor'}`,
      'text-anchor': off.anchor,
      'dominant-baseline': off.baseline,
    });
    t.textContent = st.name;
    return t;
  }

  _labelOffset(st, isMajor) {
    // Gather neighbours across every path this station appears in.
    const neighbours = [];
    for (const line of LINES) {
      for (const path of line.paths) {
        const i = path.indexOf(st.id);
        if (i === -1) continue;
        if (i > 0) neighbours.push(STATIONS[path[i - 1]]);
        if (i < path.length - 1) neighbours.push(STATIONS[path[i + 1]]);
      }
    }
    const centroid = { x: 480, y: 900 };
    let dir;
    if (neighbours.length === 0) {
      dir = { x: 1, y: 0 };
    } else if (neighbours.length === 1) {
      // Terminus: push beyond the end, away from the single neighbour.
      dir = norm({ x: st.x - neighbours[0].x, y: st.y - neighbours[0].y });
    } else {
      const a = neighbours[0], b = neighbours[neighbours.length - 1];
      let perp = norm({ x: -(b.y - a.y), y: b.x - a.x });
      if (isMajor) {
        // Majors: perpendicular, pointing away from the map centre.
        const away = { x: st.x - centroid.x, y: st.y - centroid.y };
        if (perp.x * away.x + perp.y * away.y < 0) perp = { x: -perp.x, y: -perp.y };
      } else {
        // Minors: alternate sides down the branch to avoid stacking.
        perp = { x: perp.x * (this._labelSide[st.id] || 1), y: perp.y * (this._labelSide[st.id] || 1) };
      }
      dir = perp;
    }
    const L = isMajor ? 13 : 12;
    const dx = dir.x * L, dy = dir.y * L;
    let anchor = 'middle';
    if (dir.x > 0.35) anchor = 'start';
    else if (dir.x < -0.35) anchor = 'end';
    let baseline = 'middle';
    if (dir.y > 0.35) baseline = 'hanging';
    else if (dir.y < -0.35) baseline = 'auto';
    return { dx, dy, anchor, baseline };
  }

  // --- viewBox pan/zoom ---------------------------------------------------
  _initViewBox() {
    const b = this._bounds;
    this.content = { x: b.minX, y: b.minY, w: b.maxX - b.minX, h: b.maxY - b.minY };
    this.vb = { ...this.content };
    this.minW = this.content.w / 7;   // max zoom-in
    this.maxW = this.content.w * 1.4;  // max zoom-out
    this._fitCentered();
  }

  // Fit the whole network to the viewport, centring any slack (looks more
  // deliberate than the content clinging to the top edge).
  _fitCentered() {
    const rect = this.container.getBoundingClientRect();
    if (rect.height >= 1) this._fitted = true;
    const aspect = rect.height / Math.max(rect.width, 1);
    this.vb.w = this.content.w;
    this.vb.h = this.vb.w * aspect;
    this.vb.x = this.content.x - (this.vb.w - this.content.w) / 2;
    this.vb.y = this.content.y - (this.vb.h - this.content.h) / 2;
    this._applyViewBox();
  }

  _applyViewBox() {
    const rect = this.container.getBoundingClientRect();
    const aspect = rect.height / Math.max(rect.width, 1);
    // Keep the viewBox aspect matched to the viewport so meet == fill width.
    const h = this.vb.w * aspect;
    this.vb.h = h;
    this.svg.setAttribute('viewBox', `${this.vb.x} ${this.vb.y} ${this.vb.w} ${this.vb.h}`);
    const scale = this.content.w / this.vb.w;
    const zoomed = scale > 1.55;
    const changed = zoomed !== this._wasZoomed;
    this._wasZoomed = zoomed;
    this.svg.classList.toggle('is-zoomed', zoomed);
    // Crossing the zoom threshold reveals a different set of labels, so the
    // collision pass has to run again — but only then, not every frame.
    if (changed) this._cullLandmarkLabels();
  }

  _fit() { this._fitCentered(); }

  // Switch layer mode: swap the CSS mode class (drives show/hide) and reframe
  // the viewport to the newly-visible network.
  setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.svg.classList.remove('mode-subway', 'mode-cr', 'mode-both');
    this.svg.classList.add(`mode-${mode}`);
    this._bounds = this._computeBounds(mode);
    this._initViewBox();
  }

  screenToSvg(clientX, clientY) {
    const rect = this.container.getBoundingClientRect();
    return {
      x: this.vb.x + ((clientX - rect.left) / rect.width) * this.vb.w,
      y: this.vb.y + ((clientY - rect.top) / rect.height) * this.vb.h,
    };
  }

  zoomAt(clientX, clientY, factor) {
    const focus = this.screenToSvg(clientX, clientY);
    let newW = this.vb.w / factor;
    newW = Math.max(this.minW, Math.min(this.maxW, newW));
    const ratio = newW / this.vb.w;
    // Keep the focal point stationary on screen.
    this.vb.x = focus.x - (focus.x - this.vb.x) * ratio;
    this.vb.y = focus.y - (focus.y - this.vb.y) * ratio;
    this.vb.w = newW;
    this._applyViewBox();
  }

  panBy(dxClient, dyClient) {
    const rect = this.container.getBoundingClientRect();
    this.vb.x -= (dxClient / rect.width) * this.vb.w;
    this.vb.y -= (dyClient / rect.height) * this.vb.h;
    this._applyViewBox();
  }

  centerOn(x, y) {
    this.vb.x = x - this.vb.w / 2;
    this.vb.y = y - this.vb.h / 2;
    this._applyViewBox();
  }

  _bindGestures() {
    const pointers = new Map();
    let lastMid = null, lastDist = 0, moved = false;

    const onDown = (e) => {
      this.svg.setPointerCapture?.(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      moved = false;
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        lastDist = Math.hypot(a.x - b.x, a.y - b.y);
        lastMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      }
    };
    const onMove = (e) => {
      const p = pointers.get(e.pointerId);
      if (!p) return;
      const prev = { ...p };
      p.x = e.clientX; p.y = e.clientY;
      if (pointers.size === 1) {
        const dx = p.x - prev.x, dy = p.y - prev.y;
        if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
        this.panBy(dx, dy);
      } else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        if (lastDist > 0) this.zoomAt(mid.x, mid.y, dist / lastDist);
        if (lastMid) this.panBy(mid.x - lastMid.x, mid.y - lastMid.y);
        lastDist = dist; lastMid = mid; moved = true;
      }
    };
    const onUp = (e) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) { lastMid = null; lastDist = 0; }
    };

    this.svg.addEventListener('pointerdown', onDown);
    this.svg.addEventListener('pointermove', onMove);
    this.svg.addEventListener('pointerup', onUp);
    this.svg.addEventListener('pointercancel', onUp);
    this.svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.15 : 1 / 1.15);
    }, { passive: false });

    // Expose whether the last interaction was a drag (so taps can be ignored).
    this.wasDragged = () => moved;
    this.resetFit = () => this._fit();
  }
}

function norm(v) {
  const m = Math.hypot(v.x, v.y) || 1;
  return { x: v.x / m, y: v.y / m };
}
