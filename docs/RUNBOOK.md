# Hunt Log Operations Runbook

Day-to-day administration, reverse proxy configuration, OAuth setup, backup/restore, and troubleshooting for **Hunt Log**.

---

## 1. Deployment Modes

### Direct Host Port (LAN / Quickstart)

The default [`docker-compose.yml`](../docker-compose.yml) binds `${HUNTLOG_BIND:-127.0.0.1}:${HUNTLOG_PORT:-8080}:8080` and reads configuration from `.env` (keep `data/` and `config/` mode `750`, and `.env` / `config/users.txt` mode `600`):

```bash
curl -fsSL https://raw.githubusercontent.com/morellonet/huntlog/main/install.sh | bash
```

### Behind a Reverse Proxy (Recommended for Internet / HTTPS)

For HTTPS and Google/Apple Sign-In, place Hunt Log behind a TLS-terminating reverse proxy (Caddy, Traefik, or nginx) and suppress the host port binding using [`docs/docker-compose.proxy.example.yml`](docker-compose.proxy.example.yml) copied to `docker-compose.override.yml`:

```bash
cp docs/docker-compose.proxy.example.yml docker-compose.override.yml
# Edit BASE_URL, PROPERTY_NAME, PROPERTY_LAT, PROPERTY_LON, TRUSTED_PROXIES, and network name
docker compose up -d
```

#### Example Caddyfile

```caddyfile
huntlog.example.com {
    reverse_proxy huntlog:8080 {
        header_up X-Real-IP {remote_host}
    }
}
```

#### Example nginx `location`

```nginx
location / {
    proxy_pass http://huntlog:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 32m;
}
```

> **Note:** Set `TRUSTED_PROXIES` to the CIDR of your reverse-proxy Docker network (e.g. `172.20.0.0/16`) so login rate-limiting evaluates the real client IP instead of the proxy IP. Also set `BASE_URL=https://huntlog.example.com` so session and OAuth cookies carry the `Secure` attribute.

---

## 2. Managing Users (`config/users.txt` & Admin Settings)

`config/users.txt` (keep mode `600`) controls access. Admins can manage users either directly in the web UI (**Settings → Users**, `/settings`) or by editing `config/users.txt` on disk. Web UI changes persist atomically to `config/users.txt` and take effect immediately; manual file edits are picked up within ~2 seconds without restarting the container and appear in **Settings**:

```text
# name                  password | google | apple | google,apple | -   role     [disabled]
alice                   s3cret-pass                                    admin
charlie                 writer-pass                                    writer
bob                     another-pass                                   reader
member@example.com      google                                         writer
guest@example.com       google,apple                                   reader
anonymous               -                                              reader
```

- **`admin`:** Full read/write access plus **Settings** (user management, **Map Data** management for waypoints/trails/borders, guest toggle, and admin-only audit log). The app prevents removing, disabling, or demoting the last active admin account.
- **`writer` (legacy alias `rw`):** Create, edit, and delete entries and upload photos. No user management, map data administration, or audit log access.
- **`reader` (legacy alias `ro`):** View, search, filter, browse Maps/Stats/Places, and export CSV/GPX/Takeout ZIP.
- **`anonymous - reader`:** Enables redacted guest access. Toggle in **Settings** or remove/mark `disabled` to require login for all routes.
- **Disabling a user:** Use **Settings → Users → Disable**, append `disabled` (or `off`), or comment out the line with `#`. Active sessions terminate immediately on the user's next request.
- **Read-write `/config` mount:** Ensure `docker-compose.yml` mounts `./config:/config` (without `:ro`) so changes from **Settings** can persist to `config/users.txt`. Existing deployments still mounted `:ro` remain safe and display a notice in Settings until updated.

### Admin Audit Log (`/data/audit.log`)

Hunt Log writes an append-only structured JSON Lines audit log to `/data/audit.log` (mode `600`, auto-rotated at `10 MiB` with up to 5 archives: `audit.log.1`–`audit.log.5`; path overridable via `AUDIT_LOG_FILE`).

- Tracks user management (`user.create`, `user.update`, `user.delete`, `anonymous.update`, `users.reload_external`), authentication events (`auth.login`, `auth.login_failed`, `auth.login_blocked`, `auth.logout`, `auth.oauth_failed`, `auth.write_denied`, `auth.admin_denied`), hunt CRUD (`hunt.create`, `hunt.update` with field-level before/after diffs, `hunt.delete`), photo uploads/upgrades, map data and waypoint imports/edits/deletes (`waypoint.create`, `waypoint.update`, `waypoint.delete`, `waypoint.import`, `map.import`, `map.update`, `map.delete`), and audit log downloads.
- Passwords, session cookies, and private keys are never logged.
- Only `admin` users can view, filter, or download the log (**Settings → Audit log**, JSONL or CSV). It is never cached by the service worker and never included in Takeout ZIP exports.

### Managing Property Maps (Waypoints, Trails & Borders)

Admins manage all property map data in **Settings → Map Data** (`/settings?tab=map`):

- **Importing from onX Maps:** Export from onX Web Map (`webmap.onxmaps.com`) or the onX mobile app as **KML / KMZ** (recommended: preserves property border polygons, trails, colors, and hunting icons in one file) or **GPX**. Choose whether to import **All layers**, **Waypoints only**, **Trails only**, or **Borders only**, optionally check **Keep existing items not in this file** for partial exports, and click **Preview import** to verify all additions, updates, and removals before applying.
- **Manual management:** Add or edit individual waypoints using coordinates, **Pick on map**, or **Use my GPS**; edit names, colors, line styles, visibility, or reclassify imported items between **Trail** and **Property Border**.
- **Field navigation without onX:** Any logged-in user can open **Maps** (`/map`) to browse the property in portrait or landscape, search waypoints with autocomplete and recently used bubbles, filter by category, turn on live GPS (with a **Walk-to-Stand** distance & bearing guide line), inspect live wind direction and stand downwind scent cones, measure distances in yards/miles, jump to stand scorecards or prefilled hunt logging, and tap **Save map for offline** to cache property satellite/topo tiles for zero-signal hunts.

---

## 3. Setting Up Google & Apple Sign-In (Optional)

### Google OAuth

1. In Google Cloud Console, create an **OAuth 2.0 Client ID** (Web application).
2. Add Authorized redirect URI: `https://<your-host>/auth/google/callback`.
3. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`.
4. Add user emails with provider `google` (or `google,apple`) in `config/users.txt`.
5. Recreate the container: `docker compose up -d`.

### Sign in with Apple

1. In Apple Developer Portal, register an App ID and a **Services ID** (`APPLE_CLIENT_ID`, e.g. `com.example.huntlog.web`).
2. Configure **Sign in with Apple** on the Services ID with your domain and Return URL `https://<your-host>/auth/apple/callback` (click **Done**, then **Continue -> Save**).
3. Create a Sign in with Apple key (`.p8`), note your 10-character **Team ID** and **Key ID**, and place the `.p8` file at `config/apple.p8` (`chmod 600`).
4. Set `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, and `APPLE_PRIVATE_KEY_FILE=/config/apple.p8` (or `APPLE_PRIVATE_KEY`) in `.env`.
5. Recreate the container: `docker compose up -d`.

> **Apple Hide My Email:** If a user chooses "Hide My Email", Apple sends a `@privaterelay.appleid.com` address. Rejected login addresses are logged in `docker logs huntlog` so the administrator can add them to `config/users.txt`.

---

## 4. Seeding & Purging Sample Data

Load synthetic sample hunts (with generated placeholder photos and optional Open-Meteo historical weather):

```bash
docker compose run --rm huntlog seed --years 2
# Offline / faster:
docker compose run --rm huntlog seed --years 2 --no-weather
```

Remove all sample entries (`is_sample = 1`) and their photos while preserving real entries:

```bash
docker compose run --rm huntlog purge-samples
```

---

## 5. `automaint` Integration (Nightly Backups, Restore Tests & Updates)

Hunt Log's reference `docker-compose.yml` is built for [automaint](https://github.com/morellonet/automaint):

- **Consistent Backups:** `automaint` (`cc.sh`) stops `huntlog` (triggering an SQLite WAL checkpoint), mirrors `./data`, `./config`, `docker-compose.yml`, and `.env` into dated hard-linked snapshots, and restarts the container.
- **Weekly Restore Verification:** `restore-test` validates the SQLite header, verifies the `hunts` table, boots an isolated `--network none --read-only --cap-drop ALL` container against the restored copy, and confirms `/huntlog healthcheck` passes.
- **Nightly CVE Updates + Rollback:** At `06:00 UTC` daily, GitHub Actions rebuilds `morello/huntlog:latest` on the newest `dhi.io/static` base. When `automaint` pulls the updated digest, it waits for the Compose `healthcheck`; any unhealthy update automatically rolls back to the prior image ID.

---

## 6. Manual Backup & Restore on Another Host

To snapshot manually:

```bash
docker compose down
rsync -aHAX ./data ./config docker-compose.yml docker-compose.override.yml .env /path/to/backup/huntlog/
docker compose up -d
```

To restore onto a new machine:

1. Copy the backed-up directory to the new host.
2. Ensure `.env`, `config/users.txt`, and `config/*.p8` have mode `600`.
3. Validate with `./restore-test .` (optional) and start with `docker compose up -d`.
4. Update `BASE_URL` and OAuth redirect URLs if the hostname changed.

### Self-Service Full Data Export ("Takeout" ZIP)

Any logged-in `reader`, `writer`, or `admin` user can open **Export → Full archive (Takeout ZIP)** from the Log toolbar (`GET /api/export/takeout`) to download a portable `huntlog-takeout-YYYY-MM-DD.zip` package containing `manifest.json` (with SHA-256 checksums), `summary/` (`hunts.csv`, `sightings.csv`, `bag_and_catch.csv`, `hunts.gpx`, `hunts.geojson`), `metadata/` (`property.json`, `hunters.json`/`csv`, `places.json`/`csv`, `waypoints.json`/`gpx`/`geojson`, `map_features.json`/`geojson`, `stand_winds.json`), and per-season `hunts/<season>/<entry>/` folders (`entry.json`, `entry.md`, `weather-hourly.json`, `track.geojson`, and full-resolution EXIF-stripped JPEG photos). Passwords, OAuth keys, session secrets, `users.txt`, and `audit.log` are never included.

---

## 7. Troubleshooting

- **Container OOM-killed during multi-photo upload:** Ensure `mem_limit` is at least `2g` (decoding three 12 MP JPEGs concurrently peaks near ~1 GB).
- **OAuth fails with redirect mismatch:** Verify `BASE_URL` matches the exact scheme and host in your browser (`https://...` with no trailing slash).
- **Locked out by rate limiter:** Wait 15 minutes or check `docker logs huntlog` to confirm `TRUSTED_PROXIES` matches your reverse proxy IP/CIDR.
- **Database migrations on startup:** Run `docker logs huntlog` to inspect applied migrations (`001`–`011`) and startup photo backfill status.
