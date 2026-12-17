-- The wind directions a stand hunts well in (the wind blowing from where you
-- don't expect deer to approach), set per stand in the app. Used, with past
-- harvests, to suggest which stand to hunt today. Keyed by the stand's name,
-- lower-cased, so it applies to the waypoint and entries of that name.
CREATE TABLE stand_winds (
    name_key    TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    winds       TEXT NOT NULL DEFAULT '',   -- e.g. "N,NE,NW" (8-point compass)
    updated_by  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
