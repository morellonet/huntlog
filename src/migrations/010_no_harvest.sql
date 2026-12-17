-- No-harvest hunts (sits/outings with no harvest), optional sit end time, and
-- structured wildlife sightings (animals seen, not shot).
ALTER TABLE hunts ADD COLUMN no_harvest INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hunts ADD COLUMN ended_at   TEXT    NOT NULL DEFAULT '';

CREATE TABLE hunt_sightings (
    hunt_id  INTEGER NOT NULL REFERENCES hunts (id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    species  TEXT    NOT NULL,
    count    INTEGER NOT NULL DEFAULT 1,
    seen_at  TEXT    NOT NULL DEFAULT '',
    reason   TEXT    NOT NULL DEFAULT '',
    notes    TEXT    NOT NULL DEFAULT '',
    PRIMARY KEY (hunt_id, position)
);
CREATE INDEX hunt_sightings_hunt ON hunt_sightings (hunt_id, position);
