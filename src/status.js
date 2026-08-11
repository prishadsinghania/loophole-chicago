/**
 * The verdict engine: "can I park here right now?"
 *
 * Deliberately does NOT return a boolean. The source data cannot support one:
 *
 *   - Permit zones tell you a block is a permit zone but carry NO enforcement
 *     hours. The hours exist only on the physical sign. So dataset-only, the
 *     honest answer is "permit zone, hours unknown" — never "restricted until 6pm".
 *   - Sweep zones give you dates but no hours either (9am-3pm is the common
 *     posting, not a published field). Configurable, and labelled as assumed.
 *   - Metered parking has no public dataset at all. It is reported as an
 *     explicit coverage gap rather than silently ignored.
 *
 * So every response carries a status, a confidence, and the reasons behind it,
 * plus `promptPhoto` — true exactly where our own data is thin and a user's
 * photo would fill the gap. That is the data flywheel: the app asks for a
 * picture only where a picture is the only possible source, and the answer is
 * cached against the block face for everyone who follows.
 */

import { blockfaceId, describeBlockface } from './blockface.js';
import {
  findPermitRanges,
  findSweepZone,
  streetExists,
  findClosures,
  hasClosureData,
  CLOSURE_PRECISION,
} from './store.js';
import { freshSignReadings, activeSpotReports } from './db.js';
import {
  sampleMeter,
  samplePermitHours,
  sampleReportsFor,
  sampleEnabled,
} from './sample.js';
import {
  chicagoParts,
  chicagoToUtc,
  addDays,
  isoDate,
  formatClock,
  parseClock,
  localStamp,
  describeDay,
  daysBetween,
} from './time.js';

const SWEEP_START = Number(process.env.SWEEP_START_HOUR ?? 9);
const SWEEP_END = Number(process.env.SWEEP_END_HOUR ?? 15);
const SWEEP_LOOKAHEAD_DAYS = 30;
/** How far ahead a closure counts as worth warning about. */
const CLOSURE_LOOKAHEAD_DAYS = 7;
/** Inside this many minutes, a legal spot is painted "restricted soon". */
const SOON_MINUTES = Number(process.env.SOON_MINUTES ?? 120);

/** Next street-cleaning occurrence for a zone, searching forward from today. */
export function nextSweep(zone, now = chicagoParts()) {
  if (!zone || !zone.dates) return null;
  for (let i = 0; i <= SWEEP_LOOKAHEAD_DAYS; i++) {
    const d = addDays(now, i);
    const days = zone.dates[d.month] ?? zone.dates[String(d.month)];
    if (!days || !days.includes(d.day)) continue;
    // Today only counts if the assumed window hasn't already closed.
    if (i === 0 && now.minutesOfDay >= SWEEP_END * 60) continue;
    return {
      date: isoDate(d),
      daysAway: i,
      startsAt: chicagoToUtc(d.year, d.month, d.day, SWEEP_START).toISOString(),
      endsAt: chicagoToUtc(d.year, d.month, d.day, SWEEP_END).toISOString(),
      activeNow:
        i === 0 &&
        now.minutesOfDay >= SWEEP_START * 60 &&
        now.minutesOfDay < SWEEP_END * 60,
      hoursAssumed: true,
      window: `${formatClock(SWEEP_START * 60)}–${formatClock(SWEEP_END * 60)}`,
    };
  }
  return null;
}

const sentenceCase = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** A UTC instant as the Chicago-local day a person would name it. */
function dayOf(iso, now) {
  if (!iso) return '';
  return describeDay(chicagoParts(new Date(iso)), now);
}

/** Split a local wall-clock stamp into the fields chicagoToUtc wants. */
function splitLocal(stamp) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(stamp));
  if (!m) return null;
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: Number(m[4]),
    minute: Number(m[5]),
  };
}

/**
 * Street-closure permits touching this address between now and the lookahead.
 *
 * Shared with the notification worker so a pushed closure warning can never
 * disagree with what the app is showing. Returns null — not [] — when no closure
 * data has been synced, so callers can distinguish "checked, nothing" from
 * "could not check".
 */
export function upcomingClosures(
  parsed,
  now = chicagoParts(),
  { lookaheadDays = CLOSURE_LOOKAHEAD_DAYS } = {},
) {
  if (!hasClosureData()) return null;
  const nowStamp = localStamp(now);
  const horizon = addDays(now, lookaheadDays);
  const rows = findClosures(parsed, {
    fromStamp: nowStamp,
    toStamp: `${isoDate(horizon)}T23:59`,
    precision: CLOSURE_PRECISION.MINUTE,
  });

  // One permit routinely files several overlapping address ranges — DOT1916712
  // covers both 300-401 and 400-601 S Canal, so number 401 matches it twice.
  // Those are one closure to a driver, and left un-deduplicated they become one
  // duplicated reason on the card and one duplicated push from the worker.
  // `findClosures` sorts by start, so the first hit is the earliest.
  const seen = new Set();
  const unique = rows.filter((row) => {
    const key = row.permitNumber || row.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return unique.map((row) => {
    const start = splitLocal(row.start);
    const end = splitLocal(row.end);
    const activeNow = row.start.slice(0, 16) <= nowStamp && row.end.slice(0, 16) >= nowStamp;
    return {
      id: row.id,
      permitNumber: row.permitNumber,
      title: row.title,
      workType: row.workType,
      closure: row.closure,
      parkingImpact: row.parkingImpact,
      baggedMeters: row.baggedMeters,
      range: `${row.low}-${row.high}`,
      activeNow,
      startsAt: start
        ? chicagoToUtc(start.year, start.month, start.day, start.hour, start.minute).toISOString()
        : null,
      endsAt: end
        ? chicagoToUtc(end.year, end.month, end.day, end.hour, end.minute).toISOString()
        : null,
      startsOn: row.start.slice(0, 10),
      endsOn: row.end.slice(0, 10),
      daysAway: start ? Math.max(0, daysBetween(now, start)) : null,
      startDay: start ? describeDay(start, now) : null,
      endDay: end ? describeDay(end, now) : null,
    };
  });
}

/**
 * Evaluate one OCR'd sign rule against the clock.
 * Handles overnight windows (start > end, e.g. 6pm–6am).
 */
function evaluateRule(rule, now) {
  const start = parseClock(rule.start);
  const end = parseClock(rule.end);
  if (start === null || end === null) return null;
  const days = Array.isArray(rule.days) && rule.days.length ? rule.days : [0, 1, 2, 3, 4, 5, 6];
  const overnight = end <= start;

  const activeOn = (weekday, minutes) => {
    if (overnight) {
      // Evening portion belongs to `weekday`; morning portion to the day after.
      if (minutes >= start && days.includes(weekday)) return true;
      const previous = (weekday + 6) % 7;
      return minutes < end && days.includes(previous);
    }
    return days.includes(weekday) && minutes >= start && minutes < end;
  };

  const activeNow = activeOn(now.weekday, now.minutesOfDay);

  let nextStart = null;
  for (let i = 0; i <= 8 && !nextStart; i++) {
    const d = addDays(now, i);
    if (!days.includes(d.weekday)) continue;
    if (i === 0 && now.minutesOfDay >= start) continue;
    nextStart = chicagoToUtc(
      d.year,
      d.month,
      d.day,
      Math.floor(start / 60),
      start % 60,
    ).toISOString();
  }

  return {
    activeNow,
    nextStart,
    window: `${formatClock(start)}–${formatClock(end)}`,
    applies: rule.applies ?? 'no_parking',
    days,
  };
}

/** Short label for the next-change line, e.g. "Street closed". */
function closureLabel(c) {
  if (c.parkingImpact === 'intermittent') return 'Intermittent closure';
  if (c.closure === 'CURBLANE') return 'Curb lane closed';
  if (c.closure === 'PARTIAL') return 'Partial closure';
  return 'Street closed';
}

function describeClosure(c) {
  const what = c.title ? `${c.title}` : (c.workType ?? 'Permitted work');
  const who = c.permitNumber ? ` (permit ${c.permitNumber})` : '';
  const meters = c.baggedMeters ? ' Meters are bagged.' : '';
  if (c.activeNow) {
    return (
      `${closureLabel(c)} now for "${what}"${who}, ${c.range} block, ` +
      `through ${c.endDay}.${meters}`
    );
  }
  return (
    `${closureLabel(c)} ${c.startDay}${c.endDay !== c.startDay ? `–${c.endDay}` : ''} ` +
    `for "${what}"${who}, ${c.range} block.${meters}`
  );
}

const RANK = { clear: 0, restricted: 1 };
const CONF_RANK = { unknown: 0, low: 0, medium: 1, high: 2 };

function escalate(current, candidate) {
  return RANK[candidate] > RANK[current] ? candidate : current;
}

/**
 * Confidence is reported per leg, and the headline number is the floor across
 * them. Reporting one scalar only would be misleading in both directions: an
 * unchecked street-cleaning leg would drag a photograph-verified permit answer
 * down to "low" (burying a fact we actually know precisely), while ignoring the
 * unchecked leg would claim "high" for an answer that could still flip from
 * clear to restricted. So callers get both.
 */
function floorConfidence(legs) {
  let worst = 'high';
  for (const value of Object.values(legs)) {
    if (value === null) continue;
    if (CONF_RANK[value] < CONF_RANK[worst]) worst = value === 'unknown' ? 'low' : value;
  }
  return worst;
}

/**
 * Full status for a resolved location.
 * @param {object} location - output of geocode.resolveLocation()
 */
export async function statusFor(location) {
  const { parsed, address, lat, lng } = location;
  const id = blockfaceId(parsed);
  const now = chicagoParts();

  const reasons = [];
  let status = 'clear';
  let promptPhoto = false;
  let nextChange = null;
  let nextChangeText = null;
  /** Per-source confidence; the headline value is the floor across these. */
  const legs = {
    permitZone: 'medium',
    streetCleaning: null,
    postedSigns: null,
    closures: null,
  };

  /**
   * Track the soonest upcoming change *and* the sentence describing it. The
   * label is captured here rather than derived later because only the leg that
   * produced the timestamp knows what it means — "Cleaning" vs "Permit hours"
   * vs "Street closed".
   */
  const noteNextChange = (iso, text) => {
    if (!iso) return;
    if (nextChange && iso >= nextChange) return;
    nextChange = iso;
    nextChangeText = text ?? null;
  };

  // ---- 1. Permit zones (address-range join, no geometry, no network) --------
  const permits = findPermitRanges(parsed);
  const signs = await freshSignReadings(id);
  const signRules = signs.flatMap((s) =>
    (s.parsed?.rules ?? []).map((r) => ({ rule: r, sign: s })),
  );

  if (permits.length > 0) {
    const zones = [...new Set(permits.map((p) => p.zone))];
    const permitSignRules = signRules
      .filter(({ rule }) => (rule.applies ?? '') === 'permit_only')
      .map(({ rule, sign }) => ({ evaluated: evaluateRule(rule, now), sign }))
      .filter((x) => x.evaluated);

    if (permitSignRules.length > 0) {
      // Hours came from a photographed sign — the only source that has them.
      const active = permitSignRules.find((x) => x.evaluated.activeNow);
      for (const { evaluated, sign } of permitSignRules) {
        noteNextChange(
          evaluated.nextStart,
          `Permit hours ${dayOf(evaluated.nextStart, now)} ${evaluated.window}`,
        );
        reasons.push({
          type: 'permit_zone',
          zones,
          hours: evaluated.window,
          hoursSource: 'sign_photo',
          signId: sign.id,
          signAgeDays: Math.floor((Date.now() - Date.parse(sign.createdAt)) / 86400000),
          activeNow: evaluated.activeNow,
          detail: active
            ? `Permit zone ${zones.join(', ')} — permit-only now (${evaluated.window} per photographed sign)`
            : `Permit zone ${zones.join(', ')} — permit-only ${evaluated.window} per photographed sign`,
        });
      }
      if (active) status = escalate(status, 'restricted');
      legs.permitZone = 'high'; // hours came from a photographed sign
    } else {
      // The common case: we know it is a permit zone, we do not know the hours.
      status = escalate(status, 'restricted');
      promptPhoto = true;

      // With no photo, show what a sign in this zone typically says so the card
      // has something actionable on it. This is the one place sample data can
      // move a verdict, so it is deliberately hobbled: the leg drops to `low`,
      // which pulls the headline down and forces the map to paint yellow instead
      // of green. "Probably fine, but go and read the sign" — never "you're
      // clear". A real photograph is still requested.
      const sampleHours = samplePermitHours(id, zones.join(','));
      const evaluated = sampleHours ? evaluateRule(sampleHours, now) : null;

      if (evaluated) {
        legs.permitZone = 'low';
        noteNextChange(
          evaluated.nextStart,
          `Permit hours (sample) ${dayOf(evaluated.nextStart, now)} ${evaluated.window}`,
        );
        if (!evaluated.activeNow) status = 'clear';
        reasons.push({
          type: 'permit_zone',
          zones,
          sample: true,
          hours: evaluated.window,
          hoursSource: 'sample',
          activeNow: evaluated.activeNow,
          buffer: permits.some((p) => p.buffer),
          ranges: permits.map((p) => `${p.low}-${p.high}`),
          detail:
            `Residential permit zone ${zones.join(', ')} — the city publishes no ` +
            `enforcement hours. SAMPLE: a sign here typically reads permit-only ` +
            `${sampleHours.label}${evaluated.activeNow ? ', which would be in effect now' : ''}. ` +
            'Photograph the real sign to replace this with the actual hours.',
        });
      } else {
        legs.permitZone = 'medium'; // zone is certain, hours are not published anywhere
        reasons.push({
          type: 'permit_zone',
          zones,
          hours: null,
          hoursSource: null,
          buffer: permits.some((p) => p.buffer),
          ranges: permits.map((p) => `${p.low}-${p.high}`),
          detail:
            `Residential permit zone ${zones.join(', ')} — posted hours unknown. ` +
            'Photograph the sign to pin down the hours for this block face.',
        });
      }
    }
  } else if (!streetExists(parsed)) {
    // Cannot tell "no permit zones on this street" from "we spelled it differently".
    legs.permitZone = 'low';
    reasons.push({
      type: 'street_not_in_permit_data',
      detail:
        `"${address}" did not match any street in the permit-zone dataset, so a ` +
        'permit zone cannot be ruled out.',
    });
  } else {
    reasons.push({
      type: 'no_permit_zone',
      detail: 'No residential permit zone covers this address range and side of the street.',
    });
  }

  // ---- 2. Street cleaning (point-in-polygon; needs a coordinate) ------------
  let sweepZone = null;
  if (lat !== null && lng !== null) {
    sweepZone = findSweepZone(lat, lng);
    const sweep = nextSweep(sweepZone, now);
    if (sweep) {
      noteNextChange(sweep.startsAt, `Cleaning ${dayOf(sweep.startsAt, now)} ${sweep.window}`);
      if (sweep.activeNow) status = escalate(status, 'restricted');
      // The date is published; the 9am-3pm window is our assumption, not a
      // published field, so this leg can never be better than medium.
      legs.streetCleaning = 'medium';
      reasons.push({
        type: 'street_cleaning',
        wardSection: sweepZone.wardSection,
        date: sweep.date,
        daysAway: sweep.daysAway,
        window: sweep.window,
        hoursAssumed: true,
        activeNow: sweep.activeNow,
        detail: sweep.activeNow
          ? `Street cleaning today, ${sweep.window} (assumed hours) — ward section ${sweepZone.wardSection}`
          : `Street cleaning ${sweep.date}${sweep.daysAway === 0 ? ' (later today)' : ''}, ${sweep.window} (assumed hours) — ward section ${sweepZone.wardSection}`,
      });
    } else if (sweepZone) {
      // Nothing scheduled, so the assumed hours never come into play.
      legs.streetCleaning = 'high';
      reasons.push({
        type: 'no_street_cleaning',
        wardSection: sweepZone.wardSection,
        detail: `No street cleaning scheduled in the next ${SWEEP_LOOKAHEAD_DAYS} days for ward section ${sweepZone.wardSection}.`,
      });
    } else {
      // Probably genuinely unswept, but we cannot verify a negative from a
      // dataset the point falls outside of.
      legs.streetCleaning = 'medium';
      reasons.push({
        type: 'outside_sweep_zones',
        detail: 'This coordinate falls outside every published street-sweeping zone.',
      });
    }
  } else {
    legs.streetCleaning = 'unknown';
    reasons.push({
      type: 'street_cleaning_unknown',
      detail:
        'Street cleaning could not be checked: it needs a coordinate, and none was ' +
        'available (set MAPBOX_TOKEN, or call with lat/lng).',
    });
  }

  // ---- 3. Street closure permits (address-range join + date window) --------
  //
  // Same shape as the permit-zone join, minus parity: a closure closes the whole
  // block. Unlike the other two legs this one has real published hours, so a
  // closure is the only dataset-only source that can say "restricted until 5pm"
  // and mean it.
  const closures = upcomingClosures(parsed, now);
  if (closures === null) {
    legs.closures = 'unknown';
    reasons.push({
      type: 'closures_unknown',
      detail:
        'Street closures could not be checked: no closure data has been synced. ' +
        'Run `npm run sync`.',
    });
  } else {
    const blocking = closures.filter(
      (c) => c.parkingImpact === 'blocks' || c.parkingImpact === 'intermittent',
    );
    const activeBlocking = blocking.filter((c) => c.activeNow);

    for (const c of blocking) {
      if (!c.activeNow) {
        noteNextChange(c.startsAt, `${closureLabel(c)} ${c.startDay}`);
      }
      if (c.activeNow && c.parkingImpact === 'blocks') status = escalate(status, 'restricted');
      reasons.push({
        type: 'street_closure',
        permitNumber: c.permitNumber,
        title: c.title,
        workType: c.workType,
        closure: c.closure,
        parkingImpact: c.parkingImpact,
        baggedMeters: c.baggedMeters,
        range: c.range,
        activeNow: c.activeNow,
        startsAt: c.startsAt,
        endsAt: c.endsAt,
        daysAway: c.daysAway,
        detail: describeClosure(c),
      });
    }

    // Sidewalk-only permits are reported rather than hidden: a user who can see
    // barricades from where they are standing should be told we know about them
    // and that they do not affect the parking lane.
    for (const c of closures.filter((c) => c.parkingImpact === 'none' && c.activeNow)) {
      reasons.push({
        type: 'sidewalk_closure',
        permitNumber: c.permitNumber,
        title: c.title,
        activeNow: true,
        detail:
          `Sidewalk closure in effect (${c.workType ?? 'permit'} ${c.permitNumber}) — ` +
          'the parking lane is not affected.',
      });
    }

    if (blocking.length === 0) {
      // Published start/end times, so nothing is assumed here — this leg gets to
      // be `high` in a way the sweep leg never can.
      legs.closures = 'high';
      reasons.push({
        type: 'no_street_closure',
        detail: `No street closure permit covers this address in the next ${CLOSURE_LOOKAHEAD_DAYS} days.`,
      });
    } else {
      // The dates are exact; what the permit does to the curb lane on the ground
      // is the city's own coarse category, so this stops short of `high`.
      legs.closures = 'medium';
    }
  }

  // ---- 4. Any other photographed sign on this block face -------------------
  for (const { rule, sign } of signRules) {
    if ((rule.applies ?? '') === 'permit_only') continue; // already handled above
    const evaluated = evaluateRule(rule, now);
    if (!evaluated) continue;
    noteNextChange(
      evaluated.nextStart,
      `${sentenceCase(evaluated.applies.replace(/_/g, ' '))} ${dayOf(evaluated.nextStart, now)} ${evaluated.window}`,
    );
    legs.postedSigns = 'high';
    if (evaluated.activeNow && evaluated.applies !== 'metered') {
      status = escalate(status, 'restricted');
    }
    reasons.push({
      type: 'posted_sign',
      applies: evaluated.applies,
      hours: evaluated.window,
      hoursSource: 'sign_photo',
      signId: sign.id,
      activeNow: evaluated.activeNow,
      detail: `Posted sign: ${evaluated.applies.replace(/_/g, ' ')} ${evaluated.window}${evaluated.activeNow ? ' — in effect now' : ''}`,
    });
  }

  // ---- 5. Meters: no dataset exists, so this is sample data or a gap -------
  //
  // Chicago's meters are run by a private concessionaire and their locations,
  // rates and hours have never been published. With SAMPLE_DATA on we show a
  // plausible stand-in, clearly tagged; with it off we say nothing is known.
  // Either way a meter never flips `legal_now` — a metered space is legal, it
  // just costs money.
  // Kept out of `legs` on purpose: `legs` feeds the confidence floor, and meters
  // are permanently unknowable, so including them would peg every verdict in the
  // city to the worst possible value forever.
  let metersLeg = 'not_covered';
  const meter = sampleMeter(parsed);
  if (meter) {
    metersLeg = 'sample';
    reasons.push({
      type: 'metered',
      sample: true,
      rate: meter.rate,
      maxHours: meter.maxHours,
      hours: meter.hours,
      payBoxId: meter.payBoxId,
      detail:
        `SAMPLE: likely metered — about $${meter.rate.toFixed(2)}/hr, ${meter.hours}, ` +
        `${meter.maxHours}hr max (${meter.zone} rate). Chicago publishes no meter ` +
        'data at all, so this is an illustrative stand-in, not a real pay box.',
    });
  } else {
    reasons.push({
      type: 'coverage_gap',
      subject: 'meters',
      detail: sampleEnabled()
        ? 'No meter expected on this block face. Chicago publishes no meter dataset, ' +
          'so that is an inference from the street, not a fact — check the pay box.'
        : 'Metered parking is not covered: Chicago publishes no meter dataset. Check ' +
          'the pay box even when this block face reads as clear.',
    });
  }

  const crowd = [...(await activeSpotReports(id)), ...sampleReportsFor(id)];
  const confidence = floorConfidence(legs);
  const minutesToChange = nextChange
    ? Math.round((Date.parse(nextChange) - Date.now()) / 60000)
    : null;

  return {
    blockfaceId: id,
    blockface: describeBlockface(id),
    address,
    location: { lat, lng, source: location.source },

    /**
     * The single merged verdict. `legal_now` resolves the three legs above into
     * the one bit a driver actually needs, and it resolves *pessimistically*:
     * anything we believe is restricted reads false, including the very common
     * "permit zone, hours not published anywhere" case.
     *
     * That asymmetry is deliberate. The two ways to be wrong do not cost the
     * same — a false "restricted" costs a walk to the next block, a false
     * "legal" costs a ticket. So the boolean takes the safe side and
     * `confidence` carries how much we actually know, rather than the boolean
     * pretending to a certainty the datasets cannot support.
     */
    legal_now: status === 'clear',
    status,
    confidence,
    confidenceByLeg: { ...legs, meters: metersLeg },

    /** ISO instant, plus the same fact as a sentence: "Cleaning Thursday 9am–3pm". */
    nextChange,
    next_change: nextChangeText,
    minutesToChange,

    /**
     * What the map should paint. Yellow covers both "legal but not for long" and
     * "legal as far as we can tell, but we cannot see the hours" — from the
     * sidewalk those are the same instruction: park, but check the sign.
     */
    band:
      status === 'restricted'
        ? 'red'
        : (minutesToChange !== null && minutesToChange <= SOON_MINUTES) || confidence === 'low'
          ? 'yellow'
          : 'green',

    promptPhoto,
    reasons,
    closures: closures ?? [],
    crowdReports: crowd,
    checkedAt: new Date().toISOString(),
  };
}
