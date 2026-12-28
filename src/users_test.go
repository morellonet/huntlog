package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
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
	if u := set.lookup("alice"); u == nil || u.Secret != "pa#ss" || u.Role != roleWriter {
		t.Fatalf("alice (a # inside a password is not a comment): %+v", u)
	}
	if u := set.lookup("amy"); u == nil || u.Role != roleReader || u.Comment != "# trailing comment" {
		t.Fatalf("amy: a trailing comment must not disable the line: %+v", u)
	}
	for _, n := range []string{"bob", "sam", "kim"} {
		if set.lookup(n) != nil {
			t.Errorf("%s should be disabled in active lookup", n)
		}
	}
	// Disabled lines (not commented out) remain visible in all-user listings for UI management.
	if bob := set.lookupAll("bob"); bob == nil || !bob.Disabled || bob.Role != roleReader {
		t.Fatalf("bob should be retained as disabled in lookupAll: %+v", bob)
	}
	if kim := set.lookupAll("kim"); kim == nil || !kim.Disabled || kim.Role != roleWriter {
		t.Fatalf("kim should be retained as disabled in lookupAll: %+v", kim)
	}
	if set.anonymous || !set.anonymousPresent || !set.anonymousDisabled {
		t.Errorf("anonymous should be present & disabled: anon=%v present=%v disabled=%v", set.anonymous, set.anonymousPresent, set.anonymousDisabled)
	}
}

func TestUsersFileProvidersAndRoles(t *testing.T) {
	p := filepath.Join(t.TempDir(), "users.txt")
	os.WriteFile(p, []byte(`
boss                     boss-pass       admin
alice                    a,b             writer
legacyw                  w-pass          rw
legacyr                  r-pass          ro
weird                    x-pass          superuser
guser@example.com        google          reader
auser@example.com        apple           writer
relay@privaterelay.appleid.com  apple    ro
both@example.com         google,apple    admin
flip@example.com         APPLE,GOOGLE    ro
off@example.com          apple           writer  disabled
anonymous                -               admin
`), 0o600)
	set, err := parseUsersFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if set.lookup("off@example.com") != nil {
		t.Fatal("disabled apple user should not load in active lookup")
	}
	if off := set.lookupAll("off@example.com"); off == nil || !off.Disabled || !off.Apple {
		t.Fatalf("disabled apple user missing in lookupAll: %+v", off)
	}
	if u := set.lookup("boss"); u == nil || u.Role != roleAdmin {
		t.Fatalf("boss role mismatch: %+v", u)
	}
	if u := set.lookup("legacyw"); u == nil || u.Role != roleWriter {
		t.Fatalf("legacy rw alias mismatch: %+v", u)
	}
	if u := set.lookup("legacyr"); u == nil || u.Role != roleReader {
		t.Fatalf("legacy ro alias mismatch: %+v", u)
	}
	if u := set.lookup("weird"); u == nil || u.Role != roleReader {
		t.Fatalf("unknown role should fall back to reader: %+v", u)
	}
	if !set.anonymous {
		t.Fatal("anonymous should be enabled")
	}
	alice := set.lookup("alice")
	if alice == nil || alice.oauthOnly() || !alice.allowsVia("password") || alice.allowsVia("apple") || alice.allowsVia("google") || alice.Role != roleWriter {
		t.Fatalf("password with comma parsed as OAuth: %+v", alice)
	}
	g := set.lookup("guser@example.com")
	if g == nil || !g.allowsVia("google") || g.allowsVia("apple") || g.allowsVia("password") || g.Role != roleReader {
		t.Fatalf("google user mismatch: %+v", g)
	}
	a := set.lookup("auser@example.com")
	if a == nil || !a.allowsVia("apple") || a.allowsVia("google") || a.allowsVia("password") || a.Role != roleWriter {
		t.Fatalf("apple user mismatch: %+v", a)
	}
	relay := set.lookup("relay@privaterelay.appleid.com")
	if relay == nil || !relay.allowsVia("apple") || relay.Role != roleReader {
		t.Fatalf("relay user mismatch: %+v", relay)
	}
	for _, addr := range []string{"both@example.com", "flip@example.com"} {
		u := set.lookup(addr)
		if u == nil || !u.allowsVia("google") || !u.allowsVia("apple") || u.allowsVia("password") {
			t.Fatalf("dual-provider user %s mismatch: %+v", addr, u)
		}
	}
}

func TestUsersFileMutationsAndPreservation(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "users.txt")
	initial := `# Header comment
# Keep blank lines and inline notes

root        root-pass    admin   # primary admin
bob         bob-pass     ro      disabled
anonymous   -            ro
`
	if err := os.WriteFile(p, []byte(initial), 0o600); err != nil {
		t.Fatal(err)
	}
	users := newUsers(p)

	// Cannot delete, disable, or demote the last active admin.
	if _, err := users.DeleteUser("root"); !errors.Is(err, errLastAdmin) {
		t.Fatalf("delete last admin err = %v, want errLastAdmin", err)
	}
	if _, _, _, err := users.UpdateUser("root", userMutation{Role: roleWriter, AuthType: "local"}); !errors.Is(err, errLastAdmin) {
		t.Fatalf("demote last admin err = %v, want errLastAdmin", err)
	}
	if _, _, _, err := users.UpdateUser("root", userMutation{Role: roleAdmin, AuthType: "local", Disabled: true}); !errors.Is(err, errLastAdmin) {
		t.Fatalf("disable last admin err = %v, want errLastAdmin", err)
	}

	// Create a second admin (OAuth) and a local writer.
	created, err := users.CreateUser(userMutation{
		Name: "admin2@example.com", Role: roleAdmin, AuthType: "oauth", Google: true, Apple: true,
	})
	if err != nil || created.Role != roleAdmin || !created.Google || !created.Apple {
		t.Fatalf("create admin2: %+v err=%v", created, err)
	}
	if _, err := users.CreateUser(userMutation{
		Name: "charlie", Role: roleWriter, AuthType: "local", Password: "c-pass",
	}); err != nil {
		t.Fatalf("create charlie: %v", err)
	}
	// Duplicate username (case-insensitive) fails.
	if _, err := users.CreateUser(userMutation{
		Name: "CHARLIE", Role: roleReader, AuthType: "local", Password: "x",
	}); !errors.Is(err, errUserExists) {
		t.Fatalf("duplicate create err = %v, want errUserExists", err)
	}
	// Invalid inputs fail cleanly.
	for _, bad := range []userMutation{
		{Name: "has space", Role: roleReader, AuthType: "local", Password: "pw"},
		{Name: "has/slash", Role: roleReader, AuthType: "local", Password: "pw"},
		{Name: "#hash", Role: roleReader, AuthType: "local", Password: "pw"},
		{Name: "anonymous", Role: roleReader, AuthType: "local", Password: "pw"},
		{Name: "okuser", Role: roleReader, AuthType: "local", Password: "#starts-hash"},
		{Name: "okuser", Role: roleReader, AuthType: "local", Password: "google"},
		{Name: "okuser", Role: roleReader, AuthType: "local", Password: "-"},
		{Name: "noemail", Role: roleReader, AuthType: "oauth", Google: true},
		{Name: "ok@example.com", Role: roleReader, AuthType: "oauth"},
	} {
		if _, err := users.CreateUser(bad); err == nil {
			t.Errorf("expected validation error for %+v", bad)
		}
	}

	// Re-enable bob and promote to writer, keeping password intact.
	before, after, pwChanged, err := users.UpdateUser("bob", userMutation{
		Role: roleWriter, AuthType: "local", Disabled: false,
	})
	if err != nil || !before.Disabled || after.Disabled || after.Role != roleWriter || after.Secret != "bob-pass" || pwChanged {
		t.Fatalf("re-enable bob: before=%+v after=%+v pwChanged=%v err=%v", before, after, pwChanged, err)
	}
	// Immediate effect in active lookup without waiting 2s.
	if u := users.current().lookup("bob"); u == nil || u.Role != roleWriter {
		t.Fatalf("bob not immediately active: %+v", u)
	}

	// Toggle anonymous off and back on.
	was, err := users.SetAnonymous(false)
	if err != nil || !was || users.current().anonymous {
		t.Fatalf("disable anonymous: was=%v anon=%v err=%v", was, users.current().anonymous, err)
	}
	was, err = users.SetAnonymous(true)
	if err != nil || was || !users.current().anonymous {
		t.Fatalf("enable anonymous: was=%v anon=%v err=%v", was, users.current().anonymous, err)
	}

	// Delete charlie.
	del, err := users.DeleteUser("charlie")
	if err != nil || del.Name != "charlie" || users.current().lookupAll("charlie") != nil {
		t.Fatalf("delete charlie: del=%+v err=%v", del, err)
	}

	// Verify file contents preserve header comments, inline comments, canonical roles, and mode 0600.
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("users.txt mode = %o, want 0600", fi.Mode().Perm())
	}
	rawBytes, _ := os.ReadFile(p)
	raw := string(rawBytes)
	for _, want := range []string{"# Header comment", "# primary admin", "admin2@example.com", "google,apple", "bob", "writer", "anonymous", "reader"} {
		if !strings.Contains(raw, want) {
			t.Errorf("users.txt missing %q:\n%s", want, raw)
		}
	}
	if strings.Contains(raw, "charlie") {
		t.Errorf("deleted user still in users.txt:\n%s", raw)
	}

	// Verify external edit triggers onExternalReload diff.
	var gotDiff userFileDiff
	users.onExternalReload = func(d userFileDiff) { gotDiff = d }
	if err := os.WriteFile(p, []byte(raw+"manual  mpass  reader\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(3 * time.Second)
	_ = os.Chtimes(p, future, future)
	users.forceReload()
	if len(gotDiff.Added) != 1 || gotDiff.Added[0] != "manual" {
		t.Fatalf("external reload diff = %+v, want added=[manual]", gotDiff)
	}
}
