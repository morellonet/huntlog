-- Trails (LineString / MultiLineString) and property borders (Polygon / MultiPolygon)
-- imported from onX Maps GPX, KML, or KMZ exports.
CREATE TABLE map_features (
    id           INTEGER PRIMARY KEY,
    kind         TEXT NOT NULL CHECK (kind IN ('trail', 'border')),
    name         TEXT NOT NULL,
    geometry     TEXT NOT NULL,
    notes        TEXT NOT NULL DEFAULT '',
    folder       TEXT NOT NULL DEFAULT '',
    color        TEXT NOT NULL DEFAULT '',
    line_style   TEXT NOT NULL DEFAULT '',
    line_weight  INTEGER NOT NULL DEFAULT 0,
    fill_opacity REAL NOT NULL DEFAULT 0,
    visible      INTEGER NOT NULL DEFAULT 1,
    source_id    TEXT,
    imported_by  TEXT NOT NULL,
    imported_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX map_features_source_id ON map_features (source_id) WHERE source_id IS NOT NULL;
