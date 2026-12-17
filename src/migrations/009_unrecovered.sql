-- Animals shot but not recovered, plus an optional last-blood tracking pin.
ALTER TABLE hunts ADD COLUMN not_recovered INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hunts ADD COLUMN last_blood_lat REAL;
ALTER TABLE hunts ADD COLUMN last_blood_lon REAL;
