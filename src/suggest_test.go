package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestSuggestWaypointsAndRecency(t *testing.T) {
	s := testDB(t)
	ctx := context.Background()
	loc, _ := time.LoadLocation("America/Chicago")

	// Import waypoints: one hunting spot never hunted yet, one hunting spot we will hunt, and one landmark.
	pf := &parsedFile{
		Format: "GPX",
		Waypoints: []Waypoint{
			{Name: "The Bottoms Ground Blind", Lat: 39.8285, Lon: -98.5791, Folder: "North", Icon: "Blind"},
			{Name: "Oak Ridge Stand", Lat: 39.8296, Lon: -98.5780, Folder: "North", Icon: "Ladder Stand"},
			{Name: "Main Cabin", Lat: 39.8234, Lon: -98.5800, Folder: "Camp", Icon: "Cabin"},
		},
	}
	if _, err := importWaypoints(ctx, s.db, pf, "alice", false, false); err != nil {
		t.Fatal(err)
	}

	// Log 3 older hunts using Stand A / Weapon A / Hunter A, and 1 newer hunt using Stand B / Weapon B / Hunter B.
	for i, ts := range []string{"2026-10-01T07:00", "2026-10-02T07:00", "2026-10-03T07:00"} {
		in := &huntInput{
			Kind: "deer", HarvestedAt: ts, Stand: "Oak Ridge Stand", Area: "Old Creek", Property: "Home Place",
			WeaponType: "Rifle", Weapon: ".270 Win", Validation: "TAG-OLD-" + string(rune('1'+i)),
			Notes: "Old stand note", Hunters: []Hunter{{Name: "Alice", IsShooter: true}},
			Sightings: []Sighting{{Species: "Doe", Count: 1, Notes: "Old fawn feeding"}},
		}
		if err := in.normalize(loc); err != nil {
			t.Fatal(err)
		}
		if _, _, err := writeHunt(ctx, s.db, t.TempDir(), 0, in, "alice", false); err != nil {
			t.Fatal(err)
		}
	}

	newer := &huntInput{
		Kind: "deer", NoHarvest: true, HarvestedAt: "2026-11-20T16:30",
		Stand: "Creek Feeder", Area: "South Bottoms", Property: "Lease North",
		WeaponType: "Bow", Weapon: "Mathews V3X", Validation: "TAG-NEW-1",
		Notes: "Saw two bucks at dusk", Hunters: []Hunter{{Name: "Bob", IsShooter: true}},
		Sightings: []Sighting{{Species: "Buck", Count: 2, Notes: "Cruising scrape line"}},
	}
	if err := newer.normalize(loc); err != nil {
		t.Fatal(err)
	}
	if _, _, err := writeHunt(ctx, s.db, t.TempDir(), 0, newer, "alice", false); err != nil {
		t.Fatal(err)
	}

	bird := &huntInput{
		Kind: "waterfowl", HarvestedAt: "2026-11-21T07:15",
		Stand: "Woodie Hole", Area: "Flooded Timber", Property: "Home Place",
		WeaponType: "Shotgun", Weapon: "Beretta A400",
		Hunters: []Hunter{{Name: "Bob", IsShooter: true}},
		Bag:     []BagItem{{Species: "Wood duck", Count: 3}},
	}
	bird.Decoys, bird.Calls, bird.Bands = "2 dozen mallards", "Cutdown", "1234-56789"
	if err := bird.normalize(loc); err != nil {
		t.Fatal(err)
	}
	if _, _, err := writeHunt(ctx, s.db, t.TempDir(), 0, bird, "alice", false); err != nil {
		t.Fatal(err)
	}

	// Anonymous request via requireMember must get 401.
	handler := s.requireMember(s.handleSuggest)
	anonReq := httptest.NewRequest(http.MethodGet, "/api/suggest", nil)
	anonReq = anonReq.WithContext(context.WithValue(anonReq.Context(), principalKey, &Principal{Name: "Guest", Role: "ro", Anonymous: true}))
	anonRec := httptest.NewRecorder()
	handler.ServeHTTP(anonRec, anonReq)
	if anonRec.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous /api/suggest status = %d, want 401", anonRec.Code)
	}

	// Authenticated member request.
	req := httptest.NewRequest(http.MethodGet, "/api/suggest", nil)
	req = req.WithContext(context.WithValue(req.Context(), principalKey, &Principal{Name: "alice", Role: "rw"}))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("member /api/suggest status = %d, body=%s", rec.Code, rec.Body.String())
	}

	var got struct {
		Stands        []standInfo         `json:"stands"`
		SightingNotes []string            `json:"sightingNotes"`
		Bands         []string            `json:"bands"`
		Validation    []string            `json:"validation"`
		Notes         []string            `json:"notes"`
		RecentByField map[string]json.RawMessage `json:"recentByField"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}

	// All 3 waypoints (including never-hunted "The Bottoms Ground Blind") must appear with icon & folder metadata.
	byStand := map[string]standInfo{}
	for _, st := range got.Stands {
		byStand[st.Stand] = st
	}
	blind, ok := byStand["The Bottoms Ground Blind"]
	if !ok || !blind.Waypoint || blind.Landmark || blind.Icon != "Blind" || blind.Folder != "North" {
		t.Fatalf("missing or wrong unhunted waypoint metadata: %+v", blind)
	}
	oak, ok := byStand["Oak Ridge Stand"]
	if !ok || !oak.Waypoint || oak.Icon != "Ladder Stand" || oak.Folder != "North" {
		t.Fatalf("missing waypoint metadata merged into hunted stand: %+v", oak)
	}
	cabin, ok := byStand["Main Cabin"]
	if !ok || !cabin.Waypoint || !cabin.Landmark || cabin.Icon != "Cabin" {
		t.Fatalf("expected Main Cabin landmark metadata: %+v", cabin)
	}

	// Verify extra pools present.
	if len(got.SightingNotes) == 0 || len(got.Bands) == 0 || len(got.Validation) == 0 || len(got.Notes) == 0 {
		t.Fatalf("missing new suggest pools: sn=%v bands=%v val=%v notes=%v", got.SightingNotes, got.Bands, got.Validation, got.Notes)
	}

	// Verify recentByField orders by recency, not count ("Oak Ridge Stand" had 3 earlier vs "Creek Feeder"/"Woodie Hole" later).
	var recentStands, recentHunters, recentSightNotes []string
	if err := json.Unmarshal(got.RecentByField["stand"], &recentStands); err != nil {
		t.Fatal(err)
	}
	if len(recentStands) < 3 || recentStands[0] != "Woodie Hole" || recentStands[1] != "Creek Feeder" || recentStands[2] != "Oak Ridge Stand" {
		t.Fatalf("recentByField.stand order = %v, want [Woodie Hole, Creek Feeder, Oak Ridge Stand]", recentStands)
	}
	if err := json.Unmarshal(got.RecentByField["hunters"], &recentHunters); err != nil {
		t.Fatal(err)
	}
	if len(recentHunters) < 2 || recentHunters[0] != "Bob" || recentHunters[1] != "Alice" {
		t.Fatalf("recentByField.hunters order = %v, want [Bob, Alice]", recentHunters)
	}
	if err := json.Unmarshal(got.RecentByField["sightingNotes"], &recentSightNotes); err != nil {
		t.Fatal(err)
	}
	if len(recentSightNotes) < 2 || recentSightNotes[0] != "Cruising scrape line" {
		t.Fatalf("recentByField.sightingNotes order = %v, want Cruising scrape line first", recentSightNotes)
	}
}
