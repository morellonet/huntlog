package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestHuntsHTTPCRUDIdempotencyAndRBAC(t *testing.T) {
	tmp := t.TempDir()
	usersPath := filepath.Join(tmp, "users.txt")
	if err := os.WriteFile(usersPath, []byte("alice pw-rw rw\nbob pw-ro ro\nanonymous - ro\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	db := testDB(t)
	cfg := &config{
		DataDir:         tmp,
		UsersFile:       usersPath,
		BaseURL:         "http://localhost:8080",
		SessionKey:      []byte("0123456789abcdef0123456789abcdef"),
		PropertyName:    "Oak Creek",
		PropertyLat:     39.8283,
		PropertyLon:     -98.5795,
		ValidationLabel: "Harvest validation",
		Loc:             time.UTC,
	}
	srv, err := newServer(cfg, db.db)
	if err != nil {
		t.Fatal(err)
	}
	h := srv.routes()

	login := func(name, pass string) *http.Cookie {
		body := fmt.Sprintf(`{"name":%q,"password":%q}`, name, pass)
		req := httptest.NewRequest("POST", "/auth/login", bytes.NewBufferString(body))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("login %s failed: %d %s", name, rec.Code, rec.Body.String())
		}
		for _, c := range rec.Result().Cookies() {
			if c.Name == sessionCookie {
				return c
			}
		}
		t.Fatalf("no session cookie for %s", name)
		return nil
	}

	rwCookie := login("alice", "pw-rw")
	roCookie := login("bob", "pw-ro")

	// 1. ro and anonymous cannot create entries.
	payload := `{
		"kind":"deer","harvestedAt":"2026-10-20T07:30","sex":"Buck","points":8,"weightLb":185,
		"stand":"Ridge Blind","area":"North","property":"Oak Creek","lat":39.829,"lon":-98.579,
		"validation":"TAG-42","hunters":[{"name":"Alice","isShooter":true}],"clientId":"11111111-2222-4333-8444-555555555555"
	}`
	for _, tc := range []struct {
		name   string
		cookie *http.Cookie
		want   int
	}{
		{"anon", nil, http.StatusUnauthorized},
		{"ro", roCookie, http.StatusForbidden},
	} {
		req := httptest.NewRequest("POST", "/api/hunts", bytes.NewBufferString(payload))
		if tc.cookie != nil {
			req.AddCookie(tc.cookie)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != tc.want {
			t.Fatalf("%s POST /api/hunts = %d, want %d", tc.name, rec.Code, tc.want)
		}
	}

	// 2. rw creates entry and duplicate clientId returns same ID idempotently.
	createReq := func() *Hunt {
		req := httptest.NewRequest("POST", "/api/hunts", bytes.NewBufferString(payload))
		req.AddCookie(rwCookie)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusCreated && rec.Code != http.StatusOK {
			t.Fatalf("create = %d %s", rec.Code, rec.Body.String())
		}
		var out Hunt
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return &out
	}
	first := createReq()
	second := createReq()
	if first.ID == 0 || second.ID != first.ID {
		t.Fatalf("idempotent create mismatch: first=%d second=%d", first.ID, second.ID)
	}

	// 3. ro sees full details; anonymous sees redacted details.
	getAs := func(cookie *http.Cookie) Hunt {
		req := httptest.NewRequest("GET", fmt.Sprintf("/api/hunts/%d", first.ID), nil)
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET = %d %s", rec.Code, rec.Body.String())
		}
		var out Hunt
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	roHunt := getAs(roCookie)
	if roHunt.Stand != "Ridge Blind" || roHunt.Validation != "TAG-42" || roHunt.Lat == nil || roHunt.Points == nil {
		t.Fatalf("ro missing full fields: %+v", roHunt)
	}
	anonHunt := getAs(nil)
	if anonHunt.Stand != "" || anonHunt.Validation != "" || anonHunt.Lat != nil || anonHunt.Points != nil || anonHunt.CreatedBy != "" {
		t.Fatalf("anonymous leaked sensitive fields: %+v", anonHunt)
	}

	// 4. rw updates entry.
	updPayload := `{
		"kind":"deer","harvestedAt":"2026-10-20T07:30","sex":"Buck","points":10,"weightLb":190,
		"stand":"Oak Ridge","hunters":[{"name":"Alice","isShooter":true}]
	}`
	updReq := httptest.NewRequest("PUT", fmt.Sprintf("/api/hunts/%d", first.ID), bytes.NewBufferString(updPayload))
	updReq.AddCookie(rwCookie)
	updRec := httptest.NewRecorder()
	h.ServeHTTP(updRec, updReq)
	if updRec.Code != http.StatusOK {
		t.Fatalf("PUT = %d %s", updRec.Code, updRec.Body.String())
	}
	if updated := getAs(roCookie); updated.Stand != "Oak Ridge" || updated.Points == nil || *updated.Points != 10 {
		t.Fatalf("update mismatch: %+v", updated)
	}

	// 5. rw deletes entry and GET returns 404.
	delReq := httptest.NewRequest("DELETE", fmt.Sprintf("/api/hunts/%d", first.ID), nil)
	delReq.AddCookie(rwCookie)
	delRec := httptest.NewRecorder()
	h.ServeHTTP(delRec, delReq)
	if delRec.Code != http.StatusNoContent {
		t.Fatalf("DELETE = %d %s", delRec.Code, delRec.Body.String())
	}
	checkReq := httptest.NewRequest("GET", fmt.Sprintf("/api/hunts/%d", first.ID), nil)
	checkReq.AddCookie(rwCookie)
	checkRec := httptest.NewRecorder()
	h.ServeHTTP(checkRec, checkReq)
	if checkRec.Code != http.StatusNotFound {
		t.Fatalf("GET after delete = %d, want 404", checkRec.Code)
	}
}
