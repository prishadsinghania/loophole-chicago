-- Curb — reference Postgres/PostGIS schema.
--
-- Not needed to run the project: src/db.js keeps the same model in a JSON file
-- and the synced datasets live in memory. This is the shape to move to when you
-- outgrow one process. The keys are identical, so the port is mechanical.
--
-- The one thing to preserve when porting: blockface_id is the join key for
-- everything user-generated. Signs, saved cars, and spot reports are all facts
-- about one side of one block, which is why they compose without spatial math.

CREATE EXTENSION IF NOT EXISTS postgis;

-- ---------------------------------------------------------------------------
-- Synced from the Chicago Data Portal (see src/sync.js). Truncate and reload
-- nightly; nothing here is authored by us.
-- ---------------------------------------------------------------------------

-- Parking Permit Zones (u9xt-hiju). NO geometry — this is an address-range
-- table. Note parity is only ever 'O' or 'E': the dataset has no "both sides"
-- value, so a fully-restricted block is represented as two rows.
CREATE TABLE permit_zone (
  row_id           integer PRIMARY KEY,
  zone             text    NOT NULL,
  status           text    NOT NULL,       -- filter to 'ACTIVE'; ~503 rows are 'RESCINDED'
  street_direction char(1) NOT NULL,       -- N / S / E / W
  street_name      text    NOT NULL,       -- normalized: upper, no punctuation, bare ordinals ('55')
  street_type      text,                   -- NULLABLE, and null for 63 real rows — see index note
  addr_low         integer NOT NULL,
  addr_high        integer NOT NULL,
  parity           char(1) NOT NULL CHECK (parity IN ('O', 'E')),
  buffer           boolean NOT NULL DEFAULT false,
  ward_low         integer,
  ward_high        integer
);

-- street_type is deliberately NOT in the index key. The portal stores "KILDARE"
-- with a null type where a geocoder returns "N Kildare Ave"; keying on type
-- would silently drop those blocks, and a false "no permit zone here" is the
-- worst answer this system can produce. Apply type as a soft filter in the
-- query (row.street_type IS NULL OR $type IS NULL OR row.street_type = $type).
CREATE INDEX permit_zone_lookup
  ON permit_zone (street_name, street_direction, addr_low, addr_high)
  WHERE status = 'ACTIVE';

-- Street Sweeping Zones (2r7q-emq3). Carries geometry AND the schedule, so the
-- separate Street Sweeping Schedule dataset (u5ai-3efk) is redundant.
-- dates is {month_number: [day, ...]}, e.g. {"4":[1,2],"5":[13,14]}.
-- The dataset publishes DATES but not TIMES — the 9am-3pm window is an
-- assumption the application makes and labels as such.
CREATE TABLE sweep_zone (
  ward_section char(4) PRIMARY KEY,
  ward         text,
  section      text,
  district     text,
  dates        jsonb   NOT NULL,
  geom         geometry(MultiPolygon, 4326) NOT NULL
);

CREATE INDEX sweep_zone_geom ON sweep_zone USING gist (geom);

-- ---------------------------------------------------------------------------
-- Block faces. Materialized only as a key; there is no row to create before
-- you can reference one, which keeps writes cheap.
--
--   blockface_id = '<dir>|<name>|<type>|<hundred>|<parity>'
--   e.g.           'S|VINCENNES|AVE|11000|O'
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- Application-authored data.
-- ---------------------------------------------------------------------------

-- The ONLY source of enforcement hours in the whole system: neither city
-- dataset publishes them. Keyed to the block face so the second driver on a
-- block inherits the first driver's photo.
CREATE TABLE sign_reading (
  id            bigserial PRIMARY KEY,
  blockface_id  text        NOT NULL,
  zone          text,
  parsed        jsonb       NOT NULL,   -- {sign_type, zone, rules:[{applies,days,start,end,limit_minutes}], raw_text, confidence, notes}
  confidence    real        NOT NULL,
  geom          geometry(Point, 4326),
  photo_url     text,
  confirmations integer     NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Reads always filter on freshness and confidence, so index for that directly.
CREATE INDEX sign_reading_blockface ON sign_reading (blockface_id, created_at DESC);
CREATE INDEX sign_reading_geom ON sign_reading USING gist (geom);

CREATE TABLE saved_spot (
  id               bigserial PRIMARY KEY,
  user_id          text        NOT NULL,
  blockface_id     text        NOT NULL,
  address          text,
  geom             geometry(Point, 4326),
  parked_at        timestamptz NOT NULL DEFAULT now(),
  meter_expires_at timestamptz,            -- user-entered only; there is no meter dataset
  released_at      timestamptz,
  notified         jsonb       NOT NULL DEFAULT '[]'::jsonb  -- fired keys, so restarts cannot double-push
);

-- The notifier sweeps active spots on a fixed tick, so this is its whole query.
CREATE INDEX saved_spot_active ON saved_spot (parked_at) WHERE released_at IS NULL;
CREATE INDEX saved_spot_user ON saved_spot (user_id) WHERE released_at IS NULL;

-- Crowdsourced feed. Decay is the feature: a report from two hours ago is worse
-- than no data, so expires_at is set on write and every read filters on it.
CREATE TABLE spot_report (
  id           bigserial PRIMARY KEY,
  blockface_id text        NOT NULL,
  kind         text        NOT NULL CHECK (kind IN ('opening', 'found', 'full')),
  note         text,
  user_id      text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);

CREATE INDEX spot_report_live ON spot_report (blockface_id, created_at DESC);
CREATE INDEX spot_report_expiry ON spot_report (expires_at);

-- ---------------------------------------------------------------------------
-- The two request-path queries, for reference.
-- ---------------------------------------------------------------------------

-- 1. Permit legality for one address. No spatial math, no network.
--    $1 street_name  $2 street_direction  $3 street_type (may be NULL)  $4 house number
--
-- SELECT zone, buffer, addr_low, addr_high
-- FROM permit_zone
-- WHERE status = 'ACTIVE'
--   AND street_name = $1
--   AND street_direction = $2
--   AND (street_type IS NULL OR $3::text IS NULL OR street_type = $3)
--   AND $4 BETWEEN addr_low AND addr_high
--   AND parity = CASE WHEN $4 % 2 = 1 THEN 'O' ELSE 'E' END;

-- 2. Street cleaning for one coordinate.  $1 lng  $2 lat
--
-- SELECT ward_section, dates
-- FROM sweep_zone
-- WHERE ST_Contains(geom, ST_SetSRID(ST_MakePoint($1, $2), 4326));
