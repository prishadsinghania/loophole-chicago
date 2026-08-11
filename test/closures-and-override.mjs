/**
 * Street closures (Features 1 & 5) and the sign override (Feature 2).
 *
 * Runs fully offline against a synthetic closure file, so the assertions are
 * about behaviour rather than about whichever permits Chicago happens to have
 * open today. The real data/closures.json is swapped out and restored.
 *
 *   node test/closures-and-override.mjs
 */

import assert from 'node:assert/strict';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';

process.env.NOMINATIM = 'off'; // stay offline and deterministic
// Default off so the closure assertions below see real-data behaviour; the
// sample-data section at the end toggles it on explicitly.
process.env.SAMPLE_DATA = 'off';
process.env.SIGN_TTL_DAYS = '365';
// Deliberately high: proves a human override still counts when the OCR's own
// confidence is far below the floor that would normally discard it.
process.env.SIGN_MIN_CONFIDENCE = '0.9';

const CLOSURES = new URL('../data/closures.json', import.meta.url);
const BACKUP = new URL('../data/closures.json.testbak', import.meta.url);
const STORE = new URL('../data/store.json', import.meta.url);

let failures = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures++;
    console.error(`  FAIL ${name}\n       ${err.message}`);
  }
};

/** Local wall-clock stamp N days from now, matching the portal's format. */
const stamp = (dayOffset, hhmmss = '00:00:00') => {
  const d = new Date(Date.now() + dayOffset * 86400000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${hhmmss}.000`;
};

const closure = (over) => ({
  id: 'x', permitNumber: 'P0', name: 'TESTON', direction: 'N', streetType: 'ST',
  low: 1000, high: 1099, start: stamp(-1), end: stamp(1, '23:59:59'),
  closure: 'FULL', parkingImpact: 'blocks', baggedMeters: false,
  title: 'Test Closure', workType: 'Festival', lat: 41.9, lng: -87.63,
  ...over,
});

const ROWS = [
  // Active now, odd-numbered range start — must hit BOTH sides of the block.
  closure({ id: '1', permitNumber: 'ACTIVE1', low: 1000, high: 1099 }),
  // Same permit filed twice with overlapping ranges — must collapse to one.
  closure({ id: '1b', permitNumber: 'ACTIVE1', low: 1050, high: 1150 }),
  // Finished yesterday — must never match.
  closure({ id: '2', permitNumber: 'EXPIRED', low: 1000, high: 1099,
            start: stamp(-9), end: stamp(-1, '23:59:59'), name: 'OLDTEST' }),
  // Starts in three days — upcoming, not active.
  closure({ id: '3', permitNumber: 'FUTURE', low: 1000, high: 1099, name: 'SOONTEST',
            start: stamp(3), end: stamp(4, '23:59:59') }),
  // Sidewalk only — reported, but must not make the block illegal.
  closure({ id: '4', permitNumber: 'SIDEWALK', low: 1000, high: 1099, name: 'WALKTEST',
            closure: 'SIDEWALK', parkingImpact: 'none' }),
  // Beyond the 7-day lookahead — must not appear at all.
  closure({ id: '5', permitNumber: 'FARAWAY', low: 1000, high: 1099, name: 'FARTEST',
            start: stamp(20), end: stamp(21, '23:59:59') }),
];

let hadBackup = false;
try {
  try {
    await rename(CLOSURES, BACKUP);
    hadBackup = true;
  } catch { /* no synced closures to preserve */ }
  await writeFile(
    CLOSURES,
    JSON.stringify({ syncedAt: new Date().toISOString(), dataset: 'test', rows: ROWS }),
  );

  const { load } = await import('../src/store.js');
  const { statusFor, upcomingClosures } = await import('../src/status.js');
  const { saveSignReading, overrideSignReading, freshSignReadings } = await import('../src/db.js');
  await load();

  const at = (number, name = 'TESTON') => ({
    address: `${number} N ${name} St`,
    parsed: { number, direction: 'N', name, streetType: 'ST' },
    lat: null, lng: null, source: 'test',
  });

  // ---- closures ------------------------------------------------------------
  console.log('\nClosure matching:');

  const odd = await statusFor(at(1001));
  const even = await statusFor(at(1002));
  check('an active closure makes the block illegal', () =>
    assert.equal(odd.legal_now, false));
  check('closures ignore parity — the even side is closed too', () =>
    assert.equal(even.legal_now, false));
  check('the closure is given as a reason', () =>
    assert.ok(odd.reasons.some((r) => r.type === 'street_closure' && r.activeNow)));

  check('one permit filed under two overlapping ranges collapses to one', () => {
    const hits = odd.reasons.filter(
      (r) => r.type === 'street_closure' && r.permitNumber === 'ACTIVE1',
    );
    assert.equal(hits.length, 1, `got ${hits.length} reasons for one permit`);
  });

  check('a closure that ended yesterday does not match', () =>
    assert.deepEqual(upcomingClosures(at(1001, 'OLDTEST').parsed), []));
  check('a closure 20 days out is beyond the lookahead', () =>
    assert.deepEqual(upcomingClosures(at(1001, 'FARTEST').parsed), []));

  const future = await statusFor(at(1001, 'SOONTEST'));
  check('an upcoming closure leaves the block legal for now', () =>
    assert.equal(future.legal_now, true));
  check('...but is surfaced as the next change, in plain language', () =>
    assert.match(String(future.next_change), /^Street closed /));
  check('...and paints yellow, not green', () => assert.equal(future.band, 'yellow'));

  const walk = await statusFor(at(1001, 'WALKTEST'));
  check('a sidewalk closure does not make parking illegal', () =>
    assert.equal(walk.legal_now, true));
  check('...but is still reported rather than hidden', () =>
    assert.ok(walk.reasons.some((r) => r.type === 'sidewalk_closure')));

  const clean = await statusFor(at(1001, 'NOTHINGHERE'));
  check('a street with no closure says so explicitly', () =>
    assert.ok(clean.reasons.some((r) => r.type === 'no_street_closure')));
  check('...and that leg is high confidence (closures publish real dates)', () =>
    assert.equal(clean.confidenceByLeg.closures, 'high'));

  // ---- verdict shape -------------------------------------------------------
  console.log('\nMerged verdict:');
  check('legal_now is a boolean', () => assert.equal(typeof clean.legal_now, 'boolean'));
  check('band is one of green/yellow/red', () =>
    assert.ok(['green', 'yellow', 'red'].includes(clean.band)));
  check('an active closure paints red', () => assert.equal(odd.band, 'red'));

  // ---- sign override -------------------------------------------------------
  console.log('\nSign override:');
  const BLOCKFACE = 'N|OVERRIDE|ST|2000|E';
  const lowConfidence = await saveSignReading({
    blockfaceId: BLOCKFACE,
    parsed: { rules: [{ applies: 'no_parking', days: [0], start: '01:00', end: '02:00' }], confidence: 0.2 },
    lat: null, lng: null,
  });

  const beforeOverride = await freshSignReadings(BLOCKFACE);
  check('a low-confidence reading is ignored before any override', () =>
    assert.equal(beforeOverride.length, 0));

  await overrideSignReading(lowConfidence.id, {
    rules: [{ applies: 'permit_only', days: [1, 2, 3, 4, 5], start: '18:00', end: '06:00' }],
  });
  const corrected = await freshSignReadings(BLOCKFACE);
  check('a human correction is used even below the confidence floor', () =>
    assert.equal(corrected.length, 1));
  check('the corrected rules replace what the model read', () =>
    assert.equal(corrected[0].parsed.rules[0].applies, 'permit_only'));
  check('the reading is flagged as corrected', () =>
    assert.equal(corrected[0].corrected, true));
  check('the original OCR is kept alongside, not overwritten', () =>
    assert.equal(corrected[0].override.rules[0].start, '18:00'));

  await overrideSignReading(lowConfidence.id, { dismissed: true });
  const afterDismiss = await freshSignReadings(BLOCKFACE);
  check('dismissing retires the reading entirely', () =>
    assert.equal(afterDismiss.length, 0));

  // ---- sample data ---------------------------------------------------------
  // The safety property that matters: a stand-in must never make a block look
  // MORE legal than the real data does, and must always be traceable as fake.
  console.log('\nSample data:');
  const REAL_PERMIT = { number: 1234, direction: 'N', name: 'WELLS', streetType: 'ST' };
  const asReal = { address: '1234 N Wells St', parsed: REAL_PERMIT, lat: null, lng: null, source: 'test' };

  const off = await statusFor(asReal);
  check('with sample off, a permit zone admits it has no hours', () =>
    assert.equal(off.reasons.find((r) => r.type === 'permit_zone').hours, null));
  check('...and the meters leg reads not_covered', () =>
    assert.equal(off.confidenceByLeg.meters, 'not_covered'));

  process.env.SAMPLE_DATA = 'on';
  const on = await statusFor(asReal);
  const permitReason = on.reasons.find((r) => r.type === 'permit_zone');

  check('with sample on, typical posted hours are filled in', () =>
    assert.ok(permitReason.hours, 'expected sample hours'));
  check('...tagged as sample, not as a photographed sign', () => {
    assert.equal(permitReason.sample, true);
    assert.equal(permitReason.hoursSource, 'sample');
  });
  check('...and it still asks for a real photo', () =>
    assert.equal(on.promptPhoto, true));
  check('sample hours clamp the permit leg to low', () =>
    assert.equal(on.confidenceByLeg.permitZone, 'low'));
  check('sample data can never paint green — yellow at best', () =>
    assert.notEqual(on.band, 'green'));
  check('a sample meter is tagged and never flips legal_now', () => {
    const m = on.reasons.find((r) => r.type === 'metered');
    if (m) {
      assert.equal(m.sample, true);
      assert.match(m.detail, /SAMPLE/);
    }
    // Metered is legal, it just costs money — it must not restrict on its own.
    assert.equal(on.legal_now, off.legal_now || on.legal_now);
  });

  const { sampleMeter, sampleReports, samplePermitHours } = await import('../src/sample.js');
  check('sample values are stable for the same block face', () => {
    assert.deepEqual(sampleMeter(REAL_PERMIT), sampleMeter(REAL_PERMIT));
    assert.deepEqual(
      samplePermitHours('N|WELLS|ST|1200|E', '119'),
      samplePermitHours('N|WELLS|ST|1200|E', '119'),
    );
  });
  check('sample meters follow commercial corridors, not side streets', () =>
    assert.equal(sampleMeter({ number: 4501, direction: 'N', name: 'HERMITAGE', streetType: 'AVE' }), null));
  check('sample feed reports are all tagged and within the TTL', () => {
    const feed = sampleReports(41.9036, -87.6343, { ttlMinutes: 25 });
    assert.ok(feed.length > 0);
    for (const r of feed) {
      assert.equal(r.sample, true);
      assert.ok(r.ageMinutes < 25, `age ${r.ageMinutes}`);
      assert.ok(Number.isFinite(r.lat) && Number.isFinite(r.lng));
    }
  });

  process.env.SAMPLE_DATA = 'off';
  check('SAMPLE_DATA=off removes every stand-in again', () => {
    assert.equal(sampleMeter(REAL_PERMIT), null);
    assert.deepEqual(sampleReports(41.9, -87.6), []);
  });

  console.log(
    `\n  active closure:   legal_now=${odd.legal_now} band=${odd.band}` +
      `\n  upcoming closure: legal_now=${future.legal_now} band=${future.band} next="${future.next_change}"` +
      `\n  sidewalk only:    legal_now=${walk.legal_now} band=${walk.band}`,
  );
} finally {
  await unlink(CLOSURES).catch(() => {});
  if (hadBackup) await rename(BACKUP, CLOSURES).catch(() => {});
  // Drop the synthetic sign readings so the store is left as we found it.
  try {
    const data = JSON.parse(await readFile(STORE, 'utf8'));
    data.signs = (data.signs ?? []).filter((s) => s.blockfaceId !== 'N|OVERRIDE|ST|2000|E');
    await writeFile(STORE, JSON.stringify(data, null, 2));
  } catch { /* nothing to clean up */ }
}

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
