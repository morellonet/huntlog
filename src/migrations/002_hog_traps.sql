-- foreign_keys: off
-- Hog trapping: a third kind of entry ('trap') with its catch counted by size
-- and sex. SQLite can't change a CHECK constraint in place, so hunts is
-- rebuilt (same columns, same order) with 'trap' allowed. The runner turns
-- foreign keys off for this file so dropping the old table doesn't cascade
-- into hunt_hunters, bird_bag and photos, then verifies them afterwards.

CREATE TABLE hunts_new (
    id               INTEGER PRIMARY KEY,
    kind             TEXT NOT NULL CHECK (kind IN ('game', 'bird', 'trap')),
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
    species          TEXT NOT NULL DEFAULT '',
    sex              TEXT NOT NULL DEFAULT '',
    weight_lb        REAL,                       -- for traps: estimated total weight
    weight_kind      TEXT NOT NULL DEFAULT '',
    points           INTEGER,
    rack_in          REAL,
    spread_in        REAL,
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
    updated_at       TEXT NOT NULL
);
INSERT INTO hunts_new SELECT * FROM hunts;
DROP TABLE hunts;
ALTER TABLE hunts_new RENAME TO hunts;
CREATE INDEX hunts_harvested ON hunts (harvested_at);

-- One row per size and sex with at least one hog.
CREATE TABLE hog_catch (
    hunt_id INTEGER NOT NULL REFERENCES hunts (id) ON DELETE CASCADE,
    size    TEXT NOT NULL CHECK (size IN ('piglet', 'yearling', 'adult')),
    sex     TEXT NOT NULL CHECK (sex IN ('boar', 'sow', 'unknown')),
    count   INTEGER NOT NULL CHECK (count > 0),
    PRIMARY KEY (hunt_id, size, sex)
);
