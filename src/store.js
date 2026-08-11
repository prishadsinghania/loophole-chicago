/**
 * In-memory store + indexes over the synced datasets.
 *
 * Three different join strategies, because the three datasets have three
 * different shapes:
 *
 *   Permit zones  — no geometry. Address-range table with an odd/even parity
 *                   flag. Join is: house number + parity + street identity.
 *                   Pure map lookup, no spatial math.
 *
 *   Sweep zones   — polygons with the schedule embedded. Join is
 *                   point-in-polygon over 838 MultiPolygons, bbox-prefiltered.
 *                   Linear scan is fine at this size (sub-millisecond).
 *
 *   Closures      — address ranges again, so the same map lookup as permit
 *                   zones, plus a date-window test. Two deliberate differences:
 *                   parity is ignored (closing a block closes both sides), and
 *                   street type is ignored as a filter for the same reason it is
 *                   a soft filter on permits — the suffix column is dirtier here
 *                   than the street name, and a missed closure is the dangerous
 *                   direction.
 *
 * Street type is deliberately NOT part of the permit index key. 63 permit rows
 * carry a null street_type for streets a geocoder happily types — the portal
 * has "KILDARE" with no type where Mapbox returns "N Kildare Ave". Keying on
 * type would silently drop those blocks, and a false "no permit zone here" is
 * the worst answer this app can give. Type is applied afterwards as a soft
 * filter: it must match, or be unknown on at least one side.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA_DIR } from './sync.js';
import { parityOf } from './blockface.js';

const state = {
  loaded: false,
  syncedAt: null,
  /** Map<"DIR|NAME", PermitRow[]> */
  permitIndex: new Map(),
  permitCount: 0,
  /** Array<{ wardSection, dates, geometry, bbox }> */
  sweepZones: [],
  /** Map<"DIR|NAME", ClosureRow[]> */
  closureIndex: new Map(),
  closureCount: 0,
  /** Flat list, for the map layer's radius query. */
  closureList: [],
};

function bboxOf(multiPolygon) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const polygon of multiPolygon.coordinates) {
    for (const ring of polygon) {
      for (const [x, y] of ring) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  return [minX, minY, maxX, maxY];
}

export async function load({ quiet = true } = {}) {
  const [permitFile, sweepFile] = await Promise.all([
    readFile(join(DATA_DIR, 'permit_zones.json'), 'utf8'),
    readFile(join(DATA_DIR, 'sweep_zones.json'), 'utf8'),
  ]).catch((err) => {
    if (err.code === 'ENOENT') {
      throw new Error('No synced data found. Run `npm run sync` first.');
    }
    throw err;
  });

  // Closures were added after the first release, so a data/ directory synced by
  // an older build is missing the file. Degrade to "no closure data" rather than
  // refusing to boot; /health reports the gap and status.js says so per request.
  const closureFile = await readFile(join(DATA_DIR, 'closures.json'), 'utf8').catch(
    (err) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    },
  );

  const permit = JSON.parse(permitFile);
  const sweep = JSON.parse(sweepFile);
  const closures = closureFile ? JSON.parse(closureFile) : null;

  state.permitIndex = new Map();
  for (const row of permit.rows) {
    if (row.status !== 'ACTIVE') continue; // 503 RESCINDED rows must never match
    const key = `${row.direction ?? '?'}|${row.name}`;
    let bucket = state.permitIndex.get(key);
    if (!bucket) state.permitIndex.set(key, (bucket = []));
    bucket.push(row);
  }
  state.permitCount = permit.rows.filter((r) => r.status === 'ACTIVE').length;

  state.sweepZones = sweep.rows.map((r) => ({
    wardSection: r.wardSection,
    ward: r.ward,
    section: r.section,
    district: r.district,
    dates: r.dates,
    geometry: r.geometry,
    bbox: bboxOf(r.geometry),
  }));

  state.closureIndex = new Map();
  state.closureList = closures?.rows ?? [];
  for (const row of state.closureList) {
    const key = `${row.direction ?? '?'}|${row.name}`;
    let bucket = state.closureIndex.get(key);
    if (!bucket) state.closureIndex.set(key, (bucket = []));
    bucket.push(row);
  }
  state.closureCount = state.closureList.length;
  state.closuresLoaded = closures !== null;
  state.closuresSince = closures?.since ?? null;

  state.syncedAt = permit.syncedAt;
  state.loaded = true;
  if (!quiet) {
    console.log(
      `store: ${state.permitCount} active permit ranges across ` +
        `${state.permitIndex.size} street keys, ${state.sweepZones.length} sweep zones, ` +
        `${state.closuresLoaded ? `${state.closureCount} live closures` : 'NO closure data (re-run npm run sync)'} ` +
        `(synced ${state.syncedAt})`,
    );
  }
  return stats();
}

export function stats() {
  return {
    loaded: state.loaded,
    syncedAt: state.syncedAt,
    activePermitRanges: state.permitCount,
    permitStreetKeys: state.permitIndex.size,
    sweepZones: state.sweepZones.length,
    closures: state.closuresLoaded ? state.closureCount : null,
    closureStreetKeys: state.closureIndex.size,
    closuresSince: state.closuresSince,
  };
}

export function hasClosureData() {
  return Boolean(state.closuresLoaded);
}

function typeCompatible(a, b) {
  // Unknown on either side is treated as compatible — see the note at the top.
  return !a || !b || a === b;
}

/**
 * All ACTIVE permit ranges covering this exact address.
 * Returns [] when the street is unknown OR the number falls outside every range.
 */
export function findPermitRanges({ direction, name, streetType, number }) {
  const parity = parityOf(number);
  const keys = direction ? [`${direction}|${name}`, `?|${name}`] : [`?|${name}`];
  const out = [];
  for (const key of keys) {
    const bucket = state.permitIndex.get(key);
    if (!bucket) continue;
    for (const row of bucket) {
      if (row.parity !== parity) continue;
      if (number < row.low || number > row.high) continue;
      if (!typeCompatible(row.streetType, streetType)) continue;
      out.push(row);
    }
  }
  return out;
}

/**
 * Every ACTIVE permit range on a street, regardless of number — used to
 * enumerate neighbouring block faces for the "what's nearby" query.
 */
export function permitRangesOnStreet({ direction, name }) {
  const keys = direction ? [`${direction}|${name}`, `?|${name}`] : [`?|${name}`];
  const out = [];
  for (const key of keys) {
    const bucket = state.permitIndex.get(key);
    if (bucket) out.push(...bucket);
  }
  return out;
}

export function streetExists({ direction, name }) {
  return (
    state.permitIndex.has(`${direction ?? '?'}|${name}`) ||
    state.permitIndex.has(`?|${name}`)
  );
}

// ------------------------------------------------------------------- closures

/**
 * Closure permit stamps (`2026-08-30T23:59:59.000`) carry no zone marker, and
 * that is what they mean: a permit runs on Chicago wall-clock time, not UTC. So
 * they are never parsed into an instant. Both sides are sliced to the same
 * minute-precision prefix and compared as strings, which is exact for ISO-8601
 * and sidesteps the whole DST question.
 */
const MINUTE = 16; // "YYYY-MM-DDTHH:MM"
const DAY = 10; // "YYYY-MM-DD"

function overlaps(closure, fromStamp, toStamp, precision) {
  return (
    closure.start.slice(0, precision) <= toStamp.slice(0, precision) &&
    closure.end.slice(0, precision) >= fromStamp.slice(0, precision)
  );
}

/**
 * Closure permits covering this address, optionally restricted to a time window.
 *
 * Parity is deliberately not part of the match: closures have no odd/even column
 * because closing 3642-3700 E 100th St closes the whole block, both sides.
 *
 * @param {string} fromStamp local ISO stamp, inclusive start of the window
 * @param {string} toStamp   local ISO stamp, inclusive end of the window
 */
export function findClosures(
  { direction, name, number },
  { fromStamp, toStamp, precision = MINUTE } = {},
) {
  const keys = direction ? [`${direction}|${name}`, `?|${name}`] : [`?|${name}`];
  const out = [];
  for (const key of keys) {
    const bucket = state.closureIndex.get(key);
    if (!bucket) continue;
    for (const row of bucket) {
      if (number < row.low || number > row.high) continue;
      if (fromStamp && !overlaps(row, fromStamp, toStamp ?? fromStamp, precision)) continue;
      out.push(row);
    }
  }
  // Soonest first, so the caller can take [0] as the next thing to worry about.
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

export const CLOSURE_PRECISION = { MINUTE, DAY };

/**
 * Closures with a point inside a rough radius — the map layer's query. Each row
 * carries a single representative coordinate, not the extent of the closure, so
 * this is "closures near here" for drawing pins, never a legality test. The
 * address-range join above is the authoritative one.
 */
export function closuresNear(lat, lng, { radiusMeters = 800, fromStamp, toStamp } = {}) {
  // Degrees per metre at Chicago's latitude; good to a few metres over 800m.
  const dLat = radiusMeters / 111_320;
  const dLng = radiusMeters / (111_320 * Math.cos((lat * Math.PI) / 180));
  const out = [];
  for (const row of state.closureList) {
    if (row.lat === null || row.lng === null) continue;
    if (Math.abs(row.lat - lat) > dLat || Math.abs(row.lng - lng) > dLng) continue;
    if (fromStamp && !overlaps(row, fromStamp, toStamp ?? fromStamp, MINUTE)) continue;
    out.push(row);
  }
  return out;
}

/** Ray casting. `ring` is a closed linear ring of [lng, lat] pairs. */
function pointInRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersects =
      yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/** Outer ring contains the point and no hole excludes it. */
function pointInPolygon(lng, lat, polygon) {
  if (!pointInRing(lng, lat, polygon[0])) return false;
  for (let h = 1; h < polygon.length; h++) {
    if (pointInRing(lng, lat, polygon[h])) return false;
  }
  return true;
}

/** The sweep zone containing this coordinate, or null. */
export function findSweepZone(lat, lng) {
  for (const zone of state.sweepZones) {
    const [minX, minY, maxX, maxY] = zone.bbox;
    if (lng < minX || lng > maxX || lat < minY || lat > maxY) continue;
    for (const polygon of zone.geometry.coordinates) {
      if (pointInPolygon(lng, lat, polygon)) {
        return {
          wardSection: zone.wardSection,
          ward: zone.ward,
          section: zone.section,
          district: zone.district,
          dates: zone.dates,
        };
      }
    }
  }
  return null;
}
