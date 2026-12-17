-- foreign_keys: off
-- Six kinds of entry instead of three: big game splits into deer, turkey and
-- hogs (hunted), birds into waterfowl and doves; hog traps stay. hunts is
-- rebuilt for the new CHECK, with the columns each kind records:
--   deer       age_class, lactating, beam_in, base_in, shot_yd, shot_placement
--   turkey     beard_in, beards, spur_l_in, spur_r_in, activity (gobbling),
--              setup, decoys, calls, shot_yd
--   waterfowl  shells, bands, activity (flight), setup (habitat), decoys, calls
--   dove       shells, bands, activity (flight), setup (field type)
--   hog        tusk_in, setup (method), shot_yd, shot_placement; the hogs
--              themselves are counted in hog_catch, as for traps
--   trap       bait, setup (trigger), escaped
-- Old big game goes by species (anything not turkey or hog becomes deer);
-- an old bird hunt is doves if every bird in the bag was a dove.

CREATE TABLE hunts_new (
    id               INTEGER PRIMARY KEY,
    kind             TEXT NOT NULL CHECK (kind IN ('deer', 'waterfowl', 'turkey', 'dove', 'hog', 'trap')),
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

INSERT INTO hunts_new (id, kind, harvested_at, lat, lon, location_source, property, area, stand, place_label,
    weapon_type, weapon, species, sex, weight_lb, weight_kind, points, rack_in, spread_in, notes,
    temp_f, feels_f, temp_change_24h, wind_mph, gust_mph, wind_dir, pressure_inhg, pressure_trend,
    humidity, cloud_pct, precip_in, conditions, sunrise, sunset, moon_phase, moon_name, moon_illum,
    weather_hourly, weather_source, weather_tries, weather_at, is_sample, created_by, created_at, updated_by, updated_at,
    client_id, validation, shot_lat, shot_lon, hit_lat, hit_lon, recovered_lat, recovered_lon)
SELECT id,
    CASE
        WHEN kind = 'game' AND lower(species) LIKE '%turkey%' THEN 'turkey'
        WHEN kind = 'game' AND (lower(species) LIKE '%hog%' OR lower(species) LIKE '%pig%' OR lower(species) LIKE '%boar%') THEN 'hog'
        WHEN kind = 'game' THEN 'deer'
        WHEN kind = 'bird' AND NOT EXISTS (SELECT 1 FROM bird_bag b WHERE b.hunt_id = hunts.id AND lower(b.species) NOT LIKE '%dove%') THEN 'dove'
        WHEN kind = 'bird' THEN 'waterfowl'
        ELSE kind
    END,
    harvested_at, lat, lon, location_source, property, area, stand, place_label,
    weapon_type, weapon, species,
    CASE WHEN kind = 'game' AND lower(species) LIKE '%turkey%' THEN
        CASE sex WHEN 'Gobbler' THEN 'Adult gobbler' WHEN 'Hen' THEN 'Bearded hen' ELSE sex END
        ELSE sex END,
    weight_lb, weight_kind, points, rack_in, spread_in, notes,
    temp_f, feels_f, temp_change_24h, wind_mph, gust_mph, wind_dir, pressure_inhg, pressure_trend,
    humidity, cloud_pct, precip_in, conditions, sunrise, sunset, moon_phase, moon_name, moon_illum,
    weather_hourly, weather_source, weather_tries, weather_at, is_sample, created_by, created_at, updated_by, updated_at,
    client_id, validation, shot_lat, shot_lon, hit_lat, hit_lon, recovered_lat, recovered_lon
FROM hunts;

-- A hunted hog was one animal with a sex; it becomes a catch of one adult.
INSERT INTO hog_catch (hunt_id, size, sex, count)
SELECT id, 'adult', CASE lower(sex) WHEN 'boar' THEN 'boar' WHEN 'sow' THEN 'sow' ELSE 'unknown' END, 1
FROM hunts_new WHERE kind = 'hog' AND NOT EXISTS (SELECT 1 FROM hog_catch c WHERE c.hunt_id = hunts_new.id);
UPDATE hunts_new SET sex = '', points = NULL, rack_in = NULL, spread_in = NULL, species = 'Feral hog' WHERE kind = 'hog';

DROP TABLE hunts;
ALTER TABLE hunts_new RENAME TO hunts;
CREATE INDEX hunts_harvested ON hunts (harvested_at);
CREATE UNIQUE INDEX hunts_client_id ON hunts (client_id) WHERE client_id IS NOT NULL;
