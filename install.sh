#!/usr/bin/env bash
# install.sh: one-liner setup for Hunt Log.
#
# Quickstart:
#   curl -fsSL https://raw.githubusercontent.com/morellonet/huntlog/main/install.sh | bash
#
# Options:
#   --dir <path>         install directory (default: ./huntlog, or existing checkout)
#   --bind <addr>        host bind address (default: 127.0.0.1; 0.0.0.0 for LAN)
#   --port <port>        HTTP port for Hunt Log (default: 8080)
#   --property <name>    property display name (default: My Property)
#   --base-url <url>     public URL (default: http://localhost:<port>)
#   --seed               load 2 seasons of synthetic sample data before starting
#   --reconfigure        rewrite .env even if it already exists
#   --no-start           prepare files and .env without pulling or starting containers
#   -h, --help           show this help

set -euo pipefail

RAW_BASE="${HUNTLOG_RAW_BASE:-https://raw.githubusercontent.com/morellonet/huntlog/main}"
DEST=""
BIND="127.0.0.1"
PORT="8080"
PROPERTY="My Property"
BASE_URL=""
SEED=0
RECONF=0
START=1

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dir) DEST="${2%/}"; shift ;;
        --bind) BIND="$2"; shift ;;
        --port) PORT="$2"; shift ;;
        --property) PROPERTY="$2"; shift ;;
        --base-url) BASE_URL="$2"; shift ;;
        --seed) SEED=1 ;;
        --reconfigure) RECONF=1 ;;
        --no-start) START=0 ;;
        -h|--help) awk 'NR>1 && /^#/ {sub(/^# ?/, ""); print; next} NR>1 {exit}' "$0"; exit 0 ;;
        *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
    shift
done

ok()   { echo "  ✓ $*"; }
warn() { echo "  ! $*"; }
die()  { echo "  ✗ $*" >&2; exit 1; }

SCRIPT_DIR="$PWD"
if _resolved="$(readlink -f "$0" 2>/dev/null || echo "$0")" && _dir="$(cd "$(dirname "$_resolved")" 2>/dev/null && pwd)"; then
    SCRIPT_DIR="$_dir"
fi
if [[ -z "$DEST" ]]; then
    if [[ -f "$SCRIPT_DIR/docker-compose.yml" && -f "$SCRIPT_DIR/env.example" ]]; then
        DEST="$SCRIPT_DIR"
    else
        DEST="$PWD/huntlog"
    fi
fi
if [[ -z "$BASE_URL" ]]; then
    BASE_URL="http://localhost:${PORT}"
fi

echo "==> Checking host prerequisites ($(hostname -s), user $(id -un))"
[[ "$(id -u)" -ne 0 ]] || warn "running as root; consider running as your regular docker-group user"
command -v docker >/dev/null || die "docker is not installed"
docker info >/dev/null 2>&1 || die "cannot reach the Docker daemon (check docker service and group membership)"
docker compose version >/dev/null 2>&1 || die "docker compose plugin is missing"
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
    die "invalid --port: $PORT"
fi
ok "docker & compose ready"

fetch_file() {
    local rel="$1" dst="$2"
    if [[ -f "$SCRIPT_DIR/$rel" ]]; then
        if [[ "$(readlink -f "$SCRIPT_DIR/$rel")" != "$(readlink -f "$dst" 2>/dev/null || echo "$dst")" ]]; then
            cp -f "$SCRIPT_DIR/$rel" "$dst"
        fi
    else
        command -v curl >/dev/null || die "curl is required to download $rel"
        curl -fsSL "$RAW_BASE/$rel" -o "$dst" || die "failed to download $RAW_BASE/$rel"
    fi
}

echo "==> Preparing $DEST"
mkdir -p "$DEST/config" "$DEST/data"
chmod 755 "$DEST"
chmod 750 "$DEST/config"
chmod 750 "$DEST/data"

fetch_file "docker-compose.yml" "$DEST/docker-compose.yml"
fetch_file "env.example" "$DEST/env.example"
fetch_file "config/users.example.txt" "$DEST/config/users.example.txt"
fetch_file "restore-test" "$DEST/restore-test"
chmod 644 "$DEST/docker-compose.yml" "$DEST/env.example" "$DEST/config/users.example.txt"
chmod 755 "$DEST/restore-test"

gen_hex() {
    local bytes="$1"
    if command -v openssl >/dev/null 2>&1; then
        openssl rand -hex "$bytes"
    else
        head -c "$bytes" /dev/urandom | od -An -tx1 | tr -d ' \n'
    fi
}

ADMIN_PASS=""
if [[ ! -f "$DEST/config/users.txt" ]]; then
    ADMIN_PASS="$(gen_hex 12)"
    cat > "$DEST/config/users.txt" <<EOF
# Hunt Log users (<name>  <password|google|apple|google,apple|->  <admin|writer|reader>  [disabled])
# See config/users.example.txt for full syntax and OAuth options.
admin                    ${ADMIN_PASS}    admin
EOF
    chmod 600 "$DEST/config/users.txt"
    ok "created $DEST/config/users.txt (mode 600)"
else
    chmod 600 "$DEST/config/users.txt"
    ok "keeping existing config/users.txt"
fi

if [[ -f "$DEST/.env" && "$RECONF" -eq 0 ]]; then
    ok "keeping existing .env (--reconfigure to overwrite)"
else
    puid="$(id -u)"
    pgid="$(id -g)"
    tz="$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo UTC)"
    [[ -n "$tz" ]] || tz="UTC"
    session_key="$(gen_hex 32)"
    python3 - "$DEST/env.example" "$DEST/.env" "$puid" "$pgid" "$tz" "$BIND" "$PORT" "$BASE_URL" "$PROPERTY" "$session_key" <<'PYEOF'
import sys
src, dst, puid, pgid, tz, bind, port, base_url, prop, skey = sys.argv[1:]
repl = {
    "PUID": puid,
    "PGID": pgid,
    "TZ": tz,
    "HUNTLOG_BIND": bind,
    "HUNTLOG_PORT": port,
    "BASE_URL": base_url,
    "PROPERTY_NAME": prop,
    "SESSION_KEY": skey,
}
lines = []
for line in open(src, encoding="utf-8"):
    k, sep, _ = line.partition("=")
    if sep and k in repl:
        lines.append(f"{k}={repl[k]}\n")
    else:
        lines.append(line)
with open(dst, "w", encoding="utf-8") as f:
    f.writelines(lines)
PYEOF
    chmod 600 "$DEST/.env"
    ok "wrote .env (uid=$puid gid=$pgid tz=$tz bind=$BIND port=$PORT)"
fi

cd "$DEST"
docker compose config -q
ok "compose configuration valid"

if [[ "$START" -eq 1 ]]; then
    echo "==> Pulling image and starting Hunt Log"
    docker compose pull -q
    if [[ "$SEED" -eq 1 ]]; then
        echo "==> Seeding 2 seasons of sample data"
        docker compose run --rm huntlog seed --years 2
    fi
    docker compose up -d
    host_name="$(hostname -f 2>/dev/null || hostname -s)"
    echo ""
    echo "==> Hunt Log is running!"
    if [[ "$BIND" == "127.0.0.1" ]]; then
        echo "    URL:         http://localhost:${PORT}/"
        echo "    Bind:        127.0.0.1 (set HUNTLOG_BIND=0.0.0.0 in .env for LAN access)"
    else
        echo "    URL:         http://${host_name}:${PORT}/"
    fi
    if [[ -n "$ADMIN_PASS" ]]; then
        echo "    Login:       admin / ${ADMIN_PASS}"
    fi
    echo "    Users file:  $DEST/config/users.txt"
    echo "    Logs:        docker logs -f huntlog"
fi
