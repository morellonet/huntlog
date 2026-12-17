# Contributing to Hunt Log

Thank you for your interest in contributing to **Hunt Log**!

## Development Prerequisites

You can run the full toolchain locally using Docker (no host Go or Node installation required), or install Go 1.26+ and Node.js 22+ locally.

### Running Go Tests

```bash
docker run --rm -v "$PWD/src:/src" -w /src golang:1.27 sh -c 'go vet ./... && go test -race -count=1 ./...'
```

### Building the Container Image (Community Fallback)

Official releases use Docker Hardened Images (`dhi.io`). Contributors without `dhi.io` credentials can build using public base images:

```bash
./image-builder --community
```

Or directly with `docker build`:

```bash
docker build \
  --build-arg GO_BUILD=golang:1-alpine \
  --build-arg RUNTIME_BASE=gcr.io/distroless/static-debian12:nonroot \
  -t huntlog:latest .
```

### Running Browser E2E & Accessibility Tests

```bash
./test/run-ci.sh huntlog:latest
```

All Playwright tests run against a scratch container with synthetic seeded data (`seed --years 1 --no-weather`) and `test/waypoints.gpx`.

## Code & Pull Request Guidelines

1. **Sanitize all fixtures and examples:** Never include real personal emails, property names, coordinates, or API secrets in source, tests, or documentation.
2. **Preserve anonymous privacy guarantees:** Any new hunt or waypoint field must stay hidden from `anonymous` users in `redact()` (`src/hunts.go`) and the UI unless explicitly intended for public view.
3. **Database migrations:** Schema changes must be additive, idempotent SQL migrations in `src/migrations/` (`NNN_name.sql`).
4. **Offline-first PWA:** Changes to entry creation/editing must continue to work offline via `src/web/js/outbox-core.js` and `src/web/sw.js`.
5. **Checks:** Ensure `go vet`, `go test -race`, `shellcheck`, and `./test/run-ci.sh` pass before opening a pull request.
