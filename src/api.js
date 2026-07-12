// Thin client for the MBTA v3 API (https://api-v3.mbta.com).
//
// Runs entirely in the browser. The API is CORS-enabled and works keyless at a
// low rate (~20 req/min per IP); an optional personal key raises that ceiling.
// We poll rather than stream: a single /vehicles request with the stop + trip
// included gives us everything needed to place every train in one round-trip.

const BASE = 'https://api-v3.mbta.com';

export class MbtaApi {
  constructor(apiKey = '') { this.apiKey = apiKey; }

  _url(path, params = {}) {
    const u = new URL(BASE + path);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (this.apiKey) u.searchParams.set('api_key', this.apiKey);
    return u.toString();
  }

  async _get(path, params, signal) {
    const res = await fetch(this._url(path, params), {
      signal,
      headers: { Accept: 'application/vnd.api+json' },
    });
    if (!res.ok) throw new Error(`MBTA ${res.status} on ${path}`);
    return res.json();
  }

  // One request → every active rapid-transit train, resolved to a parent
  // station id we can place on the diagram.
  async vehicles(routeIds, signal) {
    const body = await this._get('/vehicles', {
      'filter[route]': routeIds.join(','),
      include: 'stop,trip',
      'fields[vehicle]': 'current_status,direction_id,bearing,updated_at,label,occupancy_status',
      'fields[stop]': 'name',
      'fields[trip]': 'headsign',
    }, signal);

    const childToParent = {};
    const headsigns = {};
    for (const inc of body.included || []) {
      if (inc.type === 'stop') {
        childToParent[inc.id] = inc.relationships?.parent_station?.data?.id || inc.id;
      } else if (inc.type === 'trip') {
        headsigns[inc.id] = inc.attributes?.headsign || '';
      }
    }

    return (body.data || []).map((v) => {
      const childStop = v.relationships?.stop?.data?.id || null;
      const tripId = v.relationships?.trip?.data?.id || null;
      return {
        id: v.id,
        routeId: v.relationships?.route?.data?.id || null,
        stationId: childStop ? (childToParent[childStop] || childStop) : null,
        status: v.attributes?.current_status || null, // STOPPED_AT | INCOMING_AT | IN_TRANSIT_TO
        directionId: v.attributes?.direction_id,
        bearing: v.attributes?.bearing,
        label: v.attributes?.label || v.id,
        occupancy: v.attributes?.occupancy_status || null,
        headsign: tripId ? (headsigns[tripId] || '') : '',
        updatedAt: v.attributes?.updated_at || null,
      };
    }).filter((v) => v.stationId && v.routeId);
  }

  // Upcoming arrivals at one parent station, grouped for display.
  async predictions(stationId, signal) {
    const body = await this._get('/predictions', {
      'filter[stop]': stationId,
      sort: 'arrival_time',
      include: 'route,trip',
      'fields[prediction]': 'arrival_time,departure_time,direction_id,status',
      'fields[route]': 'color,text_color,long_name,direction_destinations,direction_names',
      'fields[trip]': 'headsign',
    }, signal);

    const routes = {};
    const trips = {};
    for (const inc of body.included || []) {
      if (inc.type === 'route') routes[inc.id] = inc.attributes;
      else if (inc.type === 'trip') trips[inc.id] = inc.attributes;
    }

    const now = Date.now();
    const out = [];
    for (const p of body.data || []) {
      const t = p.attributes.arrival_time || p.attributes.departure_time;
      if (!t) continue;
      const when = new Date(t).getTime();
      const seconds = Math.round((when - now) / 1000);
      if (seconds < -30) continue; // already gone
      const routeId = p.relationships?.route?.data?.id;
      const tripId = p.relationships?.trip?.data?.id;
      const route = routes[routeId] || {};
      const dir = p.attributes.direction_id;
      out.push({
        routeId,
        color: route.color ? `#${route.color}` : '#666',
        textColor: route.text_color ? `#${route.text_color}` : '#fff',
        headsign: (tripId && trips[tripId]?.headsign) ||
          (route.direction_destinations && route.direction_destinations[dir]) || '',
        directionName: (route.direction_names && route.direction_names[dir]) || '',
        directionId: dir,
        seconds,
        status: p.attributes.status || null,
      });
    }
    return out;
  }

  // Dev aid: which of our schematic station ids does the live API not know?
  async auditStations(routeIds, knownIds, signal) {
    const body = await this._get('/stops', {
      'filter[route]': routeIds.join(','),
      'filter[location_type]': '1',
      'fields[stop]': 'name',
    }, signal);
    const live = new Set((body.data || []).map((s) => s.id));
    const missing = [...knownIds].filter((id) => !live.has(id));
    const extra = [...live].filter((id) => !knownIds.has(id));
    return { missing, extra, liveCount: live.size };
  }
}
