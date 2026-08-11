/**
 * Read a photographed parking sign with Claude vision.
 *
 * This is not a nice-to-have fallback. Neither Chicago dataset publishes
 * enforcement *hours* — the permit-zone table has no hours column at all, and
 * the sweep dataset has dates but not times. Those hours exist only as text on
 * the physical sign. So this module is the only path by which Curb can ever say
 * "restricted starting 6pm" instead of "permit zone, hours unknown".
 *
 * The result is stored against the block face (see db.js), so the second person
 * to park on that block inherits the first person's photo.
 *
 * The Anthropic SDK is imported lazily so the rest of the server runs with zero
 * npm installs; only this endpoint needs it.
 */

import { blockfaceId } from './blockface.js';
import { saveSignReading } from './db.js';

const MODEL = 'claude-opus-5';
const SUPPORTED_MEDIA = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

/**
 * Structured-output schema. Constrained to what the Messages API supports:
 * types, enums, and `additionalProperties: false` — no numeric min/max, no
 * string length limits (those are silently unsupported and would be rejected).
 */
const SIGN_SCHEMA = {
  type: 'object',
  properties: {
    is_parking_sign: {
      type: 'boolean',
      description: 'False if the image is not a parking regulation sign at all.',
    },
    sign_type: {
      type: 'string',
      enum: [
        'permit_zone',
        'street_cleaning',
        'no_parking',
        'no_standing',
        'time_limit',
        'metered',
        'loading_zone',
        'temporary_construction',
        'temporary_event',
        'other',
      ],
    },
    zone: {
      type: ['string', 'null'],
      description: 'Residential permit zone number if printed on the sign, else null.',
    },
    rules: {
      type: 'array',
      description:
        'One entry per distinct time window on the sign. A sign with two ' +
        'stacked panels produces two entries.',
      items: {
        type: 'object',
        properties: {
          applies: {
            type: 'string',
            enum: ['no_parking', 'permit_only', 'metered', 'time_limited', 'no_standing'],
          },
          days: {
            type: 'array',
            description:
              'Days the window applies, 0=Sunday through 6=Saturday. ' +
              'Empty array means every day.',
            items: { type: 'integer' },
          },
          start: { type: 'string', description: '24-hour local start time, "HH:MM".' },
          end: { type: 'string', description: '24-hour local end time, "HH:MM".' },
          limit_minutes: {
            type: ['integer', 'null'],
            description: 'Time limit in minutes if the sign states one, else null.',
          },
        },
        required: ['applies', 'days', 'start', 'end', 'limit_minutes'],
        additionalProperties: false,
      },
    },
    raw_text: {
      type: 'string',
      description: 'Every word visible on the sign, transcribed verbatim.',
    },
    confidence: {
      type: 'number',
      description: '0 to 1. Be strict: below 0.5 if the sign is blurry, cropped, or ambiguous.',
    },
    notes: {
      type: 'string',
      description: 'Anything a driver needs that does not fit the fields above.',
    },
  },
  required: ['is_parking_sign', 'sign_type', 'zone', 'rules', 'raw_text', 'confidence', 'notes'],
  additionalProperties: false,
};

const SYSTEM = `You read photographs of Chicago parking signs and convert them into machine-readable rules. A driver will decide whether to park based on your output, so a confident wrong answer costs them a ticket or a tow.

Rules:
- Transcribe only what is actually legible. Never infer a time, day, or zone number that is not printed on the sign.
- Convert all times to 24-hour "HH:MM" in local time. "6PM" is "18:00". "MIDNIGHT" is "00:00".
- A window that crosses midnight (e.g. 6PM TO 6AM) is one rule with start "18:00" and end "06:00".
- "MON-FRI" is days [1,2,3,4,5]. "SCHOOL DAYS" is [1,2,3,4,5] with a note. A sign with no day restriction gets an empty days array.
- Signs frequently stack several panels on one post. Emit one rule per panel.
- If the sign is partly obscured, cropped, or too blurry to read a specific field, lower your confidence and say exactly which part you could not read in notes. Do not guess to fill the schema.
- If the image is not a parking sign, set is_parking_sign to false and confidence to 0.`;

let clientPromise = null;

async function getClient() {
  if (!clientPromise) {
    clientPromise = (async () => {
      let Anthropic;
      try {
        ({ default: Anthropic } = await import('@anthropic-ai/sdk'));
      } catch {
        throw Object.assign(
          new Error(
            'Sign OCR needs the Anthropic SDK. Run `npm install` (it is the ' +
              "project's only dependency; every other endpoint works without it).",
          ),
          { status: 503 },
        );
      }
      // A bare constructor also picks up an `ant auth login` profile, so we do
      // not require ANTHROPIC_API_KEY to be set explicitly.
      return new Anthropic();
    })();
  }
  return clientPromise;
}

/** Accepts a raw base64 string or a full `data:image/png;base64,...` URL. */
export function parseImageInput(image, mediaTypeHint) {
  const dataUrl = /^data:([\w./+-]+);base64,(.*)$/s.exec(String(image ?? '').trim());
  const mediaType = (dataUrl ? dataUrl[1] : mediaTypeHint) || 'image/jpeg';
  const data = (dataUrl ? dataUrl[2] : String(image ?? '')).replace(/\s+/g, '');
  if (!data) throw Object.assign(new Error('No image data provided.'), { status: 400 });
  if (!SUPPORTED_MEDIA.has(mediaType)) {
    throw Object.assign(
      new Error(
        `Unsupported media type "${mediaType}". Use one of: ${[...SUPPORTED_MEDIA].join(', ')}.`,
      ),
      { status: 400 },
    );
  }
  return { mediaType, data };
}

/**
 * OCR a sign photo and, when a location is supplied, persist the reading against
 * that block face so later lookups on the same block get real hours.
 */
export async function readSign({ image, mediaType, location, save = true }) {
  const { mediaType: media, data } = parseImageInput(image, mediaType);
  const client = await getClient();

  const contextLine = location?.address
    ? `The photo was taken at ${location.address}.`
    : 'The photo location is unknown.';

  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    // Adaptive thinking is on by default on Opus 5; stated explicitly because
    // sign layouts are genuinely ambiguous and worth reasoning through.
    thinking: { type: 'adaptive' },
    output_config: {
      effort: 'high',
      format: { type: 'json_schema', schema: SIGN_SCHEMA },
    },
    // Opus 5's safety classifiers can decline a request; `fallbacks: "default"`
    // re-serves it on Anthropic's recommended fallback inside the same call
    // rather than handing us a dead response.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: SYSTEM,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: media, data } },
          {
            type: 'text',
            text: `Read this parking sign. ${contextLine}`,
          },
        ],
      },
    ],
  });

  if (response.stop_reason === 'refusal') {
    const category = response.stop_details?.category ?? 'unspecified';
    throw new Error(`The model declined to process this image (category: ${category}).`);
  }
  if (response.stop_reason === 'max_tokens') {
    throw new Error('The response was truncated before a complete reading was produced.');
  }

  const textBlock = response.content.find((b) => b.type === 'text');
  if (!textBlock) throw new Error('No text content returned by the model.');

  let parsed;
  try {
    parsed = JSON.parse(textBlock.text);
  } catch {
    throw new Error('Model output was not valid JSON despite the schema constraint.');
  }

  if (parsed.is_parking_sign === false) {
    return { parsed, saved: null, usage: response.usage, servedBy: response.model };
  }

  let saved = null;
  if (save && location?.parsed) {
    saved = await saveSignReading({
      blockfaceId: blockfaceId(location.parsed),
      parsed,
      lat: location.lat,
      lng: location.lng,
      photoNote: parsed.notes ?? null,
    });
  }

  return { parsed, saved, usage: response.usage, servedBy: response.model };
}
