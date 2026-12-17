-- Offline outbox: phones give each new entry and photo an ID when it's saved,
-- so an upload retried after a dropped connection finds the copy that already
-- arrived instead of creating a duplicate. NULL for anything made before.
ALTER TABLE hunts ADD COLUMN client_id TEXT;
ALTER TABLE photos ADD COLUMN client_id TEXT;
CREATE UNIQUE INDEX hunts_client_id ON hunts (client_id) WHERE client_id IS NOT NULL;
CREATE UNIQUE INDEX photos_client_id ON photos (client_id) WHERE client_id IS NOT NULL;
