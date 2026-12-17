-- Initial schema. Times are local wall-clock strings in the app's time zone
-- (TZ, default UTC) as "YYYY-MM-DDTHH:MM"; audit stamps are UTC RFC 3339.

CREATE TABLE hunts (
    id               INTEGER PRIMARY KEY,
    kind             TEXT NOT NULL CHECK (kind IN ('game', 'bird')),
    harvested_at     TEXT NOT NULL,
    lat              REAL,
    lon              REAL,
    location_source  TEXT NOT NULL DEFAULT '',   -- exif | device | map | stand | ''
    property         TEXT NOT NULL DEFAULT '',
    area             TEXT NOT NULL DEFAULT '',
    stand            TEXT NOT NULL DEFAULT '',
    place_label      TEXT NOT NULL DEFAULT '',   -- reverse-geocoded "County, ST"
    weapon_type      TEXT NOT NULL DEFAULT '',
    weapon           TEXT NOT NULL DEFAULT '',   -- caliber / gauge / model
    species          TEXT NOT NULL DEFAULT '',   -- game only; birds use bird_bag
    sex              TEXT NOT NULL DEFAULT '',
    weight_lb        REAL,
    weight_kind      TEXT NOT NULL DEFAULT '',
    points           INTEGER,
    rack_in          REAL,                       -- gross rack score, inches
    spread_in        REAL,                       -- inside spread, inches
    notes            TEXT NOT NULL DEFAULT '',

    -- weather at the harvest hour (Open-Meteo) and computed sun/moon
    temp_f           REAL,
    feels_f          REAL,
    temp_change_24h  REAL,
    wind_mph         REAL,
    gust_mph         REAL,
    wind_dir         INTEGER,
    pressure_inhg    REAL,
    pressure_trend   TEXT NOT NULL DEFAULT '',   -- rising | steady | falling
    humidity         INTEGER,
    cloud_pct        INTEGER,
    precip_in        REAL,
    conditions       TEXT NOT NULL DEFAULT '',
    sunrise          TEXT NOT NULL DEFAULT '',
    sunset           TEXT NOT NULL DEFAULT '',
    moon_phase       REAL,                       -- 0 new, 0.5 full
    moon_name        TEXT NOT NULL DEFAULT '',
    moon_illum       INTEGER,
    weather_hourly   TEXT NOT NULL DEFAULT '',   -- JSON, hours around the harvest
    weather_source   TEXT NOT NULL DEFAULT '',   -- archive | forecast | '' (not fetched yet)
    weather_tries    INTEGER NOT NULL DEFAULT 0,
    weather_at       TEXT NOT NULL DEFAULT '',

    is_sample        INTEGER NOT NULL DEFAULT 0,
    created_by       TEXT NOT NULL DEFAULT '',
    created_at       TEXT NOT NULL,
    updated_by       TEXT NOT NULL DEFAULT '',
    updated_at       TEXT NOT NULL
);
CREATE INDEX hunts_harvested ON hunts (harvested_at);

CREATE TABLE hunt_hunters (
    hunt_id    INTEGER NOT NULL REFERENCES hunts (id) ON DELETE CASCADE,
    position   INTEGER NOT NULL,
    name       TEXT NOT NULL,
    is_shooter INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hunt_id, position)
);
CREATE INDEX hunt_hunters_name ON hunt_hunters (name);

CREATE TABLE bird_bag (
    hunt_id  INTEGER NOT NULL REFERENCES hunts (id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    species  TEXT NOT NULL,
    count    INTEGER NOT NULL,
    PRIMARY KEY (hunt_id, position)
);

CREATE TABLE photos (
    id         TEXT PRIMARY KEY,
    hunt_id    INTEGER REFERENCES hunts (id) ON DELETE SET NULL,
    position   INTEGER NOT NULL DEFAULT 0,
    width      INTEGER NOT NULL,
    height     INTEGER NOT NULL,
    taken_at   TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE INDEX photos_hunt ON photos (hunt_id, position);

-- Hourly weather per ~2 km grid cell and local day, so many entries at the
-- same property share one fetch.
CREATE TABLE weather_cache (
    cell       TEXT NOT NULL,
    day        TEXT NOT NULL,
    source     TEXT NOT NULL,
    hours      TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (cell, day)
);

CREATE TABLE geocode_cache (
    cell  TEXT PRIMARY KEY,
    label TEXT NOT NULL
);
