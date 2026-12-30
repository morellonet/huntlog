# Hunt Log

[![CI](https://github.com/morellonet/huntlog/actions/workflows/ci.yml/badge.svg)](https://github.com/morellonet/huntlog/actions/workflows/ci.yml)
[![Release Image](https://github.com/morellonet/huntlog/actions/workflows/release.yml/badge.svg)](https://github.com/morellonet/huntlog/actions/workflows/release.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Docker Hub](https://img.shields.io/docker/v/morello/huntlog?label=morello%2Fhuntlog&sort=semver)](https://hub.docker.com/r/morello/huntlog)

**Self-hosted, offline-first hunting log PWA with interactive property maps, automatic weather, moon phase, GPS/EXIF photo processing, onX sync, and OAuth/RBAC.**

Hunt Log compiles into a single static Go binary with an embedded progressive web app (`src/web/`) and SQLite storage (`DATA_DIR`). It is built for real-world field use where cell signal is weak or absent: entries and photos save straight to the phone's IndexedDB outbox and upload automatically when connectivity returns.

---

## Key Features

- **Seven hunt kinds:** Deer, Waterfowl, Turkey, Dove, Hog, Hog Trap, and Varmint—each with tailored fields, species/bag/catch counters, and kind-safe switching.
- **Offline-first PWA & adaptive photo uploads:** Entries and photos save locally to IndexedDB (`hl-outbox`) in milliseconds. On slow connections (`< 300 kbit/s` or 2G/3G), 1280 px photos upload first and automatically upgrade to 2048 px when strong signal returns. Every upload carries a client-generated UUID (`client_id`) for duplicate-free retries.
- **5-tier EXIF-stripped JPEG pipeline:** Photos are decoded, stripped of all EXIF metadata, and stored in five responsive sizes (`2048`, `1280`, `960`, `640`, `320` px) with automatic EXIF date/GPS form prefill before stripping.
- **Automatic weather, astronomy & geocoding:** Enriches entries asynchronously via Open-Meteo (historical archive & forecast), local sunrise/sunset & moon illumination math, and rate-limited OpenStreetMap Nominatim (`County, ST`).
- **Interactive property maps (no onX app required for guests):** Full-viewport **Maps** view (`/map`, second tab right of **Log**) designed for any phone, tablet, or desktop in portrait or landscape. Displays onX color-coded waypoints with custom hunting icons, trails/roads, and property borders; floating search with autocomplete, recently used bubbles, and category filter chips; live GPS position with a **Walk-to-Stand** distance & bearing guide line; live wind direction badge with a downwind scent cone on selected stands; tap-to-measure distance tool (yards/miles); shareable `/map?w=...` deep links and Apple/Google Maps driving handoff; direct jump to a stand's scorecard (`/place?name=...`) or **Log a hunt here** (`/new`); and one-tap **Save map for offline** property tile caching.
- **onX Maps sync & Admin Map Data management:** Under **Settings → Map Data** (admin-only), import combined onX KML/KMZ/GPX exports (auto-sorting waypoints, trails, and property borders with colors, icons, and line styles) or separate per-layer files with full add/update/rename/move/remove previews, manually add or edit waypoints via map pin picker or GPS, and toggle visibility or reclassify trails ↔ borders. Waypoints also power automatic stand matching within 150 m (one-tap offer up to 800 m) and stand scorecards + wind effectiveness tables.
- **Shot & recovery tracking:** Map pins for shooting position, hit, last blood, and recovery location, plus **Not recovered** tracking and exclusions from harvest tallies.
- **No-harvest sits & sightings:** Log hunt windows, animals seen (not shot), and reasons passed; view Stand scorecards and **All sits & movement** in Stats.
- **One-tap hunt sharing:** Logged-in users can share formatted emoji summaries (hunter, stand, date/time window, harvest/outcome details, sightings, weather & moon phase, and direct link) via the native mobile share sheet or a desktop preview dialog with one-click clipboard copy.
- **RBAC, Admin Settings, OAuth & Audit Log:** File-backed `config/users.txt` with three roles (`admin`, `writer`, `reader`, plus legacy `rw`/`ro` aliases), hot-reloaded in ~2 s and manageable live in the admin-only **Settings** UI (**Users**, **Map Data**, and **Audit log**) with immediate effect. Includes auth provider availability indicators with setup docs links, optional Google Sign-In and Sign in with Apple, an optional `anonymous` redacted guest mode, and an admin-only append-only JSONL audit log (`/data/audit.log`, rotated automatically) covering user management, authentication events, and hunt/photo/map CRUD operations.

---

## Reference Screenshots

Captured from synthetic sample data (`seed --years 2`, `PROPERTY_NAME="Pine Creek Club"`):

| Desktop Log | Interactive Property Map (Satellite, Trails, Borders & Scent Cone) |
|---|---|
| ![Hunt Log desktop view](docs/images/log-desktop.png) | ![Interactive property map desktop view](docs/images/map-desktop.png) |

| Entry Detail (Photo, Weather & Moon) | Admin Settings — Map Data (onX Import & Management) |
|---|---|
| ![Entry detail desktop view](docs/images/detail-desktop.png) | ![Settings Map Data desktop view](docs/images/settings-map-desktop.png) |

| Stats Dashboard | Mobile Log PWA | Mobile Map PWA |
|---|---|---|
| ![Stats dashboard view](docs/images/stats-desktop.png) | ![Mobile log view](docs/images/mobile-log.png) | ![Mobile map view](docs/images/map-mobile.png) |

---

## Complementary Ecosystem (Standalone by Design)

Hunt Log runs completely standalone—and integrates cleanly with complementary `morellonet` projects for hands-off single-node operations:

| Project | Role | Relationship |
|---|---|---|
| **[huntlog](https://github.com/morellonet/huntlog)** | Self-hosted offline-first hunting log PWA (`morello/huntlog:latest`) | Standalone Go + SQLite Compose stack with `HEALTHCHECK` and `restore-test` |
| **[automaint](https://github.com/morellonet/automaint)** | Nightly backups, weekly `restore-test`, automatic updates & healthcheck rollback | Stops `huntlog` for consistent SQLite snapshots, runs `./restore-test`, pulls nightly `morello/huntlog:latest`, and rolls back if unhealthy |
| **[vulnscan](https://github.com/morellonet/vulnscan)** | Daily Syft/Grype CVE scanning & digest update reporting | Verifies 0 unattributed binaries in `dhi.io/static` images and tracks CVE resolution |

---

## System Architecture

```mermaid
flowchart LR
  Phone["Phone / Browser PWA<br/>(Service Worker + IndexedDB Outbox)"]
  Proxy["Reverse Proxy<br/>(Caddy / Traefik / nginx)"]

  subgraph HL["huntlog Container (morello/huntlog:latest)"]
    App["Static Go Binary<br/>(Embedded SPA + API + 5m Enrichment)"]
    DB[("SQLite WAL<br/>(/data/huntlog.db)")]
    Photos[("5-Size JPEGs<br/>(/data/photos/)")]
    Users["config/users.txt"]
    Audit[("Audit Log<br/>(/data/audit.log)")]
  end

  Ext["Open-Meteo · Nominatim<br/>Map Tiles · Google / Apple OAuth"]
  Auto["Optional: automaint<br/>(Backup + restore-test + Rollback)"]

  Phone <-->|"HTTPS (Offline-First)"| Proxy
  Proxy <-->|"HTTP :8080 (TRUSTED_PROXIES)"| App
  App <--> DB
  App <--> Photos
  App <--> Audit
  Users <--> App
  App <--> Ext
  Auto -.->|"Nightly Snapshot & Healthcheck"| HL
```

For full sequence diagrams (offline outbox sync, auth & privacy redaction, nightly CI/CD lifecycle) and storage details, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). For reverse-proxy, OAuth, and operations guides, see [docs/RUNBOOK.md](docs/RUNBOOK.md).

---

## Quickstart (One-Liner)

```bash
curl -fsSL https://raw.githubusercontent.com/morellonet/huntlog/main/install.sh | bash
```

The installer checks Docker & Compose, downloads `docker-compose.yml`, `env.example`, `config/users.example.txt`, and `restore-test`, generates a secure random `SESSION_KEY` in `.env` (mode `600`) and an initial `admin` user in `config/users.txt` (mode `600`), pulls `morello/huntlog:latest`, and starts the container.

Pass `--seed` to populate 2 seasons of synthetic sample data right away, or `--bind 0.0.0.0 --port 8081 --property "Oak Creek"` to expose on LAN with custom settings:

```bash
curl -fsSL https://raw.githubusercontent.com/morellonet/huntlog/main/install.sh | bash -s -- --seed --bind 0.0.0.0 --property "Oak Creek"
```

### Manual Docker Compose Setup

```bash
git clone https://github.com/morellonet/huntlog.git
cd huntlog
cp env.example .env && chmod 600 .env
cp config/users.example.txt config/users.txt && chmod 600 config/users.txt
mkdir -p data && chmod 750 data
chmod 750 config
# Set SESSION_KEY=$(openssl rand -hex 32) and customize PROPERTY_NAME / lat / lon in .env
docker compose up -d
```

Open `http://localhost:8080/` (by default `HUNTLOG_BIND=127.0.0.1`; set `HUNTLOG_BIND=0.0.0.0` in `.env` for direct LAN access, or put Hunt Log behind a reverse proxy).

### Reverse Proxy / `automaint` Production Override

When deploying behind Caddy, Traefik, or nginx, copy [`docs/docker-compose.proxy.example.yml`](docs/docker-compose.proxy.example.yml) to `docker-compose.override.yml` to disable host port binding (`ports: !reset []`), join your proxy network, and set `BASE_URL` + `TRUSTED_PROXIES`. See [docs/RUNBOOK.md](docs/RUNBOOK.md) for Caddy and nginx examples.

---

## Reference Container Images

| Image Tag | Architectures | Base | Update Cadence |
|---|---|---|---|
| `morello/huntlog:latest` | `linux/amd64`, `linux/arm64` | `dhi.io/static` (musl Alpine distroless) | Rebuilt nightly at `06:00 UTC` via GitHub Actions |
| `morello/huntlog:YYYYMMDD` | `linux/amd64`, `linux/arm64` | `dhi.io/static` | Dated daily snapshot for rollback |
| `morello/huntlog:vX.Y.Z` | `linux/amd64`, `linux/arm64` | `dhi.io/static` | Tagged semantic releases |

Every nightly build runs `go vet`, `go test -race`, and `govulncheck`, builds against the newest `dhi.io/static` tag (`--pull --no-cache`), and scans the published image with Grype to minimize CVEs over time.

---

## Configuration Reference

### Environment Variables (`.env` / `docker-compose.yml`)

| Variable | Default | Description |
|---|---|---|
| `SESSION_KEY` | *(required, ≥32 chars)* | Signs session and OAuth cookies (`openssl rand -hex 32`) |
| `BASE_URL` | `http://localhost:8080` | Canonical URL; enables `Secure` cookies when `https://` |
| `PROPERTY_NAME` | `My Property` | Displayed in page titles, header brand, manifest, and link previews |
| `PROPERTY_LAT` / `PROPERTY_LON` | `39.8283` / `-98.5795` | Default map center and "weather today" coordinates |
| `VALIDATION_LABEL` | `Harvest validation` | Label for the deer/turkey harvest tag input, detail fact, and CSV column |
| `TZ` | `UTC` | Property time zone (used for entry timestamps and sunrise/sunset) |
| `HUNTLOG_BIND` | `127.0.0.1` | Host interface bind address in Compose (`0.0.0.0` for LAN access) |
| `HUNTLOG_PORT` | `8080` | Host HTTP port in the default Compose file |
| `PUID` / `PGID` | `65532` / `65532` | Container UID/GID (set to your host user in `.env`; `install.sh` auto-detects) |
| `TRUSTED_PROXIES` | *(empty)* | Comma-separated CIDRs/IPs allowed to set `X-Real-IP` / `X-Forwarded-For` |
| `GOOGLE_CLIENT_ID` / `SECRET` | *(empty)* | Optional Google OAuth Web client credentials |
| `APPLE_CLIENT_ID` / `TEAM_ID` / `KEY_ID` / `PRIVATE_KEY*` | *(empty)* | Optional Sign in with Apple credentials |

### Users (`config/users.txt`)

```text
# name                  password | google | apple | google,apple | -   role     [disabled]
alice                   s3cret-pass                                    admin
charlie                 writer-pass                                    writer
bob                     another-pass                                   reader
hunter@example.com      google,apple                                   writer
anonymous               -                                              reader
```

- `admin` users have full read/write access plus **Settings** (`/settings`) for live user management (persisted directly to `config/users.txt` with immediate effect), **Map Data** management (importing and editing onX waypoints, trails, and property borders), and the admin-only **Audit Log** (`/data/audit.log`).
- `writer` users (legacy alias `rw`) can add, edit, and delete entries and upload photos, without user management, map data administration, or audit log access.
- `reader` users (legacy alias `ro`) can view, search, sort, filter, browse the interactive **Maps** view and Places/Stats, and export CSV, GPX, or a full Takeout ZIP archive.
- `anonymous - reader` grants guest read access while automatically stripping photos, weights/trophy measurements, exact coordinates, maps, stand names, authors, and no-harvest entries. Toggle it in **Settings** or remove/disable the line to require login everywhere.

---

## Day-to-Day Commands

| Task | Command |
|---|---|
| Load sample data | `docker compose run --rm huntlog seed --years 2` |
| Remove all sample data | `docker compose run --rm huntlog purge-samples` |
| Run restore verification | `./restore-test .` |
| Check version | `docker exec huntlog /huntlog version` |
| Check container health | `docker exec huntlog /huntlog healthcheck` |
| Watch logs | `docker logs -f huntlog` |

---

## Building from Source & Running Tests

Official images use Docker Hardened Images (`dhi.io`). Community contributors without `dhi.io` credentials can build using public base images:

```bash
./image-builder --community
```

Or with `docker build` directly:

```bash
docker build \
  --build-arg GO_BUILD=golang:1-alpine \
  --build-arg RUNTIME_BASE=gcr.io/distroless/static-debian12:nonroot \
  -t huntlog:latest .
```

Run Go tests with the race detector (via Docker, no host Go toolchain required):

```bash
docker run --rm -v "$PWD/src:/src" -w /src golang:1.27 sh -c 'go vet ./... && go test -race -count=1 ./...'
```

Run the full Playwright browser E2E, offline outbox, and WCAG 2.2 AA accessibility suite:

```bash
./test/run-ci.sh huntlog:latest
```

---

## Contributing & Security

- Contribution guide: [CONTRIBUTING.md](CONTRIBUTING.md)
- Security policy & vulnerability reporting: [SECURITY.md](SECURITY.md)
- Architecture & internals: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Operations runbook: [docs/RUNBOOK.md](docs/RUNBOOK.md)

## License

MIT — see [LICENSE](LICENSE).
