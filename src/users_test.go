package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestUsersFileDisabling(t *testing.T) {
	p := filepath.Join(t.TempDir(), "users.txt")
	os.WriteFile(p, []byte(`# comment
alice       pa#ss          rw
bob         another-pass   ro   disabled
#sam        old-pass       rw
amy         pw             ro   # trailing comment
kim         pw             rw   OFF
anonymous   -              ro   disabled
`), 0o600)
	set, err := parseUsersFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if u := set.lookup("alice"); u == nil || u.Secret != "pa#ss" {
		t.Fatalf("alice (a # inside a password is not a comment): %+v", u)
	}
	if set.lookup("amy") == nil {
		t.Fatal("amy: a trailing comment must not disable the line")
	}
	for _, n := range []string{"bob", "sam", "kim"} {
		if set.lookup(n) != nil {
			t.Errorf("%s should be disabled", n)
		}
	}
	if set.anonymous {
		t.Error("anonymous access should be disabled")
	}
}

func TestUsersFileProviders(t *testing.T) {
	p := filepath.Join(t.TempDir(), "users.txt")
	os.WriteFile(p, []byte(`
alice                    a,b             rw
guser@example.com        google          ro
auser@example.com        apple           rw
relay@privaterelay.appleid.com  apple    ro
both@example.com         google,apple    rw
flip@example.com         APPLE,GOOGLE    ro
off@example.com          apple           rw  disabled
`), 0o600)
	set, err := parseUsersFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if set.lookup("off@example.com") != nil {
		t.Fatal("disabled apple user should not load")
	}
	alice := set.lookup("alice")
	if alice == nil || alice.oauthOnly() || !alice.allowsVia("password") || alice.allowsVia("apple") || alice.allowsVia("google") {
		t.Fatalf("password with comma parsed as OAuth: %+v", alice)
	}
	g := set.lookup("guser@example.com")
	if g == nil || !g.allowsVia("google") || g.allowsVia("apple") || g.allowsVia("password") || g.Role != "ro" {
		t.Fatalf("google user mismatch: %+v", g)
	}
	a := set.lookup("auser@example.com")
	if a == nil || !a.allowsVia("apple") || a.allowsVia("google") || a.allowsVia("password") || a.Role != "rw" {
		t.Fatalf("apple user mismatch: %+v", a)
	}
	relay := set.lookup("relay@privaterelay.appleid.com")
	if relay == nil || !relay.allowsVia("apple") || relay.Role != "ro" {
		t.Fatalf("relay user mismatch: %+v", relay)
	}
	for _, addr := range []string{"both@example.com", "flip@example.com"} {
		u := set.lookup(addr)
		if u == nil || !u.allowsVia("google") || !u.allowsVia("apple") || u.allowsVia("password") {
			t.Fatalf("dual-provider user %s mismatch: %+v", addr, u)
		}
	}
}
