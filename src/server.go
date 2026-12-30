package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os/signal"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

//go:embed web
var webRoot embed.FS

type server struct {
	cfg        *config
	db         *sql.DB
	auth       *authService
	audit      *auditLogger
	wx         *weatherService
	geo        *geocoder
	dataGen    atomic.Int64 // bumped when background jobs change entries
	takeoutSem chan struct{}

	web      fs.FS
	assetVer string
	index    []byte
	sw       []byte
	manifest []byte
}

func newServer(cfg *config, db *sql.DB) (*server, error) {
	client := &http.Client{Timeout: 20 * time.Second}
	auditPath := cfg.AuditLogFile
	if auditPath == "" && cfg.DataDir != "" {
		auditPath = filepath.Join(cfg.DataDir, "audit.log")
	}
	audit := newAuditLogger(auditPath)
	users := newUsers(cfg.UsersFile)
	users.onExternalReload = func(diff userFileDiff) {
		var parts []string
		if len(diff.Added) > 0 {
			parts = append(parts, fmt.Sprintf("added %s", strings.Join(diff.Added, ", ")))
		}
		if len(diff.Removed) > 0 {
			parts = append(parts, fmt.Sprintf("removed %s", strings.Join(diff.Removed, ", ")))
		}
		if len(diff.Changed) > 0 {
			parts = append(parts, fmt.Sprintf("changed %s", strings.Join(diff.Changed, ", ")))
		}
		if diff.AnonymousNew != nil {
			parts = append(parts, fmt.Sprintf("anonymous=%v", *diff.AnonymousNew))
		}
		audit.Log(AuditEvent{
			Category: "user",
			Action:   "users.reload_external",
			Outcome:  "success",
			Actor:    AuditActor{Name: "users.txt", Via: "file"},
			Target:   &AuditTarget{Type: "users_file", Label: filepath.Base(cfg.UsersFile)},
			Summary:  "Reloaded external edits from users.txt: " + strings.Join(parts, "; "),
			Details: map[string]any{
				"added":        diff.Added,
				"removed":      diff.Removed,
				"changed":      diff.Changed,
				"anonymousOld": diff.AnonymousOld,
				"anonymousNew": diff.AnonymousNew,
			},
		})
	}
	s := &server{cfg: cfg, db: db, audit: audit, takeoutSem: make(chan struct{}, 2)}
	s.auth = &authService{cfg: cfg, users: users, audit: audit, limits: &loginLimiter{hits: map[string][]time.Time{}}}
	s.wx = &weatherService{cfg: cfg, db: db, client: client}
	s.geo = &geocoder{db: db, ws: s.wx}
	if err := s.loadAssets(); err != nil {
		return nil, err
	}
	return s, nil
}

func serve(cfg *config) error {
	db, err := openDB(cfg.DataDir)
	if err != nil {
		return err
	}
	defer db.Close()
	s, err := newServer(cfg, db)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := cleanOnxNotes(ctx, db); err != nil {
		log.Printf("waypoints: cleaning onX notes: %v", err)
	}
	go s.background(ctx)

	srv := &http.Server{Addr: cfg.Listen, Handler: s.routes(), ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout: 120 * time.Second}
	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	log.Printf("huntlog %s listening on %s (%s), google login %v, apple login %v", version, cfg.Listen, cfg.BaseURL, s.auth.googleEnabled(), s.auth.appleEnabled())
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}
	log.Printf("shutting down")
	sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return srv.Shutdown(sctx)
}

func (s *server) routes() http.Handler {
	mux := http.NewServeMux()
	viewer, writer, member, admin := s.requireViewer, s.requireWriter, s.requireMember, s.requireAdmin

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		if err := s.db.PingContext(r.Context()); err != nil {
			http.Error(w, "db", http.StatusServiceUnavailable)
			return
		}
		w.Write([]byte("ok\n"))
	})
	mux.HandleFunc("GET /api/me", s.handleMe)
	mux.Handle("GET /api/hunts", viewer(s.handleList))
	mux.Handle("POST /api/hunts", writer(s.handleCreate))
	mux.Handle("GET /api/hunts/{id}", viewer(s.handleGet))
	mux.Handle("PUT /api/hunts/{id}", writer(s.handleUpdate))
	mux.Handle("DELETE /api/hunts/{id}", writer(s.handleDelete))
	mux.Handle("POST /api/photos", writer(s.handleUpload))
	mux.Handle("POST /api/photos/{id}/full", writer(s.handlePhotoUpgrade))
	mux.Handle("GET /photos/{id}/{size}", member(s.handlePhoto)) // anonymous visitors see no photos
	mux.Handle("GET /api/suggest", member(s.handleSuggest))
	mux.Handle("GET /api/today", viewer(s.handleToday))
	mux.Handle("GET /api/waypoints", member(s.handleWaypoints))
	mux.Handle("POST /api/waypoints", admin(s.handleWaypointCreate))
	mux.Handle("PUT /api/waypoints/{id}", admin(s.handleWaypointUpdate))
	mux.Handle("DELETE /api/waypoints/{id}", admin(s.handleWaypointDelete))
	mux.Handle("POST /api/waypoints/import", admin(s.handleWaypointImport))
	mux.Handle("GET /api/map-features", member(s.handleMapFeatures))
	mux.Handle("POST /api/map/import", admin(s.handleMapImport))
	mux.Handle("PUT /api/map-features/{id}", admin(s.handleMapFeatureUpdate))
	mux.Handle("DELETE /api/map-features/{id}", admin(s.handleMapFeatureDelete))
	mux.Handle("GET /api/export/takeout/summary", member(s.handleTakeoutSummary))
	mux.Handle("GET /api/export/takeout", member(s.handleTakeout))
	mux.Handle("GET /api/admin/users", admin(s.handleAdminUsersList))
	mux.Handle("POST /api/admin/users", admin(s.handleAdminUserCreate))
	mux.Handle("PUT /api/admin/users/{name}", admin(s.handleAdminUserUpdate))
	mux.Handle("DELETE /api/admin/users/{name}", admin(s.handleAdminUserDelete))
	mux.Handle("PUT /api/admin/anonymous", admin(s.handleAdminAnonymous))
	mux.Handle("GET /api/admin/audit", admin(s.handleAdminAuditList))
	mux.Handle("GET /api/admin/audit/download", admin(s.handleAdminAuditDownload))
	mux.HandleFunc("POST /auth/login", s.auth.handleLogin)
	mux.HandleFunc("POST /auth/logout", s.auth.handleLogout)
	mux.HandleFunc("GET /auth/google", s.auth.handleGoogleStart)
	mux.HandleFunc("GET /auth/google/callback", s.auth.handleGoogleCallback)
	mux.HandleFunc("GET /auth/apple", s.auth.handleAppleStart)
	mux.HandleFunc("POST /auth/apple/callback", s.auth.handleAppleCallback)

	mux.HandleFunc("GET /s/{ver}/{file...}", s.handleStatic)
	mux.HandleFunc("GET /sw.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Write(s.sw)
	})
	mux.HandleFunc("GET /manifest.webmanifest", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/manifest+json")
		w.Header().Set("Cache-Control", "no-cache")
		w.Write(s.manifest)
	})
	mux.HandleFunc("GET /favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		b, err := fs.ReadFile(s.web, "favicon.ico")
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/x-icon")
		w.Header().Set("Cache-Control", "public, max-age=86400")
		w.Write(b)
	})
	mux.HandleFunc("GET /robots.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("User-agent: *\nDisallow: /\n"))
	})
	mux.HandleFunc("GET /{$}", s.handleIndex)
	for _, p := range []string{"/new", "/map", "/maps", "/stats", "/waypoints", "/places", "/place", "/settings", "/login", "/h/{id}", "/h/{id}/edit"} {
		mux.HandleFunc("GET "+p, s.handleIndex)
	}
	return s.headers(s.compress(s.csrf(s.auth.middleware(mux))))
}

// --- middleware ------------------------------------------------------------

var gzipPool = sync.Pool{
	New: func() any { return gzip.NewWriter(io.Discard) },
}

type gzipResponseWriter struct {
	http.ResponseWriter
	gz          *gzip.Writer
	wroteHeader bool
	skip        bool
}

func (g *gzipResponseWriter) WriteHeader(code int) {
	if g.wroteHeader {
		return
	}
	g.wroteHeader = true
	if code == http.StatusNoContent || code == http.StatusNotModified || code < 200 || (code >= 300 && code < 400) {
		g.skip = true
		g.ResponseWriter.WriteHeader(code)
		return
	}
	h := g.Header()
	if h.Get("Content-Encoding") != "" {
		g.skip = true
		g.ResponseWriter.WriteHeader(code)
		return
	}
	h.Del("Content-Length")
	h.Set("Content-Encoding", "gzip")
	h.Add("Vary", "Accept-Encoding")
	g.ResponseWriter.WriteHeader(code)
}

func (g *gzipResponseWriter) Write(p []byte) (int, error) {
	if !g.wroteHeader {
		g.WriteHeader(http.StatusOK)
	}
	if g.skip {
		return g.ResponseWriter.Write(p)
	}
	if g.gz == nil {
		g.gz = gzipPool.Get().(*gzip.Writer)
		g.gz.Reset(g.ResponseWriter)
	}
	return g.gz.Write(p)
}

func (g *gzipResponseWriter) Close() {
	if g.wroteHeader && !g.skip && g.gz == nil {
		g.gz = gzipPool.Get().(*gzip.Writer)
		g.gz.Reset(g.ResponseWriter)
	}
	if g.gz != nil {
		_ = g.gz.Close()
		g.gz.Reset(io.Discard)
		gzipPool.Put(g.gz)
		g.gz = nil
	}
}

func shouldCompressPath(p string) bool {
	if strings.HasPrefix(p, "/photos/") || p == "/api/export/takeout" || p == "/favicon.ico" {
		return false
	}
	switch strings.ToLower(path.Ext(p)) {
	case ".png", ".jpg", ".jpeg", ".webp", ".gif", ".woff2", ".ico", ".zip", ".kmz":
		return false
	}
	return true
}

func (s *server) compress(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead || !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") || !shouldCompressPath(r.URL.Path) {
			next.ServeHTTP(w, r)
			return
		}
		gw := &gzipResponseWriter{ResponseWriter: w}
		defer gw.Close()
		next.ServeHTTP(gw, r)
	})
}

func (s *server) headers(next http.Handler) http.Handler {
	csp := strings.Join([]string{
		"default-src 'self'",
		"script-src 'self'",
		"style-src 'self' 'unsafe-inline'", // element.style from Leaflet and charts
		"img-src 'self' data: blob: https://server.arcgisonline.com https://*.tile.opentopomap.org https://tile.openstreetmap.org",
		"font-src 'self'",
		"connect-src 'self' https://server.arcgisonline.com https://*.tile.opentopomap.org",
		"worker-src 'self'",
		"manifest-src 'self'",
		"form-action 'self'",
		"frame-ancestors 'none'",
		"base-uri 'none'",
		"object-src 'none'",
	}, "; ")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", csp)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("Permissions-Policy", "geolocation=(self), camera=(self), microphone=()")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		if s.cfg.SecureCookies {
			h.Set("Strict-Transport-Security", "max-age=31536000")
		}
		next.ServeHTTP(w, r)
	})
}

// csrf rejects state-changing requests from other sites. Browsers send
// Origin on cross-site POST/PUT/DELETE, and Sec-Fetch-Site on all of them.
// Apple's form_post callback arrives as a cross-site POST and is verified by
// its signed state+nonce cookie instead.
func (s *server) csrf(next http.Handler) http.Handler {
	base, _ := url.Parse(s.cfg.BaseURL)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" && r.Method != "HEAD" && r.Method != "OPTIONS" && !(r.Method == "POST" && r.URL.Path == "/auth/apple/callback") {
			if o := r.Header.Get("Origin"); o != "" {
				u, err := url.Parse(o)
				if err != nil || (u.Host != base.Host && u.Host != r.Host) {
					writeErr(w, http.StatusForbidden, "Cross-site request refused.")
					return
				}
			} else if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
				writeErr(w, http.StatusForbidden, "Cross-site request refused.")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *server) requireViewer(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if principalFrom(r) == nil {
			writeErr(w, http.StatusUnauthorized, "Log in to continue.")
			return
		}
		h(w, r)
	})
}

// requireMember: any logged-in user (not anonymous).
func (s *server) requireMember(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if p := principalFrom(r); p == nil || p.Anonymous {
			writeErr(w, http.StatusUnauthorized, "Log in to continue.")
			return
		}
		h(w, r)
	})
}

func (s *server) requireWriter(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := principalFrom(r)
		if p == nil || p.Anonymous {
			writeErr(w, http.StatusUnauthorized, "Log in to continue.")
			return
		}
		if !p.CanWrite() {
			s.audit.LogRequest(r, AuditEvent{
				Category: "auth",
				Action:   "auth.write_denied",
				Outcome:  "denied",
				Summary:  fmt.Sprintf("Denied write access for %s (%s) on %s %s", p.Name, p.Role, r.Method, r.URL.Path),
			})
			writeErr(w, http.StatusForbidden, "Your account can view the log but not change it.")
			return
		}
		h(w, r)
	})
}

func (s *server) requireAdmin(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := principalFrom(r)
		if p == nil || p.Anonymous {
			writeErr(w, http.StatusUnauthorized, "Log in to continue.")
			return
		}
		if !p.IsAdmin() {
			s.audit.LogRequest(r, AuditEvent{
				Category: "auth",
				Action:   "auth.admin_denied",
				Outcome:  "denied",
				Summary:  fmt.Sprintf("Denied admin access for %s (%s) on %s %s", p.Name, p.Role, r.Method, r.URL.Path),
			})
			writeErr(w, http.StatusForbidden, "Admin access required.")
			return
		}
		h(w, r)
	})
}

// --- helpers ---------------------------------------------------------------

func writeJSON(w http.ResponseWriter, v any) {
	if w.Header().Get("Content-Type") == "" {
		w.Header().Set("Content-Type", "application/json")
	}
	if w.Header().Get("Cache-Control") == "" {
		w.Header().Set("Cache-Control", "no-store")
	}
	json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func serverErr(w http.ResponseWriter, err error) {
	log.Printf("error: %v", err)
	writeErr(w, http.StatusInternalServerError, "Something went wrong on the server.")
}

func randHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// --- API: me, suggestions --------------------------------------------------

func (s *server) handleMe(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r)
	out := map[string]any{
		"user":            p,
		"canWrite":        p.CanWrite(),
		"canAdmin":        p.IsAdmin(),
		"googleEnabled":   s.auth.googleEnabled(),
		"appleEnabled":    s.auth.appleEnabled(),
		"anonymousOK":     s.auth.users.current().anonymous,
		"property":        map[string]any{"name": s.cfg.PropertyName},
		"validationLabel": s.cfg.ValidationLabel,
		"version":         version,
	}
	if p != nil && !p.Anonymous {
		out["property"] = map[string]any{"name": s.cfg.PropertyName, "lat": s.cfg.PropertyLat, "lon": s.cfg.PropertyLon}
	}
	writeJSON(w, out)
}

// Bag species offered before any are logged, per bag kind. For varmints
// these are the "Other" suggestions: coyote, squirrel and raccoon have
// their own counters.
var defaultSpecies = map[string][]string{
	"waterfowl": {"Mallard", "Wood duck", "Gadwall", "Blue-winged teal", "Green-winged teal", "Northern pintail",
		"Northern shoveler", "American wigeon", "Mottled duck", "Ring-necked duck", "Lesser scaup", "Canvasback",
		"Hooded merganser", "Canada goose", "Snow goose", "White-fronted goose"},
	"dove":    {"Mourning dove", "Eurasian collared-dove", "White-winged dove"},
	"varmint": {"Armadillo", "Opossum", "Bobcat", "Fox", "Nutria", "Beaver", "Skunk"},
}

var trapTypes = []string{"Corral trap", "Box trap", "Drop net", "Pen trap"}

var weaponTypes = []string{"Rifle", "Shotgun", "Bow", "Crossbow", "Muzzleloader", "Handgun"}

type standInfo struct {
	Property string   `json:"property"`
	Area     string   `json:"area"`
	Stand    string   `json:"stand"`
	Lat      float64  `json:"lat"`
	Lon      float64  `json:"lon"`
	N        int      `json:"n"`
	Waypoint bool     `json:"waypoint,omitempty"` // named or placed by an onX waypoint
	Landmark bool     `json:"landmark,omitempty"` // a waypoint that isn't a hunting spot (junction, cabin…)
	Icon     string   `json:"icon,omitempty"`
	Folder   string   `json:"folder,omitempty"`
}

type recentKind struct {
	Hunters    []string `json:"hunters"`
	Species    string   `json:"species"`
	Property   string   `json:"property"`
	WeaponType string   `json:"weaponType"`
	Weapon     string   `json:"weapon"`
}

type weaponPick struct {
	Type   string `json:"type"`
	Weapon string `json:"weapon"`
}

func (s *server) column(ctx context.Context, q string, args ...any) []string {
	out, err := queryColumn[string](ctx, s.db, q, args...)
	if err != nil {
		log.Printf("suggest: %v", err)
	}
	if out == nil {
		out = []string{}
	}
	return out
}

func merge(primary, extra []string) []string {
	seen := map[string]bool{}
	for _, v := range primary {
		seen[strings.ToLower(v)] = true
	}
	for _, v := range extra {
		if !seen[strings.ToLower(v)] {
			primary = append(primary, v)
		}
	}
	return primary
}

// byUse lists a hunts column's distinct values, most used and most recent first.
func byUse(col, where string) string {
	return "SELECT " + col + " FROM hunts WHERE " + col + " <> '' " + where +
		" GROUP BY lower(" + col + ") ORDER BY count(*) DESC, max(harvested_at) DESC LIMIT 200"
}

// byRecent lists a hunts column's distinct values, strictly most recent first.
func byRecent(col, where string, limit int) string {
	return fmt.Sprintf("SELECT %s FROM hunts WHERE %s <> '' %s GROUP BY lower(%s) ORDER BY max(harvested_at) DESC, max(id) DESC LIMIT %d",
		col, col, where, col, limit)
}

var defaultSightingSpecies = []string{
	"Buck", "Doe", "Fawn", "Unknown deer", "Feral hog", "Wild turkey", "Gobbler", "Hen",
	"Coyote", "Bobcat", "Raccoon", "Squirrel", "Mallard", "Wood duck", "Mourning dove",
}

func (s *server) handleSuggest(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	p := principalFrom(r)
	species := map[string][]string{}
	recentSpecies := map[string][]string{}
	for kind, defaults := range defaultSpecies {
		species[kind] = merge(s.column(ctx, `SELECT b.species FROM bird_bag b JOIN hunts h ON h.id = b.hunt_id
			WHERE h.kind = ? GROUP BY lower(b.species) ORDER BY sum(count) DESC, max(h.harvested_at) DESC LIMIT 200`, kind), defaults)
		recentSpecies[kind] = s.column(ctx, `SELECT b.species FROM bird_bag b JOIN hunts h ON h.id = b.hunt_id
			WHERE h.kind = ? AND b.species <> '' GROUP BY lower(b.species) ORDER BY max(h.harvested_at) DESC, max(h.id) DESC LIMIT 8`, kind)
	}
	out := map[string]any{
		"hunters": s.column(ctx, `SELECT name FROM hunt_hunters hh JOIN hunts h ON h.id = hh.hunt_id
			GROUP BY lower(name) ORDER BY count(*) DESC, max(h.harvested_at) DESC LIMIT 200`),
		"species": species,
		"sightingSpecies": merge(s.column(ctx, `SELECT hs.species FROM hunt_sightings hs JOIN hunts h ON h.id = hs.hunt_id
			GROUP BY lower(hs.species) ORDER BY sum(hs.count) DESC, max(h.harvested_at) DESC LIMIT 200`), defaultSightingSpecies),
		"sightingNotes": s.column(ctx, `SELECT hs.notes FROM hunt_sightings hs JOIN hunts h ON h.id = hs.hunt_id
			WHERE hs.notes <> '' GROUP BY lower(hs.notes) ORDER BY count(*) DESC, max(h.harvested_at) DESC LIMIT 200`),
		"property":    merge(s.column(ctx, byUse("property", "")), []string{s.cfg.PropertyName}),
		"area":        s.column(ctx, byUse("area", "")),
		"stand":       s.column(ctx, byUse("stand", "")),
		"weapon":      s.column(ctx, byUse("weapon", "AND kind<>'trap'")),
		"trapBait":    s.column(ctx, byUse("bait", "AND kind='trap'")),
		"decoys":      s.column(ctx, byUse("decoys", "")),
		"calls":       s.column(ctx, byUse("calls", "")),
		"bands":       s.column(ctx, byUse("bands", "")),
		"validation":  s.column(ctx, byUse("validation", "")),
		"notes":       s.column(ctx, byUse("notes", "")),
		"trapTypes":   merge(s.column(ctx, byUse("weapon", "AND kind='trap'")), trapTypes),
		"weaponTypes": merge(s.column(ctx, byUse("weapon_type", "AND kind<>'trap'")), weaponTypes),
		"recentByField": map[string]any{
			"stand":      s.column(ctx, byRecent("stand", "", 8)),
			"area":       s.column(ctx, byRecent("area", "", 8)),
			"property":   merge(s.column(ctx, byRecent("property", "", 8)), []string{s.cfg.PropertyName}),
			"weapon":     s.column(ctx, byRecent("weapon", "AND kind<>'trap'", 8)),
			"trapTypes":  s.column(ctx, byRecent("weapon", "AND kind='trap'", 8)),
			"trapBait":   s.column(ctx, byRecent("bait", "AND kind='trap'", 8)),
			"decoys":     s.column(ctx, byRecent("decoys", "", 8)),
			"calls":      s.column(ctx, byRecent("calls", "", 8)),
			"bands":      s.column(ctx, byRecent("bands", "", 8)),
			"validation": s.column(ctx, byRecent("validation", "", 8)),
			"notes":      s.column(ctx, byRecent("notes", "", 8)),
			"hunters": s.column(ctx, `SELECT name FROM hunt_hunters hh JOIN hunts h ON h.id = hh.hunt_id
				GROUP BY lower(name) ORDER BY max(h.harvested_at) DESC, max(h.id) DESC LIMIT 8`),
			"sightingSpecies": s.column(ctx, `SELECT hs.species FROM hunt_sightings hs JOIN hunts h ON h.id = hs.hunt_id
				WHERE hs.species <> '' GROUP BY lower(hs.species) ORDER BY max(h.harvested_at) DESC, max(h.id) DESC LIMIT 8`),
			"sightingNotes": s.column(ctx, `SELECT hs.notes FROM hunt_sightings hs JOIN hunts h ON h.id = hs.hunt_id
				WHERE hs.notes <> '' GROUP BY lower(hs.notes) ORDER BY max(h.harvested_at) DESC, max(h.id) DESC LIMIT 8`),
			"species": recentSpecies,
		},
	}

	stands := []standInfo{}
	if rows, err := s.db.QueryContext(ctx, `SELECT property, area, stand, avg(lat), avg(lon), count(*) FROM hunts
		WHERE stand <> '' AND lat IS NOT NULL GROUP BY lower(property), lower(area), lower(stand)`); err == nil {
		for rows.Next() {
			var si standInfo
			rows.Scan(&si.Property, &si.Area, &si.Stand, &si.Lat, &si.Lon, &si.N)
			stands = append(stands, si)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			log.Printf("suggest: %v", err)
		}
	}
	stands = s.withWaypoints(ctx, stands)
	out["stands"] = stands

	// What this user logged last, per kind, to prefill a new entry.
	recent := map[string]*recentKind{}
	for _, kind := range kinds {
		var id int64
		var rk recentKind
		err := s.db.QueryRowContext(ctx, `SELECT id, species, property, weapon_type, weapon FROM hunts
			WHERE kind=? AND created_by=? ORDER BY created_at DESC LIMIT 1`, kind, p.Name).
			Scan(&id, &rk.Species, &rk.Property, &rk.WeaponType, &rk.Weapon)
		if err != nil {
			continue
		}
		rk.Hunters = s.column(ctx, "SELECT name FROM hunt_hunters WHERE hunt_id=? ORDER BY position", id)
		if bagKind(kind) {
			if b := s.column(ctx, "SELECT species FROM bird_bag WHERE hunt_id=? ORDER BY position", id); len(b) > 0 {
				rk.Species = b[0]
			} else if b := s.column(ctx, `SELECT b.species FROM bird_bag b JOIN hunts h ON h.id = b.hunt_id
				WHERE h.kind=? AND h.created_by=? ORDER BY h.created_at DESC, b.position LIMIT 1`, kind, p.Name); len(b) > 0 {
				rk.Species = b[0]
			}
		}
		recent[kind] = &rk
	}
	out["recent"] = recent

	// Each hunter's most recent weapon per kind.
	weapons := map[string]map[string]weaponPick{}
	if rows, err := s.db.QueryContext(ctx, `SELECT hh.name, h.kind, h.weapon_type, h.weapon FROM hunts h
		JOIN hunt_hunters hh ON hh.hunt_id = h.id
		WHERE h.weapon_type <> '' AND (h.kind NOT IN ('deer', 'turkey') OR hh.is_shooter=1
			OR (h.no_harvest = 1 AND (SELECT count(*) FROM hunt_hunters hh2 WHERE hh2.hunt_id = h.id) = 1))
		ORDER BY h.harvested_at`); err == nil {
		for rows.Next() {
			var name, kind string
			var wp weaponPick
			rows.Scan(&name, &kind, &wp.Type, &wp.Weapon)
			key := strings.ToLower(name)
			if weapons[key] == nil {
				weapons[key] = map[string]weaponPick{}
			}
			weapons[key][kind] = wp
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			log.Printf("suggest: %v", err)
		}
	}
	out["weapons"] = weapons
	writeJSON(w, out)
}

// --- static assets -----------------------------------------------------------

func (s *server) loadAssets() error {
	sub, err := fs.Sub(webRoot, "web")
	if err != nil {
		return err
	}
	s.web = sub
	h := sha256.New()
	var precache []string
	err = fs.WalkDir(sub, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, _ := fs.ReadFile(sub, p)
		h.Write([]byte(p))
		h.Write(b)
		if !noPrecache(p) {
			precache = append(precache, p)
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.assetVer = hex.EncodeToString(h.Sum(nil))[:10]
	prefix := "/s/" + s.assetVer

	idx, err := fs.ReadFile(sub, "index.html")
	if err != nil {
		return err
	}
	propName := strings.TrimSpace(s.cfg.PropertyName)
	title := "Hunt Log"
	siteName := "Hunt Log"
	if propName != "" {
		title = "Hunt Log · " + propName
		siteName = propName + " Hunt Log"
	}
	share := shareText(sub, propName)
	s.index = []byte(strings.NewReplacer(
		"{{S}}", prefix,
		"{{BASE}}", html.EscapeString(s.cfg.BaseURL),
		"{{TITLE}}", html.EscapeString(title),
		"{{SITE_NAME}}", html.EscapeString(siteName),
		"{{PROP_NAME}}", html.EscapeString(propName),
		"{{OG_TITLE}}", html.EscapeString(share.OGTitle),
		"{{OG_DESC}}", html.EscapeString(share.OGDescription),
		"{{TW_DESC}}", html.EscapeString(share.TwitterDescription),
		"{{OG_ALT}}", html.EscapeString(share.OGImageAlt),
	).Replace(string(idx)))

	sw, err := fs.ReadFile(sub, "sw.js")
	if err != nil {
		return err
	}
	sort.Strings(precache)
	urls := []string{"/"}
	for _, p := range precache {
		urls = append(urls, prefix+"/"+p)
	}
	list, _ := json.Marshal(urls)
	sw = bytes.ReplaceAll(sw, []byte("'__VERSION__'"), []byte("'"+s.assetVer+"'"))
	sw = bytes.ReplaceAll(sw, []byte("'__PRECACHE__'"), list)
	sw = bytes.ReplaceAll(sw, []byte("'__STATIC__'"), []byte("'"+prefix+"/'"))
	s.sw = sw

	s.manifest, _ = json.MarshalIndent(map[string]any{
		"name":             siteName,
		"short_name":       "Hunt Log",
		"description":      share.TwitterDescription,
		"id":               "/",
		"start_url":        "/",
		"scope":            "/",
		"display":          "standalone",
		"orientation":      "any",
		"background_color": "#EFE7D4",
		"theme_color":      "#1F3D2C",
		"icons": []map[string]string{
			{"src": prefix + "/assets/icons/android-chrome-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
			{"src": prefix + "/assets/icons/android-chrome-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"},
			{"src": prefix + "/assets/icons/maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
		},
		"shortcuts": []map[string]string{
			{"name": "Log a hunt", "url": "/new"},
			{"name": "Property map", "url": "/map"},
		},
	}, "", "  ")
	return nil
}

// noPrecache lists embedded files the service worker shouldn't download up
// front: build leftovers, lazy-loaded vendor code, and images only browsers
// or crawlers fetch on demand (big icons, the share card).
func noPrecache(p string) bool {
	switch p {
	case "index.html", "sw.js", "share.json", "favicon.ico",
		"assets/icons/android-chrome-512.png", "assets/icons/maskable-512.png",
		"assets/logos/mark-pine.png", "assets/logos/mark-linen.png":
		return true
	}
	if p == "vendor/exifr-lite.umd.js" || p == "vendor/leaflet/leaflet.js" || p == "vendor/leaflet/leaflet.css" {
		return false // photo EXIF prefill and cached offline property maps must work with no signal
	}
	return strings.HasPrefix(p, "vendor/") || strings.HasPrefix(p, "assets/social/")
}

// shareTexts holds link-preview metadata; web/share.json may override fields.
type shareTexts struct {
	OGTitle            string `json:"ogTitle"`
	OGDescription      string `json:"ogDescription"`
	TwitterDescription string `json:"twitterDescription"`
	OGImageAlt         string `json:"ogImageAlt"`
}

func shareText(sub fs.FS, propName string) shareTexts {
	t := shareTexts{
		OGTitle:            "Hunt Log",
		OGDescription:      "Harvests, photos, weather, and moon from every hunt.",
		TwitterDescription: "Hunt log: harvests, photos, weather, and moon.",
		OGImageAlt:         "Hunt Log mark: a whitetail buck's head, drawn in pine on linen.",
	}
	if propName != "" {
		t.OGTitle = "Hunt Log · " + propName
		t.OGDescription = "Harvests, photos, weather, and moon from every hunt at " + propName + "."
		t.TwitterDescription = "Hunt log for " + propName + ": harvests, photos, weather, and moon."
	}
	if b, err := fs.ReadFile(sub, "share.json"); err == nil {
		var override shareTexts
		if err := json.Unmarshal(b, &override); err != nil {
			log.Printf("share.json: %v (using defaults)", err)
		} else {
			if override.OGTitle != "" {
				t.OGTitle = override.OGTitle
			}
			if override.OGDescription != "" {
				t.OGDescription = override.OGDescription
			}
			if override.TwitterDescription != "" {
				t.TwitterDescription = override.TwitterDescription
			}
			if override.OGImageAlt != "" {
				t.OGImageAlt = override.OGImageAlt
			}
		}
	}
	return t
}

func (s *server) handleStatic(w http.ResponseWriter, r *http.Request) {
	file := path.Clean(r.PathValue("file"))
	if file == "index.html" || file == "sw.js" || file == "share.json" || strings.HasPrefix(file, ".") {
		http.NotFound(w, r)
		return
	}
	b, err := fs.ReadFile(s.web, file)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	ct := mime.TypeByExtension(path.Ext(file))
	switch path.Ext(file) {
	case ".js":
		ct = "text/javascript; charset=utf-8"
	case ".woff2":
		ct = "font/woff2"
	case ".css":
		ct = "text/css; charset=utf-8"
	}
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	if r.PathValue("ver") == s.assetVer {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	w.Write(b)
}

func (s *server) handleIndex(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Write(s.index)
}

// --- background jobs ----------------------------------------------------------

func (s *server) background(ctx context.Context) {
	select {
	case <-ctx.Done():
		return
	case <-time.After(10 * time.Second):
	}
	s.backfillPhotoSizes(ctx)
	lastSweep := time.Time{}
	for {
		changed := false
		for _, id := range s.wx.pending(ctx) {
			c, cancel := context.WithTimeout(ctx, 30*time.Second)
			if err := s.wx.updateHunt(c, id); err == nil {
				changed = true
			} else if errors.Is(err, context.Canceled) {
				cancel()
				return
			}
			cancel()
		}
		for _, id := range s.geo.pending(ctx) {
			s.geo.updateHunt(ctx, id)
			changed = true
		}
		if changed {
			s.dataGen.Add(1)
		}
		if time.Since(lastSweep) > time.Hour {
			s.sweepOrphanPhotos(ctx)
			lastSweep = time.Now()
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(5 * time.Minute):
		}
	}
}
