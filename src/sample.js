/**
 * Stand-in data for the three things Chicago genuinely does not publish.
 *
 * The rest of this project is built on the principle that an admitted gap beats
 * a confident guess. This file is the deliberate exception, and it earns that by
 * never pretending: every value it produces is tagged `sample: true`, carries a
 * `sample` provenance string instead of a real source, and is rendered with a
 * visible SAMPLE badge in the UI. Turn the whole thing off with SAMPLE_DATA=off.
 *
 * What is filled in, and why each one is genuinely unavailable:
 *
 *   Meters        — Chicago's metered parking is run by a private concessionaire
 *                   under the 2008 lease. There is no public dataset of meter
 *                   locations, rates or hours, and there is not going to be one.
 *   Spot feed     — live availability is not in any dataset by definition; it
 *                   only exists once real users are reporting. Empty until then.
 *   Posted hours  — permit signs carry the enforcement hours and no dataset
 *                   does. Real hours come from a photo; this is what a typical
 *                   sign in that zone says while you have not taken one.
 *
 * Two rules keep the fiction safe:
 *
 *   1. Sample data may never make a block look *more* legal than the real data
 *      says. Sample posted hours clamp their leg to `low`, which forces the map
 *      to paint yellow rather than green — "probably fine, but check the sign".
 *   2. Values are derived deterministically from the block face, so the same
 *      block always reads the same. Sample data that reshuffles on every refresh
 *      reads as a bug, and would make the app impossible to demo.
 */

import { parseBlockfaceId, hundredBlockOf } from './blockface.js';

export function sampleEnabled() {
  return (process.env.SAMPLE_DATA ?? '').toLowerCase() !== 'off';
}

/** FNV-1a. Small, stable, and dependency-free — we need repeatable, not secure. */
function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Deterministic 0..n-1 pick for a key, so one block face always gets one answer. */
const pick = (key, list) => list[hash(key) % list.length];
const chance = (key, percent) => hash(key) % 100 < percent;

// ─────────────────────────────────────────────────────────────────── meters ──

/**
 * Chicago meters cluster on commercial corridors, not residential side streets,
 * so the sample follows the same shape rather than sprinkling meters everywhere.
 * Loop streets bill at the top rate, the surrounding downtown ring in between,
 * neighbourhood corridors at the bottom — which is how the real tariff is
 * structured, even though these specific numbers are invented.
 */
const LOOP = ['STATE', 'WABASH', 'DEARBORN', 'CLARK', 'LA SALLE', 'MADISON',
  'MONROE', 'ADAMS', 'JACKSON', 'RANDOLPH', 'WASHINGTON', 'DEARBORN'];
const DOWNTOWN = ['MICHIGAN', 'RUSH', 'ONTARIO', 'OHIO', 'ERIE', 'HURON',
  'GRAND', 'ILLINOIS', 'HUBBARD', 'WELLS', 'FRANKLIN', 'CANAL'];
const NEIGHBORHOOD = ['CLARK', 'HALSTED', 'LINCOLN', 'BROADWAY', 'MILWAUKEE',
  'DAMEN', 'ASHLAND', 'WESTERN', 'DIVISION', 'CHICAGO', 'NORTH', 'ARMITAGE',
  'FULLERTON', 'BELMONT', 'DIVERSEY', 'ADDISON', 'IRVING PARK', 'LAWRENCE',
  '18', '26', '47', '55', '63', '71', '79', '87', '95'];

const TARIFFS = {
  loop: { rate: 7.5, maxHours: 2, hours: 'Mon–Sat 8am–10pm', band: 'Loop' },
  downtown: { rate: 4.75, maxHours: 3, hours: 'Mon–Sat 8am–10pm', band: 'Central' },
  neighborhood: { rate: 2.5, maxHours: 3, hours: 'Mon–Sat 8am–9pm', band: 'Neighborhood' },
};

/**
 * A plausible metered block face, or null.
 *
 * @param {{direction, name, streetType, number}} parsed
 */
export function sampleMeter(parsed) {
  if (!sampleEnabled() || !parsed?.name) return null;
  const { name, number, direction } = parsed;
  const hundred = hundredBlockOf(number);
  const key = `meter|${direction}|${name}|${hundred}`;

  let tariff = null;
  // The Loop proper: roughly within 400 of the State/Madison origin.
  if (LOOP.includes(name) && hundred <= 400) tariff = TARIFFS.loop;
  else if (DOWNTOWN.includes(name) && hundred <= 1200) tariff = TARIFFS.downtown;
  else if (NEIGHBORHOOD.includes(name)) tariff = TARIFFS.neighborhood;
  if (!tariff) return null;

  // Even commercial corridors are not metered end to end — roughly two blocks in
  // three, so the answer varies block by block the way the real thing does.
  if (!chance(key, 68)) return null;

  return {
    sample: true,
    rate: tariff.rate,
    maxHours: tariff.maxHours,
    hours: tariff.hours,
    zone: tariff.band,
    payBoxId: `SAMPLE-${hash(key) % 9000 + 1000}`,
  };
}

// ────────────────────────────────────────────────────────── posted sign hours ──

/**
 * What a permit sign in this zone typically says. Real hours only ever come from
 * a photograph — this is the placeholder shown until someone takes one, which is
 * why `promptPhoto` stays true and the leg is clamped to `low` by the caller.
 */
const TYPICAL_PERMIT_HOURS = [
  { start: '18:00', end: '06:00', days: [0, 1, 2, 3, 4, 5, 6], label: '6pm–6am, every day' },
  { start: '17:00', end: '08:00', days: [1, 2, 3, 4, 5], label: '5pm–8am, Mon–Fri' },
  { start: '00:00', end: '23:59', days: [0, 1, 2, 3, 4, 5, 6], label: 'at all times' },
  { start: '19:00', end: '07:00', days: [0, 1, 2, 3, 4, 5, 6], label: '7pm–7am, every day' },
];

export function samplePermitHours(blockfaceId, zone) {
  if (!sampleEnabled()) return null;
  const choice = pick(`hours|${zone}|${blockfaceId}`, TYPICAL_PERMIT_HOURS);
  return {
    sample: true,
    applies: 'permit_only',
    start: choice.start,
    end: choice.end,
    days: choice.days,
    label: choice.label,
  };
}

// ─────────────────────────────────────────────────────────────── spot feed ──

const FEED_KINDS = ['opening', 'opening', 'found', 'full'];
const FEED_NOTES = [
  'Compact only, honestly.',
  'Pulling out in five.',
  'Two spaces, one hydrant — mind the paint.',
  'Whole block empty right now.',
  'Someone is circling, be quick.',
  null,
];

/**
 * A handful of plausible reports scattered near a coordinate.
 *
 * Ages are recomputed from the clock on every call rather than stored, so the
 * feed always looks live and the pins genuinely fade toward the 25-minute
 * expiry. The scatter is deterministic per slot, so pins do not jump around
 * between refreshes — they only age.
 */
export function sampleReports(lat, lng, { ttlMinutes = 25, count = 6 } = {}) {
  if (!sampleEnabled() || !Number.isFinite(lat) || !Number.isFinite(lng)) return [];
  // A slot that rotates every ttl window, so the set turns over as real ones would.
  const epoch = Math.floor(Date.now() / (ttlMinutes * 60000));
  const out = [];
  for (let i = 0; i < count; i++) {
    const key = `feed|${epoch}|${i}|${lat.toFixed(3)}|${lng.toFixed(3)}`;
    const h = hash(key);
    // Spread over roughly ±250 m — about one screen at the zoom the app opens
    // at, so the layer actually looks populated rather than scattering most of
    // its pins off the edge of the viewport.
    const dLat = (((h % 1000) / 1000) - 0.5) * 0.0045;
    const dLng = ((((h >>> 10) % 1000) / 1000) - 0.5) * 0.006;
    const ageMinutes = ((h >>> 20) % (ttlMinutes * 60)) / 60;
    const createdAt = new Date(Date.now() - ageMinutes * 60000).toISOString();
    out.push({
      id: `sample-${epoch}-${i}`,
      sample: true,
      blockfaceId: null,
      kind: FEED_KINDS[h % FEED_KINDS.length],
      note: FEED_NOTES[(h >>> 5) % FEED_NOTES.length],
      userId: 'sample',
      lat: lat + dLat,
      lng: lng + dLng,
      createdAt,
      expiresAt: new Date(Date.parse(createdAt) + ttlMinutes * 60000).toISOString(),
      ageMinutes: Math.floor(ageMinutes),
    });
  }
  return out;
}

/** Sample reports attributed to one specific block face, for the status card. */
export function sampleReportsFor(blockfaceId, { ttlMinutes = 25 } = {}) {
  if (!sampleEnabled() || !parseBlockfaceId(blockfaceId)) return [];
  const epoch = Math.floor(Date.now() / (ttlMinutes * 60000));
  const key = `bf|${epoch}|${blockfaceId}`;
  // Most block faces have nothing to say at any given moment.
  if (!chance(key, 30)) return [];
  const h = hash(key);
  const ageMinutes = (h % (ttlMinutes * 60)) / 60;
  const createdAt = new Date(Date.now() - ageMinutes * 60000).toISOString();
  return [{
    id: `sample-bf-${epoch}`,
    sample: true,
    blockfaceId,
    kind: FEED_KINDS[h % FEED_KINDS.length],
    note: FEED_NOTES[(h >>> 5) % FEED_NOTES.length],
    userId: 'sample',
    lat: null,
    lng: null,
    createdAt,
    expiresAt: new Date(Date.parse(createdAt) + ttlMinutes * 60000).toISOString(),
    ageMinutes: Math.floor(ageMinutes),
  }];
}
