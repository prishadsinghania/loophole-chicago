/**
 * Chicago-local time helpers.
 *
 * Everything user-facing here is a wall-clock fact about a street sign, so all
 * date math runs in America/Chicago regardless of where the server lives. Do not
 * swap these for plain Date arithmetic — a UTC server would put street cleaning
 * on the wrong day for five hours out of every twenty-four.
 */

const TZ = 'America/Chicago';

const PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hour12: false,
});

const OFFSET = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  timeZoneName: 'shortOffset',
});

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Chicago-local calendar/clock fields for an instant (default: now). */
export function chicagoParts(date = new Date()) {
  const out = {};
  for (const p of PARTS.formatToParts(date)) {
    if (p.type !== 'literal') out[p.type] = p.value;
  }
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    weekday: WEEKDAYS[out.weekday],
    minutesOfDay: (Number(out.hour) % 24) * 60 + Number(out.minute),
  };
}

/** Minutes east of UTC for Chicago at a given instant (e.g. -300 during CDT). */
function offsetMinutes(date) {
  for (const p of OFFSET.formatToParts(date)) {
    if (p.type !== 'timeZoneName') continue;
    const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(p.value);
    if (!m) return 0;
    const sign = m[1] === '-' ? -1 : 1;
    return sign * (Number(m[2]) * 60 + Number(m[3] ?? 0));
  }
  return 0;
}

/**
 * A Chicago wall-clock time → the corresponding UTC instant.
 * Resolved in two passes so DST transition days land on the right offset.
 */
export function chicagoToUtc(year, month, day, hour = 0, minute = 0) {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  let instant = new Date(naive - offsetMinutes(new Date(naive)) * 60000);
  instant = new Date(naive - offsetMinutes(instant) * 60000);
  return instant;
}

/** Chicago-local calendar date advanced by n days, as {year, month, day, weekday}. */
export function addDays({ year, month, day }, n) {
  const d = new Date(Date.UTC(year, month - 1, day + n));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
  };
}

export function isoDate({ year, month, day }) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function formatClock(minutesOfDay) {
  const h = Math.floor(minutesOfDay / 60) % 24;
  const m = minutesOfDay % 60;
  const suffix = h < 12 ? 'am' : 'pm';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${h12}${suffix}` : `${h12}:${String(m).padStart(2, '0')}${suffix}`;
}

/**
 * A Chicago wall-clock stamp, "YYYY-MM-DDTHH:MM". This is the form closure
 * permit dates are compared against — see the note in store.js on why those are
 * never parsed into an instant.
 */
export function localStamp(parts = chicagoParts()) {
  return (
    `${isoDate(parts)}T` +
    `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`
  );
}

const WEEKDAY_NAMES = [
  'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
];
const MONTH_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

/** Whole days from `now`'s calendar date to `target`'s, in Chicago-local terms. */
export function daysBetween(now, target) {
  const a = Date.UTC(now.year, now.month - 1, now.day);
  const b = Date.UTC(target.year, target.month - 1, target.day);
  return Math.round((b - a) / 86400000);
}

/**
 * A day the way a person standing on the sidewalk would say it: "today",
 * "tomorrow", "Thursday" inside the coming week, and a date past that. Beyond
 * about a week a weekday name stops being useful and starts being ambiguous.
 */
export function describeDay(target, now = chicagoParts()) {
  const away = daysBetween(now, target);
  if (away === 0) return 'today';
  if (away === 1) return 'tomorrow';
  if (away > 1 && away <= 6) {
    const weekday = target.weekday ?? addDays(target, 0).weekday;
    return WEEKDAY_NAMES[weekday];
  }
  if (away === -1) return 'yesterday';
  return `${MONTH_NAMES[target.month - 1]} ${target.day}`;
}

export function parseClock(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? '').trim());
  if (!m) return null;
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  return minutes >= 0 && minutes <= 24 * 60 ? minutes : null;
}
