package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestValidationAndShotPoints(t *testing.T) {
	s := testDB(t)
	ctx := context.Background()
	loc, _ := time.LoadLocation("America/Chicago")
	in := &huntInput{Kind: "game", HarvestedAt: "2026-10-18T07:42", Species: "White-tailed deer", Sex: "Buck",
		Hunters: []Hunter{{Name: "alice", IsShooter: true}}, Validation: " TAG-123456 ",
		Shot: &Point{39.82803, -98.57935}, Hit: &Point{39.82840, -98.57900}, Recovered: &Point{39.82876, -98.57883}}
	if err := in.normalize(loc); err != nil {
		t.Fatal(err)
	}
	id, _, err := writeHunt(ctx, s.db, t.TempDir(), 0, in, "alice", false)
	if err != nil {
		t.Fatal(err)
	}
	h, err := getHunt(ctx, s.db, id, false)
	if err != nil {
		t.Fatal(err)
	}
	if h.Validation != "TAG-123456" || h.Shot == nil || h.Hit == nil || h.Recovered == nil || h.Recovered.Lat != 39.82876 {
		t.Fatalf("round trip: %+v %+v %+v %q", h.Shot, h.Hit, h.Recovered, h.Validation)
	}
	redact(h, &Principal{Anonymous: true})
	if h.Shot != nil || h.Hit != nil || h.Recovered != nil || h.Validation != "" {
		t.Fatal("anonymous visitors must not see shot, hit, recovery points or the validation number")
	}
	if h.CreatedBy != "" || h.UpdatedBy != "" {
		t.Fatal("anonymous visitors must not see who logged or edited an entry")
	}
	h.Photos = []PhotoRef{{ID: "x", Width: 1, Height: 1}}
	pts, wt := 8, 180.0
	h.Points, h.WeightLb, h.RackIn, h.SpreadIn = &pts, &wt, &wt, &wt
	redact(h, &Principal{Anonymous: true})
	if len(h.Photos) != 0 || h.Points != nil || h.WeightLb != nil || h.RackIn != nil || h.SpreadIn != nil {
		t.Fatal("anonymous visitors must not see photos, weight, points, rack or spread")
	}
	h.Stand, h.Area, h.WeaponType, h.Weapon, h.Notes, h.CreatedAt, h.UpdatedAt = "Oak", "North", "Rifle", ".270", "Oak stand", "x", "x"
	h.Hourly = json.RawMessage(`[{"time":"2026-10-18T07:00","temp":50,"wind":4,"gust":9,"dir":180,"cond":"Clear"}]`)
	redact(h, &Principal{Anonymous: true})
	if h.Stand != "" || h.Area != "" || h.WeaponType != "" || h.Weapon != "" || h.Notes != "" || h.CreatedAt != "" || h.UpdatedAt != "" {
		t.Fatal("anonymous visitors must not see stand, area, weapon, notes or edit times")
	}
	if string(h.Hourly) != `[{"time":"2026-10-18T07:00","temp":50,"wind":4,"dir":180}]` {
		t.Fatalf("anonymous hourly: %s", h.Hourly)
	}
	bird := &huntInput{Kind: "bird", HarvestedAt: "2026-10-20T07:00", Hunters: []Hunter{{Name: "alice"}},
		Bag: []BagItem{{Species: "Mallard", Count: 2}}, Shot: &Point{39.828, -98.579}}
	if err := bird.normalize(loc); err != nil {
		t.Fatal(err)
	}
	if bird.Shot != nil {
		t.Fatal("shot points are for big game only")
	}
	bad := &huntInput{Kind: "game", HarvestedAt: "2026-10-18T07:42", Species: "Deer", Hunters: []Hunter{{Name: "j"}}, Hit: &Point{95, 0}}
	if err := bad.normalize(loc); err == nil {
		t.Fatal("out-of-range point accepted")
	}
}

func TestNotRecoveredAndLastBlood(t *testing.T) {
	s := testDB(t)
	ctx := context.Background()
	loc, _ := time.LoadLocation("America/Chicago")

	// Unrecovered deer: lastBlood preserved, recovered & validation cleared.
	in := &huntInput{
		Kind: "deer", HarvestedAt: "2026-11-15T17:15", Sex: "Buck",
		Hunters: []Hunter{{Name: "alice", IsShooter: true}}, Validation: "TAG-999",
		NotRecovered: true,
		Shot:         &Point{39.8280, -98.5793},
		Hit:          &Point{39.8284, -98.5790},
		LastBlood:    &Point{39.8290, -98.5785},
		Recovered:    &Point{39.8295, -98.5780},
	}
	if err := in.normalize(loc); err != nil {
		t.Fatal(err)
	}
	if in.Recovered != nil || in.Validation != "" {
		t.Fatalf("unrecovered must clear recovered and validation: rec=%v val=%q", in.Recovered, in.Validation)
	}
	id, _, err := writeHunt(ctx, s.db, t.TempDir(), 0, in, "alice", false)
	if err != nil {
		t.Fatal(err)
	}
	h, err := getHunt(ctx, s.db, id, false)
	if err != nil {
		t.Fatal(err)
	}
	if !h.NotRecovered || h.LastBlood == nil || h.LastBlood.Lat != 39.8290 || h.Recovered != nil {
		t.Fatalf("unrecovered round trip: %+v", h)
	}

	// Anonymous redaction: keeps NotRecovered, strips LastBlood (and all coordinates).
	redact(h, &Principal{Anonymous: true})
	if !h.NotRecovered || h.LastBlood != nil || h.Shot != nil || h.Hit != nil {
		t.Fatalf("anonymous redaction mismatch: notRecovered=%v lastBlood=%v shot=%v hit=%v", h.NotRecovered, h.LastBlood, h.Shot, h.Hit)
	}

	// Recovered deer can still record an optional LastBlood pin.
	recIn := &huntInput{
		Kind: "deer", HarvestedAt: "2026-11-16T07:30", Sex: "Doe",
		Hunters:   []Hunter{{Name: "alice", IsShooter: true}},
		Hit:       &Point{39.8284, -98.5790},
		LastBlood: &Point{39.8288, -98.5787},
		Recovered: &Point{39.8291, -98.5784},
	}
	if err := recIn.normalize(loc); err != nil {
		t.Fatal(err)
	}
	recID, _, err := writeHunt(ctx, s.db, t.TempDir(), 0, recIn, "alice", false)
	if err != nil {
		t.Fatal(err)
	}
	recH, err := getHunt(ctx, s.db, recID, false)
	if err != nil {
		t.Fatal(err)
	}
	if recH.NotRecovered || recH.LastBlood == nil || recH.Recovered == nil {
		t.Fatalf("recovered with lastBlood round trip: %+v", recH)
	}

	// Non-shot kinds drop NotRecovered and LastBlood.
	for _, kind := range []string{"waterfowl", "dove", "trap"} {
		other := &huntInput{
			Kind: kind, HarvestedAt: "2026-11-16T08:00",
			Hunters:      []Hunter{{Name: "alice"}},
			Bag:          []BagItem{{Species: "Mallard", Count: 1}},
			Catch:        []CatchItem{{Size: "adult", Sex: "boar", Count: 1}},
			NotRecovered: true,
			LastBlood:    &Point{39.8290, -98.5785},
		}
		if err := other.normalize(loc); err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		if other.NotRecovered || other.LastBlood != nil {
			t.Fatalf("%s kept unrecovered/lastBlood: %v %v", kind, other.NotRecovered, other.LastBlood)
		}
	}

	// Out-of-range and (0,0) LastBlood rejected.
	for _, badPt := range []*Point{{95, 0}, {0, 0}} {
		bad := &huntInput{
			Kind: "deer", HarvestedAt: "2026-11-15T17:15",
			Hunters:   []Hunter{{Name: "alice", IsShooter: true}},
			LastBlood: badPt,
		}
		if err := bad.normalize(loc); err == nil {
			t.Fatalf("bad lastBlood %+v accepted", badPt)
		}
	}
}

func TestNoHarvestAndSightings(t *testing.T) {
	s := testDB(t)
	ctx := context.Background()
	loc, _ := time.LoadLocation("America/Chicago")

	pts := 8
	wt := 175.0
	// 1. No-harvest deer sit with endedAt, sightings, multi-hunter (no shooter required),
	//    and harvest-only fields that normalize() must strip.
	in := &huntInput{
		Kind: "deer", NoHarvest: true, HarvestedAt: "2026-11-20T06:00", EndedAt: "2026-11-20T09:45",
		Stand: "Oak Stand", Area: "North", Property: "Home",
		WeaponType: "Rifle", Weapon: ".308",
		Sex: "Buck", Points: &pts, WeightLb: &wt, Validation: "TAG-111", NotRecovered: true,
		Shot: &Point{39.8280, -98.5793}, Recovered: &Point{39.8290, -98.5785},
		Hunters: []Hunter{{Name: "alice", IsShooter: true}, {Name: "bob", IsShooter: false}},
		Sightings: []Sighting{
			{Species: "Buck", Count: 1, SeenAt: "07:15", Reason: "Out of range", Notes: "8pt on pipeline"},
			{Species: "Doe", Count: 3, SeenAt: "08:05", Reason: "Passed"},
			{Species: "", Count: 2},
			{Species: "Fawn", Count: 0},
		},
		Notes: "Cold morning, deer moved late.",
	}
	if err := in.normalize(loc); err != nil {
		t.Fatal(err)
	}
	if in.Sex != "" || in.Points != nil || in.WeightLb != nil || in.Validation != "" || in.NotRecovered || in.Shot != nil || in.Recovered != nil {
		t.Fatalf("noHarvest must clear harvest-only fields: %+v", in)
	}
	if in.Hunters[0].IsShooter || in.Hunters[1].IsShooter {
		t.Fatalf("noHarvest must clear isShooter on all hunters: %+v", in.Hunters)
	}
	if len(in.Sightings) != 2 {
		t.Fatalf("sightings count = %d, want 2", len(in.Sightings))
	}
	nhID, _, err := writeHunt(ctx, s.db, t.TempDir(), 0, in, "alice", false)
	if err != nil {
		t.Fatal(err)
	}
	got, err := getHunt(ctx, s.db, nhID, false)
	if err != nil {
		t.Fatal(err)
	}
	if !got.NoHarvest || got.EndedAt != "2026-11-20T09:45" || len(got.Sightings) != 2 || got.Sightings[0].Reason != "Out of range" || got.Sightings[1].Count != 3 {
		t.Fatalf("noHarvest round trip mismatch: %+v", got)
	}

	// 2. No-harvest waterfowl, hog, and trap entries accept zero bag/catch and zero sightings.
	for _, kind := range []string{"waterfowl", "hog", "trap"} {
		empty := &huntInput{
			Kind: kind, NoHarvest: true, HarvestedAt: "2026-11-21T06:30",
			Hunters: []Hunter{{Name: "alice"}},
		}
		if err := empty.normalize(loc); err != nil {
			t.Fatalf("%s noHarvest with empty bag/catch/sightings failed: %v", kind, err)
		}
	}

	// 3. Harvested deer with optional sightings preserves both harvest data and sightings.
	harvIn := &huntInput{
		Kind: "deer", HarvestedAt: "2026-11-22T07:20", Sex: "Buck", Points: &pts,
		Hunters:   []Hunter{{Name: "alice", IsShooter: true}},
		Sightings: []Sighting{{Species: "Doe", Count: 2, Reason: "Passed"}},
	}
	if err := harvIn.normalize(loc); err != nil {
		t.Fatal(err)
	}
	harvID, _, err := writeHunt(ctx, s.db, t.TempDir(), 0, harvIn, "alice", false)
	if err != nil {
		t.Fatal(err)
	}
	harvGot, err := getHunt(ctx, s.db, harvID, false)
	if err != nil {
		t.Fatal(err)
	}
	if harvGot.NoHarvest || len(harvGot.Sightings) != 1 || harvGot.Points == nil || *harvGot.Points != 8 {
		t.Fatalf("harvest with sightings mismatch: %+v", harvGot)
	}

	// 4. Invalid endedAt and sightings rejected.
	for _, bad := range []*huntInput{
		{Kind: "deer", NoHarvest: true, HarvestedAt: "2026-11-20T08:00", EndedAt: "2026-11-20T07:59", Hunters: []Hunter{{Name: "alice"}}},
		{Kind: "deer", NoHarvest: true, HarvestedAt: "2026-11-20T06:00", EndedAt: "2026-11-21T07:00", Hunters: []Hunter{{Name: "alice"}}},
		{Kind: "deer", NoHarvest: true, HarvestedAt: "2026-11-20T06:00", Hunters: []Hunter{{Name: "alice"}}, Sightings: []Sighting{{Species: "Buck", Count: 1, SeenAt: "25:99"}}},
		{Kind: "deer", NoHarvest: true, HarvestedAt: "2026-11-20T06:00", Hunters: []Hunter{{Name: "alice"}}, Sightings: []Sighting{{Species: "Buck", Count: 501}}},
	} {
		if err := bad.normalize(loc); err == nil {
			t.Fatalf("invalid input accepted: %+v", bad)
		}
	}

	// 5. Anonymous privacy: handleList omits noHarvest entries, handleGet returns 404,
	//    and redact() strips sightings and endedAt from harvested entries.
	anonReq := func(target string, handler http.HandlerFunc) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, target, nil)
		req = req.WithContext(context.WithValue(req.Context(), principalKey, &Principal{Name: "Guest", Role: "ro", Anonymous: true}))
		rec := httptest.NewRecorder()
		handler(rec, req)
		return rec
	}

	listRec := anonReq("/api/hunts", s.handleList)
	if listRec.Code != http.StatusOK {
		t.Fatalf("anon list status = %d", listRec.Code)
	}
	var listBody struct {
		Hunts []Hunt `json:"hunts"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listBody); err != nil {
		t.Fatal(err)
	}
	if len(listBody.Hunts) != 1 || listBody.Hunts[0].ID != harvID {
		t.Fatalf("anon list should include only harvested hunt %d, got %+v", harvID, listBody.Hunts)
	}
	if len(listBody.Hunts[0].Sightings) != 0 {
		t.Fatalf("anon list must strip sightings from harvested hunt, got %+v", listBody.Hunts[0].Sightings)
	}

	getNhReq := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/hunts/%d", nhID), nil)
	getNhReq.SetPathValue("id", fmt.Sprintf("%d", nhID))
	getNhReq = getNhReq.WithContext(context.WithValue(getNhReq.Context(), principalKey, &Principal{Name: "Guest", Role: "ro", Anonymous: true}))
	getNhRec := httptest.NewRecorder()
	s.handleGet(getNhRec, getNhReq)
	if getNhRec.Code != http.StatusNotFound {
		t.Fatalf("anon get on noHarvest hunt = %d, want 404", getNhRec.Code)
	}

	redact(harvGot, &Principal{Anonymous: true})
	if len(harvGot.Sightings) != 0 || harvGot.EndedAt != "" {
		t.Fatalf("redact must strip sightings and endedAt: %+v", harvGot)
	}
}
