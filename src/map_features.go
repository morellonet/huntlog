package main

// Property map features: trails (lines/tracks/routes) and borders (polygons/areas)
// imported from onX Maps GPX, KML, or KMZ exports, plus manual waypoint & feature CRUD.

import (
	"archive/zip"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	featureSamePlaceM = 50.0
	featureRenamedM   = 15.0
	gpxClosedRingMaxM = 150.0
)

type MapFeature struct {
	ID          int64           `json:"id"`
	Kind        string          `json:"kind"` // "trail" | "border"
	Name        string          `json:"name"`
	Geometry    json.RawMessage `json:"geometry"`
	Notes       string          `json:"notes"`
	Folder      string          `json:"folder"`
	Color       string          `json:"color"`
	LineStyle   string          `json:"lineStyle"` // solid | dashed | dotted
	LineWeight  int             `json:"lineWeight"`
	FillOpacity float64         `json:"fillOpacity"`
	Visible     bool            `json:"visible"`
	SourceID    string          `json:"-"`
	ImportedBy  string          `json:"importedBy"`
	ImportedAt  string          `json:"importedAt"`
	LengthM     float64         `json:"lengthM,omitempty"`
	AreaSqM     float64         `json:"areaSqM,omitempty"`
	BBox        []float64       `json:"bbox,omitempty"` // [minLat, minLon, maxLat, maxLon]
}

type geoGeometry struct {
	Type        string          `json:"type"`
	Coordinates json.RawMessage `json:"coordinates"`
}

type parsedMapFile struct {
	Format    string
	Waypoints []Waypoint
	Trails    []MapFeature
	Borders   []MapFeature
	Invalid   int
}

type layerImportResult struct {
	Added        int      `json:"added"`
	Updated      int      `json:"updated"`
	Unchanged    int      `json:"unchanged"`
	Removed      int      `json:"removed"`
	Kept         int      `json:"kept"`
	Total        int      `json:"total"`
	AddedNames   []string `json:"addedNames"`
	UpdatedNames []string `json:"updatedNames"`
	RemovedNames []string `json:"removedNames"`
}

type mapImportResult struct {
	Format    string             `json:"format"`
	Scope     string             `json:"scope"`
	Preview   bool               `json:"preview"`
	Invalid   int                `json:"invalid"`
	Waypoints *importResult      `json:"waypoints,omitempty"`
	Trails    *layerImportResult `json:"trails,omitempty"`
	Borders   *layerImportResult `json:"borders,omitempty"`
}

// --- KML styling & onX description helpers ----------------------------------

type kmlStyle struct {
	lineColor   string
	lineWeight  int
	polyColor   string
	fillOpacity float64
	hasFill     bool
	iconColor   string
}

// kmlColorToCSS converts KML's aabbggrr hex color to a CSS hex or rgba string.
func kmlColorToCSS(raw string) (string, float64) {
	s := strings.TrimPrefix(strings.TrimSpace(raw), "#")
	if len(s) != 8 {
		return "", 0
	}
	v, err := strconv.ParseUint(s, 16, 32)
	if err != nil {
		return "", 0
	}
	a := float64((v>>24)&0xff) / 255.0
	b := (v >> 16) & 0xff
	g := (v >> 8) & 0xff
	r := v & 0xff
	return fmt.Sprintf("#%02x%02x%02x", r, g, b), math.Round(a*100) / 100
}

func collectKMLStyles(root *xnode) map[string]kmlStyle {
	styles := map[string]kmlStyle{}
	styleMaps := map[string]string{}

	var walk func(n *xnode)
	walk = func(n *xnode) {
		switch n.local() {
		case "style":
			id := strings.TrimPrefix(n.attr("id"), "#")
			if id != "" {
				var st kmlStyle
				for i := range n.Kids {
					k := &n.Kids[i]
					switch k.local() {
					case "linestyle":
						if c, _ := kmlColorToCSS(k.child("color")); c != "" {
							st.lineColor = c
						}
						if w, err := strconv.ParseFloat(k.child("width"), 64); err == nil && w > 0 {
							st.lineWeight = int(math.Round(w))
						}
					case "polystyle":
						if c, op := kmlColorToCSS(k.child("color")); c != "" {
							st.polyColor = c
							st.fillOpacity = op
						}
						if f := k.child("fill"); f == "0" {
							st.fillOpacity = 0
							st.hasFill = true
						} else if f == "1" {
							st.hasFill = true
						}
					case "iconstyle":
						if c, _ := kmlColorToCSS(k.child("color")); c != "" {
							st.iconColor = c
						}
					}
				}
				styles[id] = st
			}
		case "stylemap":
			id := strings.TrimPrefix(n.attr("id"), "#")
			if id != "" {
				for i := range n.Kids {
					p := &n.Kids[i]
					if p.local() == "pair" && strings.EqualFold(p.child("key"), "normal") {
						u := strings.TrimPrefix(p.child("styleurl"), "#")
						if u != "" {
							styleMaps[id] = u
						}
					}
				}
			}
		}
		for i := range n.Kids {
			walk(&n.Kids[i])
		}
	}
	walk(root)
	for smID, target := range styleMaps {
		if st, ok := styles[target]; ok {
			styles[smID] = st
		}
	}
	return styles
}

// onX lines/shapes often place key=value pairs in description/desc, e.g.
// "name=North Road notes=ATV trail id=1111-... color=rgba(255, 200, 0, 1) style=dashed weight=3"
var (
	onxFeatIDRe     = regexp.MustCompile(`\bid=([0-9A-Za-z-]+)`)
	onxFeatColorRe  = regexp.MustCompile(`\bcolor=(rgba?\([^)]+\)|#[0-9A-Fa-f]{3,8}|[A-Za-z]+)`)
	onxFeatStyleRe  = regexp.MustCompile(`\b(?:line_)?style=(solid|dashed|dotted)\b`)
	onxFeatWeightRe = regexp.MustCompile(`\b(?:line_)?weight=(\d+)\b`)
	onxFeatNotesRe  = regexp.MustCompile(`(?s)^\s*name=.*?\s+notes=(.*?)\s+\bid=[0-9A-Za-z-]+`)
)

func applyOnxFeatureDesc(f MapFeature) MapFeature {
	desc := f.Notes
	if m := onxFeatNotesRe.FindStringSubmatch(desc); m != nil {
		f.Notes = strings.TrimSpace(m[1])
		if f.SourceID == "" {
			if idm := onxFeatIDRe.FindStringSubmatch(desc); idm != nil {
				f.SourceID = idm[1]
			}
		}
		if f.Color == "" {
			if cm := onxFeatColorRe.FindStringSubmatch(desc); cm != nil {
				f.Color = strings.TrimSpace(cm[1])
			}
		}
		if f.LineStyle == "" {
			if sm := onxFeatStyleRe.FindStringSubmatch(desc); sm != nil {
				f.LineStyle = strings.ToLower(sm[1])
			}
		}
		if f.LineWeight == 0 {
			if wm := onxFeatWeightRe.FindStringSubmatch(desc); wm != nil {
				if n, err := strconv.Atoi(wm[1]); err == nil && n > 0 && n <= 12 {
					f.LineWeight = n
				}
			}
		}
	}
	return f
}

func kmlExtData(n *xnode) map[string]string {
	out := map[string]string{}
	var walk func(x *xnode)
	walk = func(x *xnode) {
		switch x.local() {
		case "data":
			name := strings.ToLower(x.attr("name"))
			val := x.child("value")
			if name != "" && val != "" {
				out[name] = val
			}
		case "simpledata":
			name := strings.ToLower(x.attr("name"))
			val := strings.TrimSpace(x.Text)
			if name != "" && val != "" {
				out[name] = val
			}
		}
		for i := range x.Kids {
			walk(&x.Kids[i])
		}
	}
	for i := range n.Kids {
		if n.Kids[i].local() == "extendeddata" {
			walk(&n.Kids[i])
		}
	}
	return out
}

// --- coordinate & GeoJSON helpers -------------------------------------------

// parseKMLCoords parses whitespace-separated "lon,lat[,alt]" tuples into GeoJSON [lon, lat] pairs.
func parseKMLCoords(raw string) [][2]float64 {
	fields := strings.Fields(raw)
	pts := make([][2]float64, 0, len(fields))
	for _, tok := range fields {
		parts := strings.Split(tok, ",")
		if len(parts) < 2 {
			continue
		}
		lat, lon, ok := coord(parts[1], parts[0])
		if !ok {
			continue
		}
		p := [2]float64{round6(lon), round6(lat)}
		if len(pts) > 0 && pts[len(pts)-1] == p {
			continue
		}
		pts = append(pts, p)
	}
	return pts
}

func round6(v float64) float64 { return math.Round(v*1e6) / 1e6 }

func closeRing(pts [][2]float64) [][2]float64 {
	if len(pts) < 3 {
		return nil
	}
	out := make([][2]float64, len(pts))
	copy(out, pts)
	if out[0] != out[len(out)-1] {
		out = append(out, out[0])
	}
	if len(out) < 4 {
		return nil
	}
	return out
}

func isClosedLoop(pts [][2]float64) bool {
	if len(pts) < 4 {
		return false
	}
	first, last := pts[0], pts[len(pts)-1]
	return metresBetween(first[1], first[0], last[1], last[0]) <= gpxClosedRingMaxM
}

func encodeLineGeometry(lines [][][2]float64) (json.RawMessage, bool) {
	valid := make([][][2]float64, 0, len(lines))
	for _, ln := range lines {
		if len(ln) >= 2 {
			valid = append(valid, ln)
		}
	}
	if len(valid) == 0 {
		return nil, false
	}
	var payload any
	if len(valid) == 1 {
		payload = map[string]any{"type": "LineString", "coordinates": valid[0]}
	} else {
		payload = map[string]any{"type": "MultiLineString", "coordinates": valid}
	}
	b, err := json.Marshal(payload)
	return json.RawMessage(b), err == nil
}

func encodePolyGeometry(polys [][][][2]float64) (json.RawMessage, bool) {
	valid := make([][][][2]float64, 0, len(polys))
	for _, poly := range polys {
		if len(poly) == 0 {
			continue
		}
		outer := closeRing(poly[0])
		if outer == nil {
			continue
		}
		rings := [][][2]float64{outer}
		for _, hole := range poly[1:] {
			if r := closeRing(hole); r != nil {
				rings = append(rings, r)
			}
		}
		valid = append(valid, rings)
	}
	if len(valid) == 0 {
		return nil, false
	}
	var payload any
	if len(valid) == 1 {
		payload = map[string]any{"type": "Polygon", "coordinates": valid[0]}
	} else {
		payload = map[string]any{"type": "MultiPolygon", "coordinates": valid}
	}
	b, err := json.Marshal(payload)
	return json.RawMessage(b), err == nil
}

// --- parsing GPX / KML / KMZ into waypoints + trails + borders --------------

func parseMapFile(data []byte, gpxClosedAsBorder bool) (*parsedMapFile, error) {
	if bytes.HasPrefix(data, []byte("PK")) {
		zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
		if err != nil {
			return nil, errors.New("This KMZ file can't be opened.")
		}
		for _, f := range zr.File {
			if strings.HasSuffix(strings.ToLower(f.Name), ".kml") {
				rc, err := f.Open()
				if err != nil {
					break
				}
				inner, err := io.ReadAll(io.LimitReader(rc, maxWaypointFile+1))
				rc.Close()
				if err != nil || len(inner) > maxWaypointFile {
					return nil, errors.New("The KML inside this KMZ is too large.")
				}
				p, err := parseMapFile(inner, gpxClosedAsBorder)
				if p != nil {
					p.Format = "KMZ"
				}
				return p, err
			}
		}
		return nil, errors.New("This KMZ file has no KML inside.")
	}
	var root xnode
	dec := xml.NewDecoder(bytes.NewReader(data))
	dec.Strict = false
	if err := dec.Decode(&root); err != nil {
		return nil, errors.New("This isn't a GPX or KML file (it couldn't be read as XML).")
	}
	switch root.local() {
	case "gpx":
		return parseGPXMap(&root, gpxClosedAsBorder), nil
	case "kml":
		p := &parsedMapFile{Format: "KML"}
		styles := collectKMLStyles(&root)
		walkKMLMap(&root, "", styles, p)
		return p, nil
	}
	return nil, fmt.Errorf("This is an XML file, but not GPX or KML (it starts with <%s>).", root.XMLName.Local)
}

func parseGPXMap(root *xnode, gpxClosedAsBorder bool) *parsedMapFile {
	p := &parsedMapFile{Format: "GPX"}
	for i := range root.Kids {
		k := &root.Kids[i]
		switch k.local() {
		case "wpt":
			lat, lon, ok := coord(k.attr("lat"), k.attr("lon"))
			if !ok {
				p.Invalid++
				continue
			}
			var ext xnode
			for j := range k.Kids {
				if k.Kids[j].local() == "extensions" {
					ext = k.Kids[j]
				}
			}
			notes := k.child("desc")
			if notes == "" {
				notes = k.child("cmt")
			}
			icon := ext.deep("icon", "symbol")
			if icon == "" {
				icon = k.child("sym")
			}
			p.Waypoints = append(p.Waypoints, withOnx(Waypoint{
				Name: k.child("name"), Lat: lat, Lon: lon, Notes: plainText(notes),
				Folder: ext.deep("folder", "foldername", "category"), Icon: icon,
				Color: ext.deep("color", "colour"), SourceID: ext.deep("id", "uuid", "guid"),
			}))

		case "trk", "rte":
			var ext xnode
			for j := range k.Kids {
				if k.Kids[j].local() == "extensions" {
					ext = k.Kids[j]
				}
			}
			var segs [][][2]float64
			if k.local() == "trk" {
				for j := range k.Kids {
					if k.Kids[j].local() != "trkseg" {
						continue
					}
					var seg [][2]float64
					for m := range k.Kids[j].Kids {
						pt := &k.Kids[j].Kids[m]
						if pt.local() != "trkpt" {
							continue
						}
						if lat, lon, ok := coord(pt.attr("lat"), pt.attr("lon")); ok {
							pair := [2]float64{round6(lon), round6(lat)}
							if len(seg) == 0 || seg[len(seg)-1] != pair {
								seg = append(seg, pair)
							}
						}
					}
					if len(seg) >= 2 {
						segs = append(segs, seg)
					}
				}
			} else {
				var seg [][2]float64
				for j := range k.Kids {
					pt := &k.Kids[j]
					if pt.local() != "rtept" {
						continue
					}
					if lat, lon, ok := coord(pt.attr("lat"), pt.attr("lon")); ok {
						pair := [2]float64{round6(lon), round6(lat)}
						if len(seg) == 0 || seg[len(seg)-1] != pair {
							seg = append(seg, pair)
						}
					}
				}
				if len(seg) >= 2 {
					segs = append(segs, seg)
				}
			}
			if len(segs) == 0 {
				p.Invalid++
				continue
			}
			notes := k.child("desc")
			if notes == "" {
				notes = k.child("cmt")
			}
			feat := applyOnxFeatureDesc(MapFeature{
				Name:       k.child("name"),
				Notes:      plainText(notes),
				Folder:     ext.deep("folder", "foldername", "category"),
				Color:      ext.deep("color", "colour"),
				LineStyle:  strings.ToLower(ext.deep("style", "line_style")),
				SourceID:   ext.deep("id", "uuid", "guid"),
				Visible:    true,
			})
			if w, err := strconv.Atoi(ext.deep("weight", "line_weight")); err == nil && w > 0 && w <= 12 {
				feat.LineWeight = w
			}
			if gpxClosedAsBorder && len(segs) == 1 && isClosedLoop(segs[0]) {
				if geom, ok := encodePolyGeometry([][][][2]float64{{segs[0]}}); ok {
					feat.Kind = "border"
					feat.Geometry = geom
					p.Borders = append(p.Borders, feat)
					continue
				}
			}
			if geom, ok := encodeLineGeometry(segs); ok {
				feat.Kind = "trail"
				feat.Geometry = geom
				p.Trails = append(p.Trails, feat)
			} else {
				p.Invalid++
			}
		}
	}
	return p
}

func extractKMLPolygon(n *xnode) [][][2]float64 {
	var rings [][][2]float64
	var outer [][2]float64
	var holes [][][2]float64
	for i := range n.Kids {
		k := &n.Kids[i]
		switch k.local() {
		case "outerboundaryis":
			if coords := k.deep("coordinates"); coords != "" {
				outer = parseKMLCoords(coords)
			}
		case "innerboundaryis":
			if coords := k.deep("coordinates"); coords != "" {
				if r := closeRing(parseKMLCoords(coords)); r != nil {
					holes = append(holes, r)
				}
			}
		}
	}
	if r := closeRing(outer); r != nil {
		rings = append(rings, r)
		rings = append(rings, holes...)
	}
	return rings
}

func collectKMLGeometries(n *xnode, pts *[][2]float64, lines *[][][2]float64, polys *[][][][2]float64) {
	for i := range n.Kids {
		k := &n.Kids[i]
		switch k.local() {
		case "point":
			if p := parseKMLCoords(k.child("coordinates")); len(p) > 0 {
				*pts = append(*pts, p[0])
			}
		case "linestring", "linearring":
			if ln := parseKMLCoords(k.child("coordinates")); len(ln) >= 2 {
				*lines = append(*lines, ln)
			}
		case "track":
			// gx:Track uses <gx:coord>lon lat [alt]</gx:coord>
			var ln [][2]float64
			for j := range k.Kids {
				if k.Kids[j].local() == "coord" {
					parts := strings.Fields(k.Kids[j].Text)
					if len(parts) >= 2 {
						if lat, lon, ok := coord(parts[1], parts[0]); ok {
							pair := [2]float64{round6(lon), round6(lat)}
							if len(ln) == 0 || ln[len(ln)-1] != pair {
								ln = append(ln, pair)
							}
						}
					}
				}
			}
			if len(ln) >= 2 {
				*lines = append(*lines, ln)
			}
		case "polygon":
			if poly := extractKMLPolygon(k); len(poly) > 0 {
				*polys = append(*polys, poly)
			}
		case "multigeometry":
			collectKMLGeometries(k, pts, lines, polys)
		}
	}
}

func walkKMLMap(n *xnode, folder string, styles map[string]kmlStyle, p *parsedMapFile) {
	for i := range n.Kids {
		k := &n.Kids[i]
		switch k.local() {
		case "folder":
			next := k.child("name")
			if next == "" {
				next = folder
			}
			walkKMLMap(k, next, styles, p)
		case "document":
			walkKMLMap(k, folder, styles, p)
		case "placemark":
			var pts [][2]float64
			var lines [][][2]float64
			var polys [][][][2]float64
			collectKMLGeometries(k, &pts, &lines, &polys)
			if len(pts) == 0 && len(lines) == 0 && len(polys) == 0 {
				p.Invalid++
				continue
			}

			ext := kmlExtData(k)
			styleID := strings.TrimPrefix(k.child("styleurl"), "#")
			st := styles[styleID]
			// Inline <Style> inside Placemark overrides referenced style if present.
			for j := range k.Kids {
				if k.Kids[j].local() == "style" {
					inline := collectKMLStyles(&xnode{Kids: []xnode{{XMLName: xml.Name{Local: "Style"}, Attrs: []xml.Attr{{Name: xml.Name{Local: "id"}, Value: "_inline"}}, Kids: k.Kids[j].Kids}}})
					if is, ok := inline["_inline"]; ok {
						if is.lineColor != "" {
							st.lineColor = is.lineColor
						}
						if is.lineWeight > 0 {
							st.lineWeight = is.lineWeight
						}
						if is.polyColor != "" {
							st.polyColor = is.polyColor
							st.fillOpacity = is.fillOpacity
						}
						if is.iconColor != "" {
							st.iconColor = is.iconColor
						}
					}
				}
			}

			id := k.attr("id")
			if id == "" {
				id = ext["id"]
			}
			if id == "" {
				id = k.deep("id", "uuid")
			}
			name := k.child("name")
			desc := plainText(k.child("description"))
			if desc == "" && ext["notes"] != "" {
				desc = plainText(ext["notes"])
			}

			for idx, pt := range pts {
				wID := id
				if len(pts) > 1 && wID != "" {
					wID = fmt.Sprintf("%s#%d", wID, idx+1)
				}
				icon := ext["icon"]
				if icon == "" {
					icon = k.deep("icon")
				}
				color := ext["color"]
				if color == "" {
					color = k.deep("color")
				}
				if color == "" {
					color = st.iconColor
				}
				p.Waypoints = append(p.Waypoints, withOnx(Waypoint{
					Name: name, Lat: pt[1], Lon: pt[0], Notes: desc,
					Folder: folder, Icon: icon, Color: color, SourceID: wID,
				}))
			}

			if len(lines) > 0 {
				if geom, ok := encodeLineGeometry(lines); ok {
					ls := strings.ToLower(ext["line_style"])
					if ls == "" {
						ls = strings.ToLower(ext["style"])
					}
					feat := applyOnxFeatureDesc(MapFeature{
						Kind:       "trail",
						Name:       name,
						Geometry:   geom,
						Notes:      desc,
						Folder:     folder,
						Color:      ext["color"],
						LineStyle:  ls,
						LineWeight: 0,
						Visible:    true,
						SourceID:   id,
					})
					if feat.Color == "" {
						feat.Color = st.lineColor
					}
					if feat.LineWeight == 0 {
						feat.LineWeight = st.lineWeight
					}
					p.Trails = append(p.Trails, feat)
				}
			}

			if len(polys) > 0 {
				if geom, ok := encodePolyGeometry(polys); ok {
					feat := applyOnxFeatureDesc(MapFeature{
						Kind:        "border",
						Name:        name,
						Geometry:    geom,
						Notes:       desc,
						Folder:      folder,
						Color:       ext["color"],
						LineStyle:   strings.ToLower(ext["style"]),
						LineWeight:  0,
						FillOpacity: st.fillOpacity,
						Visible:     true,
						SourceID:    id,
					})
					if feat.Color == "" {
						if st.lineColor != "" {
							feat.Color = st.lineColor
						} else {
							feat.Color = st.polyColor
						}
					}
					if feat.LineWeight == 0 {
						feat.LineWeight = st.lineWeight
					}
					p.Borders = append(p.Borders, feat)
				}
			}
		}
	}
}

// --- geometry metrics & reclassification ------------------------------------

type geomMetrics struct {
	lengthM   float64
	areaSqM   float64
	centroid  [2]float64 // lat, lon
	bbox      []float64  // [minLat, minLon, maxLat, maxLon]
	hasCoords bool
}

func lineLengthM(pts [][2]float64) float64 {
	var total float64
	for i := 1; i < len(pts); i++ {
		total += metresBetween(pts[i-1][1], pts[i-1][0], pts[i][1], pts[i][0])
	}
	return total
}

// ringAreaSqM computes approximate planar area in square meters using local equirectangular projection.
func ringAreaSqM(ring [][2]float64) float64 {
	if len(ring) < 4 {
		return 0
	}
	var latSum float64
	for _, p := range ring {
		latSum += p[1]
	}
	meanLatRad := (latSum / float64(len(ring))) * math.Pi / 180.0
	const r = 6371000.0
	cosLat := math.Cos(meanLatRad)
	var sum float64
	for i := 0; i < len(ring)-1; i++ {
		x1 := ring[i][0] * math.Pi / 180.0 * r * cosLat
		y1 := ring[i][1] * math.Pi / 180.0 * r
		x2 := ring[i+1][0] * math.Pi / 180.0 * r * cosLat
		y2 := ring[i+1][1] * math.Pi / 180.0 * r
		sum += x1*y2 - x2*y1
	}
	return math.Abs(sum) / 2.0
}

func computeGeometryMetrics(raw json.RawMessage) geomMetrics {
	var g geoGeometry
	if err := json.Unmarshal(raw, &g); err != nil {
		return geomMetrics{}
	}
	minLat, minLon := 90.0, 180.0
	maxLat, maxLon := -90.0, -180.0
	var latSum, lonSum float64
	count := 0
	visit := func(p [2]float64) {
		lon, lat := p[0], p[1]
		if lat < minLat {
			minLat = lat
		}
		if lat > maxLat {
			maxLat = lat
		}
		if lon < minLon {
			minLon = lon
		}
		if lon > maxLon {
			maxLon = lon
		}
		latSum += lat
		lonSum += lon
		count++
	}
	var lengthM, areaSqM float64
	switch g.Type {
	case "LineString":
		var pts [][2]float64
		if json.Unmarshal(g.Coordinates, &pts) == nil {
			lengthM = lineLengthM(pts)
			for _, p := range pts {
				visit(p)
			}
		}
	case "MultiLineString":
		var lines [][][2]float64
		if json.Unmarshal(g.Coordinates, &lines) == nil {
			for _, ln := range lines {
				lengthM += lineLengthM(ln)
				for _, p := range ln {
					visit(p)
				}
			}
		}
	case "Polygon":
		var rings [][][2]float64
		if json.Unmarshal(g.Coordinates, &rings) == nil && len(rings) > 0 {
			lengthM = lineLengthM(rings[0])
			areaSqM = ringAreaSqM(rings[0])
			for _, hole := range rings[1:] {
				areaSqM = math.Max(0, areaSqM-ringAreaSqM(hole))
			}
			for _, r := range rings {
				for _, p := range r {
					visit(p)
				}
			}
		}
	case "MultiPolygon":
		var polys [][][][2]float64
		if json.Unmarshal(g.Coordinates, &polys) == nil {
			for _, rings := range polys {
				if len(rings) == 0 {
					continue
				}
				lengthM += lineLengthM(rings[0])
				a := ringAreaSqM(rings[0])
				for _, hole := range rings[1:] {
					a = math.Max(0, a-ringAreaSqM(hole))
				}
				areaSqM += a
				for _, r := range rings {
					for _, p := range r {
						visit(p)
					}
				}
			}
		}
	}
	if count == 0 {
		return geomMetrics{}
	}
	return geomMetrics{
		lengthM:   math.Round(lengthM*10) / 10,
		areaSqM:   math.Round(areaSqM*10) / 10,
		centroid:  [2]float64{latSum / float64(count), lonSum / float64(count)},
		bbox:      []float64{round6(minLat), round6(minLon), round6(maxLat), round6(maxLon)},
		hasCoords: true,
	}
}

// convertFeatureGeometry converts a geometry between trail (LineString/MultiLineString)
// and border (Polygon/MultiPolygon) when an admin reclassifies a feature or imports
// GPX tracks specifically as borders.
func convertFeatureGeometry(targetKind string, raw json.RawMessage) (json.RawMessage, error) {
	var g geoGeometry
	if err := json.Unmarshal(raw, &g); err != nil {
		return nil, errors.New("Invalid feature geometry.")
	}
	switch targetKind {
	case "trail":
		switch g.Type {
		case "LineString", "MultiLineString":
			return raw, nil
		case "Polygon":
			var rings [][][2]float64
			if err := json.Unmarshal(g.Coordinates, &rings); err != nil || len(rings) == 0 {
				return nil, errors.New("Invalid polygon coordinates.")
			}
			out, ok := encodeLineGeometry(rings)
			if !ok {
				return nil, errors.New("Not enough points to convert to a trail.")
			}
			return out, nil
		case "MultiPolygon":
			var polys [][][][2]float64
			if err := json.Unmarshal(g.Coordinates, &polys); err != nil {
				return nil, errors.New("Invalid multipolygon coordinates.")
			}
			var lines [][][2]float64
			for _, poly := range polys {
				lines = append(lines, poly...)
			}
			out, ok := encodeLineGeometry(lines)
			if !ok {
				return nil, errors.New("Not enough points to convert to a trail.")
			}
			return out, nil
		}
	case "border":
		switch g.Type {
		case "Polygon", "MultiPolygon":
			return raw, nil
		case "LineString":
			var pts [][2]float64
			if err := json.Unmarshal(g.Coordinates, &pts); err != nil {
				return nil, errors.New("Invalid line coordinates.")
			}
			out, ok := encodePolyGeometry([][][][2]float64{{pts}})
			if !ok {
				return nil, errors.New("A border needs at least 3 distinct points.")
			}
			return out, nil
		case "MultiLineString":
			var lines [][][2]float64
			if err := json.Unmarshal(g.Coordinates, &lines); err != nil {
				return nil, errors.New("Invalid multiline coordinates.")
			}
			var polys [][][][2]float64
			for _, ln := range lines {
				if len(ln) >= 3 {
					polys = append(polys, [][][2]float64{ln})
				}
			}
			out, ok := encodePolyGeometry(polys)
			if !ok {
				return nil, errors.New("A border needs at least 3 distinct points.")
			}
			return out, nil
		}
	}
	return nil, errors.New("Unsupported map feature kind or geometry.")
}

// --- DB persistence & sync --------------------------------------------------

func listMapFeatures(ctx context.Context, q queryer, kindFilter string) ([]MapFeature, error) {
	query := `SELECT id, kind, name, geometry, notes, folder, color, line_style, line_weight, fill_opacity, visible,
		coalesce(source_id, ''), imported_by, imported_at FROM map_features`
	var args []any
	if kindFilter != "" {
		query += " WHERE kind = ?"
		args = append(args, kindFilter)
	}
	query += " ORDER BY kind, lower(folder), lower(name)"
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []MapFeature{}
	for rows.Next() {
		var f MapFeature
		var geomStr string
		var vis int
		if err := rows.Scan(&f.ID, &f.Kind, &f.Name, &geomStr, &f.Notes, &f.Folder, &f.Color, &f.LineStyle,
			&f.LineWeight, &f.FillOpacity, &vis, &f.SourceID, &f.ImportedBy, &f.ImportedAt); err != nil {
			return nil, err
		}
		f.Geometry = json.RawMessage(geomStr)
		f.Visible = vis != 0
		m := computeGeometryMetrics(f.Geometry)
		f.LengthM = m.lengthM
		if f.Kind == "border" {
			f.AreaSqM = m.areaSqM
		}
		f.BBox = m.bbox
		out = append(out, f)
	}
	return out, rows.Err()
}

func matchMapFeatures(file, existing []MapFeature) []int {
	match := make([]int, len(file))
	for i := range match {
		match[i] = -1
	}
	taken := make([]bool, len(existing))
	pair := func(f, e int) { match[f], taken[e] = e, true }
	lower := func(s string) string { return strings.ToLower(s) }

	fMet := make([]geomMetrics, len(file))
	for i, f := range file {
		fMet[i] = computeGeometryMetrics(f.Geometry)
	}
	eMet := make([]geomMetrics, len(existing))
	for i, x := range existing {
		eMet[i] = computeGeometryMetrics(x.Geometry)
	}

	// 1. Export SourceID
	for f, item := range file {
		if item.SourceID == "" {
			continue
		}
		for e, x := range existing {
			if !taken[e] && x.SourceID == item.SourceID {
				pair(f, e)
				break
			}
		}
	}
	// 2. Same name and close centroid
	for f, item := range file {
		if match[f] >= 0 || !fMet[f].hasCoords {
			continue
		}
		best, bestD := -1, featureSamePlaceM
		for e, x := range existing {
			if taken[e] || !eMet[e].hasCoords || lower(x.Name) != lower(item.Name) {
				continue
			}
			d := metresBetween(eMet[e].centroid[0], eMet[e].centroid[1], fMet[f].centroid[0], fMet[f].centroid[1])
			if d <= bestD {
				best, bestD = e, d
			}
		}
		if best >= 0 {
			pair(f, best)
		}
	}
	// 3. Unique name match
	count := func(list []MapFeature, skip func(int) bool, name string) (n, at int) {
		for i, x := range list {
			if !skip(i) && lower(x.Name) == lower(name) {
				n, at = n+1, i
			}
		}
		return
	}
	for f, item := range file {
		if match[f] >= 0 {
			continue
		}
		nf, _ := count(file, func(i int) bool { return match[i] >= 0 }, item.Name)
		ne, e := count(existing, func(i int) bool { return taken[i] }, item.Name)
		if nf == 1 && ne == 1 {
			pair(f, e)
		}
	}
	// 4. Same location, renamed
	for f := range file {
		if match[f] >= 0 || !fMet[f].hasCoords {
			continue
		}
		best, bestD := -1, featureRenamedM
		for e := range existing {
			if taken[e] || !eMet[e].hasCoords {
				continue
			}
			d := metresBetween(eMet[e].centroid[0], eMet[e].centroid[1], fMet[f].centroid[0], fMet[f].centroid[1])
			if d <= bestD {
				best, bestD = e, d
			}
		}
		if best >= 0 {
			pair(f, best)
		}
	}
	return match
}

func importMapFeaturesTx(ctx context.Context, tx *sql.Tx, kind string, items []MapFeature, user string, keepOthers bool) (*layerImportResult, error) {
	res := &layerImportResult{
		AddedNames: []string{}, UpdatedNames: []string{}, RemovedNames: []string{},
	}
	cleaned := make([]MapFeature, 0, len(items))
	for i, f := range items {
		f.Kind = kind
		f.Name = clip(f.Name, 120)
		if f.Name == "" {
			if kind == "border" {
				f.Name = fmt.Sprintf("Property Border %d", i+1)
			} else {
				f.Name = fmt.Sprintf("Trail %d", i+1)
			}
		}
		f.Notes = clip(f.Notes, 2000)
		f.Folder = clip(f.Folder, 120)
		f.Color = clip(f.Color, 40)
		if f.LineStyle != "solid" && f.LineStyle != "dashed" && f.LineStyle != "dotted" {
			f.LineStyle = ""
		}
		if f.LineWeight < 0 || f.LineWeight > 12 {
			f.LineWeight = 0
		}
		if f.FillOpacity < 0 || f.FillOpacity > 1 {
			f.FillOpacity = 0
		}
		f.Visible = true
		cleaned = append(cleaned, f)
	}

	existing, err := listMapFeatures(ctx, tx, kind)
	if err != nil {
		return nil, err
	}
	match := matchMapFeatures(cleaned, existing)
	now := time.Now().UTC().Format(time.RFC3339)
	inFile := make([]bool, len(existing))

	for i, f := range cleaned {
		src := sql.NullString{String: f.SourceID, Valid: f.SourceID != ""}
		geomStr := string(f.Geometry)
		if match[i] < 0 {
			if _, err := tx.ExecContext(ctx, `INSERT INTO map_features
				(kind, name, geometry, notes, folder, color, line_style, line_weight, fill_opacity, visible, source_id, imported_by, imported_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
				kind, f.Name, geomStr, f.Notes, f.Folder, f.Color, f.LineStyle, f.LineWeight, f.FillOpacity, src, user, now); err != nil {
				return nil, fmt.Errorf("%s %q: %w", kind, f.Name, err)
			}
			res.Added++
			res.AddedNames = addName(res.AddedNames, f.Name)
			continue
		}
		x := existing[match[i]]
		inFile[match[i]] = true
		if x.Name == f.Name && string(x.Geometry) == geomStr && x.Notes == f.Notes &&
			x.Folder == f.Folder && x.Color == f.Color && x.LineStyle == f.LineStyle &&
			x.LineWeight == f.LineWeight && x.FillOpacity == f.FillOpacity && x.SourceID == f.SourceID {
			res.Unchanged++
			continue
		}
		if _, err := tx.ExecContext(ctx, `UPDATE map_features
			SET name=?, geometry=?, notes=?, folder=?, color=?, line_style=?, line_weight=?, fill_opacity=?, source_id=?, imported_by=?, imported_at=?
			WHERE id=?`,
			f.Name, geomStr, f.Notes, f.Folder, f.Color, f.LineStyle, f.LineWeight, f.FillOpacity, src, user, now, x.ID); err != nil {
			return nil, fmt.Errorf("%s %q: %w", kind, f.Name, err)
		}
		res.Updated++
		label := f.Name
		if x.Name != f.Name {
			label = x.Name + " → " + f.Name
		}
		res.UpdatedNames = addName(res.UpdatedNames, label)
	}
	for e, x := range existing {
		if inFile[e] {
			continue
		}
		if keepOthers {
			res.Kept++
			continue
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM map_features WHERE id=?", x.ID); err != nil {
			return nil, err
		}
		res.Removed++
		res.RemovedNames = addName(res.RemovedNames, x.Name)
	}
	if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM map_features WHERE kind=?", kind).Scan(&res.Total); err != nil {
		return nil, err
	}
	return res, nil
}

func importMapData(ctx context.Context, db *sql.DB, p *parsedMapFile, scope, user string, keepOthers, preview bool) (*mapImportResult, error) {
	if scope == "" {
		scope = "all"
	}
	res := &mapImportResult{Format: p.Format, Scope: scope, Preview: preview, Invalid: p.Invalid}

	// When importing specifically into "borders" from a GPX or line-only KML file,
	// convert any lines/tracks in the file to borders so GPX border exports just work.
	borders := p.Borders
	if scope == "borders" && len(borders) == 0 && len(p.Trails) > 0 {
		for _, tr := range p.Trails {
			geom, err := convertFeatureGeometry("border", tr.Geometry)
			if err != nil {
				res.Invalid++
				continue
			}
			tr.Kind = "border"
			tr.Geometry = geom
			borders = append(borders, tr)
		}
	}

	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	if scope == "all" || scope == "waypoints" {
		if scope == "waypoints" || len(p.Waypoints) > 0 || !keepOthers {
			// In combined "all" mode, if the file has no waypoints at all (e.g. a borders-only KML),
			// don't wipe existing waypoints unless the user specifically chose scope="waypoints".
			wpKeep := keepOthers || (scope == "all" && len(p.Waypoints) == 0)
			wpParsed := &parsedFile{Format: p.Format, Waypoints: p.Waypoints, Invalid: p.Invalid}
			wpRes, err := importWaypointsTx(ctx, tx, wpParsed, user, wpKeep)
			if err != nil {
				return nil, err
			}
			wpRes.Preview = preview
			res.Waypoints = wpRes
		}
	}
	if scope == "all" || scope == "trails" {
		trKeep := keepOthers || (scope == "all" && len(p.Trails) == 0)
		trRes, err := importMapFeaturesTx(ctx, tx, "trail", p.Trails, user, trKeep)
		if err != nil {
			return nil, err
		}
		res.Trails = trRes
	}
	if scope == "all" || scope == "borders" {
		bdKeep := keepOthers || (scope == "all" && len(borders) == 0)
		bdRes, err := importMapFeaturesTx(ctx, tx, "border", borders, user, bdKeep)
		if err != nil {
			return nil, err
		}
		res.Borders = bdRes
	}
	if preview {
		return res, nil
	}
	return res, tx.Commit()
}

// --- HTTP handlers ----------------------------------------------------------

func (s *server) handleMapFeatures(w http.ResponseWriter, r *http.Request) {
	feats, err := listMapFeatures(r.Context(), s.db, "")
	if err != nil {
		log.Printf("map_features: %v", err)
		writeErr(w, http.StatusInternalServerError, "Couldn't load trails and borders.")
		return
	}
	trails := []MapFeature{}
	borders := []MapFeature{}
	for _, f := range feats {
		if f.Kind == "border" {
			borders = append(borders, f)
		} else {
			trails = append(trails, f)
		}
	}
	writeJSON(w, map[string]any{"features": feats, "trails": trails, "borders": borders})
}

func (s *server) handleMapImport(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxWaypointFile+64<<10)
	if err := r.ParseMultipartForm(maxWaypointFile); err != nil {
		writeErr(w, http.StatusRequestEntityTooLarge, "That file is too large (8 MB at most). Export fewer items or one folder at a time.")
		return
	}
	defer r.MultipartForm.RemoveAll()
	f, _, err := r.FormFile("file")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "No file in the upload.")
		return
	}
	defer f.Close()
	data, err := io.ReadAll(f)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "Upload interrupted.")
		return
	}
	scope := strings.ToLower(strings.TrimSpace(r.FormValue("scope")))
	switch scope {
	case "", "all", "waypoints", "trails", "borders":
		if scope == "" {
			scope = "all"
		}
	default:
		writeErr(w, http.StatusBadRequest, "Invalid import scope.")
		return
	}
	gpxBorders := r.FormValue("gpxBorders") == "1" || scope == "borders"
	p, err := parseMapFile(data, gpxBorders)
	if err != nil {
		writeErr(w, http.StatusUnprocessableEntity, err.Error())
		return
	}

	hasRelevant := false
	switch scope {
	case "waypoints":
		hasRelevant = len(p.Waypoints) > 0
	case "trails":
		hasRelevant = len(p.Trails) > 0
	case "borders":
		hasRelevant = len(p.Borders) > 0 || len(p.Trails) > 0
	default:
		hasRelevant = len(p.Waypoints) > 0 || len(p.Trails) > 0 || len(p.Borders) > 0
	}
	if !hasRelevant {
		msg := fmt.Sprintf("This %s file has no %s in it.", p.Format, map[string]string{
			"all": "waypoints, trails, or borders", "waypoints": "waypoints", "trails": "trails or tracks", "borders": "borders or polygons",
		}[scope])
		if p.Invalid > 0 {
			msg += fmt.Sprintf(" (%d item(s) had unusable coordinates.)", p.Invalid)
		}
		writeErr(w, http.StatusUnprocessableEntity, msg)
		return
	}

	keep := r.FormValue("keep") == "1"
	preview := r.FormValue("preview") == "1"
	res, err := importMapData(r.Context(), s.db, p, scope, principalFrom(r).Name, keep, preview)
	if err != nil {
		log.Printf("map: import: %v", err)
		writeErr(w, http.StatusInternalServerError, "The import failed; nothing was changed.")
		return
	}
	if !res.Preview {
		details := map[string]any{"format": res.Format, "scope": res.Scope, "keep": keep}
		var parts []string
		if res.Waypoints != nil {
			parts = append(parts, fmt.Sprintf("waypoints +%d/~%d/-%d (%d)", res.Waypoints.Added, res.Waypoints.Updated, res.Waypoints.Removed, res.Waypoints.Total))
			details["waypoints"] = map[string]int{"added": res.Waypoints.Added, "updated": res.Waypoints.Updated, "removed": res.Waypoints.Removed, "total": res.Waypoints.Total}
		}
		if res.Trails != nil {
			parts = append(parts, fmt.Sprintf("trails +%d/~%d/-%d (%d)", res.Trails.Added, res.Trails.Updated, res.Trails.Removed, res.Trails.Total))
			details["trails"] = map[string]int{"added": res.Trails.Added, "updated": res.Trails.Updated, "removed": res.Trails.Removed, "total": res.Trails.Total}
		}
		if res.Borders != nil {
			parts = append(parts, fmt.Sprintf("borders +%d/~%d/-%d (%d)", res.Borders.Added, res.Borders.Updated, res.Borders.Removed, res.Borders.Total))
			details["borders"] = map[string]int{"added": res.Borders.Added, "updated": res.Borders.Updated, "removed": res.Borders.Removed, "total": res.Borders.Total}
		}
		s.audit.LogRequest(r, AuditEvent{
			Category: "waypoint",
			Action:   "map.import",
			Outcome:  "success",
			Target:   &AuditTarget{Type: "map", Label: res.Format},
			Summary:  fmt.Sprintf("Imported %s map data (%s): %s", res.Format, res.Scope, strings.Join(parts, "; ")),
			Details:  details,
		})
	}
	writeJSON(w, res)
}

type waypointInput struct {
	Name   string   `json:"name"`
	Lat    *float64 `json:"lat"`
	Lon    *float64 `json:"lon"`
	Notes  string   `json:"notes"`
	Folder string   `json:"folder"`
	Icon   string   `json:"icon"`
	Color  string   `json:"color"`
}

func validateWaypointInput(in *waypointInput) (Waypoint, string) {
	name := clip(in.Name, 120)
	if name == "" {
		return Waypoint{}, "Waypoint name is required."
	}
	if in.Lat == nil || in.Lon == nil {
		return Waypoint{}, "Latitude and longitude are required."
	}
	lat, lon := *in.Lat, *in.Lon
	if math.IsNaN(lat) || math.IsNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180 || (lat == 0 && lon == 0) {
		return Waypoint{}, "Enter valid coordinates (latitude -90..90, longitude -180..180)."
	}
	return Waypoint{
		Name:   name,
		Lat:    round6(lat),
		Lon:    round6(lon),
		Notes:  clip(in.Notes, 2000),
		Folder: clip(in.Folder, 120),
		Icon:   clip(in.Icon, 60),
		Color:  clip(in.Color, 40),
	}, ""
}

func (s *server) handleWaypointCreate(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 32<<10)
	var in waypointInput
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, http.StatusBadRequest, "Invalid JSON body.")
		return
	}
	wp, msg := validateWaypointInput(&in)
	if msg != "" {
		writeErr(w, http.StatusUnprocessableEntity, msg)
		return
	}
	wp.ImportedBy = principalFrom(r).Name
	wp.ImportedAt = nowUTC()
	res, err := s.db.ExecContext(r.Context(), `INSERT INTO waypoints (name, lat, lon, notes, folder, icon, color, imported_by, imported_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		wp.Name, wp.Lat, wp.Lon, wp.Notes, wp.Folder, wp.Icon, wp.Color, wp.ImportedBy, wp.ImportedAt)
	if err != nil {
		serverErr(w, err)
		return
	}
	wp.ID, _ = res.LastInsertId()
	s.audit.LogRequest(r, AuditEvent{
		Category: "waypoint",
		Action:   "waypoint.create",
		Outcome:  "success",
		Target:   &AuditTarget{Type: "waypoint", ID: strconv.FormatInt(wp.ID, 10), Label: wp.Name},
		Summary:  fmt.Sprintf("Added waypoint #%d (%s)", wp.ID, wp.Name),
	})
	w.WriteHeader(http.StatusCreated)
	writeJSON(w, wp)
}

func (s *server) handleWaypointUpdate(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "Bad waypoint ID.")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 32<<10)
	var in waypointInput
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, http.StatusBadRequest, "Invalid JSON body.")
		return
	}
	wp, msg := validateWaypointInput(&in)
	if msg != "" {
		writeErr(w, http.StatusUnprocessableEntity, msg)
		return
	}
	var oldName string
	if err := s.db.QueryRowContext(r.Context(), "SELECT name FROM waypoints WHERE id=?", id).Scan(&oldName); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeErr(w, http.StatusNotFound, "That waypoint doesn't exist.")
			return
		}
		serverErr(w, err)
		return
	}
	wp.ID = id
	wp.ImportedBy = principalFrom(r).Name
	wp.ImportedAt = nowUTC()
	if _, err := s.db.ExecContext(r.Context(), `UPDATE waypoints SET name=?, lat=?, lon=?, notes=?, folder=?, icon=?, color=?, imported_by=?, imported_at=? WHERE id=?`,
		wp.Name, wp.Lat, wp.Lon, wp.Notes, wp.Folder, wp.Icon, wp.Color, wp.ImportedBy, wp.ImportedAt, id); err != nil {
		serverErr(w, err)
		return
	}
	s.audit.LogRequest(r, AuditEvent{
		Category: "waypoint",
		Action:   "waypoint.update",
		Outcome:  "success",
		Target:   &AuditTarget{Type: "waypoint", ID: strconv.FormatInt(id, 10), Label: wp.Name},
		Summary:  fmt.Sprintf("Updated waypoint #%d (%s)", id, wp.Name),
	})
	writeJSON(w, wp)
}

type mapFeaturePatch struct {
	Name        *string  `json:"name"`
	Kind        *string  `json:"kind"`
	Notes       *string  `json:"notes"`
	Folder      *string  `json:"folder"`
	Color       *string  `json:"color"`
	LineStyle   *string  `json:"lineStyle"`
	LineWeight  *int     `json:"lineWeight"`
	FillOpacity *float64 `json:"fillOpacity"`
	Visible     *bool    `json:"visible"`
}

func (s *server) handleMapFeatureUpdate(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "Bad map feature ID.")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 32<<10)
	var patch mapFeaturePatch
	if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
		writeErr(w, http.StatusBadRequest, "Invalid JSON body.")
		return
	}
	var cur MapFeature
	var geomStr string
	var vis int
	err = s.db.QueryRowContext(r.Context(), `SELECT id, kind, name, geometry, notes, folder, color, line_style, line_weight, fill_opacity, visible,
		coalesce(source_id, ''), imported_by, imported_at FROM map_features WHERE id=?`, id).
		Scan(&cur.ID, &cur.Kind, &cur.Name, &geomStr, &cur.Notes, &cur.Folder, &cur.Color, &cur.LineStyle,
			&cur.LineWeight, &cur.FillOpacity, &vis, &cur.SourceID, &cur.ImportedBy, &cur.ImportedAt)
	if errors.Is(err, sql.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "That trail or border doesn't exist.")
		return
	}
	if err != nil {
		serverErr(w, err)
		return
	}
	cur.Geometry = json.RawMessage(geomStr)
	cur.Visible = vis != 0

	if patch.Name != nil {
		n := clip(*patch.Name, 120)
		if n == "" {
			writeErr(w, http.StatusUnprocessableEntity, "Name is required.")
			return
		}
		cur.Name = n
	}
	if patch.Kind != nil && *patch.Kind != cur.Kind {
		if *patch.Kind != "trail" && *patch.Kind != "border" {
			writeErr(w, http.StatusUnprocessableEntity, "Kind must be 'trail' or 'border'.")
			return
		}
		converted, err := convertFeatureGeometry(*patch.Kind, cur.Geometry)
		if err != nil {
			writeErr(w, http.StatusUnprocessableEntity, err.Error())
			return
		}
		cur.Kind = *patch.Kind
		cur.Geometry = converted
	}
	if patch.Notes != nil {
		cur.Notes = clip(*patch.Notes, 2000)
	}
	if patch.Folder != nil {
		cur.Folder = clip(*patch.Folder, 120)
	}
	if patch.Color != nil {
		cur.Color = clip(*patch.Color, 40)
	}
	if patch.LineStyle != nil {
		ls := strings.ToLower(strings.TrimSpace(*patch.LineStyle))
		if ls != "" && ls != "solid" && ls != "dashed" && ls != "dotted" {
			writeErr(w, http.StatusUnprocessableEntity, "Line style must be solid, dashed, or dotted.")
			return
		}
		cur.LineStyle = ls
	}
	if patch.LineWeight != nil {
		if *patch.LineWeight < 0 || *patch.LineWeight > 12 {
			writeErr(w, http.StatusUnprocessableEntity, "Line weight must be between 0 and 12.")
			return
		}
		cur.LineWeight = *patch.LineWeight
	}
	if patch.FillOpacity != nil {
		if *patch.FillOpacity < 0 || *patch.FillOpacity > 1 {
			writeErr(w, http.StatusUnprocessableEntity, "Fill opacity must be between 0 and 1.")
			return
		}
		cur.FillOpacity = math.Round(*patch.FillOpacity*100) / 100
	}
	if patch.Visible != nil {
		cur.Visible = *patch.Visible
	}
	cur.ImportedBy = principalFrom(r).Name
	cur.ImportedAt = nowUTC()
	visInt := 0
	if cur.Visible {
		visInt = 1
	}
	if _, err := s.db.ExecContext(r.Context(), `UPDATE map_features
		SET kind=?, name=?, geometry=?, notes=?, folder=?, color=?, line_style=?, line_weight=?, fill_opacity=?, visible=?, imported_by=?, imported_at=?
		WHERE id=?`,
		cur.Kind, cur.Name, string(cur.Geometry), cur.Notes, cur.Folder, cur.Color, cur.LineStyle,
		cur.LineWeight, cur.FillOpacity, visInt, cur.ImportedBy, cur.ImportedAt, id); err != nil {
		serverErr(w, err)
		return
	}
	m := computeGeometryMetrics(cur.Geometry)
	cur.LengthM = m.lengthM
	if cur.Kind == "border" {
		cur.AreaSqM = m.areaSqM
	}
	cur.BBox = m.bbox
	s.audit.LogRequest(r, AuditEvent{
		Category: "waypoint",
		Action:   "map.update",
		Outcome:  "success",
		Target:   &AuditTarget{Type: cur.Kind, ID: strconv.FormatInt(id, 10), Label: cur.Name},
		Summary:  fmt.Sprintf("Updated %s #%d (%s)", cur.Kind, id, cur.Name),
	})
	writeJSON(w, cur)
}

func (s *server) handleMapFeatureDelete(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "Bad map feature ID.")
		return
	}
	var kind, name string
	_ = s.db.QueryRowContext(r.Context(), "SELECT kind, name FROM map_features WHERE id=?", id).Scan(&kind, &name)
	res, err := s.db.ExecContext(r.Context(), "DELETE FROM map_features WHERE id=?", id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "Couldn't delete that map feature.")
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeErr(w, http.StatusNotFound, "That trail or border doesn't exist.")
		return
	}
	if kind == "" {
		kind = "map_feature"
	}
	s.audit.LogRequest(r, AuditEvent{
		Category: "waypoint",
		Action:   "map.delete",
		Outcome:  "success",
		Target:   &AuditTarget{Type: kind, ID: strconv.FormatInt(id, 10), Label: name},
		Summary:  fmt.Sprintf("Deleted %s #%d (%s)", kind, id, name),
	})
	w.WriteHeader(http.StatusNoContent)
}
