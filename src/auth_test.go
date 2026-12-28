package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestClientIPTrustsOnlyProxies(t *testing.T) {
	for _, c := range []struct{ peer, header, want string }{
		{"172.24.0.1:5000", "203.0.113.7", "203.0.113.7"},    // Caddy via the Docker gateway: header honoured
		{"192.168.2.50:5000", "203.0.113.7", "192.168.2.50"}, // LAN client straight to :90: header ignored
		{"192.168.2.50:5000", "", "192.168.2.50"},
		{"172.24.0.1:5000", "not-an-ip", "172.24.0.1"},
	} {
		r := httptest.NewRequest("POST", "/auth/login", nil)
		r.RemoteAddr = c.peer
		if c.header != "" {
			r.Header.Set("X-Real-IP", c.header)
		}
		if got := clientIP(r); got != c.want {
			t.Errorf("peer %s, X-Real-IP %q: got %s, want %s", c.peer, c.header, got, c.want)
		}
	}
}

func TestAccountLimitStopsRotatingAddresses(t *testing.T) {
	l := &loginLimiter{hits: map[string][]time.Time{}}
	for i := 0; i < failsPerAccount; i++ {
		ip := "ip:198.51.100." + string(rune('a'+i))
		if l.blocked(ip, failsPerAddress) || l.blocked("account:alice", failsPerAccount) {
			t.Fatalf("blocked early at failure %d", i)
		}
		l.fail(ip, "account:alice")
	}
	if !l.blocked("account:alice", failsPerAccount) {
		t.Fatal("account not blocked after the limit")
	}
	if l.blocked("account:bob", failsPerAccount) {
		t.Fatal("another account was blocked")
	}
}

func testP256Key(t *testing.T) (*ecdsa.PrivateKey, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	pemStr := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))
	return key, pemStr
}

func TestLoadAppleKey(t *testing.T) {
	want, pemStr := testP256Key(t)
	p := filepath.Join(t.TempDir(), "apple.p8")
	if err := os.WriteFile(p, []byte(pemStr), 0o600); err != nil {
		t.Fatal(err)
	}
	if k, err := loadAppleKey("", ""); err != nil || k != nil {
		t.Fatalf("empty key: %v %v", k, err)
	}
	for name, args := range map[string][2]string{
		"file":       {p, ""},
		"inline_esc": {"", strings.ReplaceAll(pemStr, "\n", `\n`)},
		"base64":     {"", base64.StdEncoding.EncodeToString([]byte(pemStr))},
	} {
		k, err := loadAppleKey(args[0], args[1])
		if err != nil || !k.Equal(want) {
			t.Fatalf("%s: got %v, err=%v", name, k != nil, err)
		}
	}
	if _, err := loadAppleKey("", "not-a-key"); err == nil {
		t.Fatal("expected error for invalid PEM")
	}
}

func TestAppleClientSecretJWT(t *testing.T) {
	key, _ := testP256Key(t)
	a := &authService{cfg: &config{
		AppleID: "com.example.huntlog.web", AppleTeamID: "TEAM123456",
		AppleKeyID: "KEY1234567", ApplePrivateKey: key,
	}}
	now := time.Unix(1700000000, 0)
	tok, err := a.appleClientSecret(now)
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		t.Fatalf("jwt parts: %d", len(parts))
	}
	hdrRaw, _ := base64.RawURLEncoding.DecodeString(parts[0])
	pldRaw, _ := base64.RawURLEncoding.DecodeString(parts[1])
	sigRaw, _ := base64.RawURLEncoding.DecodeString(parts[2])
	var hdr map[string]string
	var pld map[string]any
	json.Unmarshal(hdrRaw, &hdr)
	json.Unmarshal(pldRaw, &pld)
	if hdr["alg"] != "ES256" || hdr["kid"] != "KEY1234567" {
		t.Fatalf("header: %+v", hdr)
	}
	if pld["iss"] != "TEAM123456" || pld["sub"] != "com.example.huntlog.web" || pld["aud"] != "https://appleid.apple.com" {
		t.Fatalf("payload: %+v", pld)
	}
	if len(sigRaw) != 64 {
		t.Fatalf("sig len: %d", len(sigRaw))
	}
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r := new(big.Int).SetBytes(sigRaw[:32])
	s := new(big.Int).SetBytes(sigRaw[32:])
	if !ecdsa.Verify(&key.PublicKey, sum[:], r, s) {
		t.Fatal("ES256 signature did not verify")
	}
}

func TestAppleLoginFlowAndRBAC(t *testing.T) {
	key, _ := testP256Key(t)
	usersPath := filepath.Join(t.TempDir(), "users.txt")
	writeUsers := func(body string) {
		if err := os.WriteFile(usersPath, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		// Force reload on next current() call by advancing modTime.
		future := time.Now().Add(2 * time.Second)
		os.Chtimes(usersPath, future, future)
	}
	writeUsers(`
writer.apple@example.com   apple          rw
reader.apple@example.com   apple          ro
both@example.com           google,apple   rw
gonly@example.com          google         rw
`)

	var nextEmail string
	var nextVerified any
	var nextNonce string
	mockApple := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		if r.FormValue("code") == "bad-code" {
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant"})
			return
		}
		claims, _ := json.Marshal(map[string]any{
			"iss":            "https://appleid.apple.com",
			"aud":            "com.example.huntlog.web",
			"sub":            "001234.abcdef.5678",
			"exp":            time.Now().Add(5 * time.Minute).Unix(),
			"nonce":          nextNonce,
			"email":          nextEmail,
			"email_verified": nextVerified,
		})
		idToken := "eyJhbGciOiJSUzI1NiJ9." + base64.RawURLEncoding.EncodeToString(claims) + ".sig"
		json.NewEncoder(w).Encode(map[string]string{"id_token": idToken})
	}))
	defer mockApple.Close()

	db := testDB(t)
	cfg := &config{
		BaseURL:         "https://huntlog.example.com",
		UsersFile:       usersPath,
		SessionKey:      []byte("0123456789abcdef0123456789abcdef"),
		AppleID:         "com.example.huntlog.web",
		AppleTeamID:     "TEAM123456",
		AppleKeyID:      "KEY1234567",
		ApplePrivateKey: key,
		SecureCookies:   true,
	}
	srv, err := newServer(cfg, db.db)
	if err != nil {
		t.Fatal(err)
	}
	srv.auth.appleTokenURL = mockApple.URL
	handler := srv.routes()

	startApple := func(next string) (*http.Cookie, string, string) {
		req := httptest.NewRequest("GET", "/auth/apple?next="+url.QueryEscape(next), nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusFound {
			t.Fatalf("start status %d", rec.Code)
		}
		loc, _ := url.Parse(rec.Header().Get("Location"))
		if loc.Host != "appleid.apple.com" || loc.Query().Get("response_mode") != "form_post" || loc.Query().Get("scope") != "name email" {
			t.Fatalf("unexpected authorize URL: %s", loc)
		}
		var stateCookie *http.Cookie
		for _, c := range rec.Result().Cookies() {
			if c.Name == appleOAuthCookie {
				stateCookie = c
			}
		}
		if stateCookie == nil || stateCookie.SameSite != http.SameSiteNoneMode || !stateCookie.Secure {
			t.Fatalf("expected Secure SameSite=None cookie, got %+v", stateCookie)
		}
		return stateCookie, loc.Query().Get("state"), loc.Query().Get("nonce")
	}

	postCallback := func(cookie *http.Cookie, form url.Values) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/auth/apple/callback", strings.NewReader(form.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Origin", "https://appleid.apple.com")
		req.Header.Set("Sec-Fetch-Site", "cross-site")
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	sessionCookieFrom := func(rec *httptest.ResponseRecorder) *http.Cookie {
		for _, c := range rec.Result().Cookies() {
			if c.Name == sessionCookie {
				return c
			}
		}
		return nil
	}

	// 1. Valid rw login with stringified email_verified ("true").
	sc, state, nonce := startApple("/stats")
	nextEmail, nextVerified, nextNonce = "writer.apple@example.com", "true", nonce
	res := postCallback(sc, url.Values{"state": {state}, "code": {"ok-code"}})
	if res.Code != http.StatusSeeOther || res.Header().Get("Location") != "/stats?loggedin=1" {
		t.Fatalf("rw callback: code=%d loc=%q", res.Code, res.Header().Get("Location"))
	}
	rwSess := sessionCookieFrom(res)
	if rwSess == nil {
		t.Fatal("missing session cookie for rw user")
	}

	// 2. Valid ro login with boolean email_verified (true) and RBAC enforcement.
	sc, state, nonce = startApple("/")
	nextEmail, nextVerified, nextNonce = "reader.apple@example.com", true, nonce
	res = postCallback(sc, url.Values{"state": {state}, "code": {"ok-code"}})
	roSess := sessionCookieFrom(res)
	if roSess == nil {
		t.Fatal("missing session cookie for ro user")
	}
	// ro can read /api/me (canWrite=false) but gets 403 on writes.
	meReq := httptest.NewRequest("GET", "/api/me", nil)
	meReq.AddCookie(roSess)
	meRec := httptest.NewRecorder()
	handler.ServeHTTP(meRec, meReq)
	var me map[string]any
	json.NewDecoder(meRec.Body).Decode(&me)
	if me["canWrite"] != false || me["canAdmin"] != false || me["appleEnabled"] != true {
		t.Fatalf("ro /api/me: %+v", me)
	}
	uMap := me["user"].(map[string]any)
	if uMap["via"] != "apple" || uMap["role"] != "reader" {
		t.Fatalf("ro principal: %+v", uMap)
	}
	wrReq := httptest.NewRequest("POST", "/api/hunts", bytes.NewBufferString(`{}`))
	wrReq.AddCookie(roSess)
	wrRec := httptest.NewRecorder()
	handler.ServeHTTP(wrRec, wrReq)
	if wrRec.Code != http.StatusForbidden {
		t.Fatalf("ro write status %d, want 403", wrRec.Code)
	}

	// 3. Google-only and unlisted users are rejected.
	sc, state, nonce = startApple("/")
	nextEmail, nextVerified, nextNonce = "gonly@example.com", true, nonce
	res = postCallback(sc, url.Values{"state": {state}, "code": {"ok-code"}})
	if res.Header().Get("Location") != "/login?error=apple_notallowed" || sessionCookieFrom(res) != nil {
		t.Fatalf("google-only user allowed for apple: %d %s", res.Code, res.Header().Get("Location"))
	}

	// 4. Dual-provider user (google,apple) succeeds via Apple, and password login is refused.
	sc, state, nonce = startApple("/")
	nextEmail, nextVerified, nextNonce = "both@example.com", true, nonce
	res = postCallback(sc, url.Values{"state": {state}, "code": {"ok-code"}})
	if sessionCookieFrom(res) == nil {
		t.Fatal("google,apple user failed apple login")
	}
	pwReq := httptest.NewRequest("POST", "/auth/login", bytes.NewBufferString(`{"name":"writer.apple@example.com","password":"apple"}`))
	pwRec := httptest.NewRecorder()
	handler.ServeHTTP(pwRec, pwReq)
	if pwRec.Code != http.StatusUnauthorized {
		t.Fatalf("password login for apple user status %d, want 401", pwRec.Code)
	}

	// 5. Removing apple from user's providers immediately invalidates existing apple session.
	writeUsers(`
writer.apple@example.com   google   rw
`)
	srv.auth.users.mu.Lock()
	srv.auth.users.checked = time.Time{} // bypass 2s stat throttle in test
	srv.auth.users.mu.Unlock()
	checkReq := httptest.NewRequest("GET", "/api/me", nil)
	checkReq.AddCookie(rwSess)
	checkRec := httptest.NewRecorder()
	handler.ServeHTTP(checkRec, checkReq)
	json.NewDecoder(checkRec.Body).Decode(&me)
	if me["user"] != nil {
		t.Fatalf("session survived provider removal: %+v", me)
	}
}

func TestGoogleLoginFlowAndRBAC(t *testing.T) {
	usersPath := filepath.Join(t.TempDir(), "users.txt")
	writeUsers := func(body string) {
		if err := os.WriteFile(usersPath, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		// Force reload on next current() call by advancing modTime.
		future := time.Now().Add(2 * time.Second)
		os.Chtimes(usersPath, future, future)
	}
	writeUsers(`
writer@example.com       google         rw
reader@example.com       google         ro
both@example.com         google,apple   rw
aonly@example.com        apple          rw
`)

	var nextEmail string
	var nextVerified bool
	var nextNonce string
	var wantChallenge string
	mockGoogle := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		if r.FormValue("code") == "bad-code" {
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant"})
			return
		}
		if r.FormValue("client_id") != "google-client-id" || r.FormValue("client_secret") != "google-client-secret" {
			w.WriteHeader(http.StatusUnauthorized)
			json.NewEncoder(w).Encode(map[string]string{"error": "invalid_client"})
			return
		}
		if r.FormValue("redirect_uri") != "https://huntlog.example.com/auth/google/callback" {
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(map[string]string{"error": "redirect_uri_mismatch"})
			return
		}
		sum := sha256.Sum256([]byte(r.FormValue("code_verifier")))
		if base64.RawURLEncoding.EncodeToString(sum[:]) != wantChallenge {
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant", "error_description": "PKCE mismatch"})
			return
		}
		claims, _ := json.Marshal(map[string]any{
			"iss":            "https://accounts.google.com",
			"aud":            "google-client-id",
			"exp":            time.Now().Add(5 * time.Minute).Unix(),
			"nonce":          nextNonce,
			"email":          nextEmail,
			"email_verified": nextVerified,
		})
		idToken := "eyJhbGciOiJSUzI1NiJ9." + base64.RawURLEncoding.EncodeToString(claims) + ".sig"
		json.NewEncoder(w).Encode(map[string]string{"id_token": idToken})
	}))
	defer mockGoogle.Close()

	db := testDB(t)
	cfg := &config{
		BaseURL:       "https://huntlog.example.com",
		UsersFile:     usersPath,
		SessionKey:    []byte("0123456789abcdef0123456789abcdef"),
		GoogleID:      "google-client-id",
		GoogleSecret:  "google-client-secret",
		SecureCookies: true,
	}
	srv, err := newServer(cfg, db.db)
	if err != nil {
		t.Fatal(err)
	}
	srv.auth.googleTokenURL = mockGoogle.URL
	handler := srv.routes()

	startGoogle := func(next string) (*http.Cookie, string, string) {
		req := httptest.NewRequest("GET", "/auth/google?next="+url.QueryEscape(next), nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusFound {
			t.Fatalf("start status %d", rec.Code)
		}
		loc, _ := url.Parse(rec.Header().Get("Location"))
		q := loc.Query()
		if loc.Host != "accounts.google.com" ||
			q.Get("client_id") != "google-client-id" ||
			q.Get("redirect_uri") != "https://huntlog.example.com/auth/google/callback" ||
			q.Get("response_type") != "code" ||
			q.Get("scope") != "openid email profile" ||
			q.Get("code_challenge_method") != "S256" ||
			q.Get("code_challenge") == "" ||
			q.Get("state") == "" ||
			q.Get("nonce") == "" {
			t.Fatalf("unexpected authorize URL: %s", loc)
		}
		var stateCookie *http.Cookie
		for _, c := range rec.Result().Cookies() {
			if c.Name == oauthCookie {
				stateCookie = c
			}
		}
		if stateCookie == nil || !stateCookie.HttpOnly || !stateCookie.Secure || stateCookie.SameSite != http.SameSiteLaxMode {
			t.Fatalf("expected Secure HttpOnly SameSite=Lax cookie, got %+v", stateCookie)
		}
		wantChallenge = q.Get("code_challenge")
		return stateCookie, q.Get("state"), q.Get("nonce")
	}

	getCallback := func(cookie *http.Cookie, params url.Values) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", "/auth/google/callback?"+params.Encode(), nil)
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	sessionCookieFrom := func(rec *httptest.ResponseRecorder) *http.Cookie {
		for _, c := range rec.Result().Cookies() {
			if c.Name == sessionCookie {
				return c
			}
		}
		return nil
	}

	// 1. Valid rw login with PKCE verification.
	sc, state, nonce := startGoogle("/stats")
	nextEmail, nextVerified, nextNonce = "writer@example.com", true, nonce
	res := getCallback(sc, url.Values{"state": {state}, "code": {"ok-code"}})
	if res.Code != http.StatusFound || res.Header().Get("Location") != "/stats?loggedin=1" {
		t.Fatalf("rw callback: code=%d loc=%q", res.Code, res.Header().Get("Location"))
	}
	rwSess := sessionCookieFrom(res)
	if rwSess == nil {
		t.Fatal("missing session cookie for rw user")
	}

	// 2. Valid ro login and RBAC enforcement.
	sc, state, nonce = startGoogle("/")
	nextEmail, nextVerified, nextNonce = "reader@example.com", true, nonce
	res = getCallback(sc, url.Values{"state": {state}, "code": {"ok-code"}})
	roSess := sessionCookieFrom(res)
	if roSess == nil {
		t.Fatal("missing session cookie for ro user")
	}
	meReq := httptest.NewRequest("GET", "/api/me", nil)
	meReq.AddCookie(roSess)
	meRec := httptest.NewRecorder()
	handler.ServeHTTP(meRec, meReq)
	var me map[string]any
	json.NewDecoder(meRec.Body).Decode(&me)
	if me["canWrite"] != false || me["canAdmin"] != false || me["googleEnabled"] != true {
		t.Fatalf("ro /api/me: %+v", me)
	}
	uMap := me["user"].(map[string]any)
	if uMap["via"] != "google" || uMap["role"] != "reader" {
		t.Fatalf("ro principal: %+v", uMap)
	}
	wrReq := httptest.NewRequest("POST", "/api/hunts", bytes.NewBufferString(`{}`))
	wrReq.AddCookie(roSess)
	wrRec := httptest.NewRecorder()
	handler.ServeHTTP(wrRec, wrReq)
	if wrRec.Code != http.StatusForbidden {
		t.Fatalf("ro write status %d, want 403", wrRec.Code)
	}

	// 3. Apple-only and unlisted users are rejected.
	sc, state, nonce = startGoogle("/")
	nextEmail, nextVerified, nextNonce = "aonly@example.com", true, nonce
	res = getCallback(sc, url.Values{"state": {state}, "code": {"ok-code"}})
	if res.Header().Get("Location") != "/login?error=notallowed" || sessionCookieFrom(res) != nil {
		t.Fatalf("apple-only user allowed for google: %d %s", res.Code, res.Header().Get("Location"))
	}

	// 4. Dual-provider user (google,apple) succeeds via Google, and password login is refused.
	sc, state, nonce = startGoogle("/")
	nextEmail, nextVerified, nextNonce = "both@example.com", true, nonce
	res = getCallback(sc, url.Values{"state": {state}, "code": {"ok-code"}})
	if sessionCookieFrom(res) == nil {
		t.Fatal("google,apple user failed google login")
	}
	pwReq := httptest.NewRequest("POST", "/auth/login", bytes.NewBufferString(`{"name":"both@example.com","password":"google"}`))
	pwRec := httptest.NewRecorder()
	handler.ServeHTTP(pwRec, pwReq)
	if pwRec.Code != http.StatusUnauthorized {
		t.Fatalf("password login for google user status %d, want 401", pwRec.Code)
	}

	// 5. Removing google from user's providers immediately invalidates existing google session.
	writeUsers(`
writer@example.com   apple   rw
`)
	srv.auth.users.mu.Lock()
	srv.auth.users.checked = time.Time{} // bypass 2s stat throttle in test
	srv.auth.users.mu.Unlock()
	checkReq := httptest.NewRequest("GET", "/api/me", nil)
	checkReq.AddCookie(rwSess)
	checkRec := httptest.NewRecorder()
	handler.ServeHTTP(checkRec, checkReq)
	json.NewDecoder(checkRec.Body).Decode(&me)
	if me["user"] != nil {
		t.Fatalf("session survived provider removal: %+v", me)
	}
}
