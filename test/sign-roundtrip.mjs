/**
 * End-to-end test of the sign-OCR loop against a stub Messages API.
 *
 * Runs offline and needs no Anthropic credentials. It asserts the two things
 * that actually matter and that a unit test of readSign() alone would miss:
 *
 *   1. The exact request shape we send Anthropic (model id, vision block,
 *      structured-output schema, thinking, fallbacks + beta header). A typo in
 *      a parameter name here is otherwise a 400 you only see in production.
 *   2. That an OCR'd sign genuinely changes the verdict for its block face —
 *      "permit zone, hours unknown" (promptPhoto: true) becomes a real
 *      hours-bearing answer at high confidence.
 *
 *   node test/sign-roundtrip.mjs
 */

import { createServer } from 'node:http';
import assert from 'node:assert/strict';

const PORT = 4599;
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${PORT}`;
process.env.ANTHROPIC_API_KEY = 'sk-ant-stub-key-for-offline-test';
// Keep the test's writes out of the real store.
process.env.SIGN_TTL_DAYS = '365';
// The keyless Nominatim fallback would otherwise make this suite hit the
// network, which costs it both its offline guarantee and its determinism — and
// it would silently supply the coordinate the "no coordinate" cases below exist
// to test the absence of. Mapbox is opt-in via a token, so only this needs
// turning off.
process.env.NOMINATIM = 'off';
// This suite is about what the real datasets support. Sample data deliberately
// fills the "permit zone, hours unknown" gap these assertions are built on, so
// it is off here and covered separately in closures-and-override.mjs.
process.env.SAMPLE_DATA = 'off';

const captured = [];

/** A sign reading the model would plausibly return: permit-only 6pm–6am, Mon–Fri. */
const MODEL_OUTPUT = {
  is_parking_sign: true,
  sign_type: 'permit_zone',
  zone: '119',
  rules: [
    {
      applies: 'permit_only',
      days: [1, 2, 3, 4, 5],
      start: '18:00',
      end: '06:00',
      limit_minutes: null,
    },
  ],
  raw_text: 'PERMIT PARKING ONLY 6PM TO 6AM MON-FRI ZONE 119',
  confidence: 0.93,
  notes: 'Single panel, fully legible.',
};

const stub = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    captured.push({
      url: req.url,
      headers: req.headers,
      body: JSON.parse(body || '{}'),
    });
    const payload = {
      id: 'msg_stub_0001',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5',
      content: [{ type: 'text', text: JSON.stringify(MODEL_OUTPUT) }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1820, output_tokens: 140 },
    };
    const json = JSON.stringify(payload);
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(json),
      'request-id': 'req_stub_0001',
    });
    res.end(json);
  });
});

await new Promise((r) => stub.listen(PORT, '127.0.0.1', r));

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

try {
  const { load } = await import('../src/store.js');
  const { resolveLocation } = await import('../src/geocode.js');
  const { readSign } = await import('../src/sign.js');
  const { statusFor } = await import('../src/status.js');

  await load();

  const ADDRESS = '1234 N Wells St';
  const location = await resolveLocation({ address: ADDRESS });

  // ---- Before the photo: permit zone with no hours -------------------------
  const before = await statusFor(location);
  console.log('\nBefore the photo:');
  check('is a permit zone', () =>
    assert.ok(before.reasons.some((r) => r.type === 'permit_zone')));
  check('hours are unknown', () =>
    assert.equal(before.reasons.find((r) => r.type === 'permit_zone').hours, null));
  check('asks for a photo', () => assert.equal(before.promptPhoto, true));
  check('permit leg is medium (zone certain, hours are not)', () =>
    assert.equal(before.confidenceByLeg.permitZone, 'medium'));

  // ---- Read the sign ------------------------------------------------------
  // 1x1 transparent PNG — the stub does not look at the pixels.
  const PNG_1PX =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYGD4DwABBAEAX+d2vQAAAABJRU5ErkJggg==';
  const result = await readSign({
    image: `data:image/png;base64,${PNG_1PX}`,
    location,
  });

  console.log('\nRequest we sent Anthropic:');
  const [call] = captured;
  check('exactly one API call', () => assert.equal(captured.length, 1));
  check('hits the beta messages endpoint', () =>
    assert.match(call.url, /^\/v1\/messages\?beta=true/));
  check('model is claude-opus-5', () => assert.equal(call.body.model, 'claude-opus-5'));
  check('adaptive thinking', () =>
    assert.deepEqual(call.body.thinking, { type: 'adaptive' }));
  check('effort is set inside output_config', () =>
    assert.equal(call.body.output_config.effort, 'high'));
  check('structured output schema is attached', () => {
    assert.equal(call.body.output_config.format.type, 'json_schema');
    assert.equal(call.body.output_config.format.schema.additionalProperties, false);
    assert.ok(call.body.output_config.format.schema.required.includes('rules'));
  });
  check('refusal fallbacks opted in', () => {
    assert.equal(call.body.fallbacks, 'default');
    assert.ok(
      String(call.headers['anthropic-beta']).includes('server-side-fallback-2026-07-01'),
      `anthropic-beta header was "${call.headers['anthropic-beta']}"`,
    );
  });
  check('image sent as a base64 vision block', () => {
    const img = call.body.messages[0].content.find((b) => b.type === 'image');
    assert.equal(img.source.type, 'base64');
    assert.equal(img.source.media_type, 'image/png');
    assert.equal(img.source.data, PNG_1PX);
  });
  check('max_tokens leaves room for thinking', () =>
    assert.ok(call.body.max_tokens >= 8000, `max_tokens=${call.body.max_tokens}`));

  console.log('\nStored reading:');
  check('parsed the model output', () => assert.equal(result.parsed.zone, '119'));
  check('stored against the right block face', () =>
    assert.equal(result.saved.blockfaceId, 'N|WELLS|ST|1200|E'));

  // ---- After the photo: the verdict now carries real hours -----------------
  const after = await statusFor(location);
  console.log('\nAfter the photo:');
  const permitReason = after.reasons.find((r) => r.type === 'permit_zone');
  check('hours now known', () => assert.equal(permitReason.hours, '6pm–6am'));
  check('hours attributed to the photo', () =>
    assert.equal(permitReason.hoursSource, 'sign_photo'));
  check('permit leg upgraded to high', () =>
    assert.equal(after.confidenceByLeg.permitZone, 'high'));
  check('no longer asks for a photo', () => assert.equal(after.promptPhoto, false));
  check('a next change time is known', () => assert.ok(after.nextChange));
  // Address-only, so street cleaning was never checked. The headline number is
  // the floor across legs, so it must NOT claim high just because permit did.
  check('street-cleaning leg is unknown without a coordinate', () =>
    assert.equal(after.confidenceByLeg.streetCleaning, 'unknown'));
  check('headline confidence is the floor, not the permit leg', () =>
    assert.equal(after.confidence, 'low'));

  // ---- With a coordinate, the sweep leg is checked and the floor rises ------
  const located = await resolveLocation({
    address: ADDRESS,
    lat: 41.9036,
    lng: -87.6343,
  });
  const withCoord = await statusFor(located);
  console.log('\nWith a coordinate supplied:');
  check('street cleaning actually checked', () =>
    assert.notEqual(withCoord.confidenceByLeg.streetCleaning, 'unknown'));
  check('headline confidence rises above low', () =>
    assert.ok(['medium', 'high'].includes(withCoord.confidence), withCoord.confidence));
  check('permit leg still high from the photo', () =>
    assert.equal(withCoord.confidenceByLeg.permitZone, 'high'));

  console.log(
    `\n  before photo:  ${before.status}/${before.confidence}  legs=${JSON.stringify(before.confidenceByLeg)}` +
      `\n  after photo:   ${after.status}/${after.confidence}  legs=${JSON.stringify(after.confidenceByLeg)}` +
      `\n  + coordinate:  ${withCoord.status}/${withCoord.confidence}  legs=${JSON.stringify(withCoord.confidenceByLeg)}` +
      `\n  permit detail: ${permitReason.detail}` +
      `\n  next change:   ${withCoord.nextChange}`,
  );
} finally {
  // Undo the store writes so the test leaves no residue.
  const { readFile, writeFile } = await import('node:fs/promises');
  const path = new URL('../data/store.json', import.meta.url);
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    data.signs = data.signs.filter((s) => s.parsed?.raw_text !== MODEL_OUTPUT.raw_text);
    await writeFile(path, JSON.stringify(data, null, 2));
  } catch {
    /* nothing to clean up */
  }
  stub.close();
}

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
