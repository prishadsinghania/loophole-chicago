/**
 * Coordinate ↔ address bridge.
 *
 * This is the only network hop on the request path, and it is also the accuracy
 * ceiling of the whole permit lookup: permit zones have no geometry, so the
 * answer is only as good as the house number and street name we resolve. When
 * the geocoder can't produce a house number, we say so rather than guessing —
 * a wrong block face is worse than an admitted unknown.
 *
 * Two providers, tried in order:
 *
 *   Mapbox      — preferred. Needs MAPBOX_TOKEN. Fast, high rate limit.
 *   Nominatim   — fallback. No key, no signup, rate-limited to 1 req/sec.
 *
 * The fallback exists because this app's primary gesture is "tell me about where
 * I am standing", and that gesture needs a *reverse* geocode. Without one the
 * whole location-first flow is dead until an operator goes and gets an API key,
 * which is a poor first run for something that otherwise needs no configuration.
 * Nominatim is not as good — it is slower, it is rate-limited, and its house
 * numbers are sometimes ranges — but "works, slowly" beats "503".
 *
 * Set NOMINATIM=off to disable it and require Mapbox.
 */

import { parseAddress } from './blockface.js';

/** Errors the caller can fix by changing the request (surfaced as 4xx). */
function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}
/** Errors the operator must fix by configuring the server (surfaced as 503). */
function notConfigured(message) {
  return Object.assign(new Error(message), { status: 503 });
}

const MAPBOX = 'https://api.mapbox.com/geocoding/v5/mapbox.places';
// Chicago bounding box — keeps the geocoder from returning a same-named street
// in another state, which would silently produce a confident wrong answer.
const CHICAGO_BBOX = '-87.9401,41.6445,-87.5241,42.0230';

const NOMINATIM = 'https://nominatim.openstreetmap.org';
const UA = process.env.NOMINATIM_UA ?? 'loophole-chicago-parking/0.2';

export function hasMapbox() {
  return Boolean(process.env.MAPBOX_TOKEN);
}

export function hasNominatim() {
  return (process.env.NOMINATIM ?? '').toLowerCase() !== 'off';
}

export function hasGeocoder() {
  return hasMapbox() || hasNominatim();
}

export function geocoderName() {
  if (hasMapbox()) return 'mapbox';
  return hasNominatim() ? 'nominatim (keyless fallback, 1 req/sec)' : 'none';
}

/**
 * Nominatim's usage policy caps us at one request per second from one source,
 * and it is a free service run on donated hardware — exceeding that gets the
 * whole deployment blocked. Requests are therefore serialized through a promise
 * chain with a hard minimum gap, so bursts queue instead of being dropped or
 * getting us banned. Mapbox has no such limit and does not go through here.
 */
const MIN_GAP_MS = Number(process.env.NOMINATIM_MIN_GAP_MS ?? 1100);
let nominatimQueue = Promise.resolve();
let lastCall = 0;

function throttled(fn) {
  const run = nominatimQueue.then(async () => {
    const wait = MIN_GAP_MS - (Date.now() - lastCall);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    return fn();
  });
  nominatimQueue = run.catch(() => {});
  return run;
}

async function nominatim(path, params) {
  const url = new URL(`${NOMINATIM}${path}`);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('addressdetails', '1');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));

  const res = await throttled(() =>
    fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' } }),
  );
  if (!res.ok) {
    throw Object.assign(new Error(`Nominatim returned ${res.status}`), { status: 502 });
  }
  return res.json();
}

/**
 * Nominatim returns a house number that is sometimes a range ("1129-1155") for
 * a whole building frontage. parseAddress already takes the leading digits,
 * which lands on the low end of the range — the correct block face, since a
 * frontage range does not straddle a hundred boundary in Chicago's grid often
 * enough to matter, and when it does the low end is the better guess anyway.
 */
function addressFromNominatim(body) {
  const a = body?.address;
  if (!a) return null;
  const road = a.road ?? a.pedestrian ?? a.footway ?? null;
  if (!road) return null;
  return a.house_number ? `${a.house_number} ${road}` : road;
}

/** lat/lng → { address, parsed, lat, lng, source } */
export async function reverseGeocode(lat, lng) {
  if (!hasMapbox()) {
    if (!hasNominatim()) {
      throw notConfigured(
        'No geocoder is available (MAPBOX_TOKEN unset and NOMINATIM=off), so ' +
          'coordinates cannot be resolved to an address. Pass ?address=... instead.',
      );
    }
    const body = await nominatim('/reverse', { lat, lon: lng, zoom: 18 });
    const address = addressFromNominatim(body);
    if (!address) throw badRequest('No address found at that coordinate.');
    const parsed = parseAddress(address);
    if (!parsed) {
      throw badRequest(
        `Resolved "${address}" but could not extract a house number, so the block ` +
          'face is unknown.',
      );
    }
    return { address, parsed, lat, lng, source: 'nominatim' };
  }
  const url = new URL(`${MAPBOX}/${lng},${lat}.json`);
  url.searchParams.set('types', 'address');
  url.searchParams.set('limit', '1');
  url.searchParams.set('access_token', process.env.MAPBOX_TOKEN);

  const res = await fetch(url);
  if (!res.ok) {
    throw Object.assign(new Error(`Geocoder returned ${res.status}`), { status: 502 });
  }
  const body = await res.json();
  const feature = body.features?.[0];
  if (!feature) throw badRequest('No address found at that coordinate.');

  // Prefer the explicit house-number + street pair; place_name is the fallback.
  const explicit =
    feature.address && feature.text ? `${feature.address} ${feature.text}` : null;
  const address = explicit ?? feature.place_name;

  const parsed = parseAddress(address) ?? parseAddress(feature.place_name);
  if (!parsed) {
    throw badRequest(
      `Resolved "${address}" but could not extract a house number, so the block ` +
        'face is unknown.',
    );
  }
  return { address, parsed, lat, lng, source: 'mapbox' };
}

/** address string → { address, parsed, lat, lng, source }. lat/lng are null without a token. */
export async function forwardGeocode(address) {
  const parsed = parseAddress(address);
  if (!parsed) {
    throw badRequest(
      `Could not parse "${address}". Expected something like "1234 N Wells St".`,
    );
  }
  if (!hasMapbox()) {
    if (!hasNominatim()) {
      // Permit matching needs no coordinate; only street cleaning does. So an
      // address-only lookup still returns a usable verdict, minus that leg.
      return { address, parsed, lat: null, lng: null, source: 'parsed-only' };
    }
    try {
      const [minX, minY, maxX, maxY] = CHICAGO_BBOX.split(',').map(Number);
      const hits = await nominatim('/search', {
        q: `${address}, Chicago, IL`,
        limit: 1,
        // Nominatim wants the viewbox as left,top,right,bottom.
        viewbox: `${minX},${maxY},${maxX},${minY}`,
        bounded: 1,
      });
      const hit = Array.isArray(hits) ? hits[0] : null;
      if (!hit) return { address, parsed, lat: null, lng: null, source: 'parsed-only' };
      return {
        address,
        parsed,
        lat: Number(hit.lat),
        lng: Number(hit.lon),
        source: 'nominatim',
      };
    } catch {
      // The permit-zone answer does not depend on the coordinate, so a geocoder
      // outage degrades the street-cleaning leg rather than failing the request.
      return { address, parsed, lat: null, lng: null, source: 'parsed-only' };
    }
  }
  const url = new URL(`${MAPBOX}/${encodeURIComponent(`${address}, Chicago, IL`)}.json`);
  url.searchParams.set('types', 'address');
  url.searchParams.set('limit', '1');
  url.searchParams.set('bbox', CHICAGO_BBOX);
  url.searchParams.set('access_token', process.env.MAPBOX_TOKEN);

  const res = await fetch(url);
  if (!res.ok) {
    throw Object.assign(new Error(`Geocoder returned ${res.status}`), { status: 502 });
  }
  const body = await res.json();
  const feature = body.features?.[0];
  if (!feature) return { address, parsed, lat: null, lng: null, source: 'parsed-only' };

  const [lng, lat] = feature.center;
  return { address, parsed, lat, lng, source: 'mapbox' };
}

/**
 * Resolve whatever the caller gave us: `{ lat, lng }`, `{ address }`, or both.
 *
 * Both is a genuinely useful combination, not a conflict — the address pins the
 * block face (which is all the permit join needs) while the coordinate enables
 * the street-cleaning point-in-polygon test. Supplying both is also how you
 * exercise the full stack with no MAPBOX_TOKEN at all, so a caller-provided
 * coordinate is always kept rather than being thrown away in favour of a
 * geocode we may not be able to perform.
 */
export async function resolveLocation({ lat, lng, address }) {
  const hasCoord =
    lat !== undefined && lat !== null && lat !== '' &&
    lng !== undefined && lng !== null && lng !== '';

  if (address) {
    const parsed = parseAddress(address);
    if (!parsed) {
      throw badRequest(
        `Could not parse "${address}". Expected something like "1234 N Wells St".`,
      );
    }
    if (hasCoord) {
      return {
        address,
        parsed,
        lat: Number(lat),
        lng: Number(lng),
        source: 'address+supplied-coordinate',
      };
    }
    return forwardGeocode(address);
  }

  if (hasCoord) return reverseGeocode(Number(lat), Number(lng));
  throw badRequest('Provide either lat and lng, or address.');
}
