package main

import (
	"archive/zip"
	"bytes"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAuditLogEndToEndAndSecretRedaction(t *testing.T) {
	_, h, _, auditPath := setupAdminTestServer(t, `
alice   alice-super-secret   admin
bob     bob-secret           writer
carol   carol-secret         reader
`, false)

	// Failed login + successful logins.
	_, _ = loginAs(t, h, "alice", "wrong-secret-attempt")
	adminCookie, _ := loginAs(t, h, "alice", "alice-super-secret")
	writerCookie, _ := loginAs(t, h, "bob", "bob-secret")
	readerCookie, _ := loginAs(t, h, "carol", "carol-secret")

	// Access denied events.
	_ = apiReq(h, "GET", "/api/admin/audit", readerCookie, nil)
	_ = apiReq(h, "GET", "/api/admin/audit", writerCookie, nil)
	_ = apiReq(h, "POST", "/api/hunts", readerCookie, map[string]any{})

	// User CRUD with local password.
	_ = apiReq(h, "POST", "/api/admin/users", adminCookie, map[string]any{
		"name": "erin", "role": "reader", "authType": "local", "password": "erin-initial-password",
	})
	_ = apiReq(h, "PUT", "/api/admin/users/erin", adminCookie, map[string]any{
		"role": "writer", "authType": "local", "password": "erin-rotated-password",
	})
	_ = apiReq(h, "DELETE", "/api/admin/users/erin", adminCookie, nil)

	// Hunt CRUD (create -> update with diff -> delete).
	createRec := apiReq(h, "POST", "/api/hunts", writerCookie, map[string]any{
		"kind":        "deer",
		"harvestedAt": "2026-11-12T07:15",
		"stand":       "Pine Ridge",
		"sex":         "Buck",
		"points":      8,
		"hunters":     []map[string]any{{"name": "Bob", "isShooter": true}},
	})
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create hunt: %d %s", createRec.Code, createRec.Body.String())
	}
	var created Hunt
	json.Unmarshal(createRec.Body.Bytes(), &created)

	updRec := apiReq(h, "PUT", fmt.Sprintf("/api/hunts/%d", created.ID), writerCookie, map[string]any{
		"kind":        "deer",
		"harvestedAt": "2026-11-12T07:15",
		"stand":       "Oak Hollow",
		"sex":         "Buck",
		"points":      10,
		"hunters":     []map[string]any{{"name": "Bob", "isShooter": true}},
	})
	if updRec.Code != http.StatusOK {
		t.Fatalf("update hunt: %d %s", updRec.Code, updRec.Body.String())
	}
	delRec := apiReq(h, "DELETE", fmt.Sprintf("/api/hunts/%d", created.ID), adminCookie, nil)
	if delRec.Code != http.StatusNoContent {
		t.Fatalf("delete hunt: %d", delRec.Code)
	}

	// File must exist with mode 0600 and contain ZERO plaintext passwords.
	fi, err := os.Stat(auditPath)
	if err != nil {
		t.Fatalf("audit.log missing: %v", err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("audit.log mode = %o, want 0600", fi.Mode().Perm())
	}
	rawBytes, _ := os.ReadFile(auditPath)
	raw := string(rawBytes)
	for _, secret := range []string{"alice-super-secret", "bob-secret", "carol-secret", "wrong-secret-attempt", "erin-initial-password", "erin-rotated-password"} {
		if strings.Contains(raw, secret) {
			t.Fatalf("audit.log leaked secret %q!", secret)
		}
	}

	// Admin queries audit log and verifies all expected actions & hunt diff details.
	qRec := apiReq(h, "GET", "/api/admin/audit?limit=100", adminCookie, nil)
	if qRec.Code != 200 {
		t.Fatalf("GET /api/admin/audit = %d: %s", qRec.Code, qRec.Body.String())
	}
	var qRes AuditQueryResult
	if err := json.Unmarshal(qRec.Body.Bytes(), &qRes); err != nil {
		t.Fatal(err)
	}
	seenActions := map[string]bool{}
	var huntUpd *AuditEvent
	for i := range qRes.Entries {
		ev := &qRes.Entries[i]
		seenActions[ev.Action] = true
		if ev.Action == "hunt.update" {
			huntUpd = ev
		}
	}
	for _, want := range []string{
		"auth.login_failed", "auth.login", "auth.admin_denied", "auth.write_denied",
		"user.create", "user.update", "user.delete",
		"hunt.create", "hunt.update", "hunt.delete",
	} {
		if !seenActions[want] {
			t.Errorf("missing expected audit action %q (saw: %+v)", want, seenActions)
		}
	}
	if huntUpd == nil {
		t.Fatal("missing hunt.update event")
	}
	beforeMap, _ := huntUpd.Details["before"].(map[string]any)
	afterMap, _ := huntUpd.Details["after"].(map[string]any)
	if beforeMap["stand"] != "Pine Ridge" || afterMap["stand"] != "Oak Hollow" {
		t.Fatalf("hunt.update diff mismatch: before=%+v after=%+v", beforeMap, afterMap)
	}

	// Filter by category=hunt returns only hunt events.
	fRec := apiReq(h, "GET", "/api/admin/audit?category=hunt", adminCookie, nil)
	var fRes AuditQueryResult
	json.Unmarshal(fRec.Body.Bytes(), &fRes)
	if fRes.Total != 3 {
		t.Fatalf("hunt category total = %d, want 3", fRes.Total)
	}

	// Download raw JSONL and CSV (admin only).
	dlJSONL := apiReq(h, "GET", "/api/admin/audit/download?format=jsonl", adminCookie, nil)
	if dlJSONL.Code != 200 || !strings.Contains(dlJSONL.Body.String(), `"action":"hunt.update"`) {
		t.Fatalf("jsonl download failed: %d", dlJSONL.Code)
	}
	dlCSV := apiReq(h, "GET", "/api/admin/audit/download?format=csv", adminCookie, nil)
	if dlCSV.Code != 200 {
		t.Fatalf("csv download failed: %d", dlCSV.Code)
	}
	rows, err := csv.NewReader(bytes.NewReader(dlCSV.Body.Bytes())).ReadAll()
	if err != nil || len(rows) < 2 || rows[0][0] != "timestamp" {
		t.Fatalf("csv parse failed: rows=%d err=%v", len(rows), err)
	}

	// Takeout ZIP (accessible to reader) must NEVER include audit.log or users.txt.
	toRec := apiReq(h, "GET", "/api/export/takeout", readerCookie, nil)
	if toRec.Code != 200 {
		t.Fatalf("reader takeout = %d", toRec.Code)
	}
	zr, err := zip.NewReader(bytes.NewReader(toRec.Body.Bytes()), int64(toRec.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range zr.File {
		low := strings.ToLower(f.Name)
		if strings.Contains(low, "audit") || strings.Contains(low, "users.txt") {
			t.Fatalf("takeout archive leaked sensitive file: %s", f.Name)
		}
	}
}

func TestAuditLogRotation(t *testing.T) {
	p := filepath.Join(t.TempDir(), "audit.log")
	al := newAuditLogger(p)
	al.maxSize = 400
	al.maxRotate = 3

	for i := 1; i <= 20; i++ {
		al.Log(AuditEvent{
			Category: "hunt",
			Action:   "hunt.create",
			Actor:    AuditActor{Name: "alice", Role: roleAdmin},
			Summary:  fmt.Sprintf("Event number %02d with padding for rotation testing", i),
		})
	}

	res, err := al.Query(AuditQuery{Limit: 100})
	if err != nil {
		t.Fatal(err)
	}
	if res.RotatedFiles == 0 {
		t.Fatalf("expected rotated files > 0, got 0")
	}
	if len(res.Entries) == 0 || !strings.Contains(res.Entries[0].Summary, "Event number 20") {
		t.Fatalf("newest event should be first, got: %+v", res.Entries)
	}
	var buf bytes.Buffer
	if err := al.WriteRawJSONL(&buf, true); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != res.Total {
		t.Fatalf("raw jsonl lines = %d, query total = %d", len(lines), res.Total)
	}
	// Oldest retained event comes first in raw chronological download, newest last.
	if !strings.Contains(lines[len(lines)-1], "Event number 20") {
		t.Fatalf("last line in chronological raw download should be event 20: %s", lines[len(lines)-1])
	}
}
