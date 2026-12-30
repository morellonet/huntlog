package main

import "testing"

// FuzzParseWaypointFile: any bytes must parse or fail cleanly, never panic,
// and every waypoint returned must have usable coordinates.
func FuzzParseWaypointFile(f *testing.F) {
	f.Add([]byte(gpxSample))
	f.Add([]byte(kmlSample))
	f.Add([]byte(`<gpx><wpt lat="91" lon="0"/><wpt lat="x" lon="y"/></gpx>`))
	f.Add([]byte("PK\x03\x04garbage"))
	f.Fuzz(func(t *testing.T, data []byte) {
		p, err := parseWaypointFile(data)
		if err != nil {
			return
		}
		for _, w := range p.Waypoints {
			if w.Lat < -90 || w.Lat > 90 || w.Lon < -180 || w.Lon > 180 {
				t.Fatalf("bad coordinates %+v", w)
			}
		}
	})
}

func FuzzParseMapFile(f *testing.F) {
	f.Add([]byte(combinedOnxKML))
	f.Add([]byte(gpxWithTracks))
	f.Add([]byte(`<kml><Placemark><Polygon><outerBoundaryIs><LinearRing><coordinates>0,0 1,1</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark></kml>`))
	f.Add([]byte("PK\x03\x04garbage"))
	f.Fuzz(func(t *testing.T, data []byte) {
		p, err := parseMapFile(data, true)
		if err != nil {
			return
		}
		for _, w := range p.Waypoints {
			if w.Lat < -90 || w.Lat > 90 || w.Lon < -180 || w.Lon > 180 {
				t.Fatalf("bad waypoint coordinates %+v", w)
			}
		}
	})
}
