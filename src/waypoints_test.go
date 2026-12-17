package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

const gpxSample = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="onX Maps" xmlns="http://www.topografix.com/GPX/1/1" xmlns:onx="https://wwww.onxmaps.com/">
  <wpt lat="39.83150" lon="-98.58020">
    <name>Big Oak Stand</name>
    <desc>Ladder stand, faces &lt;b&gt;north&lt;/b&gt;</desc>
    <sym>Tree Stand</sym>
    <extensions><onx:id>abc-123</onx:id><onx:color>rgba(255,0,0,1)</onx:color><onx:icon>Tree Stand</onx:icon></extensions>
  </wpt>
  <wpt lat="39.82800" lon="-98.57500"><name>Feeder</name></wpt>
  <wpt lat="39.82000" lon="-98.57000"><name>Feeder</name></wpt>
  <wpt lat="39.82500" lon="-98.58500"><name>Creek Crossing</name></wpt>
  <wpt lat="0" lon="0"><name>Null Island</name></wpt>
  <trk><name>Drag route</name><trkseg><trkpt lat="39.83" lon="-98.58"/></trkseg></trk>
</gpx>`

const kmlSample = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Export</name>
  <Folder><name>Stands</name>
    <Placemark id="k1"><name>Pond Blind</name><description><![CDATA[<p>Duck blind</p>]]></description>
      <Point><coordinates>-98.5790,39.8290,0</coordinates></Point></Placemark>
  </Folder>
  <Placemark><name>Boundary</name><LineString><coordinates>-98.58,39.83 -98.60,39.80</coordinates></LineString></Placemark>
</Document></kml>`

func testDB(t *testing.T) *server {
	t.Helper()
	db, err := openDB(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return &server{db: db, cfg: &config{PropertyName: "Oak Creek Property"}}
}

func mustImport(t *testing.T, s *server, data string, keep bool, preview ...bool) *importResult {
	t.Helper()
	p, err := parseWaypointFile([]byte(data))
	if err != nil {
		t.Fatal(err)
	}
	r, err := importWaypoints(context.Background(), s.db, p, "alice", keep, len(preview) > 0 && preview[0])
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestParseGPX(t *testing.T) {
	p, err := parseWaypointFile([]byte(gpxSample))
	if err != nil {
		t.Fatal(err)
	}
	if p.Format != "GPX" || len(p.Waypoints) != 4 || p.Skipped != 1 || p.Invalid != 1 { // the track; the point at 0,0
		t.Fatalf("format %s, %d waypoints, %d skipped, %d invalid", p.Format, len(p.Waypoints), p.Skipped, p.Invalid)
	}
	w := p.Waypoints[0]
	if w.Name != "Big Oak Stand" || w.SourceID != "abc-123" || w.Color != "rgba(255,0,0,1)" || w.Icon != "Tree Stand" ||
		w.Notes != "Ladder stand, faces north" || w.Lat != 39.8315 || w.Lon != -98.5802 {
		t.Fatalf("first waypoint: %+v", w)
	}
}

func TestParseKMLAndKMZ(t *testing.T) {
	p, err := parseWaypointFile([]byte(kmlSample))
	if err != nil {
		t.Fatal(err)
	}
	if p.Format != "KML" || len(p.Waypoints) != 1 || p.Skipped != 1 {
		t.Fatalf("format %s, %d waypoints, %d skipped", p.Format, len(p.Waypoints), p.Skipped)
	}
	w := p.Waypoints[0]
	if w.Name != "Pond Blind" || w.Folder != "Stands" || w.SourceID != "k1" || w.Notes != "Duck blind" || w.Lat != 39.829 || w.Lon != -98.579 {
		t.Fatalf("placemark: %+v", w)
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	f, _ := zw.Create("doc.kml")
	f.Write([]byte(kmlSample))
	zw.Close()
	p, err = parseWaypointFile(buf.Bytes())
	if err != nil || p.Format != "KMZ" || len(p.Waypoints) != 1 {
		t.Fatalf("kmz: %v %+v", err, p)
	}
}

func TestParseRejects(t *testing.T) {
	for _, bad := range []string{"not xml at all", `<?xml version="1.0"?><html><body/></html>`} {
		if _, err := parseWaypointFile([]byte(bad)); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func names(t *testing.T, s *server) string {
	t.Helper()
	wps, err := listWaypoints(context.Background(), s.db)
	if err != nil {
		t.Fatal(err)
	}
	out := []string{}
	for _, w := range wps {
		out = append(out, fmt.Sprintf("%s@%.4f", w.Name, w.Lat))
	}
	return strings.Join(out, ",")
}

func TestImportSyncs(t *testing.T) {
	s := testDB(t)
	r := mustImport(t, s, gpxSample, false)
	if r.Added != 4 || r.Total != 4 {
		t.Fatalf("first import: %+v", r)
	}
	start := names(t, s)

	// The same export again changes nothing and deletes nothing.
	r = mustImport(t, s, gpxSample, false)
	if r.Added != 0 || r.Updated != 0 || r.Removed != 0 || r.Unchanged != 4 || r.Total != 4 {
		t.Fatalf("re-import: %+v", r)
	}

	// A changed export: Big Oak renamed (same onX ID), Creek Crossing moved 300 m
	// (no ID, unique name), the second Feeder gone, a new blind added. The first
	// Feeder is unchanged: the two Feeders are told apart by position.
	changed := strings.Replace(gpxSample, "<name>Big Oak Stand</name>", "<name>Big Oak Ladder</name>", 1)
	changed = strings.Replace(changed, `lat="39.82500" lon="-98.58500"`, `lat="39.82770" lon="-98.58500"`, 1)
	changed = strings.Replace(changed, `<wpt lat="39.82000" lon="-98.57000"><name>Feeder</name></wpt>`,
		`<wpt lat="39.83300" lon="-98.56800"><name>New Blind</name></wpt>`, 1)

	// A preview reports exactly that and changes nothing.
	r = mustImport(t, s, changed, false, true)
	if !r.Preview || r.Added != 1 || r.Updated != 2 || r.Removed != 1 || r.Unchanged != 1 || r.Total != 4 {
		t.Fatalf("preview: %+v", r)
	}
	if got := names(t, s); got != start {
		t.Fatalf("preview changed the waypoints: %s", got)
	}

	r = mustImport(t, s, changed, false)
	if r.Added != 1 || r.Updated != 2 || r.Removed != 1 || r.Unchanged != 1 || r.Total != 4 {
		t.Fatalf("changed import: %+v", r)
	}
	if strings.Join(r.AddedNames, "|") != "New Blind" || strings.Join(r.RemovedNames, "|") != "Feeder" ||
		strings.Join(r.UpdatedNames, "|") != "Big Oak Stand → Big Oak Ladder|Creek Crossing (moved 300 m)" {
		t.Fatalf("names: %+v", r)
	}
	if got := names(t, s); got != "Big Oak Ladder@39.8315,Creek Crossing@39.8277,Feeder@39.8280,New Blind@39.8330" {
		t.Fatalf("after: %s", got)
	}

	// Renamed in onX with no ID: same spot, new name, so an update, not a delete and an add.
	renamed := strings.Replace(changed, `<wpt lat="39.82800" lon="-98.57500"><name>Feeder</name></wpt>`,
		`<wpt lat="39.82800" lon="-98.57500"><name>North Feeder</name></wpt>`, 1)
	r = mustImport(t, s, renamed, false)
	if r.Added != 0 || r.Removed != 0 || r.Updated != 1 || strings.Join(r.UpdatedNames, "|") != "Feeder → North Feeder" {
		t.Fatalf("rename: %+v", r)
	}

	// A file with only some waypoints: "keep the others" adds and leaves the rest.
	r = mustImport(t, s, kmlSample, true)
	if r.Added != 1 || r.Removed != 0 || r.Kept != 4 || r.Total != 5 {
		t.Fatalf("partial file, keep others: %+v", r)
	}
	// The same file as a full sync deletes everything not in it.
	r = mustImport(t, s, kmlSample, false)
	if r.Unchanged != 1 || r.Removed != 4 || r.Total != 1 {
		t.Fatalf("full sync from a smaller file: %+v", r)
	}
}

func TestWaypointsJoinStands(t *testing.T) {
	s := testDB(t)
	mustImport(t, s, gpxSample, false)
	stands := []standInfo{{Property: "P", Area: "North", Stand: "big oak stand", Lat: 39.8, Lon: -98.6, N: 3}}
	out := s.withWaypoints(context.Background(), stands)
	if len(out) != 4 { // the matched stand, plus Creek Crossing and two Feeders
		t.Fatalf("%d stands: %+v", len(out), out)
	}
	if out[0].Lat != 39.8315 || !out[0].Waypoint || out[0].Area != "North" || out[0].N != 3 {
		t.Fatalf("matched stand should take the waypoint's position and keep its area: %+v", out[0])
	}
	for _, st := range out[1:] {
		if !st.Waypoint || st.Property != "Oak Creek Property" || st.Area != "" {
			t.Fatalf("waypoint stand: %+v", st)
		}
	}
}

// As onX's Web Map really exports: details on one line in <desc>, colour in <extensions>.
const onxSample = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="onX Maps" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="39.82722" lon="-98.58284"><name>Barn</name>
    <desc>name=Barn notes= id=11111111-2222-4333-8444-555555555555 color=rgba(255, 51, 0, 1) icon=Point of Interest</desc>
    <sym>Point of Interest</sym><extensions><color>rgba(255, 51, 0, 1)</color></extensions></wpt>
  <wpt lat="39.82403" lon="-98.57935"><name>Ridge Blind</name>
    <desc>name=Ridge Blind notes=Faces the north
food plot id=22222222-3333-4444-8555-666666666666 color=rgba(255, 51, 0, 1) icon=Blind</desc>
    <sym>Blind</sym></wpt>
</gpx>`

func TestParseOnxDesc(t *testing.T) {
	p, err := parseWaypointFile([]byte(onxSample))
	if err != nil {
		t.Fatal(err)
	}
	b, c := p.Waypoints[0], p.Waypoints[1]
	if b.Notes != "" || b.SourceID != "11111111-2222-4333-8444-555555555555" || b.Icon != "Point of Interest" || b.Color != "rgba(255, 51, 0, 1)" {
		t.Fatalf("barn: %+v", b)
	}
	if c.Notes != "Faces the north food plot" || c.SourceID != "22222222-3333-4444-8555-666666666666" || c.Icon != "Blind" {
		t.Fatalf("blind: %+v", c)
	}
}

func TestCleanOnxNotes(t *testing.T) {
	s := testDB(t)
	ctx := context.Background()
	// As imported before the fix: the whole onX line as notes, no ID.
	if _, err := s.db.Exec(`INSERT INTO waypoints (name, lat, lon, notes, icon, color, imported_by, imported_at)
		VALUES ('Barn', 39.82722, -98.58284, 'name=Barn notes= id=11111111-2222-4333-8444-555555555555 color=rgba(255, 51, 0, 1) icon=Point of Interest',
		'Point of Interest', 'rgba(255, 51, 0, 1)', 'alice', '2026-10-21T17:53:00Z')`); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ { // twice: it must be safe to run at every start
		if err := cleanOnxNotes(ctx, s.db); err != nil {
			t.Fatal(err)
		}
	}
	wps, _ := listWaypoints(ctx, s.db)
	if wps[0].Notes != "" || wps[0].SourceID != "11111111-2222-4333-8444-555555555555" {
		t.Fatalf("after cleaning: %+v", wps[0])
	}
	// The next import matches it by onX ID: Barn unchanged, Ridge Blind added.
	r := mustImport(t, s, onxSample, true)
	if r.Unchanged != 1 || r.Added != 1 || r.Updated != 0 {
		t.Fatalf("re-import: %+v", r)
	}
}

// The bird species suggestions include species from past bird hunts (the
// query joins bird_bag and hunts, which both have a species column).
func TestSuggestBirdSpeciesFromHistory(t *testing.T) {
	s := testDB(t)
	if _, err := s.db.Exec(`INSERT INTO hunts (id, kind, harvested_at, created_at, updated_at) VALUES (1, 'waterfowl', '2026-11-20T07:00', 'x', 'x')`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`INSERT INTO bird_bag (hunt_id, position, species, count) VALUES (1, 0, 'Test Teal', 3)`); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("GET", "/api/suggest", nil)
	r = r.WithContext(context.WithValue(r.Context(), principalKey, &Principal{Name: "alice", Role: "rw"}))
	w := httptest.NewRecorder()
	s.handleSuggest(w, r)
	var out struct{ Species map[string][]string }
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Species["waterfowl"]) == 0 || out.Species["waterfowl"][0] != "Test Teal" {
		t.Fatalf("waterfowl species: %v", out.Species["waterfowl"])
	}
	if slices.Contains(out.Species["dove"], "Test Teal") {
		t.Fatalf("dove species include a waterfowl hunt's: %v", out.Species["dove"])
	}
}

func TestLandmarkWaypoints(t *testing.T) {
	s := testDB(t)
	mustImport(t, s, onxSample, false)
	got := map[string]bool{}
	for _, st := range s.withWaypoints(context.Background(), nil) {
		got[st.Stand] = st.Landmark
	}
	if !got["Barn"] || got["Ridge Blind"] {
		t.Fatalf("landmarks: %v (Barn is a point of interest; Ridge Blind is a blind)", got)
	}
}
