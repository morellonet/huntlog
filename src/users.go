package main

import (
	"bufio"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
)

const (
	roleAdmin  = "admin"
	roleWriter = "writer"
	roleReader = "reader"
)

var (
	errUserExists   = errors.New("a user with that name already exists")
	errUserNotFound = errors.New("user not found")
	errLastAdmin    = errors.New("cannot remove, disable, or demote the last active admin account")
	errUsersReadOnly = errors.New("users.txt is read-only")
)

type userInputError string

func (e userInputError) Error() string { return string(e) }

// normalizeRole maps current and legacy role tokens to canonical roles:
// admin -> admin, writer|rw -> writer, reader|ro -> reader.
func normalizeRole(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case roleAdmin:
		return roleAdmin, true
	case roleWriter, "rw":
		return roleWriter, true
	case roleReader, "ro":
		return roleReader, true
	default:
		return roleReader, false
	}
}

func isCanonicalRole(r string) bool {
	return r == roleAdmin || r == roleWriter || r == roleReader
}

// userEntry is one line of the users file:
// "<name> <secret> <admin|writer|reader|rw|ro> [disabled]".
// A fourth word "disabled" (or "off") turns the account off without deleting
// the line; so does commenting the line out with "#". Either way the user
// can't log in, and their sessions end at the next request.
// secret is a plain-text password, "google", "apple", "google,apple" (login
// via that provider as that email), or "-" (only valid for the anonymous line).
type userEntry struct {
	Name     string
	Secret   string
	Role     string // admin | writer | reader
	Google   bool
	Apple    bool
	Disabled bool
	Comment  string
}

func (u *userEntry) oauthOnly() bool { return u.Google || u.Apple }

func (u *userEntry) allowsVia(via string) bool {
	switch via {
	case "google":
		return u.Google
	case "apple":
		return u.Apple
	case "password":
		return !u.oauthOnly()
	default:
		return false
	}
}

func (u *userEntry) providerLabel() string {
	switch {
	case u.Google && u.Apple:
		return "google,apple"
	case u.Google:
		return "google"
	case u.Apple:
		return "apple"
	default:
		return "local"
	}
}

func parseOAuthProviders(secret string) (google, apple bool) {
	parts := strings.Split(secret, ",")
	for _, p := range parts {
		switch strings.ToLower(strings.TrimSpace(p)) {
		case "google":
			google = true
		case "apple":
			apple = true
		default:
			return false, false
		}
	}
	return google, apple
}

type rawUserLine struct {
	raw       string
	kind      string // "other" | "user" | "anonymous"
	nameLower string
	entry     *userEntry
	comment   string
}

type userSet struct {
	byName            map[string]*userEntry // active (enabled) users, lower-cased name
	byNameAll         map[string]*userEntry // all users (including disabled), lower-cased name
	all               []*userEntry          // ordered list of all users (including disabled)
	anonymous         bool                  // true when anonymous line is present and enabled
	anonymousPresent  bool                  // true when an anonymous line exists in users.txt
	anonymousDisabled bool                  // true when anonymous line exists and is disabled
	lines             []rawUserLine
}

func newEmptyUserSet() *userSet {
	return &userSet{
		byName:    map[string]*userEntry{},
		byNameAll: map[string]*userEntry{},
	}
}

func (s *userSet) lookup(name string) *userEntry { return s.byName[strings.ToLower(name)] }

func (s *userSet) lookupAll(name string) *userEntry { return s.byNameAll[strings.ToLower(name)] }

func (s *userSet) activeAdminCount(excludeLower string) int {
	n := 0
	for k, u := range s.byName {
		if k != excludeLower && u.Role == roleAdmin {
			n++
		}
	}
	return n
}

// userFileDiff describes changes detected when users.txt is edited externally.
type userFileDiff struct {
	Added          []string `json:"added,omitempty"`
	Removed        []string `json:"removed,omitempty"`
	Changed        []string `json:"changed,omitempty"`
	AnonymousOld   *bool    `json:"anonymousOld,omitempty"`
	AnonymousNew   *bool    `json:"anonymousNew,omitempty"`
}

func (d userFileDiff) empty() bool {
	return len(d.Added) == 0 && len(d.Removed) == 0 && len(d.Changed) == 0 && d.AnonymousOld == nil
}

func diffUserSets(oldSet, newSet *userSet) userFileDiff {
	var d userFileDiff
	if oldSet == nil || newSet == nil {
		return d
	}
	for k, nu := range newSet.byNameAll {
		ou, ok := oldSet.byNameAll[k]
		if !ok {
			d.Added = append(d.Added, nu.Name)
			continue
		}
		if ou.Role != nu.Role || ou.Disabled != nu.Disabled || ou.Google != nu.Google || ou.Apple != nu.Apple || ou.Secret != nu.Secret {
			d.Changed = append(d.Changed, nu.Name)
		}
	}
	for k, ou := range oldSet.byNameAll {
		if _, ok := newSet.byNameAll[k]; !ok {
			d.Removed = append(d.Removed, ou.Name)
		}
	}
	sort.Strings(d.Added)
	sort.Strings(d.Removed)
	sort.Strings(d.Changed)
	if oldSet.anonymous != newSet.anonymous {
		oldVal, newVal := oldSet.anonymous, newSet.anonymous
		d.AnonymousOld, d.AnonymousNew = &oldVal, &newVal
	}
	return d
}

// Users re-reads the users file when it changes (checked at most every
// couple of seconds), so manual edits need no restart. Mutations through
// the API write back to users.txt and refresh in-memory state immediately.
type Users struct {
	path string

	mu               sync.Mutex
	set              *userSet
	modTime          time.Time
	size             int64
	checked          time.Time
	initialized      bool
	onExternalReload func(diff userFileDiff)
}

func newUsers(path string) *Users {
	u := &Users{path: path, set: newEmptyUserSet()}
	u.current()
	return u
}

func (u *Users) current() *userSet {
	return u.load(false)
}

// forceReload bypasses the 2-second stat throttle so admin reads always
// reflect manual edits to users.txt immediately.
func (u *Users) forceReload() *userSet {
	return u.load(true)
}

func (u *Users) load(force bool) *userSet {
	u.mu.Lock()
	if !force && u.initialized && time.Since(u.checked) < 2*time.Second {
		set := u.set
		u.mu.Unlock()
		return set
	}
	u.checked = time.Now()
	fi, err := os.Stat(u.path)
	if err != nil {
		if u.size != -1 {
			log.Printf("users: %v (nobody can log in)", err)
		}
		u.set, u.size, u.modTime, u.initialized = newEmptyUserSet(), -1, time.Time{}, true
		set := u.set
		u.mu.Unlock()
		return set
	}
	if !force && u.initialized && fi.ModTime().Equal(u.modTime) && fi.Size() == u.size {
		set := u.set
		u.mu.Unlock()
		return set
	}
	set, err := parseUsersFile(u.path)
	if err != nil {
		log.Printf("users: %v (keeping the previous list)", err)
		cur := u.set
		u.mu.Unlock()
		return cur
	}
	prev := u.set
	wasInit := u.initialized
	cb := u.onExternalReload
	u.set, u.modTime, u.size, u.initialized = set, fi.ModTime(), fi.Size(), true
	u.mu.Unlock()

	if !wasInit || !diffUserSets(prev, set).empty() {
		log.Printf("users: loaded %d active user(s) (%d total), anonymous read-only %v", len(set.byName), len(set.all), set.anonymous)
	}
	if wasInit && cb != nil {
		if diff := diffUserSets(prev, set); !diff.empty() {
			cb(diff)
		}
	}
	return set
}

// Writable reports whether users.txt can be modified by this process.
func (u *Users) Writable() (bool, string) {
	f, err := os.OpenFile(u.path, os.O_WRONLY|os.O_APPEND, 0o600)
	if err == nil {
		f.Close()
		return true, ""
	}
	if os.IsNotExist(err) {
		dir := filepath.Dir(u.path)
		tmp, terr := os.CreateTemp(dir, ".users-writecheck-*")
		if terr == nil {
			name := tmp.Name()
			tmp.Close()
			os.Remove(name)
			return true, ""
		}
		err = terr
	}
	if errors.Is(err, syscall.EROFS) || os.IsPermission(err) {
		return false, "users.txt is mounted read-only. Update docker-compose.yml to mount ./config:/config (without :ro) and recreate the container."
	}
	return false, fmt.Sprintf("users.txt is not writable: %v", err)
}

func splitComment(line string) (code, comment string) {
	for i := 0; i < len(line); i++ {
		if line[i] == '#' && (i == 0 || line[i-1] == ' ' || line[i-1] == '\t') {
			return line[:i], strings.TrimSpace(line[i:])
		}
	}
	return line, ""
}

func parseUsersFile(path string) (*userSet, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	set := newEmptyUserSet()
	sc := bufio.NewScanner(f)
	for n := 1; sc.Scan(); n++ {
		raw := sc.Text()
		code, comment := splitComment(raw)
		fields := strings.Fields(code)
		if len(fields) == 0 {
			set.lines = append(set.lines, rawUserLine{raw: raw, kind: "other", comment: comment})
			continue
		}
		disabled := false
		if len(fields) == 4 {
			if strings.EqualFold(fields[3], "disabled") || strings.EqualFold(fields[3], "off") {
				disabled = true
			} else {
				log.Printf("users: line %d: want \"<name> <password|google|apple|google,apple|-> <admin|writer|reader|rw|ro> [disabled]\", skipped", n)
				set.lines = append(set.lines, rawUserLine{raw: raw, kind: "other", comment: comment})
				continue
			}
		} else if len(fields) != 3 {
			log.Printf("users: line %d: want \"<name> <password|google|apple|google,apple|-> <admin|writer|reader|rw|ro> [disabled]\", skipped", n)
			set.lines = append(set.lines, rawUserLine{raw: raw, kind: "other", comment: comment})
			continue
		}

		name, secret := fields[0], fields[1]
		role, ok := normalizeRole(fields[2])
		if !ok {
			log.Printf("users: line %d: role %q is not admin, writer, reader, rw, or ro; treated as reader", n, fields[2])
		}

		if strings.EqualFold(name, "anonymous") {
			if role != roleReader {
				log.Printf("users: line %d: anonymous can only be reader", n)
			}
			set.anonymousPresent = true
			set.anonymousDisabled = disabled
			set.anonymous = !disabled
			set.lines = append(set.lines, rawUserLine{
				raw:       raw,
				kind:      "anonymous",
				nameLower: "anonymous",
				comment:   comment,
			})
			continue
		}

		if secret == "-" {
			log.Printf("users: line %d: %s has no password, skipped", n, name)
			set.lines = append(set.lines, rawUserLine{raw: raw, kind: "other", comment: comment})
			continue
		}

		google, apple := parseOAuthProviders(secret)
		e := &userEntry{
			Name:     name,
			Secret:   secret,
			Role:     role,
			Google:   google,
			Apple:    apple,
			Disabled: disabled,
			Comment:  comment,
		}
		key := strings.ToLower(name)
		if _, dup := set.byNameAll[key]; dup {
			for i, prev := range set.all {
				if strings.ToLower(prev.Name) == key {
					set.all[i] = e
					break
				}
			}
		} else {
			set.all = append(set.all, e)
		}
		set.byNameAll[key] = e
		if disabled {
			delete(set.byName, key)
			log.Printf("users: line %d: %s is disabled", n, name)
		} else {
			set.byName[key] = e
		}
		set.lines = append(set.lines, rawUserLine{
			raw:       raw,
			kind:      "user",
			nameLower: key,
			entry:     e,
			comment:   comment,
		})
	}
	return set, sc.Err()
}

func formatUserLine(e *userEntry, comment string) string {
	var b strings.Builder
	b.WriteString(e.Name)
	if pad := 24 - len(e.Name); pad > 1 {
		b.WriteString(strings.Repeat(" ", pad))
	} else {
		b.WriteString("  ")
	}
	b.WriteString(e.Secret)
	if pad := 16 - len(e.Secret); pad > 1 {
		b.WriteString(strings.Repeat(" ", pad))
	} else {
		b.WriteString("  ")
	}
	b.WriteString(e.Role)
	if e.Disabled {
		b.WriteString("  disabled")
	}
	if comment != "" {
		b.WriteString("  ")
		b.WriteString(comment)
	}
	return b.String()
}

func formatAnonymousLine(enabled bool, comment string) string {
	e := &userEntry{Name: "anonymous", Secret: "-", Role: roleReader, Disabled: !enabled}
	return formatUserLine(e, comment)
}

func hasInvalidChars(s string) bool {
	return strings.IndexFunc(s, func(r rune) bool {
		return unicode.IsSpace(r) || r < 0x20 || r == 0x7f
	}) >= 0
}

func validateUsername(name string, oauth bool) error {
	if name == "" {
		return userInputError("Username is required.")
	}
	if len(name) > 128 {
		return userInputError("Username must be 128 characters or fewer.")
	}
	if hasInvalidChars(name) || strings.Contains(name, "/") {
		return userInputError("Username cannot contain spaces, slashes, or control characters.")
	}
	if strings.HasPrefix(name, "#") {
		return userInputError("Username cannot start with '#'.")
	}
	if strings.EqualFold(name, "anonymous") {
		return userInputError("Use the Guest access toggle to manage anonymous access.")
	}
	if oauth && !strings.Contains(name, "@") {
		return userInputError("Google and Apple accounts must use an email address as the username.")
	}
	return nil
}

func validatePassword(pw string) error {
	if pw == "" {
		return userInputError("Password is required for local accounts.")
	}
	if len(pw) > 256 {
		return userInputError("Password must be 256 characters or fewer.")
	}
	if hasInvalidChars(pw) {
		return userInputError("Password cannot contain spaces or control characters.")
	}
	if strings.HasPrefix(pw, "#") {
		return userInputError("Password cannot start with '#'.")
	}
	if pw == "-" {
		return userInputError("Password cannot be '-'.")
	}
	if g, a := parseOAuthProviders(pw); g || a {
		return userInputError("Password cannot be an OAuth provider keyword (google or apple).")
	}
	return nil
}

func buildOAuthSecret(google, apple bool) (string, error) {
	switch {
	case google && apple:
		return "google,apple", nil
	case google:
		return "google", nil
	case apple:
		return "apple", nil
	default:
		return "", userInputError("Select at least one sign-in provider (Google or Apple).")
	}
}

// userMutation describes creating or updating a user in users.txt.
type userMutation struct {
	Name     string
	Role     string // admin | writer | reader
	AuthType string // local | oauth
	Password string // required on create/switch to local; optional on local edit (empty keeps existing)
	Google   bool
	Apple    bool
	Disabled bool
}

// reloadLocked re-reads users.txt from disk while holding u.mu.
func (u *Users) reloadLocked() (*userSet, error) {
	fi, err := os.Stat(u.path)
	if err != nil {
		if os.IsNotExist(err) {
			return newEmptyUserSet(), nil
		}
		return nil, err
	}
	set, err := parseUsersFile(u.path)
	if err != nil {
		return nil, err
	}
	u.set, u.modTime, u.size, u.checked, u.initialized = set, fi.ModTime(), fi.Size(), time.Now(), true
	return set, nil
}

// writeLocked writes lines back to users.txt (mode 0600) and refreshes u.set immediately.
func (u *Users) writeLocked(lines []rawUserLine) (*userSet, error) {
	var b strings.Builder
	for _, l := range lines {
		b.WriteString(l.raw)
		b.WriteByte('\n')
	}
	data := []byte(b.String())

	dir := filepath.Dir(u.path)
	tmp, err := os.CreateTemp(dir, ".users.txt.tmp-*")
	if err != nil {
		if errors.Is(err, syscall.EROFS) || os.IsPermission(err) {
			return nil, fmt.Errorf("%w: %v", errUsersReadOnly, err)
		}
		// Directory might be read-only while the file itself is bind-mounted writable; try direct write.
		if werr := writeFileInPlace(u.path, data, 0o600); werr != nil {
			if errors.Is(werr, syscall.EROFS) || os.IsPermission(werr) {
				return nil, fmt.Errorf("%w: %v", errUsersReadOnly, werr)
			}
			return nil, werr
		}
	} else {
		tmpName := tmp.Name()
		if cerr := tmp.Chmod(0o600); cerr != nil {
			tmp.Close()
			os.Remove(tmpName)
			return nil, cerr
		}
		if _, werr := tmp.Write(data); werr != nil {
			tmp.Close()
			os.Remove(tmpName)
			return nil, werr
		}
		if serr := tmp.Sync(); serr != nil {
			tmp.Close()
			os.Remove(tmpName)
			return nil, serr
		}
		if cerr := tmp.Close(); cerr != nil {
			os.Remove(tmpName)
			return nil, cerr
		}
		if rerr := os.Rename(tmpName, u.path); rerr != nil {
			os.Remove(tmpName)
			// Single-file Docker bind mounts return EXDEV/EBUSY on rename; fall back to in-place write.
			if errors.Is(rerr, syscall.EXDEV) || errors.Is(rerr, syscall.EBUSY) {
				if werr := writeFileInPlace(u.path, data, 0o600); werr != nil {
					if errors.Is(werr, syscall.EROFS) || os.IsPermission(werr) {
						return nil, fmt.Errorf("%w: %v", errUsersReadOnly, werr)
					}
					return nil, werr
				}
			} else if errors.Is(rerr, syscall.EROFS) || os.IsPermission(rerr) {
				return nil, fmt.Errorf("%w: %v", errUsersReadOnly, rerr)
			} else {
				return nil, rerr
			}
		}
	}

	fi, err := os.Stat(u.path)
	if err != nil {
		return nil, err
	}
	set, err := parseUsersFile(u.path)
	if err != nil {
		return nil, err
	}
	u.set, u.modTime, u.size, u.checked, u.initialized = set, fi.ModTime(), fi.Size(), time.Now(), true
	return set, nil
}

func writeFileInPlace(path string, data []byte, perm os.FileMode) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	_, werr := f.Write(data)
	serr := f.Sync()
	cerr := f.Close()
	if werr != nil {
		return werr
	}
	if serr != nil {
		return serr
	}
	return cerr
}

func (u *Users) CreateUser(m userMutation) (*userEntry, error) {
	role := strings.ToLower(strings.TrimSpace(m.Role))
	if !isCanonicalRole(role) {
		return nil, userInputError("Role must be admin, writer, or reader.")
	}
	authType := strings.ToLower(strings.TrimSpace(m.AuthType))
	if authType == "" {
		if m.Google || m.Apple {
			authType = "oauth"
		} else {
			authType = "local"
		}
	}
	oauth := authType == "oauth"
	if authType != "local" && authType != "oauth" {
		return nil, userInputError("Auth type must be local or oauth.")
	}
	if err := validateUsername(m.Name, oauth); err != nil {
		return nil, err
	}
	var secret string
	var google, apple bool
	if oauth {
		var err error
		secret, err = buildOAuthSecret(m.Google, m.Apple)
		if err != nil {
			return nil, err
		}
		google, apple = m.Google, m.Apple
	} else {
		if err := validatePassword(m.Password); err != nil {
			return nil, err
		}
		secret = m.Password
	}

	u.mu.Lock()
	defer u.mu.Unlock()
	set, err := u.reloadLocked()
	if err != nil {
		return nil, err
	}
	key := strings.ToLower(m.Name)
	if set.lookupAll(key) != nil {
		return nil, errUserExists
	}

	entry := &userEntry{
		Name:     m.Name,
		Secret:   secret,
		Role:     role,
		Google:   google,
		Apple:    apple,
		Disabled: m.Disabled,
	}
	newLine := rawUserLine{
		raw:       formatUserLine(entry, ""),
		kind:      "user",
		nameLower: key,
		entry:     entry,
	}

	// Insert before trailing anonymous line if one exists, otherwise append.
	lines := make([]rawUserLine, 0, len(set.lines)+1)
	inserted := false
	for _, l := range set.lines {
		if !inserted && l.kind == "anonymous" {
			lines = append(lines, newLine)
			inserted = true
		}
		lines = append(lines, l)
	}
	if !inserted {
		lines = append(lines, newLine)
	}

	newSet, err := u.writeLocked(lines)
	if err != nil {
		return nil, err
	}
	return newSet.lookupAll(key), nil
}

// UpdateUser edits an existing user in users.txt and returns the prior and updated entries.
func (u *Users) UpdateUser(targetName string, m userMutation) (before, after *userEntry, passwordChanged bool, err error) {
	role := strings.ToLower(strings.TrimSpace(m.Role))
	if !isCanonicalRole(role) {
		return nil, nil, false, userInputError("Role must be admin, writer, or reader.")
	}
	authType := strings.ToLower(strings.TrimSpace(m.AuthType))
	if authType != "local" && authType != "oauth" {
		return nil, nil, false, userInputError("Auth type must be local or oauth.")
	}
	oauth := authType == "oauth"

	u.mu.Lock()
	defer u.mu.Unlock()
	set, err := u.reloadLocked()
	if err != nil {
		return nil, nil, false, err
	}
	key := strings.ToLower(strings.TrimSpace(targetName))
	existing := set.lookupAll(key)
	if existing == nil {
		return nil, nil, false, errUserNotFound
	}
	beforeCopy := *existing

	if oauth && !strings.Contains(existing.Name, "@") {
		return nil, nil, false, userInputError("Google and Apple accounts must use an email address as the username.")
	}

	var secret string
	var google, apple bool
	if oauth {
		secret, err = buildOAuthSecret(m.Google, m.Apple)
		if err != nil {
			return nil, nil, false, err
		}
		google, apple = m.Google, m.Apple
	} else {
		if m.Password != "" {
			if err := validatePassword(m.Password); err != nil {
				return nil, nil, false, err
			}
			secret = m.Password
			passwordChanged = existing.oauthOnly() || existing.Secret != m.Password
		} else if existing.oauthOnly() {
			return nil, nil, false, userInputError("Enter a password when switching an OAuth account to local login.")
		} else {
			secret = existing.Secret
		}
	}

	// Guard against locking out the last active admin.
	if !existing.Disabled && existing.Role == roleAdmin && (m.Disabled || role != roleAdmin) {
		if set.activeAdminCount(key) == 0 {
			return nil, nil, false, errLastAdmin
		}
	}

	updated := &userEntry{
		Name:     existing.Name,
		Secret:   secret,
		Role:     role,
		Google:   google,
		Apple:    apple,
		Disabled: m.Disabled,
		Comment:  existing.Comment,
	}

	lastIdx := -1
	for i, l := range set.lines {
		if l.kind == "user" && l.nameLower == key {
			lastIdx = i
		}
	}
	lines := make([]rawUserLine, 0, len(set.lines))
	for i, l := range set.lines {
		if l.kind == "user" && l.nameLower == key {
			if i != lastIdx {
				continue // drop earlier duplicate lines for this user
			}
			l.raw = formatUserLine(updated, l.comment)
			l.entry = updated
		}
		lines = append(lines, l)
	}

	newSet, err := u.writeLocked(lines)
	if err != nil {
		return nil, nil, false, err
	}
	return &beforeCopy, newSet.lookupAll(key), passwordChanged, nil
}

// DeleteUser removes a user from users.txt and returns the deleted entry.
func (u *Users) DeleteUser(targetName string) (*userEntry, error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	set, err := u.reloadLocked()
	if err != nil {
		return nil, err
	}
	key := strings.ToLower(strings.TrimSpace(targetName))
	existing := set.lookupAll(key)
	if existing == nil {
		return nil, errUserNotFound
	}
	if !existing.Disabled && existing.Role == roleAdmin && set.activeAdminCount(key) == 0 {
		return nil, errLastAdmin
	}
	beforeCopy := *existing

	lines := make([]rawUserLine, 0, len(set.lines))
	for _, l := range set.lines {
		if l.kind == "user" && l.nameLower == key {
			continue
		}
		lines = append(lines, l)
	}
	if _, err := u.writeLocked(lines); err != nil {
		return nil, err
	}
	return &beforeCopy, nil
}

// SetAnonymous enables or disables anonymous guest access in users.txt.
func (u *Users) SetAnonymous(enabled bool) (wasEnabled bool, err error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	set, err := u.reloadLocked()
	if err != nil {
		return false, err
	}
	wasEnabled = set.anonymous

	lastIdx := -1
	for i, l := range set.lines {
		if l.kind == "anonymous" {
			lastIdx = i
		}
	}

	lines := make([]rawUserLine, 0, len(set.lines)+1)
	if lastIdx >= 0 {
		for i, l := range set.lines {
			if l.kind == "anonymous" {
				if i != lastIdx {
					continue
				}
				l.raw = formatAnonymousLine(enabled, l.comment)
			}
			lines = append(lines, l)
		}
	} else {
		lines = append(lines, set.lines...)
		if enabled {
			lines = append(lines, rawUserLine{
				raw:       formatAnonymousLine(true, ""),
				kind:      "anonymous",
				nameLower: "anonymous",
			})
		}
	}

	if _, err := u.writeLocked(lines); err != nil {
		return wasEnabled, err
	}
	return wasEnabled, nil
}
