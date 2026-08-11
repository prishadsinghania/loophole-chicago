/**
 * Move-your-car worker.
 *
 * One process-wide tick over every saved spot, not a timer per user — a cron
 * job per parked car is the shape that stops scaling first. Each spot's next
 * restriction is recomputed from the same three sources the status endpoint
 * uses, so a notification can never disagree with what the app shows.
 *
 * Fired notifications are recorded on the spot record (keyed by
 * "<trigger>:<iso>:<lead>"), so a restart cannot double-push.
 */

import { activeSpots, markNotified } from './db.js';
import { parseBlockfaceId, describeBlockface, parseAddress } from './blockface.js';
import { findSweepZone } from './store.js';
import { nextSweep, upcomingClosures } from './status.js';
import { freshSignReadings } from './db.js';
import { chicagoParts } from './time.js';

function leads(env, fallback) {
  return (env ?? fallback)
    .split(',')
    .map((n) => Number(n.trim()))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => b - a);
}

/** Minutes before a restriction starts at which to warn. */
const LEAD_MINUTES = leads(process.env.NOTIFY_LEADS, '120,30');

/**
 * Closures get their own, much longer leads. Street cleaning and permit hours
 * repeat weekly and a driver can act on two hours' notice; a closure permit is a
 * one-off that can run for days and is known about weeks ahead, so a warning
 * that arrives 30 minutes before the barricades go up is worth very little. Two
 * days out is enough time to move the car on your own schedule.
 */
const CLOSURE_LEAD_MINUTES = leads(process.env.NOTIFY_CLOSURE_LEADS, '2880,1440,120');

const LEADS_BY_TRIGGER = (trigger) =>
  trigger === 'street_closure' ? CLOSURE_LEAD_MINUTES : LEAD_MINUTES;

/**
 * The address to run the closure range-join against. The saved address is exact
 * and therefore preferred; the block-face id only narrows to a hundred-block, so
 * it falls back to a representative number on the correct side.
 */
function addressParts(spot) {
  const fromAddress = spot.address ? parseAddress(spot.address) : null;
  if (fromAddress) return fromAddress;
  const b = parseBlockfaceId(spot.blockfaceId);
  if (!b) return null;
  return {
    number: b.hundred + (b.parity === 'O' ? 1 : 2),
    direction: b.direction,
    name: b.name,
    streetType: b.streetType,
  };
}

/** "45 min" / "3 hours" / "2 days" — closure leads reach 48h, where minutes read as noise. */
function formatLead(minutes) {
  if (minutes < 90) return `${minutes} min`;
  if (minutes < 36 * 60) {
    const hours = Math.round(minutes / 60);
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }
  const days = Math.round(minutes / 1440);
  return `${days} day${days === 1 ? '' : 's'}`;
}

/**
 * All upcoming restriction starts for one saved spot.
 * @returns {Array<{trigger, startsAt, detail}>}
 */
export async function upcomingFor(spot, now = new Date()) {
  const events = [];

  if (spot.lat !== null && spot.lng !== null) {
    const zone = findSweepZone(spot.lat, spot.lng);
    const sweep = nextSweep(zone, chicagoParts(now));
    if (sweep) {
      events.push({
        trigger: 'street_cleaning',
        startsAt: sweep.startsAt,
        detail:
          `Street cleaning on ${describeBlockface(spot.blockfaceId)} ` +
          `${sweep.date} at ${sweep.window.split('–')[0]} (assumed hours).`,
      });
    }
  }

  // Street closures (Feature 5). Two distinct cases, and the second is the one
  // that matters: a closure that is *already active* when the car is parked
  // inside it. That has no future start to count down to, so a lead-time-only
  // worker would never say anything at all — the car just gets towed. It is
  // reported with `startsAt: now` so it fires on the next tick.
  const parts = addressParts(spot);
  if (parts) {
    const relevant = (upcomingClosures(parts, chicagoParts(now)) ?? []).filter(
      (c) => c.parkingImpact !== 'none',
    );
    const where = describeBlockface(spot.blockfaceId);

    // Busy blocks carry several concurrent permits — 401 S Canal has four. Those
    // are four rows but one instruction, so they collapse into a single push.
    // Waking someone four times to tell them the same thing is how an app gets
    // its notifications turned off.
    const active = relevant.filter((c) => c.activeNow);
    if (active.length > 0) {
      const lead = active[0];
      const others = active.length - 1;
      events.push({
        trigger: 'street_closure',
        startsAt: new Date(now.getTime() + 60000).toISOString(),
        urgent: true,
        // Keyed on the permit numbers so the dedupe key stays stable across
        // ticks but still changes if a genuinely new permit starts.
        dedupeOn: active.map((c) => c.permitNumber).join(','),
        detail:
          `A street closure is in effect on ${where} right now ` +
          `(${lead.title ?? lead.workType ?? 'permit'} ${lead.permitNumber}` +
          `${others > 0 ? ` and ${others} other permit${others === 1 ? '' : 's'}` : ''}), ` +
          `through ${lead.endDay}.`,
      });
    }

    for (const c of relevant.filter((c) => !c.activeNow && c.startsAt)) {
      events.push({
        trigger: 'street_closure',
        startsAt: c.startsAt,
        detail:
          `${c.title ?? c.workType ?? 'A permitted closure'} closes ${where} ` +
          `starting ${c.startDay} (permit ${c.permitNumber}).`,
      });
    }
  }

  // Meter expiry only exists if the driver entered it — there is no meter dataset.
  if (spot.meterExpiresAt) {
    events.push({
      trigger: 'meter_expiry',
      startsAt: spot.meterExpiresAt,
      detail: `Your meter expires at ${spot.meterExpiresAt}.`,
    });
  }

  // Permit hours are only knowable from a photographed sign on this block face.
  for (const sign of await freshSignReadings(spot.blockfaceId)) {
    for (const rule of sign.parsed?.rules ?? []) {
      const start = /^(\d{1,2}):(\d{2})$/.exec(String(rule.start ?? ''));
      if (!start) continue;
      const parts = chicagoParts(now);
      const days =
        Array.isArray(rule.days) && rule.days.length ? rule.days : [0, 1, 2, 3, 4, 5, 6];
      // Find the next occurrence within a week.
      for (let i = 0; i <= 7; i++) {
        const probe = new Date(now.getTime() + i * 86400000);
        const p = chicagoParts(probe);
        if (!days.includes(p.weekday)) continue;
        const startMinutes = Number(start[1]) * 60 + Number(start[2]);
        if (i === 0 && parts.minutesOfDay >= startMinutes) continue;
        const { chicagoToUtc } = await import('./time.js');
        events.push({
          trigger: `sign:${rule.applies ?? 'no_parking'}`,
          startsAt: chicagoToUtc(
            p.year,
            p.month,
            p.day,
            Number(start[1]),
            Number(start[2]),
          ).toISOString(),
          detail:
            `${(rule.applies ?? 'no parking').replace(/_/g, ' ')} begins at ${rule.start} ` +
            `on ${describeBlockface(spot.blockfaceId)} (from a photographed sign).`,
        });
        break;
      }
    }
  }

  return events.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

/**
 * One pass. Returns the notifications that fired, so a caller can push them
 * however it likes (APNs, FCM, email, a websocket).
 */
export async function tick({ now = new Date(), deliver } = {}) {
  const fired = [];
  for (const spot of await activeSpots()) {
    if (!parseBlockfaceId(spot.blockfaceId)) continue;
    for (const event of await upcomingFor(spot, now)) {
      const startsAt = Date.parse(event.startsAt);
      if (!Number.isFinite(startsAt) || startsAt <= now.getTime()) continue;
      const minutesAway = Math.round((startsAt - now.getTime()) / 60000);

      for (const lead of LEADS_BY_TRIGGER(event.trigger)) {
        if (minutesAway > lead) continue;
        // An already-active closure is deduplicated on the permit's own end date
        // rather than on `startsAt`, which is "a minute from now" and would
        // otherwise mint a fresh key — and a fresh push — on every single tick.
        const dedupe = event.urgent
          ? `${event.trigger}:active:${event.dedupeOn ?? event.detail}`
          : `${event.trigger}:${event.startsAt}:${lead}`;
        // markNotified is atomic within the write queue and returns false if the
        // key was already present, which is what makes restarts safe.
        if (!(await markNotified(spot.id, dedupe))) continue;
        const notification = {
          spotId: spot.id,
          userId: spot.userId,
          blockfaceId: spot.blockfaceId,
          trigger: event.trigger,
          leadMinutes: lead,
          minutesAway,
          startsAt: event.startsAt,
          urgent: Boolean(event.urgent),
          message: event.urgent
            ? `Move your car now — ${event.detail}`
            : `Move your car in about ${formatLead(minutesAway)} — ${event.detail}`,
        };
        fired.push(notification);
        if (deliver) await deliver(notification);
        break; // one notification per event per tick
      }
    }
  }
  return fired;
}

export function startWorker({ intervalMinutes = 15, deliver } = {}) {
  const run = async () => {
    try {
      const fired = await tick({ deliver });
      for (const n of fired) console.log(`[notify] ${n.message}`);
    } catch (err) {
      console.error(`[notify] tick failed: ${err.message}`);
    }
  };
  run();
  const handle = setInterval(run, intervalMinutes * 60000);
  handle.unref?.();
  return () => clearInterval(handle);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { load } = await import('./store.js');
  await load();
  const fired = await tick();
  if (fired.length === 0) console.log('No notifications due.');
  for (const n of fired) console.log(n.message);
}
