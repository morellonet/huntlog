package main

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const combinedOnxKML = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
<Document>
  <name>Pine Creek Property</name>
  <Style id="borderStyle">
    <LineStyle><color>ff00c8ff</color><width>3</width></LineStyle>
    <PolyStyle><color>3300c8ff</color><fill>1</fill></PolyStyle>
  </Style>
  <Style id="trailStyle">
    <LineStyle><color>ffff8800</color><width>2</width></LineStyle>
  </Style>
  <Folder>
    <name>Stands</name>
    <Placemark>
      <name>Creek Bottom Box</name>
      <description>name=Creek Bottom Box notes=Best on NW wind id=wp-onx-1 color=rgba(255, 51, 0, 1) icon=Blind</description>
      <Point><coordinates>-98.5815,39.8255,0</coordinates></Point>
    </Placemark>
    <Placemark id="wp-2">
      <name>Main Gate</name>
      <ExtendedData>
        <Data name="icon"><value>Gate</value></Data>
        <Data name="color"><value>#5A6B7C</value></Data>
      </ExtendedData>
      <Point><coordinates>-98.5785,39.8225,0</coordinates></Point>
    </Placemark>
  </Folder>
  <Folder>
    <name>Access</name>
    <Placemark>
      <name>North ATV Trail</name>
      <description>name=North ATV Trail notes=Main ridge road id=tr-onx-1 color=#00ccff style=dashed weight=3</description>
      <styleUrl>#trailStyle</styleUrl>
      <LineString>
        <coordinates>-98.5820,39.8220,0 -98.5810,39.8250,0 -98.5800,39.8280,0</coordinates>
      </LineString>
    </Placemark>
  </Folder>
  <Folder>
    <name>Boundaries</name>
    <Placemark id="bd-1">
      <name>Main Lease Boundary</name>
      <description>400 acre lease perimeter</description>
      <styleUrl>#borderStyle</styleUrl>
      <Polygon>
        <outerBoundaryIs><LinearRing>
          <coordinates>
            -98.5850,39.8200,0 -98.5750,39.8200,0 -98.5750,39.8300,0 -98.5850,39.8300,0 -98.5850,39.8200,0
          </coordinates>
        </LinearRing></outerBoundaryIs>
      </Polygon>
    </Placemark>
  </Folder>
</Document>
</kml>`

const gpxWithTracks = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="onX Maps" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="39.8260" lon="-98.5800"><name>Oak Stand</name><sym>Tree Stand</sym></wpt>
  <trk>
    <name>Creek Access Trail</name>
    <trkseg>
      <trkpt lat="39.8210" lon="-98.5810"/>
      <trkpt lat="39.8240" lon="-98.5805"/>
      <trkpt lat="39.8260" lon="-98.5800"/>
    </trkseg>
  </trk>
  <trk>
    <name>North Tract Perimeter</name>
    <trkseg>
      <trkpt lat="39.8200" lon="-98.5850"/>
      <trkpt lat="39.8200" lon="-98.5760"/>
      <trkpt lat="39.8280" lon="-98.5760"/>
      <trkpt lat="39.8280" lon="-98.5850"/>
      <trkpt lat="39.8200" lon="-98.5850"/>
    </trkseg>
  </trk>
</gpx>`

func TestParseMapFileKMLAndKMZ(t *testing.T) {
	p, err := parseMapFile([]byte(combinedOnxKML), true)
	if err != nil {
		t.Fatal(err)
	}
	if p.Format != "KML" || len(p.Waypoints) != 2 || len(p.Trails) != 1 || len(p.Borders) != 1 {
		t.Fatalf("unexpected parse counts: format=%s wp=%d tr=%d bd=%d", p.Format, len(p.Waypoints), len(p.Trails), len(p.Borders))
	}
	if p.Waypoints[0].SourceID != "wp-onx-1" || p.Waypoints[0].Icon != "Blind" || p.Waypoints[0].Notes != "Best on NW wind" {
		t.Fatalf("waypoint 0: %+v", p.Waypoints[0])
	}
	if p.Waypoints[1].Icon != "Gate" || p.Waypoints[1].Color != "#5A6B7C" {
		t.Fatalf("waypoint 1: %+v", p.Waypoints[1])
	}
	tr := p.Trails[0]
	if tr.Name != "North ATV Trail" || tr.SourceID != "tr-onx-1" || tr.LineStyle != "dashed" || tr.Color != "#00ccff" {
		t.Fatalf("trail: %+v", tr)
	}
	bd := p.Borders[0]
	if bd.Name != "Main Lease Boundary" || bd.Kind != "border" || bd.Color != "#ffc800" || bd.FillOpacity != 0.2 {
		t.Fatalf("border: %+v", bd)
	}

	// Verify KMZ wrapper produces identical data
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	f, _ := zw.Create("doc.kml")
	f.Write([]byte(combinedOnxKML))
	zw.Close()
	kmz, err := parseMapFile(buf.Bytes(), true)
	if err != nil || kmz.Format != "KMZ" || len(kmz.Waypoints) != 2 || len(kmz.Trails) != 1 || len(kmz.Borders) != 1 {
		t.Fatalf("kmz: err=%v %+v", err, kmz)
	}
}

func TestParseMapFileGPXTracksAndClosedBorders(t *testing.T) {
	p, err := parseMapFile([]byte(gpxWithTracks), true)
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Waypoints) != 1 || len(p.Trails) != 1 || len(p.Borders) != 1 {
		t.Fatalf("gpxClosedAsBorder=true: wp=%d tr=%d bd=%d", len(p.Waypoints), len(p.Trails), len(p.Borders))
	}
	if p.Trails[0].Name != "Creek Access Trail" || p.Borders[0].Name != "North Tract Perimeter" {
		t.Fatalf("names: trail=%q border=%q", p.Trails[0].Name, p.Borders[0].Name)
	}

	p2, err := parseMapFile([]byte(gpxWithTracks), false)
	if err != nil {
		t.Fatal(err)
	}
	if len(p2.Trails) != 2 || len(p2.Borders) != 0 {
		t.Fatalf("gpxClosedAsBorder=false: tr=%d bd=%d", len(p2.Trails), len(p2.Borders))
	}
}

func TestImportMapDataSyncAndScopeIsolation(t *testing.T) {
	s := testDB(t)
	ctx := context.Background()

	p, err := parseMapFile([]byte(combinedOnxKML), true)
	if err != nil {
		t.Fatal(err)
	}

	// Preview changes nothing
	prev, err := importMapData(ctx, s.db, p, "all", "admin", false, true)
	if err != nil {
		t.Fatal(err)
	}
	if !prev.Preview || prev.Waypoints.Added != 2 || prev.Trails.Added != 1 || prev.Borders.Added != 1 {
		t.Fatalf("preview: %+v", prev)
	}
	if wps, _ := listWaypoints(ctx, s.db); len(wps) != 0 {
		t.Fatalf("preview mutated waypoints: %d", len(wps))
	}
	if feats, _ := listMapFeatures(ctx, s.db, ""); len(feats) != 0 {
		t.Fatalf("preview mutated map_features: %d", len(feats))
	}

	// Apply full import
	res, err := importMapData(ctx, s.db, p, "all", "admin", false, false)
	if err != nil {
		t.Fatal(err)
	}
	if res.Waypoints.Total != 2 || res.Trails.Total != 1 || res.Borders.Total != 1 {
		t.Fatalf("apply: %+v", res)
	}

	// Re-import is idempotent
	res2, err := importMapData(ctx, s.db, p, "all", "admin", false, false)
	if err != nil {
		t.Fatal(err)
	}
	if res2.Waypoints.Unchanged != 2 || res2.Trails.Unchanged != 1 || res2.Borders.Unchanged != 1 {
		t.Fatalf("idempotent re-import: %+v", res2)
	}

	// Verify computed metrics (length & border acreage)
	feats, err := listMapFeatures(ctx, s.db, "")
	if err != nil || len(feats) != 2 {
		t.Fatalf("listMapFeatures: err=%v len=%d", err, len(feats))
	}
	for _, f := range feats {
		if f.LengthM <= 0 || len(f.BBox) != 4 {
			t.Fatalf("missing metrics on %s: %+v", f.Name, f)
		}
		if f.Kind == "border" && f.AreaSqM < 500000 {
			t.Fatalf("expected large polygon area for border, got %f", f.AreaSqM)
		}
	}

	// Scope-isolated trail import does not touch waypoints or borders
	gpx, _ := parseMapFile([]byte(gpxWithTracks), false)
	trOnly, err := importMapData(ctx, s.db, gpx, "trails", "admin", false, false)
	if err != nil {
		t.Fatal(err)
	}
	if trOnly.Waypoints != nil || trOnly.Borders != nil || trOnly.Trails.Total != 2 {
		t.Fatalf("trails-only scope: %+v", trOnly)
	}
	if wps, _ := listWaypoints(ctx, s.db); len(wps) != 2 {
		t.Fatalf("waypoints altered by trails-only import: %d", len(wps))
	}
	if bds, _ := listMapFeatures(ctx, s.db, "border"); len(bds) != 1 {
		t.Fatalf("borders altered by trails-only import: %d", len(bds))
	}
}

func TestMapAPIAdminRBACAndCRUD(t *testing.T) {
	s, h, _, _ := setupAdminTestServer(t, "alice admin-pass admin\nbob writer-pass writer\ncarol reader-pass reader\n", false)

	adminCookie, _ := loginAs(t, h, "alice", "admin-pass")
	writerCookie, _ := loginAs(t, h, "bob", "writer-pass")
	readerCookie, _ := loginAs(t, h, "carol", "reader-pass")

	doJSON := func(method, path string, cookie *http.Cookie, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Origin", s.cfg.BaseURL)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		return rr
	}

	// Anonymous cannot read map features
	if rr := doJSON("GET", "/api/map-features", nil, ""); rr.Code != http.StatusUnauthorized {
		t.Fatalf("anon GET /api/map-features: got %d, want 401", rr.Code)
	}
	// Reader & Writer can read map features
	for _, c := range []*http.Cookie{readerCookie, writerCookie, adminCookie} {
		if rr := doJSON("GET", "/api/map-features", c, ""); rr.Code != http.StatusOK {
			t.Fatalf("member GET /api/map-features: got %d, want 200", rr.Code)
		}
	}

	// Writer & Reader are forbidden from creating waypoints or importing map data
	wpBody := `{"name":"Manual Stand","lat":39.825,"lon":-98.581,"icon":"Tree Stand","color":"#D95D2E"}`
	if rr := doJSON("POST", "/api/waypoints", writerCookie, wpBody); rr.Code != http.StatusForbidden {
		t.Fatalf("writer POST /api/waypoints: got %d, want 403", rr.Code)
	}
	if rr := doJSON("POST", "/api/waypoints", readerCookie, wpBody); rr.Code != http.StatusForbidden {
		t.Fatalf("reader POST /api/waypoints: got %d, want 403", rr.Code)
	}

	// Admin creates, updates, and deletes a manual waypoint
	rr := doJSON("POST", "/api/waypoints", adminCookie, wpBody)
	if rr.Code != http.StatusCreated {
		t.Fatalf("admin POST /api/waypoints: got %d %s", rr.Code, rr.Body.String())
	}
	var created Waypoint
	if err := json.Unmarshal(rr.Body.Bytes(), &created); err != nil || created.ID == 0 {
		t.Fatalf("decode created waypoint: %v %s", err, rr.Body.String())
	}
	rr = doJSON("PUT", "/api/waypoints/"+itoa64(created.ID), adminCookie, `{"name":"Manual Ladder","lat":39.826,"lon":-98.582,"icon":"Ladder Stand","notes":"Updated"}`)
	if rr.Code != http.StatusOK {
		t.Fatalf("admin PUT /api/waypoints: got %d %s", rr.Code, rr.Body.String())
	}
	rr = doJSON("DELETE", "/api/waypoints/"+itoa64(created.ID), adminCookie, "")
	if rr.Code != http.StatusNoContent {
		t.Fatalf("admin DELETE /api/waypoints: got %d", rr.Code)
	}

	// Admin imports combined KML via POST /api/map/import
	var mb bytes.Buffer
	mw := multipart.NewWriter(&mb)
	fw, _ := mw.CreateFormFile("file", "property.kml")
	fw.Write([]byte(combinedOnxKML))
	mw.WriteField("scope", "all")
	mw.Close()

	// Writer blocked from /api/map/import
	reqW := httptest.NewRequest("POST", "/api/map/import", bytes.NewReader(mb.Bytes()))
	reqW.Header.Set("Content-Type", mw.FormDataContentType())
	reqW.Header.Set("Origin", s.cfg.BaseURL)
	reqW.AddCookie(writerCookie)
	rrW := httptest.NewRecorder()
	h.ServeHTTP(rrW, reqW)
	if rrW.Code != http.StatusForbidden {
		t.Fatalf("writer POST /api/map/import: got %d, want 403", rrW.Code)
	}

	reqA := httptest.NewRequest("POST", "/api/map/import", bytes.NewReader(mb.Bytes()))
	reqA.Header.Set("Content-Type", mw.FormDataContentType())
	reqA.Header.Set("Origin", s.cfg.BaseURL)
	reqA.AddCookie(adminCookie)
	rrA := httptest.NewRecorder()
	h.ServeHTTP(rrA, reqA)
	if rrA.Code != http.StatusOK {
		t.Fatalf("admin POST /api/map/import: got %d %s", rrA.Code, rrA.Body.String())
	}

	// Admin reclassifies trail -> border and toggles visibility
	feats, _ := listMapFeatures(context.Background(), s.db, "trail")
	if len(feats) != 1 {
		t.Fatalf("expected 1 trail, got %d", len(feats))
	}
	rrU := doJSON("PUT", "/api/map-features/"+itoa64(feats[0].ID), adminCookie, `{"kind":"border","visible":false,"name":"Converted Area"}`)
	if rrU.Code != http.StatusOK {
		t.Fatalf("admin PUT /api/map-features: got %d %s", rrU.Code, rrU.Body.String())
	}
	var updated MapFeature
	_ = json.Unmarshal(rrU.Body.Bytes(), &updated)
	if updated.Kind != "border" || updated.Visible || updated.Name != "Converted Area" {
		t.Fatalf("unexpected updated feature: %+v", updated)
	}

	// Delete map feature
	if rrD := doJSON("DELETE", "/api/map-features/"+itoa64(feats[0].ID), adminCookie, ""); rrD.Code != http.StatusNoContent {
		t.Fatalf("admin DELETE /api/map-features: got %d", rrD.Code)
	}
}

func itoa64(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestGzipMiddleware(t *testing.T) {
	_, h, _, _ := setupAdminTestServer(t, "admin secret123 admin\n", false)
	adminCookie, _ := loginAs(t, h, "admin", "secret123")

	req := httptest.NewRequest("GET", "/api/map-features", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	req.AddCookie(adminCookie)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("GET /api/map-features gzip: got %d", rr.Code)
	}
	if got := rr.Header().Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("expected Content-Encoding: gzip, got %q", got)
	}
	zr, err := gzip.NewReader(rr.Body)
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	defer zr.Close()
	raw, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("read gunzipped body: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal gunzipped JSON: %v (body=%q)", err, string(raw))
	}
	if _, ok := out["features"]; !ok {
		t.Fatalf("expected features key in response, got %v", out)
	}

	// Non-compressible paths must skip gzip
	if shouldCompressPath("/photos/abc/small") || shouldCompressPath("/api/export/takeout") || shouldCompressPath("/s/v1/assets/icons/icon.png") {
		t.Fatalf("expected binary/archive paths to skip gzip")
	}
	if !shouldCompressPath("/api/map-features") || !shouldCompressPath("/s/v1/js/maps.js") {
		t.Fatalf("expected JSON and JS paths to be compressible")
	}
}
