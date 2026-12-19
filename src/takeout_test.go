package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func setupTakeoutTestServer(t *testing.T) (*server, http.Handler, string) {
	t.Helper()
	tmp := t.TempDir()
	usersPath := filepath.Join(tmp, "users.txt")
	const userBody = "alice rw-takeout-secret rw\nbob ro-takeout-secret ro\nanonymous - ro\n"
	if err := os.WriteFile(usersPath, []byte(userBody), 0o600); err != nil {
		t.Fatal(err)
	}
	db := testDB(t)
	cfg := &config{
		DataDir:         tmp,
		UsersFile:       usersPath,
		BaseURL:         "https://huntlog.example.com",
		SessionKey:      []byte("supersecret-session-key-0123456789abcdef"),
		PropertyName:    "Oak Creek Club",
		PropertyLat:     39.8283,
		PropertyLon:     -98.5795,
		ValidationLabel: "State tag",
		Loc:             time.UTC,
	}
	srv, err := newServer(cfg, db.db)
	if err != nil {
		t.Fatal(err)
	}
	return srv, srv.routes(), tmp
}

func loginCookieForTest(t *testing.T, h http.Handler, name, pass string) *http.Cookie {
	t.Helper()
	body := fmt.Sprintf(`{"name":%q,"password":%q}`, name, pass)
	req := httptest.NewRequest("POST", "/auth/login", bytes.NewBufferString(body))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("login %s: %d %s", name, rec.Code, rec.Body.String())
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == sessionCookie {
			return c
		}
	}
	t.Fatalf("missing session cookie for %s", name)
	return nil
}

func TestTakeoutRBAC(t *testing.T) {
	_, h, _ := setupTakeoutTestServer(t)
	roCookie := loginCookieForTest(t, h, "bob", "ro-takeout-secret")
	rwCookie := loginCookieForTest(t, h, "alice", "rw-takeout-secret")

	for _, path := range []string{"/api/export/takeout/summary", "/api/export/takeout"} {
		req := httptest.NewRequest("GET", path, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("anonymous GET %s = %d, want 401", path, rec.Code)
		}

		for _, tc := range []struct {
			role string
			c    *http.Cookie
		}{
			{"ro", roCookie},
			{"rw", rwCookie},
		} {
			mreq := httptest.NewRequest("GET", path, nil)
			mreq.AddCookie(tc.c)
			mrec := httptest.NewRecorder()
			h.ServeHTTP(mrec, mreq)
			if mrec.Code != http.StatusOK {
				t.Fatalf("%s GET %s = %d: %s", tc.role, path, mrec.Code, mrec.Body.String())
			}
		}
	}
}

func TestTakeoutArchiveIntegrityAndCompleteness(t *testing.T) {
	srv, h, tmp := setupTakeoutTestServer(t)
	ctx := t.Context()

	// Write a photo file under data/photos/<hh>/<id>.jpg and link it to hunt 1.
	photoID := "a1b2c3d4e5f60718293a"
	photoBytes := []byte("\xff\xd8\xff\xe0MOCK-EXIF-STRIPPED-JPEG-DATA-FOR-TAKEOUT-TEST")
	pPath := photoPath(tmp, photoID, "full")
	if err := os.MkdirAll(filepath.Dir(pPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pPath, photoBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	// Waypoints (1 hunting spot + 1 landmark) and preferred stand winds.
	if _, err := srv.db.ExecContext(ctx, `
		INSERT INTO waypoints (id, name, lat, lon, notes, folder, icon, color, source_id, imported_by, imported_at)
		VALUES
		  (1, 'Ridge Blind', 39.8300, -98.5800, 'Oak ridge overlooking draw', 'Stands', 'Blind', '#1f3d2c', 'wpt-1', 'alice', '2026-10-01T12:00:00Z'),
		  (2, 'Main Gate', 39.8200, -98.5700, 'South entrance', 'Access', 'Gate', '#666666', 'wpt-2', 'alice', '2026-10-01T12:00:00Z')
	`); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.db.ExecContext(ctx, `
		INSERT INTO stand_winds (name_key, name, winds, updated_by, updated_at)
		VALUES ('ridge blind', 'Ridge Blind', 'N,NW', 'alice', '2026-10-02T12:00:00Z')
	`); err != nil {
		t.Fatal(err)
	}

	// Hunts covering deer + pins + photo + hourly, turkey + NWTF score, waterfowl + bag/shells,
	// trap + catch/bait/escaped, no-harvest + endedAt + sightings + path-traversal names, and a sample hunt.
	hourly := `[{"time":"2026-11-12T06:00","temp":42,"wind":5,"dir":315}]`
	if _, err := srv.db.ExecContext(ctx, `
		INSERT INTO hunts (
			id, kind, harvested_at, lat, lon, location_source, property, area, stand, place_label,
			weapon_type, weapon, species, sex, weight_lb, weight_kind, points, rack_in, spread_in, notes,
			temp_f, feels_f, wind_mph, wind_dir, pressure_inhg, pressure_trend, conditions, sunrise, sunset,
			moon_phase, moon_name, moon_illum, weather_hourly, is_sample, created_by, created_at, updated_by, updated_at,
			validation, shot_lat, shot_lon, hit_lat, hit_lon, last_blood_lat, last_blood_lon, recovered_lat, recovered_lon,
			shot_yd, age_class
		) VALUES (
			1, 'deer', '2026-11-12T06:45', 39.8301, -98.5801, 'stand', 'Oak Creek Club', 'North Ridge', 'Ridge Blind', 'Smith County, KS',
			'Rifle', '.308 Win', 'White-tailed deer', 'Buck', 185.5, 'Field dressed', 8, 138.5, 17.25, 'Clean double-lung shot.',
			42.0, 38.0, 5.0, 315, 30.14, 'rising', 'Clear', '06:40', '17:20',
			0.45, 'Waxing gibbous', 92, ?, 0, 'alice', '2026-11-12T08:00:00Z', 'alice', '2026-11-12T08:00:00Z',
			'ST-9988', 39.8300, -98.5800, 39.8305, -98.5802, 39.8307, -98.5803, 39.8309, -98.5804,
			115, '4½'
		)
	`, hourly); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.db.ExecContext(ctx, `
		INSERT INTO hunts (
			id, kind, harvested_at, property, stand, weapon_type, weapon, species, sex, weight_lb,
			beard_in, beards, spur_l_in, spur_r_in, notes, is_sample, created_by, created_at, updated_by, updated_at
		) VALUES (
			2, 'turkey', '2026-04-10T06:50', 'Oak Creek Club', 'Ridge Blind', 'Shotgun', '12 ga', 'Wild turkey', 'Adult gobbler', 20.5,
			10.25, 1, 1.125, 1.125, 'Roasted at daylight', 0, 'alice', '2026-04-10T08:00:00Z', 'alice', '2026-04-10T08:00:00Z'
		), (
			3, 'waterfowl', '2026-12-01T07:05', 'Oak Creek Club', 'Slough Hole', 'Shotgun', '20 ga', '', '', NULL,
			NULL, NULL, NULL, NULL, 'Woodies piled in early', 0, 'alice', '2026-12-01T09:00:00Z', 'alice', '2026-12-01T09:00:00Z'
		), (
			4, 'trap', '2026-10-15T08:00', 'Oak Creek Club', 'Creek Corral', 'Trap', 'Corral trap', 'Feral hog', '', 310,
			NULL, NULL, NULL, NULL, 'Door sprung overnight', 0, 'alice', '2026-10-15T09:00:00Z', 'alice', '2026-10-15T09:00:00Z'
		), (
			5, 'deer', '2026-12-18T14:45', 'Oak Creek Club', '../../etc/passwd', '', '', '', '', NULL,
			NULL, NULL, NULL, NULL, 'Quiet evening sit', 0, 'alice', '2026-12-18T18:00:00Z', 'alice', '2026-12-18T18:00:00Z'
		), (
			6, 'deer', '2025-11-01T07:00', 'Oak Creek Club', 'Ridge Blind', 'Rifle', '.270 Win', 'White-tailed deer', 'Doe', 120,
			NULL, NULL, NULL, NULL, 'Sample entry', 1, 'alice', '2025-11-01T08:00:00Z', 'alice', '2025-11-01T08:00:0Z'
		)
	`); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.db.ExecContext(ctx, `UPDATE hunts SET shells = 9, setup = 'Timber' WHERE id = 3`); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.db.ExecContext(ctx, `UPDATE hunts SET bait = 'Sour corn', escaped = 2 WHERE id = 4`); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.db.ExecContext(ctx, `UPDATE hunts SET no_harvest = 1, ended_at = '2026-12-18T17:36' WHERE id = 5`); err != nil {
		t.Fatal(err)
	}

	if _, err := srv.db.ExecContext(ctx, `
		INSERT INTO hunt_hunters (hunt_id, position, name, is_shooter) VALUES
		  (1, 0, 'Alex', 1), (1, 1, 'Sam', 0),
		  (2, 0, 'alex', 1),
		  (3, 0, 'Sam', 0),
		  (4, 0, 'Casey', 0),
		  (5, 0, '../Evil', 0),
		  (6, 0, 'Sample Hunter', 1)
	`); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.db.ExecContext(ctx, `
		INSERT INTO bird_bag (hunt_id, position, species, count) VALUES
		  (3, 0, 'Wood duck', 4), (3, 1, 'Mallard', 2)
	`); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.db.ExecContext(ctx, `
		INSERT INTO hog_catch (hunt_id, size, sex, count) VALUES
		  (4, 'adult', 'sow', 2), (4, 'piglet', 'unknown', 4)
	`); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.db.ExecContext(ctx, `
		INSERT INTO hunt_sightings (hunt_id, position, species, count, seen_at, reason, notes) VALUES
		  (5, 0, 'Doe', 2, '16:10', 'Passed', 'Walked under stand')
	`); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.db.ExecContext(ctx, `
		INSERT INTO photos (id, hunt_id, position, width, height, taken_at, created_by, created_at)
		VALUES (?, 1, 0, 2048, 1536, '2026-11-12T06:46', 'alice', '2026-11-12T08:00:00Z')
	`, photoID); err != nil {
		t.Fatal(err)
	}

	roCookie := loginCookieForTest(t, h, "bob", "ro-takeout-secret")

	// 1. Summary with default samples=false omits hunt 6.
	sReq := httptest.NewRequest("GET", "/api/export/takeout/summary", nil)
	sReq.AddCookie(roCookie)
	sRec := httptest.NewRecorder()
	h.ServeHTTP(sRec, sReq)
	if sRec.Code != http.StatusOK {
		t.Fatalf("summary = %d: %s", sRec.Code, sRec.Body.String())
	}
	var sum takeoutSummary
	if err := json.Unmarshal(sRec.Body.Bytes(), &sum); err != nil {
		t.Fatal(err)
	}
	if sum.Hunts != 5 || sum.RealHunts != 5 || sum.SampleHunts != 1 || sum.IncludeSamples || sum.Photos != 1 || sum.Waypoints != 2 {
		t.Fatalf("unexpected default summary: %+v", sum)
	}

	// 2. Download full archive WITHOUT samples and verify zip contents, checksums, formats, and security.
	dReq := httptest.NewRequest("GET", "/api/export/takeout?samples=0", nil)
	dReq.AddCookie(roCookie)
	dRec := httptest.NewRecorder()
	h.ServeHTTP(dRec, dReq)
	if dRec.Code != http.StatusOK {
		t.Fatalf("takeout = %d: %s", dRec.Code, dRec.Body.String())
	}
	if ct := dRec.Header().Get("Content-Type"); ct != "application/zip" {
		t.Fatalf("Content-Type = %q", ct)
	}
	zr, err := zip.NewReader(bytes.NewReader(dRec.Body.Bytes()), int64(dRec.Body.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}

	entries := map[string]*zip.File{}
	dataByRel := map[string][]byte{}
	var root string
	for _, f := range zr.File {
		if strings.Contains(f.Name, "..") || strings.HasPrefix(f.Name, "/") {
			t.Fatalf("unsafe zip path: %q", f.Name)
		}
		idx := strings.IndexByte(f.Name, '/')
		if idx <= 0 {
			t.Fatalf("unexpected top-level entry: %q", f.Name)
		}
		if root == "" {
			root = f.Name[:idx]
		} else if f.Name[:idx] != root {
			t.Fatalf("inconsistent root dir: %q vs %q", f.Name[:idx], root)
		}
		rel := f.Name[idx+1:]
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			t.Fatal(err)
		}
		entries[rel] = f
		dataByRel[rel] = b
		// Never leak secrets anywhere inside the archive.
		for _, secret := range []string{"supersecret-session-key", "rw-takeout-secret", "ro-takeout-secret"} {
			if bytes.Contains(b, []byte(secret)) {
				t.Fatalf("secret %q leaked into %s", secret, rel)
			}
		}
	}

	// Verify manifest.json SHA-256 checksums for every non-manifest file.
	var man takeoutManifest
	if err := json.Unmarshal(dataByRel["manifest.json"], &man); err != nil {
		t.Fatalf("manifest.json: %v", err)
	}
	if man.SchemaVersion != 1 || man.IncludesSampleData || man.Counts["hunts"] != 5 || man.Counts["photos"] != 1 {
		t.Fatalf("unexpected manifest: %+v", man)
	}
	if len(man.Files) != len(dataByRel)-1 {
		t.Fatalf("manifest file count %d != archive files %d", len(man.Files), len(dataByRel)-1)
	}
	for _, mf := range man.Files {
		raw, ok := dataByRel[mf.Path]
		if !ok {
			t.Fatalf("manifest references missing file %q", mf.Path)
		}
		sum := sha256.Sum256(raw)
		if hex.EncodeToString(sum[:]) != mf.SHA256 || int64(len(raw)) != mf.Bytes {
			t.Fatalf("checksum/size mismatch on %s", mf.Path)
		}
	}

	// Verify JSON, GeoJSON, GPX (XML), and CSV parsing across all generated files.
	linkRe := regexp.MustCompile(`!\[[^\]]*\]\(([^)]+)\)`)
	for rel, b := range dataByRel {
		switch {
		case strings.HasSuffix(rel, ".json") || strings.HasSuffix(rel, ".geojson"):
			var v any
			if err := json.Unmarshal(b, &v); err != nil {
				t.Fatalf("invalid JSON %s: %v", rel, err)
			}
		case strings.HasSuffix(rel, ".gpx"):
			var v any
			if err := xml.Unmarshal(b, &v); err != nil {
				t.Fatalf("invalid GPX/XML %s: %v", rel, err)
			}
		case strings.HasSuffix(rel, ".csv"):
			if !bytes.HasPrefix(b, []byte("\xEF\xBB\xBF")) {
				t.Fatalf("missing UTF-8 BOM on %s", rel)
			}
			cr := csv.NewReader(bytes.NewReader(b[3:]))
			recs, err := cr.ReadAll()
			if err != nil || len(recs) < 2 {
				t.Fatalf("invalid CSV %s: recs=%d err=%v", rel, len(recs), err)
			}
		case strings.HasSuffix(rel, "/entry.md"):
			dir := filepath.ToSlash(filepath.Dir(rel))
			for _, m := range linkRe.FindAllStringSubmatch(string(b), -1) {
				target := dir + "/" + m[1]
				if _, ok := dataByRel[target]; !ok {
					t.Fatalf("%s links missing file %q", rel, target)
				}
			}
		}
	}

	// Verify photo uses zip.Store and matches exact disk bytes.
	photoRel := "hunts/2026-27/2026-11-12_0645_8-pt-buck_id-1/photos/01_" + photoID + ".jpg"
	pf, ok := entries[photoRel]
	if !ok {
		t.Fatalf("missing expected photo at %s (have: %v)", photoRel, keysOf(entries))
	}
	if pf.Method != zip.Store {
		t.Fatalf("photo Method = %d, want zip.Store (%d)", pf.Method, zip.Store)
	}
	if !bytes.Equal(dataByRel[photoRel], photoBytes) {
		t.Fatalf("photo bytes mismatch")
	}

	// Verify derived hunters canonicalize "Alex" / "alex" into one hunter with variants.
	var hunters []takeoutHunterMeta
	if err := json.Unmarshal(dataByRel["metadata/hunters.json"], &hunters); err != nil {
		t.Fatal(err)
	}
	foundAlex := false
	for _, hu := range hunters {
		if strings.EqualFold(hu.Name, "alex") {
			foundAlex = true
			if hu.HuntsCount != 2 || len(hu.Variants) != 2 {
				t.Fatalf("unexpected Alex aggregation: %+v", hu)
			}
		}
		if hu.Name == "Sample Hunter" {
			t.Fatalf("sample hunter leaked when samples=0")
		}
	}
	if !foundAlex {
		t.Fatalf("missing Alex in metadata/hunters.json: %+v", hunters)
	}

	// Verify sample inclusion when ?samples=1.
	dReq2 := httptest.NewRequest("GET", "/api/export/takeout?samples=1", nil)
	dReq2.AddCookie(roCookie)
	dRec2 := httptest.NewRecorder()
	h.ServeHTTP(dRec2, dReq2)
	if dRec2.Code != http.StatusOK {
		t.Fatalf("takeout samples=1 = %d", dRec2.Code)
	}
	zr2, err := zip.NewReader(bytes.NewReader(dRec2.Body.Bytes()), int64(dRec2.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	var hasSample bool
	for _, f := range zr2.File {
		if strings.Contains(f.Name, "_id-6/entry.json") {
			hasSample = true
			break
		}
	}
	if !hasSample {
		t.Fatalf("expected sample hunt id-6 when samples=1")
	}
}

func keysOf[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
