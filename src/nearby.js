/**
 * "Where near here am I allowed to park?" — answered block face by block face.
 *
 * Read the limitation before you read the code: no public dataset tracks live
 * open spots, and Chicago publishes no street centerline through SODA (the
 * Street Center Lines dataset is a map-only view with no resource endpoint), so
 * we cannot walk to cross streets. What we CAN do exactly is enumerate the
 * block faces up and down the street you are on and say which of them carry no
 * residential permit zone.
 *
 * That is "block faces you are legally allowed to park on nearby", not "open
 * spots". The crowdsourced report feed is what closes the remaining gap, and it
 * shares the same block-face key, so the two compose directly.
 */

import {
  blockfaceId,
  describeBlockface,
  representativeAddress,
  parityOf,
  hundredBlockOf,
} from './blockface.js';
import { permitRangesOnStreet, findSweepZone, streetExists } from './store.js';
import { activeSpotReports, freshSignReadings } from './db.js';
import { nextSweep } from './status.js';
import { forwardGeocode, hasGeocoder } from './geocode.js';
import { chicagoParts } from './time.js';

const MAX_SWEEP_GEOCODES = Number(process.env.NEARBY_SWEEP_GEOCODES ?? 6);

function typeCompatible(a, b) {
  return !a || !b || a === b;
}

/** Does any ACTIVE permit range overlap this block face? */
function permitsOnBlockface(ranges, { hundred, parity, streetType }) {
  const blockLow = hundred;
  const blockHigh = hundred + 99;
  return ranges.filter(
    (r) =>
      r.parity === parity &&
      typeCompatible(r.streetType, streetType) &&
      r.low <= blockHigh &&
      r.high >= blockLow,
  );
}

/**
 * @param {object} location  resolved location (see geocode.resolveLocation)
 * @param {object} opts
 * @param {number} opts.radiusBlocks  how many hundred-blocks up and down to scan
 * @param {boolean} opts.checkSweep   forward-geocode top candidates to add street cleaning
 */
export async function nearby(location, { radiusBlocks = 3, checkSweep = false } = {}) {
  const { parsed } = location;
  const ranges = permitRangesOnStreet(parsed);
  const baseHundred = hundredBlockOf(parsed.number);
  const baseParity = parityOf(parsed.number);
  const now = chicagoParts();

  const candidates = [];
  for (let offset = -radiusBlocks; offset <= radiusBlocks; offset++) {
    const hundred = baseHundred + offset * 100;
    if (hundred < 0) continue;
    for (const parity of ['O', 'E']) {
      const number = hundred + (parity === 'O' ? 1 : 2);
      const id = blockfaceId({ ...parsed, number });
      const permits = permitsOnBlockface(ranges, {
        hundred,
        parity,
        streetType: parsed.streetType,
      });
      const [reports, signs] = await Promise.all([
        activeSpotReports(id),
        freshSignReadings(id),
      ]);
      candidates.push({
        blockfaceId: id,
        blockface: describeBlockface(id),
        representativeAddress: representativeAddress(id),
        blocksAway: Math.abs(offset),
        sameSideAsYou: offset === 0 && parity === baseParity,
        permitZones: [...new Set(permits.map((p) => p.zone))],
        permitFree: permits.length === 0,
        signReadings: signs.length,
        crowdReports: reports,
        streetCleaning: null, // filled below only for the ones we geocode
      });
    }
  }

  // Rank: permit-free first, then a fresh "spot opening" report, then proximity.
  candidates.sort((a, b) => {
    if (a.permitFree !== b.permitFree) return a.permitFree ? -1 : 1;
    const aOpening = a.crowdReports.some((r) => r.kind === 'opening') ? 0 : 1;
    const bOpening = b.crowdReports.some((r) => r.kind === 'opening') ? 0 : 1;
    if (aOpening !== bOpening) return aOpening - bOpening;
    return a.blocksAway - b.blocksAway;
  });

  // Street cleaning needs a coordinate per block face, which means one geocode
  // each — so it is opt-in and capped rather than silently fanning out.
  let sweepChecked = 0;
  let sweepSkipped = 0;
  if (checkSweep && hasGeocoder()) {
    for (const c of candidates) {
      if (sweepChecked >= MAX_SWEEP_GEOCODES) {
        sweepSkipped++;
        continue;
      }
      try {
        const geo = await forwardGeocode(c.representativeAddress);
        if (geo.lat === null) continue;
        const zone = findSweepZone(geo.lat, geo.lng);
        const sweep = nextSweep(zone, now);
        c.streetCleaning = sweep
          ? {
              wardSection: zone.wardSection,
              date: sweep.date,
              daysAway: sweep.daysAway,
              window: sweep.window,
              hoursAssumed: true,
            }
          : { wardSection: zone?.wardSection ?? null, date: null };
        sweepChecked++;
      } catch {
        sweepSkipped++;
      }
    }
  } else if (checkSweep) {
    sweepSkipped = candidates.length;
  }

  const notes = [
    'These are block faces you are legally allowed to park on, not confirmed open spots — no public dataset tracks live availability.',
    `Only ${parsed.direction ?? ''} ${parsed.name} ${parsed.streetType ?? ''}`.replace(/\s+/g, ' ').trim() +
      ' was scanned. Cross streets are not included: Chicago publishes no street centerline through the SODA API, so adjacent streets cannot be enumerated.',
  ];
  if (!streetExists(parsed)) {
    notes.push(
      'This street does not appear in the permit-zone dataset at all, so "permit free" here means "unknown", not "confirmed clear".',
    );
  }
  if (checkSweep && sweepSkipped > 0) {
    notes.push(
      `Street cleaning was checked for ${sweepChecked} of ${candidates.length} block faces (cap: ${MAX_SWEEP_GEOCODES} geocodes per request); ${sweepSkipped} were not checked.`,
    );
  }
  if (!checkSweep) {
    notes.push('Street cleaning was not checked. Pass sweep=1 to include it.');
  }

  return {
    origin: {
      blockfaceId: blockfaceId(parsed),
      blockface: describeBlockface(blockfaceId(parsed)),
      address: location.address,
    },
    radiusBlocks,
    candidates,
    notes,
  };
}
