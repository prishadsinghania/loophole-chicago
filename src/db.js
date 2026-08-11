/**
 * Tiny JSON-file store for the user-generated layer.
 *
 * Every record here is keyed by `blockfaceId`, which is the whole point: an
 * OCR'd sign, a saved car, and a "spot open" report are all facts about one side
 * of one block, so they compose without any spatial math and they are shareable
 * between users who are standing in the same place.
 *
 * Swap this for Postgres when you outgrow one process — docs/postgres-schema.sql
 * is the same model with the same keys. Writes are serialized through a promise
 * chain so concurrent requests cannot interleave a read-modify-write.
 */

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const STORE_PATH = join(HERE, '..', 'data', 'store.json');

const SIGN_TTL_DAYS = Number(process.env.SIGN_TTL_DAYS ?? 120);
const SIGN_MIN_CONFIDENCE = Number(process.env.SIGN_MIN_CONFIDENCE ?? 0.5);
const SPOT_REPORT_TTL_MINUTES = Number(process.env.SPOT_REPORT_TTL_MINUTES ?? 25);

const EMPTY = { signs: [], spots: [], reports: [] };

let cache = null;
let writeQueue = Promise.resolve();

async function read() {
  if (cache) return cache;
  try {
    cache = { ...EMPTY, ...JSON.parse(await readFile(STORE_PATH, 'utf8')) };
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    cache = structuredClone(EMPTY);
  }
  return cache;
}

/** Serialize mutations; write to a temp file then rename so a crash can't truncate. */
function mutate(fn) {
  const run = writeQueue.then(async () => {
    const data = await read();
    const result = await fn(data);
    await mkdir(dirname(STORE_PATH), { recursive: true });
    const tmp = `${STORE_PATH}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(data, null, 2));
    await rename(tmp, STORE_PATH);
    return result;
  });
  // Keep the chain alive even if this mutation rejects.
  writeQueue = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------- sign readings

/**
 * A sign reading is the only source of enforcement *hours* in the system, so it
 * is stored against the block face and reused for every later lookup there.
 */
export function saveSignReading({ blockfaceId, parsed, lat, lng, photoNote }) {
  return mutate((data) => {
    const record = {
      id: randomUUID(),
      blockfaceId,
      parsed,
      confidence: Number(parsed?.confidence ?? 0),
      lat: lat ?? null,
      lng: lng ?? null,
      photoNote: photoNote ?? null,
      confirmations: 0,
      createdAt: new Date().toISOString(),
    };
    data.signs.push(record);
    return record;
  });
}

/**
 * Readings good enough to move a verdict.
 *
 * A human override outranks the OCR on both counts it could fail: `dismissed`
 * drops the reading entirely, and corrected rules are substituted for the
 * model's. An overridden reading also bypasses SIGN_MIN_CONFIDENCE — that floor
 * exists to keep the *model* from guessing, and it should not then veto a person
 * who is standing in front of the sign reading it with their own eyes.
 */
export async function freshSignReadings(blockfaceId) {
  const data = await read();
  const cutoff = Date.now() - SIGN_TTL_DAYS * 86400000;
  return data.signs
    .filter((s) => {
      if (s.blockfaceId !== blockfaceId) return false;
      if (Date.parse(s.createdAt) < cutoff) return false;
      if (s.override?.dismissed) return false;
      if (s.override?.rules) return true;
      return s.confidence >= SIGN_MIN_CONFIDENCE;
    })
    .map((s) =>
      s.override?.rules
        ? { ...s, parsed: { ...s.parsed, rules: s.override.rules }, corrected: true }
        : s,
    );
}

/**
 * A user correcting or rejecting what the model read. `rules` replaces the
 * parsed rules; `dismissed` retires the reading. The original OCR is kept
 * alongside rather than overwritten — the disagreement is the useful record.
 */
export function overrideSignReading(signId, { rules, dismissed, note, userId }) {
  return mutate((data) => {
    const sign = data.signs.find((s) => s.id === signId);
    if (!sign) return null;
    sign.override = {
      rules: rules ?? null,
      dismissed: Boolean(dismissed),
      note: note ?? null,
      userId: userId ?? 'anonymous',
      at: new Date().toISOString(),
    };
    return sign;
  });
}

export async function allSignReadings(blockfaceId) {
  const data = await read();
  return data.signs.filter((s) => s.blockfaceId === blockfaceId);
}

export function confirmSignReading(signId) {
  return mutate((data) => {
    const sign = data.signs.find((s) => s.id === signId);
    if (!sign) return null;
    sign.confirmations += 1;
    return sign;
  });
}

// ------------------------------------------------------------------ saved spots

export function saveSpot({ userId, blockfaceId, address, lat, lng, meterExpiresAt }) {
  return mutate((data) => {
    const record = {
      id: randomUUID(),
      userId: userId ?? 'anonymous',
      blockfaceId,
      address: address ?? null,
      lat: lat ?? null,
      lng: lng ?? null,
      parkedAt: new Date().toISOString(),
      meterExpiresAt: meterExpiresAt ?? null,
      releasedAt: null,
      notified: [],
    };
    data.spots.push(record);
    return record;
  });
}

export async function activeSpots() {
  const data = await read();
  return data.spots.filter((s) => !s.releasedAt);
}

export async function getSpot(id) {
  const data = await read();
  return data.spots.find((s) => s.id === id) ?? null;
}

export function releaseSpot(id) {
  return mutate((data) => {
    const spot = data.spots.find((s) => s.id === id);
    if (!spot || spot.releasedAt) return null;
    spot.releasedAt = new Date().toISOString();
    return spot;
  });
}

export function markNotified(spotId, key) {
  return mutate((data) => {
    const spot = data.spots.find((s) => s.id === spotId);
    if (!spot || spot.notified.includes(key)) return false;
    spot.notified.push(key);
    return true;
  });
}

// ------------------------------------------------------- crowdsourced spot feed

/**
 * "I'm leaving" / "I found a spot", keyed to the block face and short-lived.
 * Decay is the feature, not a limitation: a report from two hours ago is worse
 * than no data at all, so anything past the TTL is filtered out on read and
 * pruned on write.
 */
export function reportSpot({ blockfaceId, kind, note, userId, lat, lng }) {
  return mutate((data) => {
    const cutoff = Date.now() - SPOT_REPORT_TTL_MINUTES * 60000;
    data.reports = data.reports.filter((r) => Date.parse(r.createdAt) >= cutoff);
    const record = {
      id: randomUUID(),
      blockfaceId,
      kind, // 'opening' | 'found' | 'full'
      note: note ?? null,
      userId: userId ?? 'anonymous',
      // Kept so the feed can be drawn as map pins. The block face is still the
      // identity; this is only where to put the dot.
      lat: lat ?? null,
      lng: lng ?? null,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + SPOT_REPORT_TTL_MINUTES * 60000).toISOString(),
    };
    data.reports.push(record);
    return record;
  });
}

export async function activeSpotReports(blockfaceId) {
  const data = await read();
  const cutoff = Date.now() - SPOT_REPORT_TTL_MINUTES * 60000;
  return data.reports
    .filter((r) => r.blockfaceId === blockfaceId && Date.parse(r.createdAt) >= cutoff)
    .map((r) => ({
      ...r,
      ageMinutes: Math.floor((Date.now() - Date.parse(r.createdAt)) / 60000),
    }))
    .sort((a, b) => a.ageMinutes - b.ageMinutes);
}

export async function reportsByBlockface() {
  const data = await read();
  const cutoff = Date.now() - SPOT_REPORT_TTL_MINUTES * 60000;
  const grouped = new Map();
  for (const r of data.reports) {
    if (Date.parse(r.createdAt) < cutoff) continue;
    if (!grouped.has(r.blockfaceId)) grouped.set(r.blockfaceId, []);
    grouped.get(r.blockfaceId).push(r);
  }
  return grouped;
}

export const config = { SIGN_TTL_DAYS, SIGN_MIN_CONFIDENCE, SPOT_REPORT_TTL_MINUTES };
