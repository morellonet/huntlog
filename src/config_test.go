package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadConfigDefaultsAndOverrides(t *testing.T) {
	t.Setenv("SESSION_KEY", "short")
	if _, err := loadConfig(); err == nil {
		t.Fatal("expected error for short SESSION_KEY")
	}

	t.Setenv("SESSION_KEY", "0123456789abcdef0123456789abcdef")
	t.Setenv("LISTEN", "")
	t.Setenv("DATA_DIR", "")
	t.Setenv("USERS_FILE", "")
	t.Setenv("BASE_URL", "")
	t.Setenv("PROPERTY_NAME", "")
	t.Setenv("PROPERTY_LAT", "")
	t.Setenv("PROPERTY_LON", "")
	t.Setenv("VALIDATION_LABEL", "")
	t.Setenv("TZ", "")

	cfg, err := loadConfig()
	if err != nil {
		t.Fatalf("loadConfig defaults: %v", err)
	}
	if cfg.PropertyName != "My Property" || cfg.ValidationLabel != "Harvest validation" {
		t.Fatalf("unexpected defaults: property=%q validation=%q", cfg.PropertyName, cfg.ValidationLabel)
	}
	if cfg.PropertyLat != 39.8283 || cfg.PropertyLon != -98.5795 || cfg.Loc.String() != "UTC" || cfg.SecureCookies {
		t.Fatalf("unexpected geo/tz/cookie defaults: lat=%v lon=%v tz=%s secure=%v", cfg.PropertyLat, cfg.PropertyLon, cfg.Loc, cfg.SecureCookies)
	}

	t.Setenv("BASE_URL", "https://huntlog.example.com/")
	t.Setenv("PROPERTY_NAME", "Pine Creek Club")
	t.Setenv("PROPERTY_LAT", "35.5")
	t.Setenv("PROPERTY_LON", "-92.25")
	t.Setenv("VALIDATION_LABEL", "State tag #")
	t.Setenv("TZ", "America/Chicago")

	cfg, err = loadConfig()
	if err != nil {
		t.Fatalf("loadConfig overrides: %v", err)
	}
	if cfg.BaseURL != "https://huntlog.example.com" || !cfg.SecureCookies {
		t.Fatalf("base/secure mismatch: %q %v", cfg.BaseURL, cfg.SecureCookies)
	}
	if cfg.PropertyName != "Pine Creek Club" || cfg.ValidationLabel != "State tag #" || cfg.PropertyLat != 35.5 || cfg.PropertyLon != -92.25 || cfg.Loc.String() != "America/Chicago" {
		t.Fatalf("override mismatch: %+v", cfg)
	}
}

func TestDynamicBrandingAndValidationLabelEndpoints(t *testing.T) {
	usersPath := filepath.Join(t.TempDir(), "users.txt")
	if err := os.WriteFile(usersPath, []byte("anonymous - ro\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	db := testDB(t)
	cfg := &config{
		BaseURL:         "https://huntlog.example.com",
		UsersFile:       usersPath,
		SessionKey:      []byte("0123456789abcdef0123456789abcdef"),
		PropertyName:    `Pine & "Oak" Club`,
		PropertyLat:     39.8283,
		PropertyLon:     -98.5795,
		ValidationLabel: "State tag #",
	}
	srv, err := newServer(cfg, db.db)
	if err != nil {
		t.Fatal(err)
	}
	h := srv.routes()

	// Index HTML escapes PropertyName and omits hardcoded private branding.
	idxRec := httptest.NewRecorder()
	h.ServeHTTP(idxRec, httptest.NewRequest("GET", "/", nil))
	if idxRec.Code != http.StatusOK {
		t.Fatalf("GET / status = %d", idxRec.Code)
	}
	body := idxRec.Body.String()
	if !strings.Contains(body, "Pine &amp; &#34;Oak&#34; Club") {
		t.Fatalf("escaped property name missing in index HTML")
	}
	if strings.Contains(body, "{{PROP_NAME}}") || strings.Contains(body, "{{TITLE}}") || strings.Contains(body, "{{SITE_NAME}}") {
		t.Fatalf("index HTML has unexpanded template placeholders")
	}

	// Manifest uses dynamic property name.
	manRec := httptest.NewRecorder()
	h.ServeHTTP(manRec, httptest.NewRequest("GET", "/manifest.webmanifest", nil))
	if manRec.Code != http.StatusOK {
		t.Fatalf("GET /manifest.webmanifest status = %d", manRec.Code)
	}
	var man map[string]any
	if err := json.Unmarshal(manRec.Body.Bytes(), &man); err != nil {
		t.Fatal(err)
	}
	if man["name"] != `Pine & "Oak" Club Hunt Log` {
		t.Fatalf("manifest name = %v", man["name"])
	}

	// /api/me includes validationLabel and redacts coordinates for anonymous users.
	meRec := httptest.NewRecorder()
	h.ServeHTTP(meRec, httptest.NewRequest("GET", "/api/me", nil))
	if meRec.Code != http.StatusOK {
		t.Fatalf("GET /api/me status = %d", meRec.Code)
	}
	var me map[string]any
	if err := json.Unmarshal(meRec.Body.Bytes(), &me); err != nil {
		t.Fatal(err)
	}
	if me["validationLabel"] != "State tag #" {
		t.Fatalf("validationLabel = %v", me["validationLabel"])
	}
	prop := me["property"].(map[string]any)
	if prop["name"] != `Pine & "Oak" Club` || prop["lat"] != nil || prop["lon"] != nil {
		t.Fatalf("anonymous /api/me property leaked or mismatched: %+v", prop)
	}
}
