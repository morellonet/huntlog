# Hunt Log browser tests

End-to-end Playwright tests for hunt entry forms, offline outbox sync over weak/no cell signal, autocomplete, drag-and-drop, and WCAG 2.2 AA accessibility. Tests always run against a scratch container and synthetic data (never live data).

- `run-ci.sh [image]`: automated runner that seeds a scratch container, imports `waypoints.gpx`, runs the Chromium E2E + accessibility suite, runs `./restore-test`, and cleans up.
- `netproxy.mjs`: controllable "cell signal" proxy between the browser (`127.0.0.1:9292`) and the app (`127.0.0.1:9191`): `up` (optionally rate-limited, with latency), `down` (no signal), `blackhole` (lie-fi), `cut` after N bytes.
- `offline.mjs <chromium|webkit> [scenario,…]`: `airplane`, `nobars`, `liefi`, `onebar`, `drop`, `edit`, `obedit`, `bgsync`, `firstrun`.
- `kinds.mjs <base> <user:pass>`: one entry of each kind (`deer`, `waterfowl`, `turkey`, `dove`, `hog`, `trap`, `varmint`) through the form, verified field by field against the server, plus kind switching and anonymous redaction.
- `unrecovered.mjs <base> <user:pass>`: recovered and unrecovered entries with `Shot and recovery` map pins, markers, Log/Stats exclusions, Recovery filter, anonymous redaction, and edit toggle.
- `no-harvest.mjs <base> <user:pass>`: no-harvest sits, sightings, Stand scorecard, wind effectiveness, offline outbox sync, and anonymous redaction.
- `share.mjs <base> <rw user:pass> <ro user:pass>`: share summary formatting unit checks, RBAC visibility (`ro`/`rw` vs anonymous), desktop preview/clipboard sheet + OS share fallback, mobile native `navigator.share` + fallback, and WCAG 2.2 AA `axe-core` accessibility checks.
- `takeout.mjs <base> <rw user:pass> <ro user:pass>`: Takeout full-archive Export sheet, RBAC (`ro`/`rw` vs anonymous), sample-entry toggle, ZIP stream validation (`PK\x03\x04` magic bytes), and light/dark WCAG 2.2 AA `axe-core` checks.
- `mobile-layout.mjs <base> <user:pass>`: cross-engine (`webkit` + `chromium`) layout geometry & non-truncation checks across `320×568`, `375×812`, `390×844`, and `1280×800` for `.sit-dur`, native date/time inputs, sighting details, filter dates, log cards/table, `/places` mobile visibility, `/place` & `/stats` KPIs, and mobile WCAG 2.2 AA `axe-core`.
- `autocomplete.mjs <base> <user:pass>`: waypoint browsing without GPS, mid-string/multi-word matching, keyboard navigation, recent-entry pills, offline autocomplete, and anonymous privacy.
- `admin.mjs <base> <admin> <writer> <reader>`: Admin role RBAC, Settings user management, immediate session invalidation, guest toggle, and audit log filtering/download.
- `maps.mjs <base> <admin> <writer>`: top-nav placement (`Log | Maps | Stats | Settings`), `/waypoints` → `/map` redirect, Admin-only Settings → Map Data KML import & manual waypoint CRUD, full-viewport responsive layout (desktop, mobile portrait, mobile landscape), search autocomplete + recent bubbles, selected waypoint sheet → Stand Scorecard & `/new` prefill, distance measure tool, and mobile WCAG 2.2 AA `axe-core` check.
- `a11y.mjs <base> <paths> [user:pass]`: axe-core (WCAG 2.2 AA) in phone, phone-dark, and desktop viewports, plus horizontal-scroll check.
- `dragdrop.mjs`: desktop drag-and-drop onto the photo drop zone, headings, and log page.
- `blocked-storage.mjs`: simulates another tab holding an older IndexedDB version and verifies direct upload fallback.
- `gps.jpg`: synthetic 4032×3024 JPEG with EXIF date (`2026:10:22 06:45:00`) and coordinates (`39.8283, -98.5794`).
- `waypoints.gpx`: synthetic GPX waypoint fixture for `autocomplete.mjs`.

## Quick Run

```bash
./test/run-ci.sh huntlog:latest
```

## Manual Run (Chromium & WebKit)

```bash
S=$(mktemp -d); mkdir -p "$S/data" "$S/config"
printf 'testrw rw-pass-123 rw\ntestro ro-pass-123 ro\nanonymous - ro\n' > "$S/config/users.txt"
chmod -R a+rwX "$S/data" "$S/config"
docker run --rm --user 1000:1000 -e SESSION_KEY=$(openssl rand -hex 32) -v "$S/data:/data" -v "$S/config:/config:ro" huntlog:latest seed --years 1 --no-weather
docker run -d --name hl-scratch --user 1000:1000 -e SESSION_KEY=$(openssl rand -hex 32) -e BASE_URL=http://127.0.0.1:9292 \
  -e TZ=UTC -e PROPERTY_LAT=39.8283 -e PROPERTY_LON=-98.5795 -e TRUSTED_PROXIES=127.0.0.0/8 \
  -p 127.0.0.1:9191:8080 -v "$S/data:/data" -v "$S/config:/config:ro" --read-only --tmpfs /tmp huntlog:latest serve
docker run -d --name hl-pw --network host --ipc=host -v "$PWD:/w" -w /w mcr.microsoft.com/playwright:v1.55.0-noble sleep infinity
docker exec hl-pw sh -c 'npm install --no-save --silent playwright@1.55.0 axe-core@4.10.3 && (node netproxy.mjs > proxy.log 2>&1 &)'
docker exec hl-pw node offline.mjs webkit airplane,nobars,liefi,drop,edit,obedit,firstrun
docker exec -e HEADED=1 -e BGWAIT=420000 hl-pw xvfb-run -a node offline.mjs chromium bgsync
docker rm -f hl-pw hl-scratch
```

## Playwright quirks (not app bugs)

- WebKit cannot navigate with Playwright's offline switch on, so WebKit simulates no signal with the proxy alone.
- WebKit persistent profiles drop Cache API writes, and regular contexts cannot store Blobs in IndexedDB. The tests use regular contexts; the app stores photos as bytes, which works in both.
- Background Sync is disabled in headless Chrome: run `bgsync` headed under `xvfb-run`.
- WebKit reports deliberately failed offline requests as page errors (`Load failed`); those are expected.
