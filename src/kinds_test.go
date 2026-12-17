package main

import (
	"context"
	"database/sql"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

// Entries saved on a phone before the kinds changed still upload: old big
// game and bird kinds become today's.
func TestLegacyKinds(t *testing.T) {
	loc, _ := time.LoadLocation("America/Chicago")
	one := []Hunter{{Name: "alice"}}
	cases := []struct {
		in   huntInput
		kind string
	}{
		{huntInput{Kind: "game", Species: "White-tailed deer", Sex: "Buck"}, "deer"},
		{huntInput{Kind: "game", Species: "Wild turkey", Sex: "Gobbler"}, "turkey"},
		{huntInput{Kind: "game", Species: "Feral hog", Sex: "Sow"}, "hog"},
		{huntInput{Kind: "bird", Bag: []BagItem{{"Mourning dove", 12}, {"Eurasian collared-dove", 2}}}, "dove"},
		{huntInput{Kind: "bird", Bag: []BagItem{{"Mourning dove", 1}, {"Mallard", 2}}}, "waterfowl"},
	}
	for _, c := range cases {
		in := c.in
		in.HarvestedAt, in.Hunters = "2026-10-18T07:42", one
		if err := in.normalize(loc); err != nil {
			t.Fatalf("%s: %v", c.kind, err)
		}
		if in.Kind != c.kind {
			t.Errorf("%+v became %q, want %q", c.in, in.Kind, c.kind)
		}
		switch c.kind {
		case "turkey":
			if in.Sex != "Adult gobbler" {
				t.Errorf("turkey sex %q", in.Sex)
			}
		case "hog":
			if len(in.Catch) != 1 || in.Catch[0] != (CatchItem{"adult", "sow", 1}) || in.Sex != "" {
				t.Errorf("hog catch %+v, sex %q", in.Catch, in.Sex)
			}
		}
	}
}

// Each kind keeps only its own fields, so switching an entry's kind leaves
// nothing behind.
func TestKindFields(t *testing.T) {
	loc, _ := time.LoadLocation("America/Chicago")
	f, spur, n := 9.5, 1.2, 3
	all := func(kind string) *huntInput {
		return &huntInput{Kind: kind, HarvestedAt: "2026-10-18T07:42", Hunters: []Hunter{{Name: "alice"}}, Sex: "Doe",
			WeightLb: &f, Points: &n, RackIn: &f, Validation: "TAG-1", Shot: &Point{39.8283, -98.5795},
			Bag: []BagItem{{"Mallard", 2}}, Catch: []CatchItem{{"adult", "boar", 1}},
			KindFields: KindFields{AgeClass: "2½", Lactating: new(bool), BeamIn: &f, ShotYd: &n, ShotPlacement: "Lungs", BeardIn: &f,
				Beards: &n, SpurLIn: &spur, TuskIn: &f, Activity: "Heavy", Setup: "Roost", Decoys: "Jake", Calls: "Box",
				Shells: &n, Bands: "1234-56789", Bait: "Corn", Escaped: &n}}
	}
	has := func(in *huntInput) string {
		k := in.KindFields
		var out []string
		for name, set := range map[string]bool{"age": k.AgeClass != "", "lactating": k.Lactating != nil, "antlers": in.RackIn != nil || k.BeamIn != nil,
			"shotYd": k.ShotYd != nil, "placement": k.ShotPlacement != "", "beard": k.BeardIn != nil, "spurs": k.SpurLIn != nil,
			"tusk": k.TuskIn != nil, "activity": k.Activity != "", "setup": k.Setup != "", "decoys": k.Decoys != "", "calls": k.Calls != "",
			"shells": k.Shells != nil, "bands": k.Bands != "", "bait": k.Bait != "", "escaped": k.Escaped != nil,
			"weight": in.WeightLb != nil, "validation": in.Validation != "", "points": in.Shot != nil, "bag": len(in.Bag) > 0, "catch": len(in.Catch) > 0} {
			if set {
				out = append(out, name)
			}
		}
		slices.Sort(out)
		return strings.Join(out, " ")
	}
	want := map[string]string{
		"deer":      "age lactating placement points shotYd validation weight", // a doe: no antlers
		"turkey":    "activity beard calls decoys points setup shotYd spurs validation weight",
		"waterfowl": "activity bag bands calls decoys setup shells",
		"dove":      "activity bag bands decoys setup shells",
		"hog":       "catch placement points setup shotYd tusk weight",
		"trap":      "bait catch escaped setup weight",
		"varmint":   "bag calls points setup shotYd",
	}
	for _, kind := range kinds {
		in := all(kind)
		if err := in.normalize(loc); err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		if got := has(in); got != want[kind] {
			t.Errorf("%s keeps %q, want %q", kind, got, want[kind])
		}
	}
	buck := all("deer")
	buck.Sex = "Buck"
	buck.normalize(loc)
	if buck.RackIn == nil || buck.BeamIn == nil || buck.Lactating != nil {
		t.Errorf("buck: antlers kept %v, lactating dropped %v", buck.RackIn != nil, buck.Lactating == nil)
	}
}

// Migration 007 sorts existing entries into the new kinds.
func TestMigrateKinds(t *testing.T) {
	db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "h.db")+"?_pragma=foreign_keys(1)")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for n := 1; n <= 6; n++ {
		entries, _ := migrationsFS.ReadDir("migrations")
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), "00"+strconv.Itoa(n)+"_") {
				body, _ := migrationsFS.ReadFile("migrations/" + e.Name())
				if err := applyMigration(db, e.Name(), n, string(body)); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	_, err = db.Exec(`INSERT INTO hunts (id, kind, harvested_at, species, sex, points, created_at, updated_at) VALUES
		(1, 'game', '2026-10-18T07:00', 'White-tailed deer', 'Buck', 8, 'x', 'x'),
		(2, 'game', '2026-04-01T07:00', 'Wild turkey', 'Gobbler', NULL, 'x', 'x'),
		(3, 'game', '2026-10-01T20:00', 'Feral hog', 'Boar', NULL, 'x', 'x'),
		(4, 'bird', '2026-09-06T17:00', '', '', NULL, 'x', 'x'),
		(5, 'bird', '2026-12-01T07:00', '', '', NULL, 'x', 'x'),
		(6, 'trap', '2026-10-23T07:00', 'Feral hog', '', NULL, 'x', 'x');
		INSERT INTO bird_bag (hunt_id, position, species, count) VALUES (4, 0, 'Mourning dove', 10), (5, 0, 'Mallard', 3), (5, 1, 'Mourning dove', 1);
		INSERT INTO hog_catch (hunt_id, size, sex, count) VALUES (6, 'adult', 'sow', 2);
		INSERT INTO photos (id, hunt_id, width, height, created_at) VALUES ('p1', 1, 10, 10, 'x');`)
	if err != nil {
		t.Fatal(err)
	}
	if err := migrate(db); err != nil {
		t.Fatal(err)
	}
	want := map[int]string{1: "deer Buck 8", 2: "turkey Adult gobbler 0", 3: "hog  0", 4: "dove  0", 5: "waterfowl  0", 6: "trap  0"}
	for id, w := range want {
		var kind, sex string
		var pts sql.NullInt64
		db.QueryRow("SELECT kind, sex, points FROM hunts WHERE id=?", id).Scan(&kind, &sex, &pts)
		if got := kind + " " + sex + " " + strconv.Itoa(int(pts.Int64)); got != w {
			t.Errorf("entry %d: %q, want %q", id, got, w)
		}
	}
	var catch string
	db.QueryRow("SELECT size || ' ' || sex || ' ' || count FROM hog_catch WHERE hunt_id=3").Scan(&catch)
	if catch != "adult boar 1" {
		t.Errorf("hunted hog's catch: %q", catch)
	}
	var photos, bags int
	db.QueryRow("SELECT count(*) FROM photos WHERE hunt_id=1").Scan(&photos)
	db.QueryRow("SELECT count(*) FROM bird_bag").Scan(&bags)
	if photos != 1 || bags != 3 {
		t.Errorf("photos %d, bag rows %d: children lost in the rebuild", photos, bags)
	}
	if _, err := loadHunts(context.Background(), db, ""); err != nil {
		t.Fatal(err)
	}
	for _, h := range func() []*Hunt { l, _ := loadHunts(context.Background(), db, ""); return l }() {
		if h.NotRecovered || h.LastBlood != nil {
			t.Fatalf("migrated row %d should default notRecovered=false, lastBlood=nil", h.ID)
		}
	}
}
