# syntax=docker/dockerfile:1.7

# Base images default to Docker Hardened Images (dhi.io).
# Community contributors without dhi.io credentials can override them, e.g.:
#   docker build --build-arg GO_BUILD=golang:1-alpine \
#     --build-arg RUNTIME_BASE=gcr.io/distroless/static-debian12:nonroot \
#     -t huntlog:latest .
ARG STATIC_TAG=20260909-musl-alpine
ARG GO_BUILD=dhi.io/golang:1-alpine-dev
ARG RUNTIME_BASE=dhi.io/static:${STATIC_TAG}

# --- Build stage ----------------------------------------------------------
FROM ${GO_BUILD} AS build

ARG VERSION=dev
WORKDIR /src

COPY src/go.mod src/go.sum ./
RUN go mod download && go mod verify

COPY src/ ./
ENV CGO_ENABLED=0
RUN go vet ./... \
 && go test -count=1 ./... \
 && go build -trimpath -ldflags "-w -s -X main.version=${VERSION}" -o /out/huntlog . \
 && mkdir -p /out/data /out/config

# --- Runtime stage --------------------------------------------------------
FROM ${RUNTIME_BASE}

COPY --from=build /out/huntlog /huntlog
# Mount points owned by the default nonroot user (compose mounts ./data and
# ./config over them).
COPY --from=build --chown=65532:65532 /out/data /data
COPY --from=build --chown=65532:65532 /out/config /config

LABEL org.opencontainers.image.title="huntlog" \
      org.opencontainers.image.description="Self-hosted, offline-first hunting log PWA with weather, moon phase, GPS/EXIF photos, onX waypoints, and OAuth/RBAC" \
      org.opencontainers.image.source="https://github.com/morellonet/huntlog" \
      org.opencontainers.image.licenses="MIT"

USER 65532:65532
EXPOSE 8080
ENV DATA_DIR=/data USERS_FILE=/config/users.txt LISTEN=:8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=10s CMD ["/huntlog", "healthcheck"]
ENTRYPOINT ["/huntlog"]
CMD ["serve"]
