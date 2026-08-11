/**
 * Block-face identity.
 *
 * Everything in Curb is keyed to a *block face*, not a neighborhood, not a ward,
 * not a ward section. A block face is one side of one block:
 *
 *     S | VINCENNES | AVE | 11000 | O
 *     ^        ^        ^      ^     ^
 *   dir      name     type  hundred parity
 *
 * Why this granularity: Chicago's grid runs 100 address numbers per physical
 * block (800 per mile), so the hundred-block *is* the block. And the Parking
 * Permit Zones dataset only ever carries parity `O` or `E` — never "both" — so
 * restrictions are inherently per-side. A block face is therefore the finest
 * unit the source data can actually support, and the coarsest one that is still
 * always correct to share between two users standing in the same place.
 *
 * Note the distinction between *identity* and *truth*:
 *   - The block face is the cache/report/notification key (this file).
 *   - Permit legality is decided by the exact address range on the row
 *     (11027-11033), which may cover only part of a block face. See status.js.
 */

const DIRECTIONS = new Map([
  ['N', 'N'], ['NORTH', 'N'],
  ['S', 'S'], ['SOUTH', 'S'],
  ['E', 'E'], ['EAST', 'E'],
  ['W', 'W'], ['WEST', 'W'],
]);

/**
 * Street-type synonyms → the abbreviation the Chicago portal uses.
 * The portal's own distinct values are: AVE ST PL RD BLVD DR CT PKWY TER LN WAY.
 * Everything else here exists to normalize what a geocoder hands back.
 */
const STREET_TYPES = new Map([
  ['AVE', 'AVE'], ['AV', 'AVE'], ['AVEN', 'AVE'], ['AVENUE', 'AVE'],
  ['ST', 'ST'], ['STR', 'ST'], ['STREET', 'ST'],
  ['PL', 'PL'], ['PLACE', 'PL'],
  ['RD', 'RD'], ['ROAD', 'RD'],
  ['BLVD', 'BLVD'], ['BLV', 'BLVD'], ['BOUL', 'BLVD'], ['BOULEVARD', 'BLVD'],
  ['DR', 'DR'], ['DRV', 'DR'], ['DRIVE', 'DR'],
  ['CT', 'CT'], ['COURT', 'CT'],
  ['PKWY', 'PKWY'], ['PKY', 'PKWY'], ['PARKWAY', 'PKWY'], ['PWY', 'PKWY'],
  ['TER', 'TER'], ['TERR', 'TER'], ['TERRACE', 'TER'],
  ['LN', 'LN'], ['LANE', 'LN'],
  ['WAY', 'WAY'], ['WY', 'WAY'],
  ['SQ', 'SQ'], ['SQUARE', 'SQ'],
  ['PLZ', 'PLZ'], ['PLAZA', 'PLZ'],
  ['EXPY', 'EXPY'], ['EXPRESSWAY', 'EXPY'],
  ['HWY', 'HWY'], ['HIGHWAY', 'HWY'],
  ['CRES', 'CRES'], ['CRESCENT', 'CRES'],
]);

/**
 * Street names that geocoders spell differently than the portal does.
 * Left side is the normalized geocoder form; right side is the portal's.
 * Extend this as you find mismatches — a miss here reads as "no permit zone",
 * which is the dangerous direction to be wrong in.
 */
const NAME_ALIASES = new Map([
  ['MARTIN LUTHER KING', 'DR MARTIN LUTHER KING'],
  ['MARTIN LUTHER KING JR', 'DR MARTIN LUTHER KING'],
  ['MLK', 'DR MARTIN LUTHER KING'],
  ['DR MARTIN LUTHER KING JR', 'DR MARTIN LUTHER KING'],
]);

const ORDINAL = /^(\d+)(ST|ND|RD|TH)$/;

/** Uppercase, drop punctuation, collapse whitespace. */
export function normalizeToken(s) {
  return String(s ?? '')
    .toUpperCase()
    .replace(/[.,'`’]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeName(name) {
  let n = normalizeToken(name).replace(/^DR\s+/, 'DR ');
  // Numbered streets: the portal writes them bare ("55" not "55TH").
  const parts = n.split(' ').map((t) => {
    const m = ORDINAL.exec(t);
    return m ? m[1] : t;
  });
  n = parts.join(' ');
  return NAME_ALIASES.get(n) ?? n;
}

export function normalizeDirection(d) {
  return DIRECTIONS.get(normalizeToken(d)) ?? null;
}

export function normalizeStreetType(t) {
  return STREET_TYPES.get(normalizeToken(t)) ?? null;
}

export function parityOf(number) {
  return Number(number) % 2 === 1 ? 'O' : 'E';
}

export function hundredBlockOf(number) {
  return Math.floor(Number(number) / 100) * 100;
}

/**
 * Parse "11029 S Vincennes Ave" (or a full geocoder place_name) into components.
 * Returns null when there is no leading house number — without one we cannot
 * place the point on a block face, and guessing would be worse than admitting it.
 */
export function parseAddress(input) {
  const head = String(input ?? '').split(',')[0];
  const cleaned = normalizeToken(head);
  if (!cleaned) return null;

  const tokens = cleaned.split(' ');
  const numMatch = /^(\d+)/.exec(tokens[0]);
  if (!numMatch) return null;

  const number = Number(numMatch[1]);
  let rest = tokens.slice(1);
  if (rest.length === 0) return null;

  // Leading direction (Chicago addresses effectively always carry one).
  let direction = normalizeDirection(rest[0]);
  if (direction) rest = rest.slice(1);

  // Trailing street type.
  //
  // Deliberately NO post-directional stripping here. Chicago addresses put the
  // directional before the name, so a trailing direction word is part of the
  // name, not a suffix: "N Lincoln Park West" and "E Avenue N" are both real
  // streets whose last token would be eaten by such a rule — producing a name
  // the permit dataset has never heard of, which reads to the user as "no
  // permit zone here". That is the one direction we must not be wrong in.
  let streetType = null;
  if (rest.length > 1) {
    const maybe = normalizeStreetType(rest[rest.length - 1]);
    if (maybe) {
      streetType = maybe;
      rest = rest.slice(0, -1);
    }
  }

  const name = normalizeName(rest.join(' '));
  if (!name) return null;

  return { number, direction, name, streetType };
}

/**
 * The canonical block-face key. Stable, human-readable, and safe in a URL path
 * once encoded. Any two callers standing on the same side of the same block
 * derive the same string.
 */
export function blockfaceId({ direction, name, streetType, number }) {
  return [
    direction ?? '?',
    name,
    streetType ?? '?',
    hundredBlockOf(number),
    parityOf(number),
  ].join('|');
}

export function parseBlockfaceId(id) {
  const [direction, name, streetType, hundred, parity] = String(id).split('|');
  if (!name || hundred === undefined) return null;
  return {
    direction: direction === '?' ? null : direction,
    name,
    streetType: streetType === '?' ? null : streetType,
    hundred: Number(hundred),
    parity,
  };
}

/** Human label for a block face, e.g. "11000 block of S Vincennes Ave (odd side)". */
export function describeBlockface(id) {
  const b = parseBlockfaceId(id);
  if (!b) return String(id);
  const street = [b.direction, b.name, b.streetType].filter(Boolean).join(' ');
  const side = b.parity === 'O' ? 'odd side' : 'even side';
  return `${b.hundred} block of ${street} (${side})`;
}

/** A representative address for a block face — used for forward geocoding. */
export function representativeAddress(id) {
  const b = parseBlockfaceId(id);
  if (!b) return null;
  const houseNumber = b.hundred + (b.parity === 'O' ? 1 : 2);
  const street = [b.direction, b.name, b.streetType].filter(Boolean).join(' ');
  return `${houseNumber} ${street}, Chicago, IL`;
}
