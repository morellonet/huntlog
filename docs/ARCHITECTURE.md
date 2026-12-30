# Hunt Log Architecture

This document describes the internal architecture, offline synchronization pipeline, authentication boundaries, storage layout, and automated CVE-minimization lifecycle of **Hunt Log**.

---

## System Overview

Hunt Log compiles into a single static Go binary (`CGO_ENABLED=0`) with the entire progressive web application (`src/web/`) embedded via `go:embed`. There is no separate frontend build step, Node runtime, or external database server.

```mermaid
flowchart LR
  subgraph Client["Browser / Installed PWA"]
    UI["SPA Views (ES Modules)"]
    EXIF["exifr-lite (Client EXIF + Resize)"]
    IDB["IndexedDB Outbox (hl-outbox)"]
    SW["Service Worker (sw.js + Cache API)"]
  end

  Proxy["Reverse Proxy (Caddy / Traefik / nginx)<br/>TLS + X-Real-IP"]

  subgraph Server["huntlog Container (dhi.io/static, uid 65532)"]
    HTTP["Go HTTP Server + Embedded Assets (/s/&lt;hash&gt;/)"]
    Auth["Auth &amp; RBAC (users.txt, HMAC Cookies, OAuth)"]
    Photo["5-Size JPEG Pipeline (EXIF Stripped)"]
    Jobs["Background Enrichment (5m ticker)"]
    DB[("SQLite WAL (/data/huntlog.db)")]
    Files[("Photos (/data/photos/&lt;hh&gt;/&lt;id&gt;_*.jpg)")]
    Audit[("Audit Log (/data/audit.log)")]
  end

  ExtWx["Open-Meteo (Weather)"]
  ExtGeo["OSM Nominatim (Reverse Geocode)"]
  ExtOAuth["Google / Apple OAuth"]
  Tiles["Esri / OpenTopoMap Tiles"]
  Auto["automaint (Backup + restore-test + Rollback)"]

  UI --> EXIF --> IDB
  UI <--> SW
  IDB <-->|"HTTPS / JSON + Multipart"| Proxy
  SW <--> Proxy
  Proxy <-->|"HTTP :8080 (TRUSTED_PROXIES)"| HTTP
  HTTP --> Auth
  HTTP --> Photo --> Files
  HTTP <--> DB
  HTTP --> Audit
  Jobs <--> DB
  Jobs --> ExtWx
  Jobs --> ExtGeo
  Auth <--> ExtOAuth
  UI -.->|"Map views only"| Tiles
  Auto -.->|"Stop / Rsync / Start / Healthcheck"| Server
```

---

## Offline-First PWA & Adaptive Upload Pipeline

Hunters regularly log entries in areas with zero or one-bar cellular signal. Hunt Log treats the device as the primary write buffer so saving never blocks on network connectivity.

```mermaid
sequenceDiagram
  autonumber
  actor User as Hunter (Phone PWA)
  participant Form as Form + exifr-lite
  participant IDB as IndexedDB (hl-outbox)
  participant SW as Service Worker / Uploader
  participant API as Hunt Log Server

  User->>Form: Select photo(s) & fill hunt details
  Form->>Form: Extract EXIF date & GPS locally<br/>Downscale photo in browser (1280px or 2048px)
  User->>Form: Tap Save
  Form->>IDB: Persist entry + photo bytes + clientId (UUID)
  alt Signal available & upload finishes within 6 s
    Form->>API: POST /api/photos + POST /api/hunts (clientId)
    API-->>Form: 201 Created (idempotent by clientId)
    Form->>IDB: Remove uploaded item
  else Offline or slow signal (over 6 s)
    Form-->>User: Navigate to Log immediately ("Waiting to upload ↑1")
    Note over IDB,SW: Retries on reconnect, app open, focus, 5/10/20/40s backoff, or Background Sync
    SW->>API: Upload 1280px photo first on weak signal (under 300 kbit/s / 2G / 3G)
    API-->>SW: 201 PhotoRef
    SW->>API: POST /api/hunts (clientId)
    API-->>SW: 200/201 Hunt (deduplicated via clientId)
    Note over IDB,API: When strong signal returns, replace 1280px with 2048px via POST /api/photos/{id}/full
  end
```

### Key Offline Guarantees

- **Idempotency (`client_id`):** Every outbox entry and photo carries a client-generated UUID (`^[A-Za-z0-9-]{8,64}$`). Retrying a request whose response was lost returns the already-saved record rather than creating duplicates.
- **Content-Hashed Assets (`/s/<hash>/`) & Offline Property Maps:** At startup, `loadAssets()` hashes every embedded file under `src/web/` to derive a 10-character `assetVer`. Static assets are served with `Cache-Control: public, max-age=31536000, immutable`, while `sw.js` precaches the app shell (including vendored Leaflet and `exifr-lite`) and caches `/api/waypoints`, `/api/map-features`, and `/api/today` via stale-while-revalidate. Users can also tap **Save map for offline** on `/map` to cache the satellite/topo map tiles covering the property bounding box in Cache Storage (`hl-tiles`).
- **Orphan Photo Window:** Photos uploaded ahead of their entry are stored with `hunt_id IS NULL` and retained for 7 days before cleanup.

---

## Authentication, RBAC & Privacy Redaction

```mermaid
sequenceDiagram
  autonumber
  actor Client
  participant Proxy as Reverse Proxy
  participant Auth as Auth Middleware (src/auth.go)
  participant Users as users.txt (hot-reloaded)
  participant Redact as redact() Allowlist (src/hunts.go)

  Client->>Proxy: Request + Session Cookie (hl_sess)
  Proxy->>Auth: Forward + X-Real-IP
  Auth->>Auth: Validate peer IP against TRUSTED_PROXIES
  Auth->>Users: Check file mtime (2 s throttle), reload if changed
  alt Valid HMAC-SHA256 session & user still enabled/provider allowed
    Auth->>Redact: Attach Principal (admin, writer, or reader)
    Redact-->>Client: Full entries, photos, coordinates, waypoints (+ Settings/Audit for admin)
  else Guest (anonymous - reader enabled)
    Auth->>Redact: Attach Principal (anonymous=true, role=reader)
    Redact-->>Client: Species, outcome, weather summary only<br/>(Strips coords, maps, stands, photos, measurements, authors, no-harvest sits)
  else Unauthenticated & anonymous disabled
    Auth-->>Client: 401 Unauthorized / redirect to /login
  end
```

### Access Control Rules

- **Roles:** `admin` (full read/write access plus `/settings` user management, Map Data administration for waypoints/trails/borders, and audit log access), `writer` (create, edit, and delete entries and photos; legacy alias `rw`), and `reader` (view, search, sort, filter, browse Maps/Places/Stats, export; legacy alias `ro`).
- **Live Two-Way Persistence:** Admins can add, edit, reset passwords, disable/enable, or delete users and toggle anonymous access from **Settings** (`/settings`); changes persist atomically to `config/users.txt` (mode `600`) and refresh in-memory state immediately. Manual edits to `config/users.txt` are hot-reloaded within ~2 seconds (and immediately on admin reload) and remain manageable in the UI. Removing a user, marking them `disabled`/`off`, changing their password, or revoking an OAuth provider immediately invalidates active sessions on the next request.
- **Admin Audit Log (`/data/audit.log`):** Append-only JSON Lines log (mode `600`, auto-rotated at `10 MiB` × 5 archives) recording user management, external `users.txt` reloads, authentication successes/failures/denials, and hunt/photo/waypoint CRUD operations (including field-level diffs on updates). Passwords and secrets are never logged. Accessible only to `admin` users via `/api/admin/audit` and `/api/admin/audit/download` (never cached by the service worker and never included in Takeout exports).
- **Rate Limiting:** Password login enforces 10 failed attempts per client IP and 20 per account name per 15-minute window. Forwarded `X-Real-IP` / `X-Forwarded-For` headers are trusted **only** when the TCP peer falls within `TRUSTED_PROXIES`.

---

## Storage & Image Processing

- **SQLite WAL (`data/huntlog.db`):** Pure-Go `modernc.org/sqlite` with `WAL` journal mode, `foreign_keys(1)`, and `busy_timeout(5000)`. Additive SQL migrations live in `src/migrations/` (`001`–`011`, including `waypoints` and `map_features` for trails and borders) and run automatically on startup. On `SIGTERM`/`SIGINT`, SQLite checkpoints cleanly before exit.
- **5-Tier JPEG Pipeline (`src/photos.go`):** Every uploaded image is decoded, stripped of all EXIF metadata, and written into `data/photos/<first-2-hex>/<photo-id>_<tier>.jpg`:
  - Original normalized full (`2048 px` max edge)
  - `_m` (`1280 px`, medium)
  - `_w` (`960 px`, mobile screen)
  - `_t` (`640 px`, thumbnail)
  - `_s` (`320 px`, list card)
  Missing renditions are backfilled automatically on startup.

---

## Nightly CVE-Minimization & `automaint` Lifecycle

Hunt Log pairs with [automaint](https://github.com/morellonet/automaint) and [vulnscan](https://github.com/morellonet/vulnscan) for hands-off security maintenance:

```mermaid
flowchart LR
  GHA["GitHub Actions (release.yml)<br/>06:00 UTC Daily"] -->|"go vet + test -race + govulncheck<br/>Build on newest dhi.io/static"| Hub["Docker Hub<br/>morello/huntlog:latest &amp; :YYYYMMDD"]
  Hub -->|"Grype SARIF Scan"| Sec["GitHub Security / Summary"]
  Auto["automaint Nightly Run"] -->|"1. Stop &amp; Rsync Backup"| Backup["Dated Hard-Linked Snapshot"]
  Auto -->|"2. Weekly Restore Test"| RT["./restore-test (Offline Healthcheck)"]
  Auto -->|"3. Pull morello/huntlog:latest"| Pull["Recreate Container if Digest Changed"]
  Pull -->|"4. Wait for HEALTHCHECK"| OK{"Healthy?"}
  OK -->|"Yes"| Done["0-Downtime-Risk Update Complete"]
  OK -->|"No"| Rollback["Automatic Rollback to Previous Image ID"]
```

---

## Container Hardening

- **Distroless Runtime:** `dhi.io/static` (musl Alpine) containing only the static `/huntlog` binary and non-root `/data` and `/config` mount points (`UID:GID 65532:65532` default, overridable via `PUID`/`PGID`).
- **Compose Controls:** `read_only: true`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `ipc: private`, bounded `tmpfs` (`/tmp`, `rw,noexec,nosuid,nodev,mode=1700`, 128 MB), `ulimits` (`nofile: 4096`), `stop_grace_period: 15s`, `logging` (`json-file`, `10m` x `3`), `cpus: 2`, `mem_limit: 2g`, `memswap_limit: 2g`, `pids_limit: 128`, and localhost-only default port binding (`HUNTLOG_BIND=127.0.0.1`).
- **HTTP Security Headers:** Strict Content Security Policy (`default-src 'self'`, allowlisted Esri/OpenTopoMap map tile hosts in `img-src` and `connect-src` for offline tile caching), `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, `SameSite` + `HttpOnly` + `Secure` (when `BASE_URL` is `https://`) cookies, and Origin/Sec-Fetch-Site CSRF protection.
