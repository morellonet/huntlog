package main

import (
	"bufio"
	"log"
	"os"
	"strings"
	"sync"
	"time"
)

// userEntry is one line of the users file: "<name> <secret> <role> [disabled]".
// A fourth word "disabled" (or "off") turns the account off without deleting
// the line; so does commenting the line out with "#". Either way the user
// can't log in, and their sessions end at the next request.
// secret is a plain-text password, "google", "apple", "google,apple" (login
// via that provider as that email), or "-" (only valid for the anonymous line).
type userEntry struct {
	Name   string
	Secret string
	Role   string // rw | ro
	Google bool
	Apple  bool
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

type userSet struct {
	byName    map[string]*userEntry // lower-cased name
	anonymous bool
}

// Users re-reads the users file when it changes (checked at most every
// couple of seconds), so edits need no restart.
type Users struct {
	path string

	mu      sync.Mutex
	set     *userSet
	modTime time.Time
	size    int64
	checked time.Time
}

func newUsers(path string) *Users {
	u := &Users{path: path, set: &userSet{byName: map[string]*userEntry{}}}
	u.current()
	return u
}

func (u *Users) current() *userSet {
	u.mu.Lock()
	defer u.mu.Unlock()
	if time.Since(u.checked) < 2*time.Second {
		return u.set
	}
	u.checked = time.Now()
	fi, err := os.Stat(u.path)
	if err != nil {
		if u.size != -1 {
			log.Printf("users: %v (nobody can log in)", err)
		}
		u.set, u.size, u.modTime = &userSet{byName: map[string]*userEntry{}}, -1, time.Time{}
		return u.set
	}
	if fi.ModTime().Equal(u.modTime) && fi.Size() == u.size {
		return u.set
	}
	set, err := parseUsersFile(u.path)
	if err != nil {
		log.Printf("users: %v (keeping the previous list)", err)
		return u.set
	}
	u.set, u.modTime, u.size = set, fi.ModTime(), fi.Size()
	log.Printf("users: loaded %d user(s), anonymous read-only %v", len(set.byName), set.anonymous)
	return u.set
}

func parseUsersFile(path string) (*userSet, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	set := &userSet{byName: map[string]*userEntry{}}
	sc := bufio.NewScanner(f)
	for n := 1; sc.Scan(); n++ {
		line := sc.Text()
		if i := strings.Index(line, "#"); i >= 0 && (i == 0 || line[i-1] == ' ' || line[i-1] == '\t') {
			line = line[:i]
		}
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if len(fields) == 4 && (strings.EqualFold(fields[3], "disabled") || strings.EqualFold(fields[3], "off")) {
			log.Printf("users: line %d: %s is disabled", n, fields[0])
			continue
		}
		if len(fields) != 3 {
			log.Printf("users: line %d: want \"<name> <password|google|apple|google,apple|-> <rw|ro> [disabled]\", skipped", n)
			continue
		}
		name, secret, role := fields[0], fields[1], strings.ToLower(fields[2])
		if role != "rw" && role != "ro" {
			log.Printf("users: line %d: role %q is not rw or ro; treated as ro", n, role)
			role = "ro"
		}
		if strings.EqualFold(name, "anonymous") {
			if role == "rw" {
				log.Printf("users: line %d: anonymous can only be ro", n)
			}
			set.anonymous = true
			continue
		}
		if secret == "-" {
			log.Printf("users: line %d: %s has no password, skipped", n, name)
			continue
		}
		google, apple := parseOAuthProviders(secret)
		e := &userEntry{Name: name, Secret: secret, Role: role, Google: google, Apple: apple}
		set.byName[strings.ToLower(name)] = e
	}
	return set, sc.Err()
}

func (s *userSet) lookup(name string) *userEntry { return s.byName[strings.ToLower(name)] }
