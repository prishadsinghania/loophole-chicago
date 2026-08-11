/**
 * Curb HTTP API. Zero-dependency node:http — no framework, no build step.
 *
 * Everything is keyed to a block face. The synced datasets live in memory, so
 * the only network call on any request path is the geocoder (and the Anthropic
 * call on POST /sign).
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { load as loadStore, stats as storeStats } from './store.js';
import { resolveLocation, hasGeocoder, hasMapbox, geocoderName } from './geocode.js';
import { statusFor } from './status.js';
import { nearby } from './nearby.js';
import { readSign } from './sign.js';
import { startWorker, upcomingFor } from './notify.js';
import {
  saveSpot,
  activeSpots,
  getSpot,
  releaseSpot,
  reportSpot,
  reportsByBlockface,
  allSignReadings,
  confirmSignReading,
  overrideSignReading,
  config as dbConfig,
} from './db.js';
import {
  parseBlockfaceId,
  describeBlockface,
  representativeAddress,
} from './blockface.js';
import { findPermitRanges, closuresNear, hasClosureData } from './store.js';
import { chicagoParts, addDays, isoDate, localStamp } from './time.js';
import { sampleReports, sampleEnabled } from './sample.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(HERE, '..', 'web');
const PORT = Number(process.env.PORT ?? 3000);
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES ?? 12 * 1024 * 1024);

function send(res, code, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Body must be valid JSON.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/** Pull a location out of query params or a JSON body: lat/lng, or address. */
function locationInput(source) {
  return {
    lat: source.lat ?? null,
    lng: source.lng ?? null,
    address: source.address ?? null,
  };
}

const routes = [];
const route = (method, pattern, handler) =>
  routes.push({ method, pattern, handler });

// --------------------------------------------------------------------- health

route('GET', /^\/api\/v1\/health$/, async () => ({
  status: 200,
  body: {
    ok: true,
    store: storeStats(),
    geocoder: geocoderName(),
    signOcr: process.env.ANTHROPIC_API_KEY
      ? 'configured (claude-opus-5)'
      : 'no ANTHROPIC_API_KEY in env — an `ant auth login` profile also works',
    sampleData: sampleEnabled()
      ? 'ON — meters, spot feed and posted hours are illustrative stand-ins ' +
        '(tagged `sample`). Set SAMPLE_DATA=off for real data only.'
      : 'off',
    decay: dbConfig,
  },
}));

// --------------------------------------------------------------------- status

route('GET', /^\/api\/v1\/status$/, async (req, res, { query }) => {
  const location = await resolveLocation(locationInput(query));
  return { status: 200, body: await statusFor(location) };
});

// --------------------------------------------------------------------- nearby

route('GET', /^\/api\/v1\/nearby$/, async (req, res, { query }) => {
  const location = await resolveLocation(locationInput(query));
  const radiusBlocks = Math.min(Math.max(Number(query.radiusBlocks ?? 3), 0), 10);
  const checkSweep = query.sweep === '1' || query.sweep === 'true';
  return { status: 200, body: await nearby(location, { radiusBlocks, checkSweep }) };
});

// -------------------------------------------------------------------- closures

/**
 * Closures near a coordinate, for the map layer. Each permit carries one
 * representative point rather than the extent of the closure, so this draws
 * pins — it is not a legality test. `/status` does the authoritative
 * address-range join.
 */
route('GET', /^\/api\/v1\/closures$/, async (req, res, { query }) => {
  const lat = Number(query.lat);
  const lng = Number(query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { status: 400, body: { error: 'Provide lat and lng.' } };
  }
  if (!hasClosureData()) {
    return {
      status: 503,
      body: { error: 'No closure data synced. Run `npm run sync`.' },
    };
  }
  const radiusMeters = Math.min(Math.max(Number(query.radiusMeters ?? 800), 50), 5000);
  const now = chicagoParts();
  const horizon = addDays(now, Math.min(Number(query.days ?? 7), 30));
  const rows = closuresNear(lat, lng, {
    radiusMeters,
    fromStamp: localStamp(now),
    toStamp: `${isoDate(horizon)}T23:59`,
  });
  const nowStamp = localStamp(now);
  return {
    status: 200,
    body: {
      radiusMeters,
      closures: rows
        .filter((c) => c.parkingImpact !== 'none')
        .map((c) => ({
          id: c.id,
          permitNumber: c.permitNumber,
          title: c.title,
          workType: c.workType,
          closure: c.closure,
          parkingImpact: c.parkingImpact,
          street: [c.direction, c.name, c.streetType].filter(Boolean).join(' '),
          range: `${c.low}-${c.high}`,
          lat: c.lat,
          lng: c.lng,
          startsOn: c.start.slice(0, 10),
          endsOn: c.end.slice(0, 10),
          activeNow: c.start.slice(0, 16) <= nowStamp && c.end.slice(0, 16) >= nowStamp,
        })),
    },
  };
});

// ------------------------------------------------------------------ blockface

route('GET', /^\/api\/v1\/blockface\/(.+)$/, async (req, res, { params }) => {
  const id = decodeURIComponent(params[0]);
  const parsedId = parseBlockfaceId(id);
  if (!parsedId) {
    return { status: 400, body: { error: `"${id}" is not a valid block face id.` } };
  }
  const probeNumber = parsedId.hundred + (parsedId.parity === 'O' ? 1 : 2);
  const permits = findPermitRanges({
    direction: parsedId.direction,
    name: parsedId.name,
    streetType: parsedId.streetType,
    number: probeNumber,
  });
  const reports = (await reportsByBlockface()).get(id) ?? [];
  return {
    status: 200,
    body: {
      blockfaceId: id,
      blockface: describeBlockface(id),
      representativeAddress: representativeAddress(id),
      permitZones: [...new Set(permits.map((p) => p.zone))],
      permitRanges: permits.map((p) => ({
        zone: p.zone,
        range: `${p.low}-${p.high}`,
        parity: p.parity,
        buffer: p.buffer,
      })),
      signReadings: await allSignReadings(id),
      crowdReports: reports,
    },
  };
});

// ----------------------------------------------------------------- sign photo

route('POST', /^\/api\/v1\/sign$/, async (req) => {
  const body = await readBody(req);
  if (!body.image) {
    return {
      status: 400,
      body: { error: 'Provide `image` as base64 or a data: URL, plus `mediaType`.' },
    };
  }
  let location = null;
  try {
    location = await resolveLocation(locationInput(body));
  } catch {
    // A reading with no location is still worth returning; it just cannot be
    // cached against a block face for other users.
  }
  const result = await readSign({
    image: body.image,
    mediaType: body.mediaType,
    location,
    save: body.save !== false,
  });
  return {
    status: 200,
    body: {
      ...result,
      blockfaceId: result.saved?.blockfaceId ?? null,
      blockface: result.saved ? describeBlockface(result.saved.blockfaceId) : null,
      note: result.saved
        ? 'Stored against this block face — later lookups here will use these hours.'
        : 'Not stored: no resolvable location, so there is no block face to attach it to.',
    },
  };
});

route('POST', /^\/api\/v1\/sign\/([^/]+)\/confirm$/, async (req, res, { params }) => {
  const sign = await confirmSignReading(params[0]);
  if (!sign) return { status: 404, body: { error: 'No such sign reading.' } };
  return { status: 200, body: sign };
});

/**
 * The other half of "confirm or override": the user is standing in front of the
 * sign, so they get the last word over the model. Either correct the rules or
 * dismiss the reading outright.
 */
route('POST', /^\/api\/v1\/sign\/([^/]+)\/override$/, async (req, res, { params }) => {
  const body = await readBody(req);
  if (!body.dismissed && !Array.isArray(body.rules)) {
    return {
      status: 400,
      body: {
        error: 'Provide `rules` (an array, replacing what was read) or `dismissed: true`.',
        ruleShape: { applies: 'permit_only', days: [1, 2, 3, 4, 5], start: '18:00', end: '06:00' },
      },
    };
  }
  const sign = await overrideSignReading(params[0], {
    rules: body.rules,
    dismissed: body.dismissed,
    note: body.note,
    userId: body.userId,
  });
  if (!sign) return { status: 404, body: { error: 'No such sign reading.' } };
  return {
    status: 200,
    body: {
      ...sign,
      note: body.dismissed
        ? 'Reading retired — it will no longer affect verdicts on this block face.'
        : 'Correction saved — verdicts on this block face now use your hours, not the OCR.',
    },
  };
});

// ---------------------------------------------------------------- saved spots

route('POST', /^\/api\/v1\/spots$/, async (req) => {
  const body = await readBody(req);
  const location = await resolveLocation(locationInput(body));
  const { blockfaceId } = await import('./blockface.js');
  const spot = await saveSpot({
    userId: body.userId,
    blockfaceId: blockfaceId(location.parsed),
    address: location.address,
    lat: location.lat,
    lng: location.lng,
    meterExpiresAt: body.meterExpiresAt ?? null,
  });
  return {
    status: 201,
    body: {
      ...spot,
      blockface: describeBlockface(spot.blockfaceId),
      upcoming: await upcomingFor(spot),
    },
  };
});

route('GET', /^\/api\/v1\/spots$/, async () => {
  const spots = await activeSpots();
  return {
    status: 200,
    body: await Promise.all(
      spots.map(async (s) => ({
        ...s,
        blockface: describeBlockface(s.blockfaceId),
        upcoming: await upcomingFor(s),
      })),
    ),
  };
});

route('GET', /^\/api\/v1\/spots\/([^/]+)\/alerts$/, async (req, res, { params }) => {
  const spot = await getSpot(params[0]);
  if (!spot) return { status: 404, body: { error: 'No such spot.' } };
  return {
    status: 200,
    body: {
      spotId: spot.id,
      blockface: describeBlockface(spot.blockfaceId),
      alreadyNotified: spot.notified,
      upcoming: await upcomingFor(spot),
    },
  };
});

route('DELETE', /^\/api\/v1\/spots\/([^/]+)$/, async (req, res, { params }) => {
  const spot = await releaseSpot(params[0]);
  if (!spot) return { status: 404, body: { error: 'No such active spot.' } };
  return { status: 200, body: spot };
});

// ------------------------------------------------------------- crowd reports

route('POST', /^\/api\/v1\/reports$/, async (req) => {
  const body = await readBody(req);
  const kind = body.kind ?? 'opening';
  if (!['opening', 'found', 'full'].includes(kind)) {
    return { status: 400, body: { error: 'kind must be opening, found, or full.' } };
  }
  let id = body.blockfaceId ?? null;
  let lat = body.lat ?? null;
  let lng = body.lng ?? null;
  if (!id) {
    const location = await resolveLocation(locationInput(body));
    const { blockfaceId } = await import('./blockface.js');
    id = blockfaceId(location.parsed);
    lat = location.lat;
    lng = location.lng;
  }
  if (!parseBlockfaceId(id)) {
    return { status: 400, body: { error: `"${id}" is not a valid block face id.` } };
  }
  const record = await reportSpot({
    blockfaceId: id,
    kind,
    note: body.note,
    userId: body.userId,
    lat: lat === null ? null : Number(lat),
    lng: lng === null ? null : Number(lng),
  });
  return {
    status: 201,
    body: {
      ...record,
      blockface: describeBlockface(id),
      expiresInMinutes: dbConfig.SPOT_REPORT_TTL_MINUTES,
    },
  };
});

route('GET', /^\/api\/v1\/reports$/, async (req, res, { query }) => {
  const grouped = await reportsByBlockface();
  const blockfaces = [...grouped.entries()].map(([id, reports]) => ({
    blockfaceId: id,
    blockface: describeBlockface(id),
    reports,
  }));

  // Live availability is not in any dataset — it only exists once real users are
  // reporting, so the feed is empty on a fresh install. With a coordinate and
  // SAMPLE_DATA on, seed it with plausible nearby reports so the layer has
  // something in it. They are tagged `sample` and expire on the same clock.
  const lat = Number(query.lat);
  const lng = Number(query.lng);
  const samples = sampleReports(lat, lng, {
    ttlMinutes: dbConfig.SPOT_REPORT_TTL_MINUTES,
  });
  if (samples.length) {
    blockfaces.push({
      blockfaceId: null,
      blockface: 'Sample reports nearby',
      sample: true,
      reports: samples,
    });
  }

  return {
    status: 200,
    body: {
      ttlMinutes: dbConfig.SPOT_REPORT_TTL_MINUTES,
      sampleData: sampleEnabled(),
      blockfaces,
    },
  };
});

// ------------------------------------------------------------------- static UI

async function serveStatic(req, res, pathname) {
  const file = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (file.includes('..')) {
    send(res, 400, { error: 'Bad path.' });
    return true;
  }
  try {
    const body = await readFile(join(WEB_DIR, file));
    const type = file.endsWith('.html')
      ? 'text/html; charset=utf-8'
      : file.endsWith('.js')
        ? 'text/javascript; charset=utf-8'
        : file.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : 'application/octet-stream';
    res.writeHead(200, { 'content-type': type });
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------- server

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const query = Object.fromEntries(url.searchParams);

  for (const { method, pattern, handler } of routes) {
    if (req.method !== method) continue;
    const match = pattern.exec(url.pathname);
    if (!match) continue;
    try {
      const { status, body } = await handler(req, res, {
        query,
        params: match.slice(1),
      });
      send(res, status, body);
    } catch (err) {
      const status = err.status ?? 500;
      // 4xx is the caller's problem; 502/503 mean an upstream is down or an
      // optional integration is unconfigured — both are expected states, so log
      // one line. A stack trace is reserved for an actual unhandled fault.
      if (status === 502 || status === 503) {
        console.warn(`[${req.method} ${url.pathname}] ${status}: ${err.message}`);
      } else if (status >= 500) {
        console.error(`[${req.method} ${url.pathname}]`, err);
      }
      send(res, status, { error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && (await serveStatic(req, res, url.pathname))) return;

  send(res, 404, {
    error: `No route for ${req.method} ${url.pathname}`,
    routes: [
      'GET  /api/v1/health',
      'GET  /api/v1/status?address=1234+N+Wells+St   (or ?lat=&lng=)',
      'GET  /api/v1/nearby?address=…&radiusBlocks=3&sweep=1',
      'GET  /api/v1/closures?lat=&lng=&radiusMeters=800&days=7',
      'GET  /api/v1/blockface/:id',
      'POST /api/v1/sign            {image, mediaType, address|lat,lng}',
      'POST /api/v1/sign/:id/confirm',
      'POST /api/v1/sign/:id/override  {rules[] | dismissed:true}',
      'POST /api/v1/spots           {address|lat,lng, userId, meterExpiresAt}',
      'GET  /api/v1/spots',
      'GET  /api/v1/spots/:id/alerts',
      'DELETE /api/v1/spots/:id',
      'POST /api/v1/reports         {address|lat,lng|blockfaceId, kind}',
      'GET  /api/v1/reports',
    ],
  });
});

const stats = await loadStore({ quiet: false });
if (!hasMapbox() && hasGeocoder()) {
  console.log(
    'No MAPBOX_TOKEN: falling back to Nominatim (keyless, throttled to 1 req/sec).\n' +
      '  Fine for one person on a phone; set MAPBOX_TOKEN before putting this in front\n' +
      '  of real traffic.',
  );
} else if (!hasGeocoder()) {
  console.log(
    'No geocoder: call endpoints with ?address=… . Permit zones, closures and sign\n' +
      '  OCR work fully; street cleaning needs a coordinate and will report unknown.',
  );
}
startWorker({ intervalMinutes: Number(process.env.NOTIFY_INTERVAL_MINUTES ?? 15) });

server.listen(PORT, () => {
  console.log(
    `Loophole listening on http://localhost:${PORT}  ` +
      `(${stats.activePermitRanges} permit ranges, ${stats.sweepZones} sweep zones, ` +
      `${stats.closures ?? 0} live closures)`,
  );
});
