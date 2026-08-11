/**
 * Pull the three Chicago datasets Loophole depends on into data/*.json.
 *
 * Run this nightly. All three are small enough to mirror locally and hold in
 * memory, which keeps the Socrata API off the request path entirely — a status
 * lookup should never wait on a third party.
 *
 *   Parking Permit Zones     u9xt-hiju   ~10,400 rows, NO geometry (address ranges)
 *   Street Sweeping Zones    2r7q-emq3   838 polygons, geometry AND schedule
 *   CDOT Permits (closures)  jdis-5sry   ~8,700 current rows, address ranges + a point
 *
 * Two datasets named in the brief are deliberately not fetched, because each is
 * a strict subset of one we do fetch. Verified against the live API rather than
 * assumed:
 *
 *   u5ai-3efk (Street Sweeping Schedule) — the Zones dataset carries the same
 *     month/date columns alongside the polygons, so one fetch covers cleaning.
 *
 *   rzy5-8tax (Street Closure Permits) and 9zhy-9n5f (Block Party) — both are
 *     views onto the same CDOT permit table as jdis-5sry. Sample uniquekeys from
 *     each resolve inside jdis-5sry, and jdis-5sry's per-type row counts are
 *     greater than or equal to theirs on every application type (DOT_OCC 48,628
 *     in both; DOT_PWO 349,919 vs 272,717; DOT_SE 69,033 vs 67,744), with the
 *     BlockParty worktype present. So jdis-5sry alone covers all three.
 */

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeName, normalizeDirection, normalizeStreetType } from './blockface.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = join(HERE, '..', 'data');

const HOST = 'https://data.cityofchicago.org';
const PERMIT_ZONES = 'u9xt-hiju';
const SWEEP_ZONES = '2r7q-emq3';
const CLOSURES = 'jdis-5sry';

/**
 * How far back to keep closures. Anything that ended before today is history and
 * can never affect a verdict, so it is filtered server-side — that turns a
 * 460,000-row table into the ~8,700 rows that are actually live or upcoming.
 */
const CLOSURE_BACKFILL_DAYS = 1;

const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

function headers() {
  const h = { accept: 'application/json' };
  if (process.env.SODA_APP_TOKEN) h['X-App-Token'] = process.env.SODA_APP_TOKEN;
  return h;
}

async function fetchAll(dataset, { pageSize = 50000, select, where, order } = {}) {
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const url = new URL(`${HOST}/resource/${dataset}.json`);
    url.searchParams.set('$limit', String(pageSize));
    url.searchParams.set('$offset', String(offset));
    if (select) url.searchParams.set('$select', select);
    if (where) url.searchParams.set('$where', where);
    // Offset paging over an unordered result set can drop or repeat rows. Only
    // the closure fetch is large enough to page, but the cost of ordering is nil.
    if (order) url.searchParams.set('$order', order);

    const res = await fetch(url, { headers: headers() });
    if (!res.ok) {
      throw new Error(`SODA ${dataset} returned ${res.status}: ${await res.text()}`);
    }
    const page = await res.json();
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return rows;
}

/**
 * Permit zones arrive as address ranges with an odd/even parity flag and no
 * geometry, so we pre-normalize the street fields to the exact spelling our
 * geocoder output will be normalized to. Doing it here means the request path
 * is a plain map lookup.
 */
function shapePermitZones(raw) {
  const out = [];
  let skipped = 0;
  for (const r of raw) {
    const low = Number(r.address_range_low);
    const high = Number(r.address_range_high);
    const name = normalizeName(r.street_name);
    if (!name || !Number.isFinite(low) || !Number.isFinite(high)) {
      skipped++;
      continue;
    }
    out.push({
      rowId: Number(r.row_id),
      zone: String(r.zone),
      status: String(r.status ?? '').toUpperCase(),
      direction: normalizeDirection(r.street_direction),
      name,
      streetType: normalizeStreetType(r.street_type),
      low: Math.min(low, high),
      high: Math.max(low, high),
      parity: String(r.odd_even ?? '').toUpperCase(),
      buffer: String(r.buffer ?? 'N').toUpperCase() === 'Y',
      wardLow: r.ward_low ? Number(r.ward_low) : null,
      wardHigh: r.ward_high ? Number(r.ward_high) : null,
    });
  }
  return { rows: out, skipped };
}

/** Sweep zones: keep the polygon, fold the month columns into {monthNumber: [days]}. */
function shapeSweepZones(raw) {
  const out = [];
  let skipped = 0;
  for (const r of raw) {
    const geom = r.the_geom;
    if (!geom || !Array.isArray(geom.coordinates)) {
      skipped++;
      continue;
    }
    const dates = {};
    for (const [monthName, monthNumber] of Object.entries(MONTHS)) {
      const value = r[monthName];
      if (!value) continue;
      const days = String(value)
        .split(',')
        .map((d) => Number(d.trim()))
        .filter((d) => Number.isInteger(d) && d >= 1 && d <= 31);
      if (days.length) dates[monthNumber] = days.sort((a, b) => a - b);
    }
    out.push({
      wardSection: String(r.ward_section ?? `${r.ward ?? ''}${r.section ?? ''}`),
      ward: r.ward ? String(r.ward) : null,
      section: r.section ? String(r.section) : null,
      district: r.district ?? null,
      dates,
      geometry: geom,
    });
  }
  return { rows: out, skipped };
}

/**
 * How much of the roadway a permit takes. The portal's own values are Full,
 * Partial, Curblane, Sidewalk and Intermitte(nt); the mapping below is about
 * one question only — does this remove the space you would park in?
 *
 * `Curblane` is the interesting one. It is the least dramatic-sounding value and
 * by volume the largest (3,719 of 8,683 current rows), but the curb lane *is*
 * the parking lane, so it is exactly the case a parking app must catch.
 *
 * `Sidewalk` is the opposite: it does not touch the roadway, so it is kept but
 * marked `parkingImpact: 'none'` rather than dropped — with one exception. When
 * a sidewalk permit also bags the meters, the city has removed parking, and the
 * row says so itself in `parkingmeterpostingorbagging`.
 */
const PARKING_IMPACT = {
  FULL: 'blocks',
  PARTIAL: 'blocks',
  CURBLANE: 'blocks',
  INTERMITTE: 'intermittent',
  SIDEWALK: 'none',
};

/**
 * Closures are address ranges, exactly like permit zones — `streetnumberfrom`,
 * `streetnumberto`, `direction`, `streetname`, `suffix` — so they reuse the same
 * normalization and the same range-join, with no geometry and no PostGIS.
 *
 * One difference that matters: a closure carries **no odd/even parity**. Closing
 * 3642-3700 E 100th St closes both sides, so the match must ignore parity where
 * the permit-zone match depends on it. See store.js.
 */
function shapeClosures(raw) {
  const out = [];
  let skipped = 0;
  for (const r of raw) {
    const low = Number(r.streetnumberfrom);
    const high = Number(r.streetnumberto);
    const name = normalizeName(r.streetname);
    const start = r.applicationstartdate;
    const end = r.applicationenddate;
    if (!name || !start || !end || !Number.isFinite(low) || !Number.isFinite(high)) {
      skipped++;
      continue;
    }
    const closure = String(r.streetclosure ?? '').toUpperCase();
    const baggedMeters = String(r.parkingmeterpostingorbagging ?? '').toUpperCase() === 'Y';
    const impact = PARKING_IMPACT[closure] ?? 'unknown';
    out.push({
      id: String(r.uniquekey),
      permitNumber: String(r.applicationnumber ?? ''),
      name: normalizeName(r.streetname),
      direction: normalizeDirection(r.direction),
      streetType: normalizeStreetType(r.suffix),
      low: Math.min(low, high),
      high: Math.max(low, high),
      // Both are Chicago wall-clock stamps with no zone marker, which is what
      // they mean — a permit runs 00:00-23:59 local, not UTC. Stored verbatim
      // and compared as local dates rather than being parsed into an instant.
      start,
      end,
      closure: closure || null,
      // A sidewalk permit that bags the meters has removed parking regardless of
      // what the closure column says.
      parkingImpact: impact === 'none' && baggedMeters ? 'blocks' : impact,
      baggedMeters,
      title: r.applicationname ?? null,
      workType: r.worktypedescription ?? r.worktype ?? null,
      lat: r.latitude ? Number(r.latitude) : null,
      lng: r.longitude ? Number(r.longitude) : null,
    });
  }
  return { rows: out, skipped };
}

export async function sync({ quiet = false } = {}) {
  const log = quiet ? () => {} : (...a) => console.log(...a);
  await mkdir(DATA_DIR, { recursive: true });

  log('Fetching Parking Permit Zones (u9xt-hiju)…');
  const permitRaw = await fetchAll(PERMIT_ZONES);
  const permit = shapePermitZones(permitRaw);
  const active = permit.rows.filter((r) => r.status === 'ACTIVE').length;
  log(`  ${permit.rows.length} rows (${active} ACTIVE)${permit.skipped ? `, ${permit.skipped} skipped` : ''}`);

  log('Fetching Street Sweeping Zones (2r7q-emq3)…');
  const sweepRaw = await fetchAll(SWEEP_ZONES, { pageSize: 2000 });
  const sweep = shapeSweepZones(sweepRaw);
  log(`  ${sweep.rows.length} polygons${sweep.skipped ? `, ${sweep.skipped} skipped` : ''}`);

  // Live and upcoming closures only. `applicationstatus` is deliberately NOT
  // filtered on: it tracks the permit workflow, not the closure. Today's block
  // parties routinely read "Closed"/"Complete" because the paperwork is done —
  // filtering on Open would drop the events happening right now.
  const cutoff = new Date(Date.now() - CLOSURE_BACKFILL_DAYS * 86400000)
    .toISOString()
    .slice(0, 10);
  log(`Fetching CDOT permits / street closures (jdis-5sry, ending on or after ${cutoff})…`);
  const closureRaw = await fetchAll(CLOSURES, {
    pageSize: 20000,
    order: ':id',
    where: `applicationenddate >= '${cutoff}T00:00:00'`,
  });
  const closures = shapeClosures(closureRaw);
  const blocking = closures.rows.filter((c) => c.parkingImpact === 'blocks').length;
  log(
    `  ${closures.rows.length} current/upcoming permits (${blocking} remove parking)` +
      `${closures.skipped ? `, ${closures.skipped} skipped` : ''}`,
  );

  const syncedAt = new Date().toISOString();
  await writeFile(
    join(DATA_DIR, 'permit_zones.json'),
    JSON.stringify({ syncedAt, dataset: PERMIT_ZONES, rows: permit.rows }),
  );
  await writeFile(
    join(DATA_DIR, 'sweep_zones.json'),
    JSON.stringify({ syncedAt, dataset: SWEEP_ZONES, rows: sweep.rows }),
  );
  await writeFile(
    join(DATA_DIR, 'closures.json'),
    JSON.stringify({ syncedAt, dataset: CLOSURES, since: cutoff, rows: closures.rows }),
  );
  await writeFile(
    join(DATA_DIR, 'meta.json'),
    JSON.stringify(
      {
        syncedAt,
        permitZones: { dataset: PERMIT_ZONES, rows: permit.rows.length, active },
        sweepZones: { dataset: SWEEP_ZONES, rows: sweep.rows.length },
        closures: {
          dataset: CLOSURES,
          rows: closures.rows.length,
          blockingParking: blocking,
          since: cutoff,
        },
      },
      null,
      2,
    ),
  );

  log(`Wrote ${DATA_DIR}. Synced at ${syncedAt}.`);
  return {
    permit: permit.rows.length,
    sweep: sweep.rows.length,
    closures: closures.rows.length,
    syncedAt,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  sync().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
