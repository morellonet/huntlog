-- Waypoints imported from an onX Maps export (GPX or KML; onX has no API).
-- They name locations: the form offers the nearest one as the stand, and the
-- map picker shows them. Re-importing an export updates waypoints in place:
-- matched by the export's own ID when it has one, otherwise by name and
-- position. Audit stamps are UTC RFC 3339.
CREATE TABLE waypoints (
    id           INTEGER PRIMARY KEY,
    name         TEXT NOT NULL,
    lat          REAL NOT NULL,
    lon          REAL NOT NULL,
    notes        TEXT NOT NULL DEFAULT '',
    folder       TEXT NOT NULL DEFAULT '',   -- the export's folder, when it has one
    icon         TEXT NOT NULL DEFAULT '',   -- onX icon or GPX symbol name
    color        TEXT NOT NULL DEFAULT '',
    source_id    TEXT,                       -- the export's ID for the waypoint, when it has one
    imported_by  TEXT NOT NULL,
    imported_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX waypoints_source_id ON waypoints (source_id) WHERE source_id IS NOT NULL;
