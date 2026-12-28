package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	sessionCookie         = "hl_session"
	oauthCookie           = "hl_oauth"
	appleOAuthCookie      = "hl_oauth_apple"
	defaultGoogleTokenURL = "https://oauth2.googleapis.com/token"
	defaultAppleTokenURL  = "https://appleid.apple.com/auth/token"
	sessionTTL            = 180 * 24 * time.Hour
)

// Principal is who is making a request.
type Principal struct {
	Name      string `json:"name"`
	Role      string `json:"role"` // admin | writer | reader
	Via       string `json:"via"`  // password | google | apple | anonymous
	Anonymous bool   `json:"anonymous"`
}

func (p *Principal) CanWrite() bool {
	return p != nil && !p.Anonymous && (p.Role == roleAdmin || p.Role == roleWriter)
}

func (p *Principal) IsAdmin() bool {
	return p != nil && !p.Anonymous && p.Role == roleAdmin
}

type ctxKey int

const principalKey ctxKey = 0

func principalFrom(r *http.Request) *Principal {
	p, _ := r.Context().Value(principalKey).(*Principal)
	return p
}

type sessionClaims struct {
	User   string `json:"u"`
	Via    string `json:"v"`
	Secret string `json:"s"` // fingerprint of the password, so changing it ends sessions
	Issued int64  `json:"i"`
	Exp    int64  `json:"e"`
}

type authService struct {
	cfg            *config
	users          *Users
	audit          *auditLogger
	limits         *loginLimiter
	googleTokenURL string // overridable in tests; defaults to defaultGoogleTokenURL
	appleTokenURL  string // overridable in tests; defaults to defaultAppleTokenURL
}

func (a *authService) sign(payload []byte) string {
	m := hmac.New(sha256.New, a.cfg.SessionKey)
	m.Write(payload)
	return base64.RawURLEncoding.EncodeToString(payload) + "." + base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

func (a *authService) verify(token string) ([]byte, bool) {
	p, s, ok := strings.Cut(token, ".")
	if !ok {
		return nil, false
	}
	payload, err1 := base64.RawURLEncoding.DecodeString(p)
	sig, err2 := base64.RawURLEncoding.DecodeString(s)
	if err1 != nil || err2 != nil {
		return nil, false
	}
	m := hmac.New(sha256.New, a.cfg.SessionKey)
	m.Write(payload)
	return payload, hmac.Equal(sig, m.Sum(nil))
}

func (a *authService) fingerprint(u *userEntry) string {
	m := hmac.New(sha256.New, a.cfg.SessionKey)
	m.Write([]byte("pw:" + u.Secret))
	return hex.EncodeToString(m.Sum(nil))[:12]
}

func (a *authService) setSession(w http.ResponseWriter, u *userEntry, via string) {
	now := time.Now()
	c := sessionClaims{User: u.Name, Via: via, Secret: a.fingerprint(u), Issued: now.Unix(), Exp: now.Add(sessionTTL).Unix()}
	b, _ := json.Marshal(c)
	http.SetCookie(w, &http.Cookie{
		Name: sessionCookie, Value: a.sign(b), Path: "/", Expires: now.Add(sessionTTL),
		HttpOnly: true, Secure: a.cfg.SecureCookies, SameSite: http.SameSiteLaxMode,
	})
}

func (a *authService) clearCookie(w http.ResponseWriter, name string) {
	a.clearCookieAt(w, name, "/", http.SameSiteLaxMode)
}

func (a *authService) clearCookieAt(w http.ResponseWriter, name, path string, sameSite http.SameSite) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: "", Path: path, MaxAge: -1,
		HttpOnly: true, Secure: a.cfg.SecureCookies, SameSite: sameSite})
}

// middleware resolves the request's principal from the session cookie (or
// anonymous access) and slides the session forward once a day.
func (a *authService) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		set := a.users.current()
		var p *Principal
		if c, err := r.Cookie(sessionCookie); err == nil {
			if payload, ok := a.verify(c.Value); ok {
				var sc sessionClaims
				if json.Unmarshal(payload, &sc) == nil && time.Now().Unix() < sc.Exp {
					if u := set.lookup(sc.User); u != nil && u.allowsVia(sc.Via) && (sc.Via != "password" || sc.Secret == a.fingerprint(u)) {
						p = &Principal{Name: u.Name, Role: u.Role, Via: sc.Via}
						if time.Since(time.Unix(sc.Issued, 0)) > 24*time.Hour {
							a.setSession(w, u, sc.Via)
						}
					}
				}
			}
			if p == nil {
				a.clearCookie(w, sessionCookie)
			}
		}
		if p == nil && set.anonymous {
			p = &Principal{Name: "Guest", Role: roleReader, Via: "anonymous", Anonymous: true}
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), principalKey, p)))
	})
}

// loginLimiter counts failed logins per key over 15 minutes. Two keys are
// checked: the client address (10 failures) and the account name (20, so a
// person mistyping hits the address limit first; it also stops guessing one
// account from many addresses).
const (
	failsPerAddress = 10
	failsPerAccount = 20
)

type loginLimiter struct {
	mu   sync.Mutex
	hits map[string][]time.Time
}

func (l *loginLimiter) blocked(key string, limit int) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	cut := time.Now().Add(-15 * time.Minute)
	kept := l.hits[key][:0]
	for _, t := range l.hits[key] {
		if t.After(cut) {
			kept = append(kept, t)
		}
	}
	l.hits[key] = kept
	return len(kept) >= limit
}

func (l *loginLimiter) fail(keys ...string) {
	l.mu.Lock()
	for _, k := range keys {
		l.hits[k] = append(l.hits[k], time.Now())
	}
	l.mu.Unlock()
}

// trustedProxies may set X-Real-IP. Caddy reaches the app through Docker's
// port mapping, so its requests arrive from a Docker network gateway
// (172.16.0.0/12); anyone else, e.g. on the LAN at port 90, is a direct peer
// whose X-Real-IP is ignored, so it can't dodge the login limits.
var trustedProxies = parseCIDRs(env("TRUSTED_PROXIES", "172.16.0.0/12,127.0.0.0/8,::1/128"))

func parseCIDRs(list string) []*net.IPNet {
	var out []*net.IPNet
	for _, c := range strings.Split(list, ",") {
		if _, n, err := net.ParseCIDR(strings.TrimSpace(c)); err == nil {
			out = append(out, n)
		} else if c = strings.TrimSpace(c); c != "" {
			log.Printf("auth: ignoring bad TRUSTED_PROXIES entry %q", c)
		}
	}
	return out
}

// clientIP is the peer address, or X-Real-IP when the peer is a trusted proxy.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if ip := strings.TrimSpace(r.Header.Get("X-Real-IP")); ip != "" && net.ParseIP(ip) != nil {
		if peer := net.ParseIP(host); peer != nil {
			for _, n := range trustedProxies {
				if n.Contains(peer) {
					return ip
				}
			}
		}
	}
	return host
}

func (a *authService) handleLogin(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	var in struct{ Name, Password string }
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&in); err != nil {
		writeErr(w, http.StatusBadRequest, "bad request")
		return
	}
	trimmedName := strings.TrimSpace(in.Name)
	acct := "account:" + strings.ToLower(trimmedName)
	if a.limits.blocked("ip:"+ip, failsPerAddress) || a.limits.blocked(acct, failsPerAccount) {
		a.audit.LogRequest(r, AuditEvent{
			Category: "auth",
			Action:   "auth.login_blocked",
			Outcome:  "denied",
			Actor:    AuditActor{Name: trimmedName, Via: "password"},
			Target:   &AuditTarget{Type: "user", ID: trimmedName, Label: trimmedName},
			Summary:  fmt.Sprintf("Rate-limited login attempt for %q from %s", trimmedName, ip),
		})
		writeErr(w, http.StatusTooManyRequests, "Too many failed logins. Try again in 15 minutes.")
		return
	}
	u := a.users.current().lookup(trimmedName)
	if u == nil || u.oauthOnly() || subtle.ConstantTimeCompare([]byte(u.Secret), []byte(in.Password)) != 1 {
		a.limits.fail("ip:"+ip, acct)
		log.Printf("auth: failed login for %q from %s", in.Name, ip)
		a.audit.LogRequest(r, AuditEvent{
			Category: "auth",
			Action:   "auth.login_failed",
			Outcome:  "failure",
			Actor:    AuditActor{Name: trimmedName, Via: "password"},
			Target:   &AuditTarget{Type: "user", ID: trimmedName, Label: trimmedName},
			Summary:  fmt.Sprintf("Failed password login for %q from %s", trimmedName, ip),
		})
		writeErr(w, http.StatusUnauthorized, "Wrong name or password.")
		return
	}
	a.setSession(w, u, "password")
	log.Printf("auth: %s logged in from %s", u.Name, ip)
	a.audit.LogRequest(r, AuditEvent{
		Category: "auth",
		Action:   "auth.login",
		Outcome:  "success",
		Actor:    AuditActor{Name: u.Name, Role: u.Role, Via: "password"},
		Target:   &AuditTarget{Type: "user", ID: u.Name, Label: u.Name},
		Summary:  fmt.Sprintf("%s logged in with password", u.Name),
	})
	writeJSON(w, map[string]string{"name": u.Name, "role": u.Role})
}

func (a *authService) handleLogout(w http.ResponseWriter, r *http.Request) {
	if p := principalFrom(r); p != nil && !p.Anonymous {
		a.audit.LogRequest(r, AuditEvent{
			Category: "auth",
			Action:   "auth.logout",
			Outcome:  "success",
			Actor:    auditActorFrom(p),
			Target:   &AuditTarget{Type: "user", ID: p.Name, Label: p.Name},
			Summary:  fmt.Sprintf("%s logged out", p.Name),
		})
	}
	a.clearCookie(w, sessionCookie)
	w.WriteHeader(http.StatusNoContent)
}

// --- Google login (OpenID Connect, authorization code + PKCE) ---------

func (a *authService) googleEnabled() bool { return a.cfg.GoogleID != "" && a.cfg.GoogleSecret != "" }

func (a *authService) redirectURI() string { return a.cfg.BaseURL + "/auth/google/callback" }

type oauthState struct {
	State, Nonce, Verifier, Next string
	Exp                          int64
}

func randToken(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func (a *authService) handleGoogleStart(w http.ResponseWriter, r *http.Request) {
	if !a.googleEnabled() {
		http.NotFound(w, r)
		return
	}
	st := oauthState{State: randToken(18), Nonce: randToken(18), Verifier: randToken(48),
		Next: safeNext(r.URL.Query().Get("next")), Exp: time.Now().Add(10 * time.Minute).Unix()}
	b, _ := json.Marshal(st)
	http.SetCookie(w, &http.Cookie{Name: oauthCookie, Value: a.sign(b), Path: "/auth/google",
		MaxAge: 600, HttpOnly: true, Secure: a.cfg.SecureCookies, SameSite: http.SameSiteLaxMode})
	sum := sha256.Sum256([]byte(st.Verifier))
	q := url.Values{
		"client_id":             {a.cfg.GoogleID},
		"redirect_uri":          {a.redirectURI()},
		"response_type":         {"code"},
		"scope":                 {"openid email profile"},
		"state":                 {st.State},
		"nonce":                 {st.Nonce},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(sum[:])},
		"code_challenge_method": {"S256"},
		"prompt":                {"select_account"},
	}
	http.Redirect(w, r, "https://accounts.google.com/o/oauth2/v2/auth?"+q.Encode(), http.StatusFound)
}

func (a *authService) handleGoogleCallback(w http.ResponseWriter, r *http.Request) {
	fail := func(code string, err error) {
		log.Printf("auth: google login failed (%s): %v", code, err)
		a.audit.LogRequest(r, AuditEvent{
			Category: "auth",
			Action:   "auth.oauth_failed",
			Outcome:  "failure",
			Actor:    AuditActor{Name: "unauthenticated", Via: "google"},
			Summary:  fmt.Sprintf("Google login failed (%s): %v", code, err),
			Details:  map[string]any{"provider": "google", "code": code, "reason": err.Error()},
		})
		a.clearCookie(w, oauthCookie)
		http.Redirect(w, r, "/login?error="+code, http.StatusFound)
	}
	if !a.googleEnabled() {
		http.NotFound(w, r)
		return
	}
	c, err := r.Cookie(oauthCookie)
	if err != nil {
		fail("expired", err)
		return
	}
	payload, ok := a.verify(c.Value)
	var st oauthState
	if !ok || json.Unmarshal(payload, &st) != nil || time.Now().Unix() > st.Exp {
		fail("expired", errors.New("bad or expired state cookie"))
		return
	}
	q := r.URL.Query()
	if q.Get("error") != "" {
		fail("cancelled", errors.New(q.Get("error")))
		return
	}
	if subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(st.State)) != 1 {
		fail("expired", errors.New("state mismatch"))
		return
	}
	claims, err := a.exchangeCode(r.Context(), q.Get("code"), st.Verifier)
	if err != nil {
		fail("google", err)
		return
	}
	if claims.Nonce != st.Nonce {
		fail("google", errors.New("nonce mismatch"))
		return
	}
	if !claims.EmailVerified || claims.Email == "" {
		fail("notallowed", fmt.Errorf("email %q not verified", claims.Email))
		return
	}
	u := a.users.current().lookup(claims.Email)
	if u == nil || !u.Google {
		fail("notallowed", fmt.Errorf("%s is not listed as a google user", claims.Email))
		return
	}
	a.clearCookie(w, oauthCookie)
	a.setSession(w, u, "google")
	log.Printf("auth: %s logged in with Google from %s", u.Name, clientIP(r))
	a.audit.LogRequest(r, AuditEvent{
		Category: "auth",
		Action:   "auth.login",
		Outcome:  "success",
		Actor:    AuditActor{Name: u.Name, Role: u.Role, Via: "google"},
		Target:   &AuditTarget{Type: "user", ID: u.Name, Label: u.Name},
		Summary:  fmt.Sprintf("%s logged in with Google", u.Name),
	})
	// loggedin tells the app to drop the phone's cached copies (taken while
	// logged out) before it shows anything.
	sep := "?"
	if strings.Contains(st.Next, "?") {
		sep = "&"
	}
	http.Redirect(w, r, st.Next+sep+"loggedin=1", http.StatusFound)
}

type idClaims struct {
	Iss           string `json:"iss"`
	Aud           string `json:"aud"`
	Exp           int64  `json:"exp"`
	Nonce         string `json:"nonce"`
	Email         string `json:"email"`
	EmailVerified bool   `json:"email_verified"`
}

// exchangeCode redeems the code at Google's token endpoint. The ID token
// comes straight from Google over TLS, so (per OpenID Connect Core 3.1.3.7)
// its signature need not be re-verified; the claims are still checked.
func (a *authService) exchangeCode(ctx context.Context, code, verifier string) (*idClaims, error) {
	form := url.Values{
		"code":          {code},
		"client_id":     {a.cfg.GoogleID},
		"client_secret": {a.cfg.GoogleSecret},
		"redirect_uri":  {a.redirectURI()},
		"grant_type":    {"authorization_code"},
		"code_verifier": {verifier},
	}
	tokenURL := a.googleTokenURL
	if tokenURL == "" {
		tokenURL = defaultGoogleTokenURL
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "POST", tokenURL, strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var tok struct {
		IDToken string `json:"id_token"`
		Error   string `json:"error"`
		Desc    string `json:"error_description"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&tok); err != nil {
		return nil, err
	}
	if resp.StatusCode != 200 || tok.IDToken == "" {
		return nil, fmt.Errorf("token endpoint %d: %s %s", resp.StatusCode, tok.Error, tok.Desc)
	}
	parts := strings.Split(tok.IDToken, ".")
	if len(parts) != 3 {
		return nil, errors.New("malformed id_token")
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, err
	}
	var cl idClaims
	if err := json.Unmarshal(raw, &cl); err != nil {
		return nil, err
	}
	if cl.Iss != "https://accounts.google.com" && cl.Iss != "accounts.google.com" {
		return nil, fmt.Errorf("issuer %q", cl.Iss)
	}
	if cl.Aud != a.cfg.GoogleID {
		return nil, errors.New("audience mismatch")
	}
	if time.Now().Unix() > cl.Exp {
		return nil, errors.New("id_token expired")
	}
	return &cl, nil
}

// --- Apple login (OpenID Connect, authorization code + form_post) ----------

func (a *authService) appleEnabled() bool {
	return a.cfg.AppleID != "" && a.cfg.AppleTeamID != "" && a.cfg.AppleKeyID != "" && a.cfg.ApplePrivateKey != nil
}

func (a *authService) appleRedirectURI() string { return a.cfg.BaseURL + "/auth/apple/callback" }

func (a *authService) appleCookieSameSite() http.SameSite {
	// Apple's form_post callback is a cross-site POST from appleid.apple.com,
	// so HTTPS needs SameSite=None for the state cookie to accompany it.
	if a.cfg.SecureCookies {
		return http.SameSiteNoneMode
	}
	return http.SameSiteLaxMode
}

// appleClientSecret mints a short-lived ES256 client-secret JWT signed with
// the Apple .p8 private key (IEEE P1363 64-byte r||s signature).
func (a *authService) appleClientSecret(now time.Time) (string, error) {
	hdr, _ := json.Marshal(struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}{"ES256", a.cfg.AppleKeyID})
	pld, _ := json.Marshal(struct {
		Iss string `json:"iss"`
		Iat int64  `json:"iat"`
		Exp int64  `json:"exp"`
		Aud string `json:"aud"`
		Sub string `json:"sub"`
	}{a.cfg.AppleTeamID, now.Unix(), now.Add(5 * time.Minute).Unix(), "https://appleid.apple.com", a.cfg.AppleID})
	signingInput := base64.RawURLEncoding.EncodeToString(hdr) + "." + base64.RawURLEncoding.EncodeToString(pld)
	sum := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, a.cfg.ApplePrivateKey, sum[:])
	if err != nil {
		return "", err
	}
	var sig [64]byte
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig[:]), nil
}

func (a *authService) handleAppleStart(w http.ResponseWriter, r *http.Request) {
	if !a.appleEnabled() {
		http.NotFound(w, r)
		return
	}
	st := oauthState{State: randToken(18), Nonce: randToken(18),
		Next: safeNext(r.URL.Query().Get("next")), Exp: time.Now().Add(10 * time.Minute).Unix()}
	b, _ := json.Marshal(st)
	http.SetCookie(w, &http.Cookie{
		Name: appleOAuthCookie, Value: a.sign(b), Path: "/auth/apple",
		MaxAge: 600, HttpOnly: true, Secure: a.cfg.SecureCookies, SameSite: a.appleCookieSameSite(),
	})
	q := url.Values{
		"client_id":     {a.cfg.AppleID},
		"redirect_uri":  {a.appleRedirectURI()},
		"response_type": {"code"},
		"response_mode": {"form_post"},
		"scope":         {"name email"},
		"state":         {st.State},
		"nonce":         {st.Nonce},
	}
	http.Redirect(w, r, "https://appleid.apple.com/auth/authorize?"+q.Encode(), http.StatusFound)
}

func (a *authService) handleAppleCallback(w http.ResponseWriter, r *http.Request) {
	fail := func(code string, err error) {
		log.Printf("auth: apple login failed (%s): %v", code, err)
		a.audit.LogRequest(r, AuditEvent{
			Category: "auth",
			Action:   "auth.oauth_failed",
			Outcome:  "failure",
			Actor:    AuditActor{Name: "unauthenticated", Via: "apple"},
			Summary:  fmt.Sprintf("Apple login failed (%s): %v", code, err),
			Details:  map[string]any{"provider": "apple", "code": code, "reason": err.Error()},
		})
		a.clearCookieAt(w, appleOAuthCookie, "/auth/apple", a.appleCookieSameSite())
		http.Redirect(w, r, "/login?error="+code, http.StatusSeeOther)
	}
	if !a.appleEnabled() {
		http.NotFound(w, r)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	if err := r.ParseForm(); err != nil {
		fail("apple", err)
		return
	}
	c, err := r.Cookie(appleOAuthCookie)
	if err != nil {
		fail("expired", err)
		return
	}
	payload, ok := a.verify(c.Value)
	var st oauthState
	if !ok || json.Unmarshal(payload, &st) != nil || time.Now().Unix() > st.Exp {
		fail("expired", errors.New("bad or expired state cookie"))
		return
	}
	if e := r.FormValue("error"); e != "" {
		fail("apple_cancelled", errors.New(e))
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.FormValue("state")), []byte(st.State)) != 1 {
		fail("expired", errors.New("state mismatch"))
		return
	}
	claims, err := a.exchangeAppleCode(r.Context(), r.FormValue("code"))
	if err != nil {
		fail("apple", err)
		return
	}
	if claims.Nonce != st.Nonce {
		fail("apple", errors.New("nonce mismatch"))
		return
	}
	if !bool(claims.EmailVerified) || claims.Email == "" {
		fail("apple_notallowed", fmt.Errorf("email %q not verified", claims.Email))
		return
	}
	u := a.users.current().lookup(claims.Email)
	if u == nil || !u.Apple {
		fail("apple_notallowed", fmt.Errorf("%s (sub=%s) is not listed as an apple user", claims.Email, claims.Sub))
		return
	}
	a.clearCookieAt(w, appleOAuthCookie, "/auth/apple", a.appleCookieSameSite())
	a.setSession(w, u, "apple")
	log.Printf("auth: %s logged in with Apple from %s", u.Name, clientIP(r))
	a.audit.LogRequest(r, AuditEvent{
		Category: "auth",
		Action:   "auth.login",
		Outcome:  "success",
		Actor:    AuditActor{Name: u.Name, Role: u.Role, Via: "apple"},
		Target:   &AuditTarget{Type: "user", ID: u.Name, Label: u.Name},
		Summary:  fmt.Sprintf("%s logged in with Apple", u.Name),
	})
	sep := "?"
	if strings.Contains(st.Next, "?") {
		sep = "&"
	}
	http.Redirect(w, r, st.Next+sep+"loggedin=1", http.StatusSeeOther)
}

// flexBool decodes JSON booleans and Apple's stringified "true"/"false".
type flexBool bool

func (b *flexBool) UnmarshalJSON(data []byte) error {
	s := strings.TrimSpace(string(data))
	if s == "true" || s == `"true"` {
		*b = true
		return nil
	}
	if s == "false" || s == `"false"` {
		*b = false
		return nil
	}
	v, err := strconv.ParseBool(strings.Trim(s, `"`))
	if err != nil {
		return err
	}
	*b = flexBool(v)
	return nil
}

type appleClaims struct {
	Iss           string   `json:"iss"`
	Aud           string   `json:"aud"`
	Sub           string   `json:"sub"`
	Exp           int64    `json:"exp"`
	Nonce         string   `json:"nonce"`
	Email         string   `json:"email"`
	EmailVerified flexBool `json:"email_verified"`
}

func (a *authService) exchangeAppleCode(ctx context.Context, code string) (*appleClaims, error) {
	if code == "" {
		return nil, errors.New("missing authorization code")
	}
	secret, err := a.appleClientSecret(time.Now())
	if err != nil {
		return nil, err
	}
	form := url.Values{
		"client_id":     {a.cfg.AppleID},
		"client_secret": {secret},
		"code":          {code},
		"grant_type":    {"authorization_code"},
		"redirect_uri":  {a.appleRedirectURI()},
	}
	tokenURL := a.appleTokenURL
	if tokenURL == "" {
		tokenURL = defaultAppleTokenURL
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "POST", tokenURL, strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var tok struct {
		IDToken string `json:"id_token"`
		Error   string `json:"error"`
		Desc    string `json:"error_description"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&tok); err != nil {
		return nil, err
	}
	if resp.StatusCode != 200 || tok.IDToken == "" {
		return nil, fmt.Errorf("token endpoint %d: %s %s", resp.StatusCode, tok.Error, tok.Desc)
	}
	parts := strings.Split(tok.IDToken, ".")
	if len(parts) != 3 {
		return nil, errors.New("malformed id_token")
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, err
	}
	var cl appleClaims
	if err := json.Unmarshal(raw, &cl); err != nil {
		return nil, err
	}
	if cl.Iss != "https://appleid.apple.com" {
		return nil, fmt.Errorf("issuer %q", cl.Iss)
	}
	if cl.Aud != a.cfg.AppleID {
		return nil, errors.New("audience mismatch")
	}
	if time.Now().Unix() > cl.Exp {
		return nil, errors.New("id_token expired")
	}
	return &cl, nil
}

// safeNext keeps post-login redirects on this site.
func safeNext(next string) string {
	if !strings.HasPrefix(next, "/") || strings.HasPrefix(next, "//") || strings.HasPrefix(next, "/\\") {
		return "/"
	}
	return next
}
