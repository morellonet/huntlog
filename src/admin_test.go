package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func setupAdminTestServer(t *testing.T, usersBody string, googleEnabled bool) (*server, http.Handler, string, string) {
	t.Helper()
	dir := t.TempDir()
	usersPath := filepath.Join(dir, "users.txt")
	if err := os.WriteFile(usersPath, []byte(usersBody), 0o600); err != nil {
		t.Fatal(err)
	}
	auditPath := filepath.Join(dir, "audit.log")
	db := testDB(t)
	cfg := &config{
		DataDir:         dir,
		UsersFile:       usersPath,
		AuditLogFile:    auditPath,
		BaseURL:         "http://example.test",
		SessionKey:      []byte("0123456789abcdef0123456789abcdef"),
		PropertyName:    "Test Club",
		ValidationLabel: "Harvest validation",
		Loc:             time.UTC,
	}
	if googleEnabled {
		cfg.GoogleID = "gid"
		cfg.GoogleSecret = "gsec"
	}
	srv, err := newServer(cfg, db.db)
	if err != nil {
		t.Fatal(err)
	}
	return srv, srv.routes(), usersPath, auditPath
}

func loginAs(t *testing.T, h http.Handler, name, password string) (*http.Cookie, int) {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"name": name, "password": password})
	req := httptest.NewRequest("POST", "/auth/login", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	for _, c := range rec.Result().Cookies() {
		if c.Name == sessionCookie && c.MaxAge >= 0 {
			return c, rec.Code
		}
	}
	return nil, rec.Code
}

func apiReq(h http.Handler, method, path string, cookie *http.Cookie, body any) *httptest.ResponseRecorder {
	var rbody *bytes.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rbody = bytes.NewReader(b)
	} else {
		rbody = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, rbody)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestRBACMatrixAndAdminUserManagement(t *testing.T) {
	_, h, usersPath, _ := setupAdminTestServer(t, `
alice   alice-pass   admin
bob     bob-pass     writer
carol   carol-pass   reader
anonymous -          reader
`, false)

	adminCookie, code := loginAs(t, h, "alice", "alice-pass")
	if code != 200 || adminCookie == nil {
		t.Fatalf("admin login failed: %d", code)
	}
	writerCookie, code := loginAs(t, h, "bob", "bob-pass")
	if code != 200 || writerCookie == nil {
		t.Fatalf("writer login failed: %d", code)
	}
	readerCookie, code := loginAs(t, h, "carol", "carol-pass")
	if code != 200 || readerCookie == nil {
		t.Fatalf("reader login failed: %d", code)
	}

	// Verify /api/me capabilities for all 4 identities.
	checkMe := func(label string, c *http.Cookie, wantRole string, wantWrite, wantAdmin bool) {
		t.Helper()
		rec := apiReq(h, "GET", "/api/me", c, nil)
		if rec.Code != 200 {
			t.Fatalf("%s /api/me = %d", label, rec.Code)
		}
		var out map[string]any
		json.NewDecoder(rec.Body).Decode(&out)
		u := out["user"].(map[string]any)
		if u["role"] != wantRole || out["canWrite"] != wantWrite || out["canAdmin"] != wantAdmin {
			t.Fatalf("%s /api/me mismatch: role=%v write=%v admin=%v", label, u["role"], out["canWrite"], out["canAdmin"])
		}
	}
	checkMe("admin", adminCookie, roleAdmin, true, true)
	checkMe("writer", writerCookie, roleWriter, true, false)
	checkMe("reader", readerCookie, roleReader, false, false)
	checkMe("guest", nil, roleReader, false, false)

	// Non-admins are rejected from all /api/admin/* endpoints.
	for _, ep := range []struct{ method, path string }{
		{"GET", "/api/admin/users"},
		{"POST", "/api/admin/users"},
		{"PUT", "/api/admin/users/carol"},
		{"DELETE", "/api/admin/users/carol"},
		{"PUT", "/api/admin/anonymous"},
		{"GET", "/api/admin/audit"},
		{"GET", "/api/admin/audit/download"},
	} {
		if rec := apiReq(h, ep.method, ep.path, nil, map[string]any{}); rec.Code != http.StatusUnauthorized {
			t.Errorf("anonymous %s %s = %d, want 401", ep.method, ep.path, rec.Code)
		}
		if rec := apiReq(h, ep.method, ep.path, readerCookie, map[string]any{}); rec.Code != http.StatusForbidden {
			t.Errorf("reader %s %s = %d, want 403", ep.method, ep.path, rec.Code)
		}
		if rec := apiReq(h, ep.method, ep.path, writerCookie, map[string]any{}); rec.Code != http.StatusForbidden {
			t.Errorf("writer %s %s = %d, want 403", ep.method, ep.path, rec.Code)
		}
	}

	// Writer and admin can create hunts; reader gets 403.
	sampleHunt := map[string]any{
		"kind":        "deer",
		"harvestedAt": "2026-11-10T07:30",
		"sex":         "Buck",
		"hunters":     []map[string]any{{"name": "Bob", "isShooter": true}},
	}
	if rec := apiReq(h, "POST", "/api/hunts", readerCookie, sampleHunt); rec.Code != http.StatusForbidden {
		t.Fatalf("reader create hunt = %d, want 403", rec.Code)
	}
	if rec := apiReq(h, "POST", "/api/hunts", writerCookie, sampleHunt); rec.Code != http.StatusCreated {
		t.Fatalf("writer create hunt = %d: %s", rec.Code, rec.Body.String())
	}
	if rec := apiReq(h, "POST", "/api/hunts", adminCookie, sampleHunt); rec.Code != http.StatusCreated {
		t.Fatalf("admin create hunt = %d: %s", rec.Code, rec.Body.String())
	}

	// Admin lists users: sees provider availability + docs links, never sees plaintext passwords.
	listRec := apiReq(h, "GET", "/api/admin/users", adminCookie, nil)
	if listRec.Code != 200 {
		t.Fatalf("GET /api/admin/users = %d: %s", listRec.Code, listRec.Body.String())
	}
	if strings.Contains(listRec.Body.String(), "alice-pass") || strings.Contains(listRec.Body.String(), "bob-pass") {
		t.Fatal("GET /api/admin/users leaked plaintext password")
	}
	var listOut struct {
		Users         []adminUserView               `json:"users"`
		Writable      bool                          `json:"writable"`
		AuthProviders map[string]authProviderStatus `json:"authProviders"`
		Anonymous     map[string]any                `json:"anonymous"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listOut); err != nil {
		t.Fatal(err)
	}
	if !listOut.Writable || len(listOut.Users) != 3 {
		t.Fatalf("unexpected users list: writable=%v len=%d", listOut.Writable, len(listOut.Users))
	}
	if !listOut.AuthProviders["local"].Available || listOut.AuthProviders["google"].Available || listOut.AuthProviders["apple"].Available {
		t.Fatalf("unexpected provider statuses: %+v", listOut.AuthProviders)
	}
	if listOut.AuthProviders["google"].DocsURL == "" || listOut.AuthProviders["apple"].DocsURL == "" {
		t.Fatalf("missing docs URLs for unavailable providers: %+v", listOut.AuthProviders)
	}

	// Admin creates dave (reader) -> immediately able to log in & persisted to users.txt.
	createRec := apiReq(h, "POST", "/api/admin/users", adminCookie, map[string]any{
		"name": "dave", "role": "reader", "authType": "local", "password": "dave-pass-1",
	})
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create dave = %d: %s", createRec.Code, createRec.Body.String())
	}
	daveCookie, dCode := loginAs(t, h, "dave", "dave-pass-1")
	if dCode != 200 || daveCookie == nil {
		t.Fatalf("new user dave could not log in immediately: %d", dCode)
	}
	if rec := apiReq(h, "POST", "/api/hunts", daveCookie, sampleHunt); rec.Code != http.StatusForbidden {
		t.Fatalf("dave (reader) create hunt = %d, want 403", rec.Code)
	}

	// Admin promotes dave to writer -> immediately effective on dave's existing session!
	updRec := apiReq(h, "PUT", "/api/admin/users/dave", adminCookie, map[string]any{
		"role": "writer", "authType": "local",
	})
	if updRec.Code != 200 {
		t.Fatalf("promote dave = %d: %s", updRec.Code, updRec.Body.String())
	}
	checkMe("dave-promoted", daveCookie, roleWriter, true, false)
	if rec := apiReq(h, "POST", "/api/hunts", daveCookie, sampleHunt); rec.Code != http.StatusCreated {
		t.Fatalf("dave (promoted to writer) create hunt = %d, want 201", rec.Code)
	}

	// Admin changes dave's password -> old session immediately invalidated, new password works immediately.
	pwRec := apiReq(h, "PUT", "/api/admin/users/dave", adminCookie, map[string]any{
		"role": "writer", "authType": "local", "password": "dave-pass-2",
	})
	if pwRec.Code != 200 {
		t.Fatalf("reset dave password = %d: %s", pwRec.Code, pwRec.Body.String())
	}
	if rec := apiReq(h, "POST", "/api/hunts", daveCookie, sampleHunt); rec.Code != http.StatusUnauthorized {
		t.Fatalf("dave old session after password change = %d, want 401", rec.Code)
	}
	if _, code := loginAs(t, h, "dave", "dave-pass-1"); code != http.StatusUnauthorized {
		t.Fatalf("dave old password still worked: %d", code)
	}
	daveCookie2, code := loginAs(t, h, "dave", "dave-pass-2")
	if code != 200 || daveCookie2 == nil {
		t.Fatalf("dave new password failed: %d", code)
	}

	// Admin updates OWN password -> receives refreshed session cookie so browser stays logged in, old cookie invalidated.
	selfPwRec := apiReq(h, "PUT", "/api/admin/users/alice", adminCookie, map[string]any{
		"role": "admin", "authType": "local", "password": "alice-pass-2",
	})
	if selfPwRec.Code != 200 {
		t.Fatalf("self password change = %d: %s", selfPwRec.Code, selfPwRec.Body.String())
	}
	var refreshedCookie *http.Cookie
	for _, c := range selfPwRec.Result().Cookies() {
		if c.Name == sessionCookie {
			refreshedCookie = c
		}
	}
	if refreshedCookie == nil {
		t.Fatal("expected refreshed session cookie after self password change")
	}
	if rec := apiReq(h, "GET", "/api/admin/users", adminCookie, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("old admin session survived password change: %d", rec.Code)
	}
	adminCookie = refreshedCookie
	if rec := apiReq(h, "GET", "/api/admin/users", adminCookie, nil); rec.Code != 200 {
		t.Fatalf("refreshed admin session failed: %d", rec.Code)
	}

	// Admin deletes dave -> dave's session immediately terminated & removed from users.txt.
	if rec := apiReq(h, "DELETE", "/api/admin/users/dave", adminCookie, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("delete dave = %d: %s", rec.Code, rec.Body.String())
	}
	if rec := apiReq(h, "POST", "/api/hunts", daveCookie2, sampleHunt); rec.Code != http.StatusUnauthorized {
		t.Fatalf("deleted user session survived: %d", rec.Code)
	}
	raw, _ := os.ReadFile(usersPath)
	if strings.Contains(string(raw), "dave") {
		t.Fatalf("deleted user dave still in users.txt:\n%s", raw)
	}

	// Manual edit to users.txt is immediately visible and manageable via Settings API.
	if err := os.WriteFile(usersPath, append(raw, []byte("manual@example.com  google  writer\n")...), 0o600); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(3 * time.Second)
	_ = os.Chtimes(usersPath, future, future)
	listRec2 := apiReq(h, "GET", "/api/admin/users", adminCookie, nil)
	if !strings.Contains(listRec2.Body.String(), "manual@example.com") {
		t.Fatalf("manual users.txt addition not immediately visible: %s", listRec2.Body.String())
	}
	if rec := apiReq(h, "DELETE", "/api/admin/users/manual@example.com", adminCookie, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("could not delete manual user via UI API: %d %s", rec.Code, rec.Body.String())
	}

	// Toggle anonymous guest access off -> /api/me returns null user when unauthenticated.
	if rec := apiReq(h, "PUT", "/api/admin/anonymous", adminCookie, map[string]bool{"enabled": false}); rec.Code != 200 {
		t.Fatalf("disable anonymous = %d: %s", rec.Code, rec.Body.String())
	}
	unauthMe := apiReq(h, "GET", "/api/me", nil, nil)
	var meMap map[string]any
	json.NewDecoder(unauthMe.Body).Decode(&meMap)
	if meMap["user"] != nil || meMap["anonymousOK"] != false {
		t.Fatalf("anonymous still active after disable: %+v", meMap)
	}
}

func TestAdminProviderAvailabilityEnabled(t *testing.T) {
	_, h, _, _ := setupAdminTestServer(t, "alice alice-pass admin\n", true)
	adminCookie, _ := loginAs(t, h, "alice", "alice-pass")
	rec := apiReq(h, "GET", "/api/admin/users", adminCookie, nil)
	var out struct {
		AuthProviders map[string]authProviderStatus `json:"authProviders"`
	}
	json.Unmarshal(rec.Body.Bytes(), &out)
	if !out.AuthProviders["google"].Available || out.AuthProviders["apple"].Available {
		t.Fatalf("expected google=true, apple=false, got %+v", out.AuthProviders)
	}
}
