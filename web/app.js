/*
 * Loophole — front end.
 *
 * One screen. The map is the background, the answer is the top line, and the
 * one thing you actually came to do ("Park Here") is under your thumb. Detail
 * lives in a sheet you pull up, never in the way of the glance.
 *
 * No framework and no build step, matching the server. Leaflet is the single
 * CDN dependency, and OpenStreetMap tiles need no token — so this runs with the
 * same zero configuration the rest of the project does.
 */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const state = {
  coords: null,      // {lat, lng} from the browser
  status: null,      // last /status payload
  nearby: null,      // last /nearby payload
  spot: null,        // active saved spot, if any
  feedOn: false,
  lastSign: null,    // most recent OCR result, for confirm/override
  busy: false,
  // True when the location came from a tap or a search rather than the GPS, so
  // the "me" dot can be drawn as a dropped pin instead of claiming to be you.
  pinned: false,
};

// A stable per-browser id so saved spots and reports belong to someone.
const userId = (() => {
  let id = localStorage.getItem('loophole.uid');
  if (!id) {
    id = `u_${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem('loophole.uid', id);
  }
  return id;
})();

async function api(path, options) {
  const res = await fetch(path, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

const postJSON = (path, payload) =>
  api(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId, ...payload }),
  });

let toastTimer;
function toast(message, bad = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('bad', bad);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3400);
}

// ───────────────────────────────────────────────────────────────────── map ──

const map = L.map('map', { zoomControl: false, attributionControl: true })
  .setView([41.8781, -87.6298], 16);

L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; OpenStreetMap',
}).addTo(map);

const layers = {
  blocks: L.layerGroup().addTo(map),   // colour-coded block faces
  closures: L.layerGroup().addTo(map), // closure permits
  feed: L.layerGroup(),                // crowd reports — toggled
  me: L.layerGroup().addTo(map),
};

const BAND_COLOR = { green: '#3ddc84', yellow: '#ffc043', red: '#ff6b6b' };

/*
 * Approximate street geometry from Chicago's address grid.
 *
 * Chicago publishes no usable street centerline (the Street Center Lines
 * dataset has no SODA resource endpoint — it answers, but with no columns), so
 * there is no real line geometry to drape colour over. The grid itself is the
 * substitute, and it is unusually reliable here:
 *
 *   - 100 address numbers is one physical block, and 8 blocks is a mile,
 *     so a hundred-block spans roughly 201 metres.
 *   - The direction in an address says which way the numbers climb, which is
 *     the axis the street runs on: "N Wells St" numbers climb north, so Wells
 *     runs north-south. "W Jackson Blvd" climbs west, so Jackson runs east-west.
 *   - Odd addresses are on the west side of north-south streets and the south
 *     side of east-west ones.
 *
 * That is enough to draw each block face as its own short segment, on the
 * correct side, in the right place — which is the whole point, since the two
 * sides of one block genuinely disagree about whether you can park.
 *
 * It is an approximation and the legend says so. It is used only for painting;
 * every verdict still comes from the address-range join on the server.
 */
const METERS_PER_HUNDRED = 201;
const M_PER_DEG_LAT = 111320;

function offsetLatLng(lat, lng, northM, eastM) {
  return [
    lat + northM / M_PER_DEG_LAT,
    lng + eastM / (M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180)),
  ];
}

/** Segment endpoints for one block face, given the origin coordinate. */
function blockGeometry(originLat, originLng, direction, hundredDelta, parity) {
  const northSouth = direction === 'N' || direction === 'S';
  // Which way rising numbers travel.
  const sign = direction === 'S' || direction === 'W' ? -1 : 1;
  const along = sign * (hundredDelta / 100) * METERS_PER_HUNDRED;
  const half = METERS_PER_HUNDRED / 2 - 12; // small gap between blocks
  // Odd = west side (N-S streets) or south side (E-W streets).
  const side = (parity === 'O' ? -1 : 1) * 11;

  if (northSouth) {
    return [
      offsetLatLng(originLat, originLng, along - half, side),
      offsetLatLng(originLat, originLng, along + half, side),
    ];
  }
  return [
    offsetLatLng(originLat, originLng, side, along - half),
    offsetLatLng(originLat, originLng, side, along + half),
  ];
}

function drawBlocks() {
  layers.blocks.clearLayers();
  const s = state.status;
  const n = state.nearby;
  if (!s?.location?.lat || !n) return;

  const originHundred = Number(String(n.origin.blockfaceId).split('|')[3]);
  const myId = s.blockfaceId;

  for (const c of n.candidates) {
    const [direction, , , hundred, parity] = String(c.blockfaceId).split('|');
    const delta = Number(hundred) - originHundred;
    if (!Number.isFinite(delta)) continue;

    const mine = c.blockfaceId === myId;
    // Only the block face you are standing on gets the full verdict; the others
    // are coloured by permit zone alone, which is all /nearby actually checked.
    const band = mine ? s.band : c.permitFree ? 'green' : 'red';

    L.polyline(
      blockGeometry(s.location.lat, s.location.lng, direction, delta, parity),
      {
        color: BAND_COLOR[band] ?? '#98a2b3',
        weight: mine ? 9 : 6,
        opacity: mine ? 0.95 : 0.6,
        lineCap: 'round',
      },
    )
      .bindPopup(
        `<b>${esc(c.blockface)}</b>` +
          `<span class="muted">${
            c.permitFree ? 'No permit zone' : `Permit zone ${esc(c.permitZones.join(', '))}`
          }${mine ? ' &middot; you are here' : ''}${
            c.crowdReports.length ? ` &middot; ${c.crowdReports.length} report(s)` : ''
          }</span>`,
      )
      .addTo(layers.blocks);
  }
  $('legend').hidden = false;
}

function drawMe() {
  layers.me.clearLayers();
  if (!state.coords) return;
  L.marker([state.coords.lat, state.coords.lng], {
    icon: L.divIcon({
      className: '',
      html: `<div class="me-dot${state.pinned ? ' dropped' : ''}"></div>`,
      iconSize: [18, 18],
    }),
    interactive: false,
    zIndexOffset: 1000,
  }).addTo(layers.me);
}

function drawClosures(closures) {
  layers.closures.clearLayers();
  for (const c of closures) {
    if (c.lat === null || c.lng === null) continue;
    L.marker([c.lat, c.lng], {
      icon: L.divIcon({
        className: '',
        html: `<div class="pin closure" title="${esc(c.title ?? 'Closure')}">⚠</div>`,
        iconSize: [26, 26],
        iconAnchor: [13, 13],
      }),
    })
      .bindPopup(
        `<b>${esc(c.title ?? c.workType ?? 'Street closure')}</b>` +
          `<span class="muted">${esc(c.street)} ${esc(c.range)}<br>` +
          `${c.activeNow ? 'In effect now' : `Starts ${esc(c.startsOn)}`} &middot; ends ${esc(c.endsOn)}<br>` +
          `permit ${esc(c.permitNumber)}</span>`,
      )
      .addTo(layers.closures);
  }
}

/** Feed pins fade as they approach the 25-minute expiry, then vanish outright. */
function drawFeed(payload) {
  layers.feed.clearLayers();
  const ttl = payload.ttlMinutes ?? 25;
  let count = 0;
  for (const group of payload.blockfaces) {
    for (const r of group.reports) {
      if (r.lat === null || r.lng === null) continue;
      const age = (Date.now() - Date.parse(r.createdAt)) / 60000;
      if (age >= ttl) continue;
      count++;
      const glyph = r.kind === 'opening' ? '↑' : r.kind === 'found' ? '✓' : '✕';
      L.marker([r.lat, r.lng], {
        icon: L.divIcon({
          className: '',
          // Linear fade to 25% — a 20-minute-old tip is worth less than a fresh
          // one, and the pin should look it before it disappears.
          html: `<div class="pin ${esc(r.kind)}${r.sample ? ' sample' : ''}" style="opacity:${(1 - 0.75 * (age / ttl)).toFixed(2)}">${glyph}</div>`,
          iconSize: [26, 26],
          iconAnchor: [13, 13],
        }),
      })
        .bindPopup(
          `<b>${r.kind === 'opening' ? 'Spot opening up' : r.kind === 'found' ? 'Spot found' : 'Block is full'}</b>` +
            `<span class="muted">${esc(group.blockface)}<br>${Math.round(age)} min ago &middot; ` +
            `gone in ${Math.max(0, Math.round(ttl - age))} min` +
            `${r.note ? `<br>“${esc(r.note)}”` : ''}` +
            `${r.sample ? '<br><b style="color:#6aa9ff">SAMPLE — nobody really reported this</b>' : ''}</span>`,
        )
        .addTo(layers.feed);
    }
  }
  const badge = $('feedCount');
  badge.textContent = String(count);
  badge.hidden = count === 0;
  return count;
}

// ─────────────────────────────────────────────────────────── status card ──

/* Cheeky, but never at the expense of the verdict. The headline says what to
   do; the tone lives in the second line, where being wrong costs nothing. */
const HEADLINES = {
  green: "You're good.",
  yellow: 'Legal — for now.',
  red: "Don't park here.",
};

function renderStatus(s) {
  const card = $('statusCard');
  card.dataset.band = s.band;
  $('statusHeadline').textContent = HEADLINES[s.band] ?? 'Hard to say.';

  const bits = [];
  if (s.next_change) bits.push(s.next_change);
  if (s.blockface) bits.push(s.blockface.replace(/ \(.*\)$/, ''));
  if (s.confidence === 'low') bits.push('low confidence');
  $('statusSub').textContent = bits.join(' · ') || s.address || '';

  // The camera advertises itself exactly when a photo is the only thing that
  // can improve the answer.
  $('scanBtn').classList.toggle('wanted', Boolean(s.promptPhoto));
}

// ────────────────────────────────────────────────────────────── the sheet ──

function openSheet(html) {
  $('sheetBody').innerHTML = html;
  $('sheet').classList.add('open');
  $('sheet').setAttribute('aria-hidden', 'false');
  $('scrim').hidden = false;
  $('statusMain').setAttribute('aria-expanded', 'true');
}

function closeSheet() {
  $('sheet').classList.remove('open');
  $('sheet').setAttribute('aria-hidden', 'true');
  $('scrim').hidden = true;
  $('statusMain').setAttribute('aria-expanded', 'false');
}

const REASON_TONE = {
  permit_zone: 'on', street_cleaning: 'warn', street_closure: 'on',
  posted_sign: 'on', no_permit_zone: 'ok', no_street_cleaning: 'ok',
  no_street_closure: 'ok', sidewalk_closure: 'ok',
};

function statusSheet() {
  const s = state.status;
  if (!s) return;
  const legs = Object.entries(s.confidenceByLeg)
    .map(([k, v]) => v === null ? '' :
      `<span class="leg" data-c="${esc(v)}">${esc(k.replace(/([A-Z])/g, ' $1').toLowerCase())} <b>${esc(v.replace(/_/g, ' '))}</b></span>`)
    .join('');

  const reasons = s.reasons.map((r) => {
    const tone = r.activeNow ? 'on' : (REASON_TONE[r.type] ?? '');
    // Sample-derived reasons are marked in the list itself, not just in prose —
    // a reader skimming the card must not mistake a stand-in for a fact.
    return `<div class="reason ${tone}${r.sample ? ' sample' : ''}"><span>
      <span class="kind">${esc(r.type.replace(/_/g, ' '))}${
        r.sample ? '<i class="tag">sample</i>' : ''
      }</span>${esc(r.detail)}
    </span></div>`;
  }).join('');

  const near = state.nearby?.candidates
    ?.filter((c) => c.permitFree)
    .slice(0, 6)
    .map((c) => `<tr>
      <td class="${c.blockfaceId === s.blockfaceId ? 'here' : 'free'}">${esc(c.blockface)}</td>
      <td>${c.blocksAway === 0 ? 'here' : `${c.blocksAway} blk`}</td>
    </tr>`).join('') ?? '';

  openSheet(`
    <h2>${esc(HEADLINES[s.band] ?? 'Hard to say.')}</h2>
    <p class="addr">${esc(s.blockface)}</p>
    <p class="addr">${esc(s.address)}${s.next_change ? ` &middot; <b>${esc(s.next_change)}</b>` : ''}</p>

    <h3>Why</h3>
    ${reasons}

    <h3>How sure we are, per source</h3>
    <div class="legs">${legs}</div>
    <p class="note">Confidence is per source, and the headline is the worst of
      them. A photographed sign is the only thing that ever makes the permit leg
      certain — the city doesn't publish enforcement hours anywhere.</p>

    ${near ? `<h3>Permit-free block faces on this street</h3>
      <table class="rows">${near}</table>
      <p class="note">Legal to park on — not confirmed empty. Nobody publishes live
        availability, which is what the spot feed is for.</p>` : ''}

    <div class="sheet-actions">
      <button type="button" class="go" data-act="scan">📷 Read the sign</button>
      <button type="button" data-act="report-opening">Post "spot opening"</button>
    </div>
  `);
}

// ───────────────────────────────────────────────────── saved spot + timer ──

function fmtAgo(iso) {
  const mins = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const h = Math.floor(mins / 60);
  return `${h}h ${mins % 60}m ago`;
}

function fmtCountdown(iso) {
  const mins = Math.round((Date.parse(iso) - Date.now()) / 60000);
  if (mins <= 0) return { text: 'now', cls: 'urgent' };
  if (mins < 60) return { text: `${mins}m`, cls: mins <= 30 ? 'urgent' : '' };
  const h = Math.floor(mins / 60);
  if (h < 24) return { text: `${h}h ${mins % 60}m`, cls: h < 2 ? '' : 'calm' };
  return { text: `${Math.round(h / 24)}d`, cls: 'calm' };
}

function renderSpot() {
  const card = $('spotCard');
  const park = $('parkBtn');
  if (!state.spot) {
    card.hidden = true;
    park.textContent = 'Park Here';
    park.classList.remove('parked');
    return;
  }
  const spot = state.spot;
  card.hidden = false;
  // Keep the block number — it's how you find the car again.
  $('spotWhere').textContent = `Parked on ${spot.blockface?.replace(' block of ', ' ') ?? 'this block'}`;
  $('spotWhen').textContent = fmtAgo(spot.parkedAt);

  const next = spot.upcoming?.[0];
  const el = $('spotCountdown');
  if (next) {
    const { text, cls } = fmtCountdown(next.startsAt);
    el.textContent = `move in ${text}`;
    el.className = `countdown ${cls}`;
  } else {
    el.textContent = 'no alarms';
    el.className = 'countdown calm';
  }
  park.textContent = 'Moved / Left';
  park.classList.add('parked');
}

function spotSheet() {
  const spot = state.spot;
  if (!spot) return;
  const events = (spot.upcoming ?? []).map((e) => {
    const { text } = fmtCountdown(e.startsAt);
    return `<div class="reason ${e.urgent ? 'on' : 'warn'}"><span>
      <span class="kind">${esc(e.trigger.replace(/_/g, ' '))} &middot; in ${esc(text)}</span>${esc(e.detail)}
    </span></div>`;
  }).join('') || '<p class="addr">Nothing scheduled. Enjoy it while it lasts.</p>';

  openSheet(`
    <h2>Parked ${esc(fmtAgo(spot.parkedAt))}</h2>
    <p class="addr">${esc(spot.blockface)}</p>
    <p class="addr">${esc(spot.address ?? '')}</p>

    <h3>What'll get you towed</h3>
    ${events}

    <h3>Metered?</h3>
    <p class="note">Chicago publishes no meter data at all — locations, rates or
      time left. If you fed a box, tell us when it runs out and we'll shout.</p>
    <div class="field">
      <label for="meterAt">Expires</label>
      <input type="datetime-local" id="meterAt" value="${esc(toLocalInput(spot.meterExpiresAt))}">
      <button type="button" data-act="save-meter" style="flex:0 0 auto;padding:.5rem .8rem;border-radius:9px;background:var(--card-2);color:var(--ink);border:1px solid var(--line);font:inherit;cursor:pointer">Set</button>
    </div>

    <div class="sheet-actions">
      <button type="button" class="danger" data-act="release">I've moved the car</button>
    </div>
  `);
}

function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ─────────────────────────────────────────────────────────── sign capture ──

const DAY_LABELS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

function signSheet(result) {
  state.lastSign = result;
  const p = result.parsed ?? {};
  const rules = p.rules ?? [];
  const conf = Math.round((p.confidence ?? 0) * 100);

  const ruleRows = rules.length
    ? rules.map((r) => `<div class="reason warn"><span>
        <span class="kind">${esc((r.applies ?? 'restriction').replace(/_/g, ' '))}</span>
        ${esc(r.start ?? '?')}–${esc(r.end ?? '?')}
        ${Array.isArray(r.days) && r.days.length ? ' · ' + r.days.map((d) => DAY_LABELS[d]).join(' ') : ' · every day'}
        ${r.limit_minutes ? ` · ${esc(r.limit_minutes)} min limit` : ''}
      </span></div>`).join('')
    : '<p class="addr">No rules could be read off that photo.</p>';

  openSheet(`
    <h2>Here's what it says</h2>
    <p class="addr">${esc(result.blockface ?? 'Unplaced photo')} &middot; ${conf}% sure</p>
    ${ruleRows}
    ${p.raw_text ? `<pre>${esc(p.raw_text)}</pre>` : ''}
    ${p.notes ? `<p class="note">${esc(p.notes)}</p>` : ''}
    <p class="note">${esc(result.note ?? '')}</p>

    <h3>You're the one looking at it</h3>
    <p class="note">If the model got it wrong, say so — your correction beats the
      OCR for everyone who checks this block next.</p>
    <div class="sheet-actions">
      <button type="button" class="go" data-act="sign-confirm">That's right</button>
      <button type="button" data-act="sign-edit">Fix the hours</button>
      <button type="button" class="danger" data-act="sign-dismiss">Nonsense — bin it</button>
    </div>
  `);
}

function signEditSheet() {
  const r = state.lastSign?.parsed?.rules?.[0] ?? {};
  const days = new Set(Array.isArray(r.days) ? r.days : [1, 2, 3, 4, 5]);
  openSheet(`
    <h2>Set it straight</h2>
    <p class="addr">${esc(state.lastSign?.blockface ?? '')}</p>
    <div class="field">
      <label for="ovApplies">Rule</label>
      <input list="appliesList" id="ovApplies" value="${esc(r.applies ?? 'permit_only')}">
      <datalist id="appliesList">
        <option value="permit_only"><option value="no_parking"><option value="no_standing">
        <option value="time_limited"><option value="metered"><option value="street_cleaning">
      </datalist>
    </div>
    <div class="field">
      <label for="ovStart">From</label><input type="time" id="ovStart" value="${esc(r.start ?? '18:00')}">
      <label for="ovEnd">to</label><input type="time" id="ovEnd" value="${esc(r.end ?? '06:00')}">
    </div>
    <div class="field" id="ovDays">
      ${DAY_LABELS.map((d, i) => `<button type="button" class="day" data-day="${i}"
        style="flex:0 0 auto;padding:.45rem .6rem;border-radius:9px;font:inherit;font-size:.8rem;cursor:pointer;
        border:1px solid ${days.has(i) ? 'var(--blue)' : 'var(--line)'};
        background:${days.has(i) ? 'var(--blue)' : 'var(--card-2)'};
        color:${days.has(i) ? '#06182f' : 'var(--ink)'}" aria-pressed="${days.has(i)}">${d}</button>`).join('')}
    </div>
    <div class="sheet-actions">
      <button type="button" class="go" data-act="sign-save">Save correction</button>
      <button type="button" data-act="sign-back">Back</button>
    </div>
  `);
}

/**
 * The stored reading's id. Null when the photo could not be placed on a block
 * face (no resolvable location) — the reading is still shown, but there is
 * nothing to confirm or correct, because it belongs to nobody's block.
 */
function signId() {
  return state.lastSign?.saved?.id ?? null;
}

async function uploadSign(file) {
  openSheet('<h2>Reading the sign&hellip;</h2><p class="spin">Squinting at the small print.</p>');
  try {
    const image = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const result = await postJSON('/api/v1/sign', { image, ...locationPayload() });
    signSheet(result);
    refresh();
  } catch (err) {
    openSheet(`<h2>Couldn't read it</h2><p class="err">${esc(err.message)}</p>
      <p class="note">Sign OCR needs ANTHROPIC_API_KEY set on the server and one
        <code>npm install</code>. Everything else works without it.</p>`);
  }
}

// ───────────────────────────────────────────────────────────────── actions ──

function locationPayload() {
  if (state.coords) return { lat: state.coords.lat, lng: state.coords.lng };
  if (state.status?.address) return { address: state.status.address };
  return {};
}

async function parkHere() {
  if (state.spot) {
    await api(`/api/v1/spots/${state.spot.id}`, { method: 'DELETE' }).catch(() => {});
    state.spot = null;
    renderSpot();
    toast('Spot released. Someone owes you one.');
    loadFeed();
    return;
  }
  try {
    state.spot = await postJSON('/api/v1/spots', locationPayload());
    renderSpot();
    const next = state.spot.upcoming?.[0];
    toast(next ? `Saved. We'll nag you before ${next.trigger.replace(/_/g, ' ')}.` : "Saved. Nothing's coming for it.");
  } catch (err) {
    toast(err.message, true);
  }
}

async function report(kind) {
  try {
    await postJSON('/api/v1/reports', { kind, ...locationPayload() });
    toast(kind === 'opening' ? 'Called it in. 25 minutes on the clock.' : 'Logged. Thanks.');
    if (!state.feedOn) toggleFeed(true);
    else loadFeed();
  } catch (err) {
    toast(err.message, true);
  }
}

async function loadFeed() {
  try {
    // The coordinate lets the server seed sample reports near where you're
    // actually looking, instead of an empty layer on a fresh install.
    const q = state.coords
      ? `?lat=${state.coords.lat}&lng=${state.coords.lng}`
      : '';
    const count = drawFeed(await api(`/api/v1/reports${q}`));
    if (state.feedOn && count === 0) toast('No tip-offs nearby. Be the first.');
  } catch { /* the feed is a bonus layer; never break the map over it */ }
}

function toggleFeed(on) {
  state.feedOn = on ?? !state.feedOn;
  $('feedBtn').setAttribute('aria-pressed', String(state.feedOn));
  if (state.feedOn) { layers.feed.addTo(map); loadFeed(); }
  else map.removeLayer(layers.feed);
}

// ────────────────────────────────────────────────────────────────── refresh ──

async function refresh() {
  if (state.busy || !state.coords) return;
  state.busy = true;
  const query = new URLSearchParams({ lat: state.coords.lat, lng: state.coords.lng });
  try {
    if (state.pinned) $('statusSub').textContent = 'Checking that spot…';
    const status = await api(`/api/v1/status?${query}`);
    state.status = status;
    renderStatus(status);

    // The two map layers are independent of the verdict, so a failure in either
    // must not blank the answer that is already on screen.
    const [near, closures] = await Promise.all([
      api(`/api/v1/nearby?${query}&radiusBlocks=3`).catch(() => null),
      api(`/api/v1/closures?${query}&radiusMeters=700`).catch(() => null),
    ]);
    state.nearby = near;
    drawBlocks();
    drawClosures(closures?.closures ?? []);
  } catch (err) {
    $('statusCard').dataset.band = 'idle';
    $('statusHeadline').textContent = 'No idea, sorry.';
    $('statusSub').textContent = err.message;
  } finally {
    state.busy = false;
  }
}

async function loadSpot() {
  try {
    const spots = await api('/api/v1/spots');
    state.spot = spots.find((s) => s.userId === userId) ?? null;
    renderSpot();
  } catch { /* no spot is a perfectly normal state */ }
}

/**
 * Somewhere to stand when the browser won't say where you are. An app that shows
 * a dead grey rectangle teaches you nothing; one centred on the Loop at least
 * works, and says plainly that it is guessing.
 */
const FALLBACK = { lat: 41.8837, lng: -87.6289, label: 'the Loop' };

/** Single entry point for "the location changed" — geolocation, search or a tap. */
function setLocation(lat, lng, { recenter = true, pinned = false, zoom = 17 } = {}) {
  state.coords = { lat, lng };
  state.pinned = pinned;
  drawMe();
  if (recenter) map.setView([lat, lng], zoom);
  refresh();
}

/**
 * Geolocation is unavailable more often than you'd think — a denied prompt, but
 * also any non-HTTPS origin that isn't localhost. Opening this on a phone over
 * the LAN (http://192.168.x.x:3000) is not a secure context, so the browser
 * refuses outright. That must not be a dead end.
 */
function locate({ recenter = true, quiet = false } = {}) {
  const fallback = (why) => {
    setLocation(FALLBACK.lat, FALLBACK.lng, { recenter, zoom: 16 });
    $('statusSub').textContent = `${why} Showing ${FALLBACK.label} — search, or tap the map.`;
    if (!quiet) toast(`${why} Tap the map to check anywhere.`, true);
  };

  if (!navigator.geolocation || !window.isSecureContext) {
    fallback(
      window.isSecureContext
        ? "This browser won't share your location."
        : 'Location needs HTTPS (or localhost).',
    );
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => setLocation(pos.coords.latitude, pos.coords.longitude, { recenter }),
    (err) => fallback(err.code === 1 ? 'Location permission denied.' : 'Location unavailable.'),
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 },
  );
}

/** Look up a typed address. /status resolves and geocodes it in one hop. */
async function search(address) {
  if (!address.trim()) return;
  $('statusHeadline').textContent = 'Looking…';
  try {
    const s = await api(`/api/v1/status?address=${encodeURIComponent(address.trim())}`);
    state.status = s;
    renderStatus(s);
    if (s.location.lat !== null) {
      setLocation(s.location.lat, s.location.lng, { pinned: true });
    } else {
      // Permit zones need no coordinate, so the verdict still stands — there is
      // just nothing to centre the map on.
      toast('Found it, but no coordinate — map not moved.', true);
    }
    closeSearch();
  } catch (err) {
    $('statusHeadline').textContent = 'No such address.';
    $('statusSub').textContent = err.message;
  }
}

function openSearch() {
  $('searchBar').hidden = false;
  $('searchInput').focus();
  $('searchInput').select();
}
function closeSearch() {
  $('searchBar').hidden = true;
}

// ───────────────────────────────────────────────────────────────── wiring ──

$('statusMain').addEventListener('click', () => {
  if ($('sheet').classList.contains('open')) closeSheet();
  else statusSheet();
});
$('scanBtn').addEventListener('click', () => $('signFile').click());
$('signFile').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) uploadSign(file);
  e.target.value = '';
});
$('locateBtn').addEventListener('click', () => locate());
$('feedBtn').addEventListener('click', () => toggleFeed());
$('searchBtn').addEventListener('click', () =>
  $('searchBar').hidden ? openSearch() : closeSearch());
$('searchClose').addEventListener('click', closeSearch);
$('searchBar').addEventListener('submit', (e) => {
  e.preventDefault();
  search($('searchInput').value);
});

/* Tapping the map checks that spot. This is the escape hatch that makes the app
   usable with no geolocation at all, and it is the obvious gesture on a map
   anyway — you can check the next block before you drive to it. */
map.on('click', (e) => {
  closeSearch();
  setLocation(e.latlng.lat, e.latlng.lng, { recenter: false, pinned: true });
});
$('parkBtn').addEventListener('click', parkHere);
$('feedPostBtn').addEventListener('click', () => report('opening'));
$('spotCard').addEventListener('click', spotSheet);
$('spotCard').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') spotSheet(); });
$('scrim').addEventListener('click', closeSheet);
$('sheetGrab').addEventListener('click', closeSheet);

/* One delegated handler for every button inside the sheet — the sheet's content
   is replaced wholesale on each render, so per-render listeners would leak. */
$('sheetBody').addEventListener('click', async (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  const day = e.target.closest('.day');
  if (day) {
    const on = day.getAttribute('aria-pressed') !== 'true';
    day.setAttribute('aria-pressed', String(on));
    day.style.borderColor = on ? 'var(--blue)' : 'var(--line)';
    day.style.background = on ? 'var(--blue)' : 'var(--card-2)';
    day.style.color = on ? '#06182f' : 'var(--ink)';
    return;
  }
  if (!act) return;

  if (act === 'scan') { closeSheet(); $('signFile').click(); }
  if (act === 'report-opening') { closeSheet(); report('opening'); }
  if (act === 'release') { closeSheet(); parkHere(); }

  if (act === 'save-meter') {
    const value = $('meterAt').value;
    if (!value) return toast('Pick a time first.', true);
    try {
      // Replace rather than patch: one car, one spot, and the worker keys its
      // already-fired notifications to the spot record.
      await api(`/api/v1/spots/${state.spot.id}`, { method: 'DELETE' });
      state.spot = await postJSON('/api/v1/spots', {
        ...locationPayload(),
        meterExpiresAt: new Date(value).toISOString(),
      });
      renderSpot();
      closeSheet();
      toast("Meter's on the clock.");
    } catch (err) { toast(err.message, true); }
  }

  // Every sign action needs a stored reading to act on. An unplaced photo has
  // none, so say why rather than firing a request at /sign/undefined.
  if (act.startsWith('sign-') && act !== 'sign-edit' && act !== 'sign-back' && !signId()) {
    return toast('That photo could not be placed on a block, so there is nothing to correct.', true);
  }

  if (act === 'sign-confirm') {
    try {
      await postJSON(`/api/v1/sign/${signId()}/confirm`, {});
      closeSheet(); toast('Confirmed. Next driver thanks you.'); refresh();
    } catch (err) { toast(err.message, true); }
  }
  if (act === 'sign-edit') signEditSheet();
  if (act === 'sign-back') signSheet(state.lastSign);
  if (act === 'sign-dismiss') {
    try {
      await postJSON(`/api/v1/sign/${signId()}/override`, { dismissed: true });
      closeSheet(); toast("Binned. It won't count against this block."); refresh();
    } catch (err) { toast(err.message, true); }
  }
  if (act === 'sign-save') {
    const days = [...document.querySelectorAll('#ovDays .day')]
      .filter((b) => b.getAttribute('aria-pressed') === 'true')
      .map((b) => Number(b.dataset.day));
    try {
      await postJSON(`/api/v1/sign/${signId()}/override`, {
        rules: [{
          applies: $('ovApplies').value.trim() || 'permit_only',
          start: $('ovStart').value,
          end: $('ovEnd').value,
          days,
        }],
      });
      closeSheet(); toast('Fixed. Your hours win from here.'); refresh();
    } catch (err) { toast(err.message, true); }
  }
});

// Keep the relative times honest without hammering the API.
setInterval(() => { if (state.spot) renderSpot(); }, 30000);
setInterval(() => { if (state.feedOn) loadFeed(); }, 60000);
setInterval(() => { if (!document.hidden) { refresh(); loadSpot(); } }, 180000);

locate();
loadSpot();
