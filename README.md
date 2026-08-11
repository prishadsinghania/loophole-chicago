# Loophole

Free parking in Chicago, if you know where to look.

You give it a location; it tells you whether you can park there right now, when
that changes, and why it believes that. Then it holds the spot for you — saves
where you left the car and nags you before the street cleaner, the permit hours,
or the block party gets there first.

Everything is keyed to a **block face** — one side of one block — not a
neighborhood, ward, or ward section.

```
S | VINCENNES | AVE | 11000 | O
```

Chicago's grid runs 100 address numbers per physical block, so the hundred-block
*is* the block. And the Parking Permit Zones dataset only ever carries parity `O`
or `E` — never "both sides" — so restrictions are inherently per-side. A block
face is therefore the finest unit the source data can support and the coarsest
one that's always correct to share between two people standing in the same place.

That is not a cosmetic distinction. The two sides of the same block genuinely
disagree:

```
11029 S Vincennes Ave  ->  S|VINCENNES|AVE|11000|O  ->  restricted (permit zone 1810)
11028 S Vincennes Ave  ->  S|VINCENNES|AVE|11000|E  ->  clear     (no permit zone)
```

## Quick start

```bash
npm run sync     # pull the three Chicago datasets into data/ (~8 MB, a few seconds)
npm start        # http://localhost:3000
```

Both work with **zero configuration and zero installs** — no API keys, no
`npm install`. The Anthropic SDK is the only dependency and it's lazy-loaded, so
every endpoint except sign OCR runs before you ever install it.

**No location? It still works.** Geolocation needs a secure context, so opening
this on a phone over the LAN (`http://192.168.x.x:3000`) is blocked by the
browser outright, and the prompt can always be denied. In any of those cases the
map falls back to the Loop and says so — then search an address or **tap anywhere
on the map** to check that spot.

<p align="center">
  <img src="docs/screenshots/07-no-location.png" width="300"
       alt="Location blocked: the app falls back to the Loop rather than showing an empty map">
</p>

```bash
curl "localhost:3000/api/v1/status?address=1234+N+Wells+St"
```

```bash
npm test         # offline, no credentials
```

## The app

One screen. The map is the background, the verdict is the top line, and the one
thing you came to do sits under your thumb.

| | | |
|:--:|:--:|:--:|
| ![Legal](docs/screenshots/01-legal.png) | ![Restricted](docs/screenshots/02-restricted.png) | ![Why](docs/screenshots/03-why-sheet.png) |
| **Legal now.** Your block face drawn thicker, neighbours coloured by permit zone. | **Restricted** by a street closure that's live right now. | **Why** — every source, and how sure it is of each. |
| ![Spot feed](docs/screenshots/04-spot-feed.png) | ![Parked](docs/screenshots/05-parked.png) | ![Reminders](docs/screenshots/06-move-reminders.png) |
| **Spot feed** as a map layer, pins fading toward their 25-minute expiry. | **Parked.** Persistent card, live countdown to the next restriction. | **What'll get you towed**, plus a meter expiry you enter yourself. |

- **Status card** — the answer in one line (`You're good.` / `Legal — for now.` /
  `Don't park here.`) plus the next change in plain language. Tap for the full
  reasoning, per-source confidence, and nearby permit-free blocks.
- **Tap the map** to check anywhere, or search an address — you don't have to be
  standing there, and it's the way in when geolocation is blocked.
- **Colored block faces** — green legal, red zoned, and your own block face drawn
  thicker with the full verdict.
- **Camera** — one tap from the status card, and it visibly asks for attention
  exactly when a photo is the only thing that can improve the answer.
- **Park Here** — saves the spot and schedules the warnings. Becomes a persistent
  card with a live countdown; tap it for detail, a meter expiry field, and the
  list of what will get you towed.
- **Feed layer** — a map toggle, not a separate screen. Crowdsourced reports fade
  as they approach the 25-minute expiry, then disappear entirely.

### The map has no real street geometry, and works anyway

Chicago publishes no usable street centerline — `6imu-meau` is a map-only view
whose `/resource` endpoint answers with rows that have no columns. So there is no
line geometry to drape color over.

The grid is the substitute, and here it's unusually reliable. 100 address numbers
is one block and 8 blocks is a mile, so a hundred-block is ~201 m. The direction
in an address says which way the numbers climb, which is the axis the street runs
on: "N Wells St" climbs north, so Wells runs north-south. Odd addresses are on
the west side of north-south streets and the south side of east-west ones. That's
enough to draw every block face as its own segment, on the correct side, in the
right place.

It's an approximation and the legend says so. It is used only for painting —
every verdict still comes from the address-range join on the server.

## Sample data, where Chicago publishes nothing

Three things in this app have no public dataset behind them and never will. With
`SAMPLE_DATA` on (the default) they're filled with plausible stand-ins so the app
is usable out of the box; set `SAMPLE_DATA=off` for real data only.

| Gap | Why it's unavailable | What the sample does |
|---|---|---|
| **Meters** | Run by a private concessionaire under the 2008 lease. No locations, rates or hours are published. | A plausible pay box on commercial corridors only, at Loop / Central / Neighborhood rates. |
| **Spot feed** | Live availability isn't in any dataset by definition — it exists only once real users report. | A handful of nearby reports that age and expire on the real 25-minute clock. |
| **Posted hours** | Permit signs carry the enforcement hours; no dataset does. | What a sign in that zone typically reads, until someone photographs the real one. |

The whole rest of this project is built on "an admitted gap beats a confident
guess", so the exception is fenced in by two rules:

1. **Sample data can never make a block look more legal than the real data
   says.** Sample posted hours clamp their leg to `low`, which forces the map to
   paint yellow rather than green — *probably fine, but go and read the sign*.
   `promptPhoto` stays true, and a real photograph still overrides everything.
2. **It is never mistakable for fact.** Every value carries `sample: true`, a
   `sample` provenance string instead of a real source, a detail line that opens
   with `SAMPLE:`, and a blue dashed border with a SAMPLE badge in the UI.

Values are derived deterministically from the block face, so the same block
always reads the same — sample data that reshuffles on every refresh reads as a
bug and can't be demoed.

## What the data can and cannot tell you

This is the part worth reading before building on it. All of it was verified
against the live datasets rather than assumed.

**Permit zones have no geometry.** `u9xt-hiju` is an address-range table — street
name, direction, type, low/high number, odd/even — with no `the_geom`. So the
permit lookup is not a spatial join: it's reverse-geocode to an address, parse it,
and range-match. Simpler and faster than PostGIS, but it means the geocoder's
address normalization *is* the accuracy ceiling.

**Street cleaning is the opposite shape.** `2r7q-emq3` carries both the polygons
and the schedule as month columns (`"april": "1,2"`), so it's a point-in-polygon
test. It is also **Ward-Section granularity, not block level** — the UI says
"your section" and never implies otherwise.

**Closures are address ranges again, not geometry.** This one is worth calling
out because it's the opposite of what you'd assume from the name. The CDOT permit
table carries `streetnumberfrom`/`streetnumberto`/`direction`/`streetname`/
`suffix` — the exact shape as permit zones — so closures reuse the same
range-join with no new spatial machinery. One difference: closures carry **no
parity**, because closing 3642-3700 E 100th St closes both sides.

**Neither permits nor cleaning publish enforcement hours.** This is the important
limitation. Permit zones give you the zone number and nothing about hours; sweep
zones give you dates but not times. Dataset-only, the honest answer is *"permit
zone 1810, posted hours unknown"* — never *"restricted until 6pm"*. Those hours
exist only as text on the physical sign.

Which reframes the photo-OCR feature: it isn't an edge-case fallback, it's the
**only** source of hours. So it's in the core loop. Every response carries
`promptPhoto`, true exactly where our own data is thin, and an OCR'd reading is
cached against the block face — the second driver on that block inherits the
first driver's photo. That's the flywheel: the app asks for a picture only where
a picture is the only possible source.

**Closures are the exception, and the only leg that can be `high`.** A permit
carries real published start and end timestamps, so a closure is the one
dataset-only source that can say "restricted until Aug 30" and mean it.

**Meters have no public dataset at all.** Chicago's metered parking is run by a
private concessionaire and meter locations aren't published. With `SAMPLE_DATA`
off, every response carries an explicit `coverage_gap` reason and the meter leg
of `confidenceByLeg` reads `not_covered`; with it on you get a tagged stand-in
instead. Either way a meter never flips `legal_now` — a metered space is legal,
it just costs money — and meter *expiry* works only if the driver types it in.

**Live open spots are not solvable from any dataset.** `/nearby` is honest about
what it is: *block faces you are legally allowed to park on*, not open spots. The
crowdsourced feed is the only real substitute, which is why it exists.

## Three datasets, not seven

The brief named seven sources. Two pairs turned out to be redundant, verified
against the live API rather than assumed:

- **`u5ai-3efk` (Street Sweeping Schedule)** is redundant with `2r7q-emq3`, which
  carries the same month/date columns alongside the polygons.
- **`rzy5-8tax` (Street Closure Permits)** and **`9zhy-9n5f` (Block Party)** are
  both views onto the same CDOT permit table as **`jdis-5sry`**. Sample
  `uniquekey`s from each resolve inside `jdis-5sry`, and its per-type row counts
  are greater than or equal to theirs on every application type (DOT_OCC 48,628
  in both; DOT_PWO 349,919 vs 272,717; DOT_SE 69,033 vs 67,744), with the
  `BlockParty` worktype present. One fetch covers all three.

That's 460,000 permit rows filtered server-side to the ~8,700 that are live or
upcoming, which is what makes mirroring them into memory reasonable.

### Which closures actually take your parking spot

The portal's `streetclosure` column is `Full`, `Partial`, `Curblane`, `Sidewalk`
or `Intermitte`. Only one question matters — does this remove the space you'd
park in?

`Curblane` is the interesting case: the least dramatic-sounding value, the
largest by volume (3,719 of 8,683 current rows), and **the curb lane is the
parking lane**. It counts. `Sidewalk` doesn't — but it's still reported rather
than hidden, so a driver looking at barricades knows we've seen them. The
exception is a sidewalk permit that also bags the meters, which the row declares
itself in `parkingmeterpostingorbagging`; that has removed parking whatever the
closure column says.

`applicationstatus` is deliberately **not** filtered on. It tracks the permit
workflow, not the closure — today's block parties routinely read
`Closed`/`Complete` because the paperwork is done. Filtering on `Open` would drop
the events happening right now.

## Verdicts are not booleans (but you get one anyway)

The brief asks for `legal_now`, and the data can't really support one, so
`/status` returns both:

```json
{
  "blockfaceId": "S|CANAL|ST|400|O",
  "legal_now": false,
  "band": "red",
  "next_change": "Cleaning Monday 9am–3pm",
  "nextChange": "2026-08-10T14:00:00.000Z",
  "confidence": "medium",
  "confidenceByLeg": {
    "permitZone": "medium", "streetCleaning": "medium",
    "postedSigns": null, "closures": "medium", "meters": "not_covered"
  },
  "promptPhoto": true,
  "reasons": [
    { "type": "street_closure", "activeNow": true, "permitNumber": "DOT1916712",
      "detail": "Curb lane closed now for \"E-5-498-Canal Street\"…" },
    { "type": "permit_zone", "zones": ["119"], "hours": null, "detail": "…" },
    { "type": "coverage_gap", "subject": "meters", "detail": "…" }
  ]
}
```

`legal_now` resolves **pessimistically**: anything we believe is restricted reads
`false`, including the very common "permit zone, hours not published anywhere"
case. That asymmetry is deliberate — a false "restricted" costs a walk to the
next block, a false "legal" costs a ticket. `confidence` carries how much we
actually know, so the boolean never has to pretend.

Confidence is reported **per leg**, with the headline value as the floor across
them. One scalar would mislead in both directions: an unchecked street-cleaning
leg would drag a photograph-verified permit answer down to "low" (burying
something we know precisely), while ignoring that leg would claim "high" for an
answer that could still flip.

`band` is what the map paints. Yellow covers both "legal but not for long" and
"legal as far as we can tell, but we can't see the hours" — from the sidewalk
those are the same instruction: park, but check the sign.

## API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/v1/health` | Store stats, sync time, which integrations are configured |
| `GET` | `/api/v1/status` | `?address=` and/or `?lat=&lng=`. The verdict. |
| `GET` | `/api/v1/nearby` | `&radiusBlocks=3&sweep=1`. Block faces up and down your street. |
| `GET` | `/api/v1/closures` | `?lat=&lng=&radiusMeters=800&days=7`. Map pins. |
| `GET` | `/api/v1/blockface/:id` | Everything known about one block face (URL-encode the `\|`) |
| `POST` | `/api/v1/sign` | `{image, mediaType, address\|lat,lng}` — OCR a sign photo |
| `POST` | `/api/v1/sign/:id/confirm` | Upvote a reading |
| `POST` | `/api/v1/sign/:id/override` | `{rules[]}` or `{dismissed:true}` — the human wins |
| `POST` | `/api/v1/spots` | `{address\|lat,lng, userId, meterExpiresAt}` — park here |
| `GET` | `/api/v1/spots` | Active spots with their upcoming restrictions |
| `GET` | `/api/v1/spots/:id/alerts` | What has fired and what's coming |
| `DELETE` | `/api/v1/spots/:id` | Released the spot |
| `POST` | `/api/v1/reports` | `{address\|lat,lng\|blockfaceId, kind}` — `opening`/`found`/`full` |
| `GET` | `/api/v1/reports` | Live feed, grouped by block face |

## Sign OCR

`POST /api/v1/sign` sends the photo to **Claude Opus 5** vision with a
JSON-schema structured output, so the response is a validated rules object rather
than prose to re-parse:

```json
{
  "sign_type": "permit_zone",
  "zone": "119",
  "rules": [{ "applies": "permit_only", "days": [1,2,3,4,5],
              "start": "18:00", "end": "06:00", "limit_minutes": null }],
  "raw_text": "PERMIT PARKING ONLY 6PM TO 6AM MON-FRI ZONE 119",
  "confidence": 0.93
}
```

The prompt is written for the failure that matters: a confident wrong reading
costs the user a ticket. It's told never to infer a time, day, or zone that isn't
printed, to lower confidence and say which part it couldn't read rather than
guessing to fill the schema, and to emit one rule per stacked panel. Readings
below `SIGN_MIN_CONFIDENCE` (default 0.5) are stored but never allowed to
influence a verdict.

**The user gets the last word.** They're standing in front of the sign; the model
isn't. `override` either replaces the rules or retires the reading, and a
corrected reading bypasses the confidence floor entirely — that floor exists to
stop the *model* guessing, and shouldn't then veto a person reading it with their
own eyes. The original OCR is kept alongside the correction, because the
disagreement is the useful record.

Needs `ANTHROPIC_API_KEY` (or an `ant auth login` profile) and one `npm install`.

## Geocoding

Two providers, tried in order. **Mapbox** if `MAPBOX_TOKEN` is set; otherwise
**Nominatim**, which needs no key.

The fallback exists because the app's primary gesture is "tell me about where I
am standing", and that needs a *reverse* geocode — without one the whole
location-first flow is dead until someone goes and gets an API key, which is a
poor first run for something that otherwise needs no configuration. Nominatim is
slower, rate-limited to 1 req/sec (requests are serialized through a throttle to
respect that), and its house numbers are sometimes ranges. But "works, slowly"
beats "503". Set `MAPBOX_TOKEN` before real traffic; set `NOMINATIM=off` to
require Mapbox.

## Tests

```bash
npm test
```

Both suites run offline with no credentials.

`test/sign-roundtrip.mjs` pins the exact request shape we send Anthropic (model
id, vision block, schema, thinking, fallbacks + beta header), since a
parameter-name typo there is otherwise a 400 you only discover in production.
Then it asserts the loop that matters end to end: *permit zone, hours unknown,
`promptPhoto: true`* → photo → *permit-only 6pm–6am from a photographed sign,
permit leg high*.

`test/closures-and-override.mjs` runs against a synthetic closure file, so it
tests behaviour rather than whichever permits Chicago has open today: parity is
ignored, expired and far-future permits don't match, sidewalk closures don't make
a block illegal, one permit filed under two overlapping ranges collapses to one
reason, and a human override outranks the OCR both ways.

These tests have earned their keep twice. The first caught that a missing
coordinate was clamping the whole verdict to `low` even when hours were known
precisely, which is what led to the per-leg confidence model. It then caught that
adding the Nominatim fallback had silently made the "offline" suite hit the
network and had removed the very no-coordinate case it was asserting on.

## Layout

```
src/blockface.js   block-face identity, address parsing, name normalization
src/sync.js        SODA -> data/*.json (run nightly)
src/store.js       in-memory indexes; range matching + point-in-polygon
src/geocode.js     coordinate <-> address (Mapbox, then keyless Nominatim)
src/status.js      the verdict engine
src/nearby.js      block faces up and down the street
src/sign.js        Claude Opus 5 vision OCR
src/notify.js      move-your-car worker
src/db.js          JSON store for signs, spots, reports
src/time.js        America/Chicago date math
src/server.js      node:http API + static UI
web/               the app — index.html, app.css, app.js (Leaflet, no build step)
docs/postgres-schema.sql   same model, for when one process isn't enough
```

## Operational notes

**Sync nightly.** Permit zones update daily and closure permits are filed
continuously. All three datasets are small enough to mirror and hold in memory,
which keeps Socrata off the request path — a status lookup should never wait on a
third party. The only network hop on `/status` is the geocoder, and none at all
if you pass an address.

**Notifications are one worker on a tick**, not a cron job per parked car — that's
the shape that stops scaling first. Fired notifications are recorded on the spot
record keyed by `trigger:time:lead`, so a restart can't double-push.

Closures get their own, much longer leads (`2880,1440,120` minutes vs `120,30`).
Cleaning and permit hours repeat weekly and you can act on two hours' notice; a
closure is a one-off that can run for days and is known about weeks ahead, so a
warning 30 minutes before the barricades arrive is worth very little.

Two closure cases needed care. A closure that is *already active* when you park
inside it has no future start to count down to, so a lead-time-only worker would
say nothing at all and the car would just get towed — those fire immediately and
deduplicate on the permit numbers rather than the timestamp. And busy blocks
carry several concurrent permits (401 S Canal has four), which are four rows but
one instruction, so they collapse into a single push. Waking someone four times
to tell them the same thing is how an app gets its notifications turned off.

**Street name normalization is load-bearing.** Two mismatches found and fixed
against the real data, both of which produced a *false* "no permit zone" — the
one direction it's dangerous to be wrong in:

- Numbered streets are bare in the portal (`55`, not `55TH`), so ordinals are stripped.
- Trailing directionals are **not** suffixes. `N Lincoln Park West` and
  `E Avenue N` are real streets whose last token a post-directional rule would
  eat, turning them into names the dataset has never heard of. Chicago puts
  directionals before the name, so there's no such rule.

When a street doesn't match the dataset at all, `confidenceByLeg.permitZone`
drops to `low` and a `street_not_in_permit_data` reason says so — because "no
permit zones on this street" and "we spelled it differently" are
indistinguishable from here, and shouldn't be reported as the same thing.

## Data sources

| Purpose | Dataset | Shape |
|---|---|---|
| Permit zones | [`u9xt-hiju`](https://data.cityofchicago.org/Transportation/Parking-Permit-Zones/u9xt-hiju) | 10,392 rows (9,889 `ACTIVE`); address ranges + parity, no geometry |
| Street cleaning | [`2r7q-emq3`](https://data.cityofchicago.org/Sanitation/Street-Sweeping-Zones-2026/2r7q-emq3) | 838 MultiPolygons + month/date columns |
| Closures | [`jdis-5sry`](https://data.cityofchicago.org/Transportation/Transportation-Department-Permits-Street-Closures/jdis-5sry) | ~8,700 live/upcoming; address ranges + a point |
| Geocoding | Mapbox, or keyless Nominatim | Optional / automatic |
| Sign OCR | Claude Opus 5 vision | Optional |
| Basemap | OpenStreetMap via Leaflet | No token |

## Not built

- **Live meter occupancy or rates** — no public data exists. Out of scope by
  design, and reported as a coverage gap rather than guessed at.
- **Live open-spot detection** — not solvable with any dataset. The crowdsourced
  feed is the substitute.
- **Cross-street search** — needs a centerline SODA can't give us. `/nearby`
  walks the street you're on and says so.
- **Real push notifications** — the worker computes and fires them; delivery is a
  `deliver` callback with no APNs/FCM wired up. In the browser they surface as
  the countdown on the spot card.
