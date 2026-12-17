-- Harvest validation tag/confirmation number, and where a big-game animal was shot from, hit and
-- recovered. Some regions require deer and turkey to be validated within a
-- reporting window; the app reminds until the validation number is entered.
-- The entry's own lat/lon stays the harvest location (usually the photo's).
ALTER TABLE hunts ADD COLUMN validation TEXT NOT NULL DEFAULT '';
ALTER TABLE hunts ADD COLUMN shot_lat REAL;      -- where the hunter shot from (the stand)
ALTER TABLE hunts ADD COLUMN shot_lon REAL;
ALTER TABLE hunts ADD COLUMN hit_lat REAL;       -- where the animal was when hit
ALTER TABLE hunts ADD COLUMN hit_lon REAL;
ALTER TABLE hunts ADD COLUMN recovered_lat REAL; -- where it was found
ALTER TABLE hunts ADD COLUMN recovered_lon REAL;
