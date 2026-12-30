#!/usr/bin/env bash
# run-ci.sh: run the Hunt Log Playwright E2E and accessibility suite against a
# scratch container started from the given image (default: huntlog:ci).
#
# Usage:
#   ./test/run-ci.sh [image]
set -euo pipefail

IMAGE="${1:-huntlog:ci}"
TEST_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
ROOT_DIR="$(cd "$TEST_DIR/.." && pwd)"
PW_IMAGE="${PW_IMAGE:-mcr.microsoft.com/playwright:v1.55.0-noble}"

SCRATCH="$(mktemp -d)"
APP_NAME="huntlog-e2e-app-$$"
PW_NAME="huntlog-e2e-pw-$$"

cleanup() {
    docker rm -f "$PW_NAME" "$APP_NAME" >/dev/null 2>&1 || true
    docker run --rm -v "${TEST_DIR}:/w" -v "${SCRATCH}:/s" alpine:3 sh -c 'rm -rf \
        /w/profile-* /w/dom /w/shots /w/node_modules /w/package*.json /w/proxy.log /w/results-*.json /s/data /s/config' >/dev/null 2>&1 || true
    rm -rf "$SCRATCH"
}
trap cleanup EXIT

mkdir -p "$SCRATCH/data" "$SCRATCH/config"
printf 'testadmin admin-pass-123 admin\ntestrw rw-pass-123 rw\ntestro ro-pass-123 ro\nanonymous - reader\n' > "$SCRATCH/config/users.txt"
chmod -R a+rwX "$SCRATCH/data" "$SCRATCH/config"
SESSION_KEY="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"

HOST_UID="$(id -u)"
HOST_GID="$(id -g)"

echo "==> Seeding scratch database for $IMAGE"
docker run --rm --user "${HOST_UID}:${HOST_GID}" \
    -e "SESSION_KEY=${SESSION_KEY}" \
    -e BASE_URL=http://127.0.0.1:9292 \
    -e TZ=UTC \
    -e PROPERTY_NAME="Oak Creek Club" \
    -e PROPERTY_LAT=39.8283 \
    -e PROPERTY_LON=-98.5795 \
    -v "$SCRATCH/data:/data" -v "$SCRATCH/config:/config:ro" \
    "$IMAGE" seed --years 1 --no-weather

echo "==> Starting scratch app container ($APP_NAME)"
docker run -d --name "$APP_NAME" --user "${HOST_UID}:${HOST_GID}" \
    -e "SESSION_KEY=${SESSION_KEY}" \
    -e BASE_URL=http://127.0.0.1:9292 \
    -e TZ=UTC \
    -e PROPERTY_NAME="Oak Creek Club" \
    -e PROPERTY_LAT=39.8283 \
    -e PROPERTY_LON=-98.5795 \
    -e TRUSTED_PROXIES=127.0.0.0/8 \
    -p 127.0.0.1:9191:8080 \
    -v "$SCRATCH/data:/data" -v "$SCRATCH/config:/config" \
    --read-only --tmpfs "/tmp:rw,noexec,nosuid,nodev,uid=${HOST_UID},gid=${HOST_GID},mode=1700,size=128m" --cap-drop ALL --security-opt no-new-privileges:true \
    "$IMAGE" serve >/dev/null

ok=0
for _ in $(seq 1 30); do
    if docker exec "$APP_NAME" /huntlog healthcheck >/dev/null 2>&1; then ok=1; break; fi
    sleep 0.5
done
[[ "$ok" -eq 1 ]] || { docker logs "$APP_NAME" >&2; echo "error: scratch app failed healthcheck" >&2; exit 1; }

echo "==> Starting Playwright container ($PW_NAME)"
docker run -d --name "$PW_NAME" --network host --ipc=host \
    -v "${TEST_DIR}:/w" -w /w "$PW_IMAGE" sleep infinity >/dev/null

docker exec "$PW_NAME" sh -c 'npm install --no-save --silent playwright@1.55.0 axe-core@4.10.3 && (node netproxy.mjs > proxy.log 2>&1 &)'
for _ in $(seq 1 20); do
    if docker exec "$PW_NAME" node -e 'fetch("http://127.0.0.1:9393/set?mode=up").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))' 2>/dev/null; then
        break
    fi
    sleep 0.25
done

echo "==> Importing synthetic waypoints for autocomplete E2E"
docker exec "$PW_NAME" node -e '
const fs = require("fs");
(async () => {
  const login = await fetch("http://127.0.0.1:9191/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Origin": "http://127.0.0.1:9292" },
    body: JSON.stringify({ name: "testadmin", password: "admin-pass-123" })
  });
  if (!login.ok) throw new Error("login failed: " + login.status);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const fd = new FormData();
  fd.append("file", new Blob([fs.readFileSync("/w/waypoints.gpx")], { type: "application/gpx+xml" }), "waypoints.gpx");
  const res = await fetch("http://127.0.0.1:9191/api/waypoints/import", {
    method: "POST",
    headers: { "Cookie": cookie, "Origin": "http://127.0.0.1:9292" },
    body: fd
  });
  if (!res.ok) throw new Error("waypoint import failed: " + res.status + " " + await res.text());
  const data = await res.json();
  console.log("Imported waypoints:", data.total);
})();
'

echo "==> Running Playwright E2E tests"
docker exec "$PW_NAME" node kinds.mjs http://127.0.0.1:9191 testrw:rw-pass-123
docker exec "$PW_NAME" node unrecovered.mjs http://127.0.0.1:9191 testrw:rw-pass-123
docker exec "$PW_NAME" node no-harvest.mjs http://127.0.0.1:9191 testrw:rw-pass-123
docker exec "$PW_NAME" node share.mjs http://127.0.0.1:9191 testrw:rw-pass-123 testro:ro-pass-123
docker exec "$PW_NAME" node takeout.mjs http://127.0.0.1:9191 testrw:rw-pass-123 testro:ro-pass-123
docker exec "$PW_NAME" node mobile-layout.mjs http://127.0.0.1:9191 testrw:rw-pass-123
docker exec "$PW_NAME" node autocomplete.mjs http://127.0.0.1:9191 testrw:rw-pass-123
docker exec "$PW_NAME" node dragdrop.mjs
docker exec "$PW_NAME" node blocked-storage.mjs
docker exec "$PW_NAME" node admin.mjs http://127.0.0.1:9191 testadmin:admin-pass-123 testrw:rw-pass-123 testro:ro-pass-123
docker exec "$PW_NAME" node maps.mjs http://127.0.0.1:9191 testadmin:admin-pass-123 testrw:rw-pass-123
docker exec "$PW_NAME" node a11y.mjs http://127.0.0.1:9191 /,/map,/stats,/new testrw:rw-pass-123
docker exec "$PW_NAME" node a11y.mjs http://127.0.0.1:9191 /settings testadmin:admin-pass-123
docker exec "$PW_NAME" node offline.mjs chromium airplane,nobars,liefi,drop,edit,obedit,firstrun

echo "==> Verifying ./restore-test on scratch data"
HUNTLOG_IMAGE="$IMAGE" "$ROOT_DIR/restore-test" "$SCRATCH"

echo "==> All E2E tests passed!"
