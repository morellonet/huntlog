-- foreign_keys: off
-- A seventh kind: varmints (coyotes, squirrels, raccoons, others), counted
-- by species in bird_bag like a bird hunt. Only the kind CHECK changes, so
-- hunts is rebuilt with the same columns in the same order.

CREATE TABLE hunts_new (
    id               INTEGER PRIMARY KEY,
    kind             TEXT NOT NULL CHECK (kind IN ('deer', 'waterfowl', 'turkey', 'dove', 'hog', 'trap', 'varmint')),
    harvested_at     TEXT NOT NULL,
    lat              REAL,
    lon              REAL,
    location_source  TEXT NOT NULL DEFAULT '',
    property         TEXT NOT NULL DEFAULT '',
    area             TEXT NOT NULL DEFAULT '',
    stand            TEXT NOT NULL DEFAULT '',   -- for traps: the trap's name
    place_label      TEXT NOT NULL DEFAULT '',
    weapon_type      TEXT NOT NULL DEFAULT '',   -- for traps: 'Trap'
    weapon           TEXT NOT NULL DEFAULT '',   -- for traps: the trap type (corral, box…)
    species          TEXT NOT NULL DEFAULT '',   -- deer, turkey, hog, trap; bird kinds use bird_bag
    sex              TEXT NOT NULL DEFAULT '',   -- deer: Buck/Doe/Button buck; turkey: Adult gobbler/Jake/Bearded hen
    weight_lb        REAL,                       -- hogs: the heaviest; traps: estimated total
    weight_kind      TEXT NOT NULL DEFAULT '',
    points           INTEGER,
    rack_in          REAL,                       -- gross rack score, inches
    spread_in        REAL,                       -- inside spread, inches
    notes            TEXT NOT NULL DEFAULT '',
    temp_f           REAL,
    feels_f          REAL,
    temp_change_24h  REAL,
    wind_mph         REAL,
    gust_mph         REAL,
    wind_dir         INTEGER,
    pressure_inhg    REAL,
    pressure_trend   TEXT NOT NULL DEFAULT '',
    humidity         INTEGER,
    cloud_pct        INTEGER,
    precip_in        REAL,
    conditions       TEXT NOT NULL DEFAULT '',
    sunrise          TEXT NOT NULL DEFAULT '',
    sunset           TEXT NOT NULL DEFAULT '',
    moon_phase       REAL,
    moon_name        TEXT NOT NULL DEFAULT '',
    moon_illum       INTEGER,
    weather_hourly   TEXT NOT NULL DEFAULT '',
    weather_source   TEXT NOT NULL DEFAULT '',
    weather_tries    INTEGER NOT NULL DEFAULT 0,
    weather_at       TEXT NOT NULL DEFAULT '',
    is_sample        INTEGER NOT NULL DEFAULT 0,
    created_by       TEXT NOT NULL DEFAULT '',
    created_at       TEXT NOT NULL,
    updated_by       TEXT NOT NULL DEFAULT '',
    updated_at       TEXT NOT NULL,
    client_id        TEXT,
    validation       TEXT NOT NULL DEFAULT '',
    shot_lat         REAL,
    shot_lon         REAL,
    hit_lat          REAL,
    hit_lon          REAL,
    recovered_lat    REAL,
    recovered_lon    REAL,
    age_class        TEXT NOT NULL DEFAULT '',   -- deer, by tooth wear: ½, 1½ … 5½+
    lactating        INTEGER,                    -- does: 1 milk present, 0 none, NULL not checked
    beam_in          REAL,                       -- main beam length, longer side
    base_in          REAL,                       -- main beam circumference above the burr
    shot_yd          INTEGER,                    -- shot distance as ranged (the map points give one too)
    shot_placement   TEXT NOT NULL DEFAULT '',
    beard_in         REAL,                       -- all beards added together (the NWTF score's figure)
    beards           INTEGER,
    spur_l_in        REAL,
    spur_r_in        REAL,
    tusk_in          REAL,                       -- longest tusk
    activity         TEXT NOT NULL DEFAULT '',   -- turkey: gobbling; waterfowl, doves: how many birds flew
    setup            TEXT NOT NULL DEFAULT '',   -- turkey setup, habitat, dove field, hog method, trap trigger
    decoys           TEXT NOT NULL DEFAULT '',
    calls            TEXT NOT NULL DEFAULT '',
    shells           INTEGER,
    bands            TEXT NOT NULL DEFAULT '',   -- band numbers, for reportband.gov
    bait             TEXT NOT NULL DEFAULT '',
    escaped          INTEGER                     -- traps: hogs that got out or wouldn't go in
);

INSERT INTO hunts_new SELECT * FROM hunts;
DROP TABLE hunts;
ALTER TABLE hunts_new RENAME TO hunts;
CREATE INDEX hunts_harvested ON hunts (harvested_at);
CREATE UNIQUE INDEX hunts_client_id ON hunts (client_id) WHERE client_id IS NOT NULL;
