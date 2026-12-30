package main

// Waypoints from an onX Maps export. onX has no API, so its Web Map or app
// exports a GPX or KML file and it's imported here. The waypoints then name
// locations: they join the stand suggestions (nearest name, autocomplete, the
// map picker), and a waypoint's position beats the average of past entries'.

import (
	"archive/zip"
	"bytes"
	"context"
	"database/sql"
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

const maxWaypointFile = 8 << 20 // onX's own import limit is 4 MB; allow a little more

type Waypoint struct {
	ID         int64   `json:"id"`
	Name       string  `json:"name"`
	Lat        float64 `json:"lat"`
	Lon        float64 `json:"lon"`
	Notes      string  `json:"notes"`
	Folder     string  `json:"folder"`
	Icon       string  `json:"icon"`
	Color      string  `json:"color"`
	SourceID   string  `json:"-"`
	ImportedBy string  `json:"importedBy"`
	ImportedAt string  `json:"importedAt"`
}

// --- parsing ---------------------------------------------------------------

// xnode is any XML element; GPX and KML are walked by local name, so the
// namespaces onX (or anyone) adds for their own extensions don't matter.
type xnode struct {
	XMLName xml.Name
	Attrs   []xml.Attr `xml:",any,attr"`
	Text    string     `xml:",chardata"`
	Kids    []xnode    `xml:",any"`
}

func (n *xnode) local() string { return strings.ToLower(n.XMLName.Local) }

func (n *xnode) attr(name string) string {
	for _, a := range n.Attrs {
		if strings.EqualFold(a.Name.Local, name) {
			return strings.TrimSpace(a.Value)
		}
	}
	return ""
}

// child returns the text of the first direct child with one of these names.
func (n *xnode) child(names ...string) string {
	for _, k := range n.Kids {
		for _, name := range names {
			if k.local() == name {
				return strings.TrimSpace(k.Text)
			}
		}
	}
	return ""
}

// deep returns the text of the first descendant with one of these names.
func (n *xnode) deep(names ...string) string {
	for i := range n.Kids {
		k := &n.Kids[i]
		for _, name := range names {
			if k.local() == name && strings.TrimSpace(k.Text) != "" {
				return strings.TrimSpace(k.Text)
			}
		}
		if v := k.deep(names...); v != "" {
			return v
		}
	}
	return ""
}

type parsedFile struct {
	Format    string
	Waypoints []Waypoint
	Skipped   int // routes, tracks, lines and shapes: not locations
	Invalid   int // waypoints without usable coordinates
}

var tagRe = regexp.MustCompile(`<[^>]*>`)

// onX puts a waypoint's details in its description as one line:
// "name=Barn notes=Old tin barn id=11111111-… color=rgba(255, 51, 0, 1) icon=Point of Interest".
var onxDescRe = regexp.MustCompile(`(?s)^\s*name=(.*?)\s+notes=(.*?)\s*\bid=([0-9A-Za-z-]+)\s+color=(.*?)\s+icon=(.*?)\s*$`)

type onxDetails struct{ Notes, ID, Color, Icon string }

func onxDesc(desc string) (onxDetails, bool) {
	m := onxDescRe.FindStringSubmatch(desc)
	if m == nil {
		return onxDetails{}, false
	}
	return onxDetails{Notes: strings.TrimSpace(m[2]), ID: m[3], Color: strings.TrimSpace(m[4]), Icon: strings.TrimSpace(m[5])}, true
}

// withOnx moves onX's details out of the description into their own fields.
func withOnx(w Waypoint) Waypoint {
	if d, ok := onxDesc(w.Notes); ok {
		w.Notes = d.Notes
		if w.SourceID == "" {
			w.SourceID = d.ID
		}
		if w.Color == "" {
			w.Color = d.Color
		}
		if w.Icon == "" {
			w.Icon = d.Icon
		}
	}
	return w
}

func plainText(s string) string {
	s = tagRe.ReplaceAllString(s, " ")
	s = strings.NewReplacer("&nbsp;", " ", "&amp;", "&", "&lt;", "<", "&gt;", ">", "&quot;", `"`, "&#39;", "'").Replace(s)
	return strings.Join(strings.Fields(s), " ")
}

func clip(s string, n int) string {
	s = strings.TrimSpace(s)
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

func parseWaypointFile(data []byte) (*parsedFile, error) {
	if bytes.HasPrefix(data, []byte("PK")) { // KMZ: a zip holding a .kml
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
				data, err = io.ReadAll(io.LimitReader(rc, maxWaypointFile+1))
				rc.Close()
				if err != nil || len(data) > maxWaypointFile {
					return nil, errors.New("The KML inside this KMZ is too large.")
				}
				p, err := parseWaypointFile(data)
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
		return parseGPX(&root), nil
	case "kml":
		p := &parsedFile{Format: "KML"}
		walkKML(&root, "", p)
		return p, nil
	}
	return nil, fmt.Errorf("This is an XML file, but not GPX or KML (it starts with <%s>).", root.XMLName.Local)
}

func coord(latS, lonS string) (float64, float64, bool) {
	lat, err1 := strconv.ParseFloat(strings.TrimSpace(latS), 64)
	lon, err2 := strconv.ParseFloat(strings.TrimSpace(lonS), 64)
	if err1 != nil || err2 != nil || lat < -90 || lat > 90 || lon < -180 || lon > 180 || (lat == 0 && lon == 0) {
		return 0, 0, false
	}
	return lat, lon, true
}

func parseGPX(root *xnode) *parsedFile {
	p := &parsedFile{Format: "GPX"}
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
		case "rte", "trk":
			p.Skipped++
		}
	}
	return p
}

func walkKML(n *xnode, folder string, p *parsedFile) {
	for i := range n.Kids {
		k := &n.Kids[i]
		switch k.local() {
		case "folder":
			walkKML(k, k.child("name"), p)
		case "document":
			walkKML(k, folder, p)
		case "placemark":
			pt := ""
			for j := range k.Kids {
				if k.Kids[j].local() == "point" {
					pt = k.Kids[j].child("coordinates")
				}
			}
			parts := strings.Split(strings.TrimSpace(pt), ",")
			if pt == "" || len(parts) < 2 {
				p.Skipped++ // a line or shape
				continue
			}
			lat, lon, ok := coord(parts[1], parts[0]) // KML is lon,lat[,alt]
			if !ok {
				p.Invalid++
				continue
			}
			id := k.attr("id")
			if id == "" {
				id = k.deep("id", "uuid")
			}
			p.Waypoints = append(p.Waypoints, withOnx(Waypoint{
				Name: k.child("name"), Lat: lat, Lon: lon, Notes: plainText(k.child("description")),
				Folder: folder, Icon: k.deep("icon"), Color: k.deep("color"), SourceID: id,
			}))
		}
	}
}

// --- import ----------------------------------------------------------------

// An import syncs the waypoints here with the file: each waypoint in the file
// is matched to one already here (and updated if anything changed) or added,
// and waypoints here that aren't in the file are deleted, unless the file is
// only part of the set (keepOthers). Nothing is ever duplicated.
//
// Matching, most certain first, each pass over the whole file before the next:
//  1. the export's own ID for the waypoint (onX includes one);
//  2. the same name within samePlaceM (unchanged, or details edited);
//  3. the same name, moved: only when the name is unique both here and in the file;
//  4. the same spot within renamedM: renamed in onX.

const (
	samePlaceM = 25 // same name and within this: the same waypoint
	renamedM   = 5  // a different name this close: the same waypoint, renamed
	maxNames   = 50 // names listed per change in an import result
)

type importResult struct {
	Format       string   `json:"format"`
	Preview      bool     `json:"preview"`
	Added        int      `json:"added"`
	Updated      int      `json:"updated"`
	Unchanged    int      `json:"unchanged"`
	Removed      int      `json:"removed"`
	Kept         int      `json:"kept"` // not in the file, left alone (keepOthers)
	Skipped      int      `json:"skipped"`
	Invalid      int      `json:"invalid"`
	Total        int      `json:"total"`
	AddedNames   []string `json:"addedNames"`
	UpdatedNames []string `json:"updatedNames"`
	RemovedNames []string `json:"removedNames"`
}

func addName(list []string, name string) []string {
	if len(list) < maxNames {
		return append(list, name)
	}
	return list
}

// metresBetween is the haversine distance.
func metresBetween(lat1, lon1, lat2, lon2 float64) float64 {
	const r = 6371000
	p1, p2 := lat1*math.Pi/180, lat2*math.Pi/180
	dp, dl := (lat2-lat1)*math.Pi/180, (lon2-lon1)*math.Pi/180
	a := math.Sin(dp/2)*math.Sin(dp/2) + math.Cos(p1)*math.Cos(p2)*math.Sin(dl/2)*math.Sin(dl/2)
	return 2 * r * math.Asin(math.Sqrt(a))
}

// matchWaypoints returns, for each file waypoint, the index of the existing
// waypoint it is (or -1 for a new one).
func matchWaypoints(file, existing []Waypoint) []int {
	match := make([]int, len(file))
	for i := range match {
		match[i] = -1
	}
	taken := make([]bool, len(existing))
	pair := func(f, e int) { match[f], taken[e] = e, true }
	lower := func(s string) string { return strings.ToLower(s) }

	// 1. The export's ID.
	for f, w := range file {
		if w.SourceID == "" {
			continue
		}
		for e, x := range existing {
			if !taken[e] && x.SourceID == w.SourceID {
				pair(f, e)
				break
			}
		}
	}
	// 2. Same name, same place (the closest, if a name repeats).
	for f, w := range file {
		if match[f] >= 0 {
			continue
		}
		best, bestD := -1, float64(samePlaceM)
		for e, x := range existing {
			if d := metresBetween(x.Lat, x.Lon, w.Lat, w.Lon); !taken[e] && lower(x.Name) == lower(w.Name) && d <= bestD {
				best, bestD = e, d
			}
		}
		if best >= 0 {
			pair(f, best)
		}
	}
	// 3. Same name, moved: only when that name is unique on both sides.
	count := func(list []Waypoint, skip func(int) bool, name string) (n, at int) {
		for i, x := range list {
			if !skip(i) && lower(x.Name) == lower(name) {
				n, at = n+1, i
			}
		}
		return
	}
	for f, w := range file {
		if match[f] >= 0 {
			continue
		}
		nf, _ := count(file, func(i int) bool { return match[i] >= 0 }, w.Name)
		ne, e := count(existing, func(i int) bool { return taken[i] }, w.Name)
		if nf == 1 && ne == 1 {
			pair(f, e)
		}
	}
	// 4. Same spot, renamed: the closest unmatched waypoint within renamedM.
	for f, w := range file {
		if match[f] >= 0 {
			continue
		}
		best, bestD := -1, float64(renamedM)
		for e, x := range existing {
			if d := metresBetween(x.Lat, x.Lon, w.Lat, w.Lon); !taken[e] && d <= bestD {
				best, bestD = e, d
			}
		}
		if best >= 0 {
			pair(f, best)
		}
	}
	return match
}

func importWaypoints(ctx context.Context, db *sql.DB, p *parsedFile, user string, keepOthers, preview bool) (*importResult, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback() // a preview always rolls back
	res, err := importWaypointsTx(ctx, tx, p, user, keepOthers)
	if err != nil {
		return nil, err
	}
	res.Preview = preview
	if preview {
		return res, nil
	}
	return res, tx.Commit()
}

func importWaypointsTx(ctx context.Context, tx *sql.Tx, p *parsedFile, user string, keepOthers bool) (*importResult, error) {
	res := &importResult{Format: p.Format, Skipped: p.Skipped, Invalid: p.Invalid,
		AddedNames: []string{}, UpdatedNames: []string{}, RemovedNames: []string{}}
	file := make([]Waypoint, len(p.Waypoints))
	for i, w := range p.Waypoints {
		w.Name = clip(w.Name, 120)
		if w.Name == "" {
			w.Name = fmt.Sprintf("Waypoint %.5f, %.5f", w.Lat, w.Lon)
		}
		w.Notes, w.Folder, w.Icon, w.Color = clip(w.Notes, 2000), clip(w.Folder, 120), clip(w.Icon, 60), clip(w.Color, 40)
		w.Lat, w.Lon = math.Round(w.Lat*1e6)/1e6, math.Round(w.Lon*1e6)/1e6
		file[i] = w
	}

	existing, err := listWaypoints(ctx, tx)
	if err != nil {
		return nil, err
	}
	match := matchWaypoints(file, existing)
	now := time.Now().UTC().Format(time.RFC3339)
	inFile := make([]bool, len(existing))
	for f, w := range file {
		src := sql.NullString{String: w.SourceID, Valid: w.SourceID != ""}
		if match[f] < 0 {
			if _, err := tx.ExecContext(ctx, `INSERT INTO waypoints (name, lat, lon, notes, folder, icon, color, source_id, imported_by, imported_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, w.Name, w.Lat, w.Lon, w.Notes, w.Folder, w.Icon, w.Color, src, user, now); err != nil {
				return nil, fmt.Errorf("waypoint %q: %w", w.Name, err)
			}
			res.Added++
			res.AddedNames = addName(res.AddedNames, w.Name)
			continue
		}
		x := existing[match[f]]
		inFile[match[f]] = true
		if x.Name == w.Name && x.Lat == w.Lat && x.Lon == w.Lon && x.Notes == w.Notes &&
			x.Folder == w.Folder && x.Icon == w.Icon && x.Color == w.Color && x.SourceID == w.SourceID {
			res.Unchanged++
			continue
		}
		if _, err := tx.ExecContext(ctx, `UPDATE waypoints SET name=?, lat=?, lon=?, notes=?, folder=?, icon=?, color=?, source_id=?,
			imported_by=?, imported_at=? WHERE id=?`, w.Name, w.Lat, w.Lon, w.Notes, w.Folder, w.Icon, w.Color, src, user, now, x.ID); err != nil {
			return nil, fmt.Errorf("waypoint %q: %w", w.Name, err)
		}
		res.Updated++
		label := w.Name
		if x.Name != w.Name {
			label = x.Name + " → " + w.Name
		} else if x.Lat != w.Lat || x.Lon != w.Lon {
			label = fmt.Sprintf("%s (moved %.0f m)", w.Name, metresBetween(x.Lat, x.Lon, w.Lat, w.Lon))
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
		if _, err := tx.ExecContext(ctx, "DELETE FROM waypoints WHERE id=?", x.ID); err != nil {
			return nil, err
		}
		res.Removed++
		res.RemovedNames = addName(res.RemovedNames, x.Name)
	}
	if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM waypoints").Scan(&res.Total); err != nil {
		return nil, err
	}
	return res, nil
}

// cleanOnxNotes fixes waypoints imported before onX's description line was
// parsed: their notes hold the whole line and the onX ID was lost. Safe to
// run at every start; it only touches notes still in onX's format.
func cleanOnxNotes(ctx context.Context, db *sql.DB) error {
	rows, err := db.QueryContext(ctx, `SELECT id, notes, color, icon, coalesce(source_id, '') FROM waypoints WHERE notes LIKE 'name=% id=%'`)
	if err != nil {
		return err
	}
	type fix struct {
		id                      int64
		notes, color, icon, sid string
	}
	var fixes []fix
	for rows.Next() {
		var f fix
		if err := rows.Scan(&f.id, &f.notes, &f.color, &f.icon, &f.sid); err != nil {
			rows.Close()
			return err
		}
		fixes = append(fixes, f)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	n := 0
	for _, f := range fixes {
		w := withOnx(Waypoint{Notes: f.notes, Color: f.color, Icon: f.icon, SourceID: f.sid})
		if w.Notes == f.notes {
			continue
		}
		src := sql.NullString{String: w.SourceID, Valid: w.SourceID != ""}
		if _, err := db.ExecContext(ctx, `UPDATE waypoints SET notes=?, color=?, icon=?, source_id=? WHERE id=?`,
			w.Notes, w.Color, w.Icon, src, f.id); err != nil {
			return fmt.Errorf("waypoint %d: %w", f.id, err)
		}
		n++
	}
	if n > 0 {
		log.Printf("waypoints: moved onX details out of the notes of %d waypoint(s)", n)
	}
	return nil
}

type queryer interface {
	QueryContext(ctx context.Context, q string, args ...any) (*sql.Rows, error)
}

func listWaypoints(ctx context.Context, q queryer) ([]Waypoint, error) {
	rows, err := q.QueryContext(ctx, `SELECT id, name, lat, lon, notes, folder, icon, color, coalesce(source_id, ''),
		imported_by, imported_at FROM waypoints ORDER BY lower(folder), lower(name)`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Waypoint{}
	for rows.Next() {
		var w Waypoint
		if err := rows.Scan(&w.ID, &w.Name, &w.Lat, &w.Lon, &w.Notes, &w.Folder, &w.Icon, &w.Color, &w.SourceID,
			&w.ImportedBy, &w.ImportedAt); err != nil {
			return nil, err
		}
		out = append(out, w)
	}
	return out, rows.Err()
}

// landmarkIcon matches onX icons for places that aren't hunting spots. When
// naming an entry from its GPS, a stand, blind or feeder wins over these even
// if a trail junction or the cabin is a little closer.
var landmarkIcon = regexp.MustCompile(`(?i)junction|point of interest|crossing|location|cabin|camp|parking|gate|trail ?head|road|fishing|barn|house|building|bridge|boat|launch|water|campsite`)

// withWaypoints adds the waypoints to the stand suggestions. A stand with a
// waypoint's name takes the waypoint's position (the stand itself, rather
// than the average of where animals were taken near it); other waypoints
// become stands on the property.
func (s *server) withWaypoints(ctx context.Context, stands []standInfo) []standInfo {
	wps, err := listWaypoints(ctx, s.db)
	if err != nil {
		log.Printf("suggest: waypoints: %v", err)
		return stands
	}
	idx := map[string][]int{}
	for i, st := range stands {
		idx[strings.ToLower(st.Stand)] = append(idx[strings.ToLower(st.Stand)], i)
	}
	for _, w := range wps {
		lm := w.Icon != "" && landmarkIcon.MatchString(w.Icon)
		if is := idx[strings.ToLower(w.Name)]; len(is) > 0 {
			for _, i := range is {
				stands[i].Lat, stands[i].Lon, stands[i].Waypoint = w.Lat, w.Lon, true
				stands[i].Icon, stands[i].Folder, stands[i].Landmark = w.Icon, w.Folder, lm
			}
			continue
		}
		stands = append(stands, standInfo{Property: s.cfg.PropertyName, Stand: w.Name, Lat: w.Lat, Lon: w.Lon, Waypoint: true,
			Landmark: lm, Icon: w.Icon, Folder: w.Folder})
	}
	return stands
}

// --- handlers ----------------------------------------------------------------

func (s *server) handleWaypoints(w http.ResponseWriter, r *http.Request) {
	wps, err := listWaypoints(r.Context(), s.db)
	if err != nil {
		log.Printf("waypoints: %v", err)
		writeErr(w, http.StatusInternalServerError, "Couldn't load the waypoints.")
		return
	}
	writeJSON(w, map[string]any{"waypoints": wps})
}

func (s *server) handleWaypointImport(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxWaypointFile+64<<10)
	if err := r.ParseMultipartForm(maxWaypointFile); err != nil {
		writeErr(w, http.StatusRequestEntityTooLarge, "That file is too large (8 MB at most). Export fewer waypoints, such as one folder.")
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
	p, err := parseWaypointFile(data)
	if err != nil {
		writeErr(w, http.StatusUnprocessableEntity, err.Error())
		return
	}
	if len(p.Waypoints) == 0 {
		msg := "This " + p.Format + " file has no waypoints in it."
		if p.Skipped > 0 {
			msg += fmt.Sprintf(" It has %d track(s), route(s) or shape(s), which aren't imported.", p.Skipped)
		}
		if p.Invalid > 0 {
			msg += fmt.Sprintf(" %d waypoint(s) had no usable coordinates.", p.Invalid)
		}
		writeErr(w, http.StatusUnprocessableEntity, msg)
		return
	}
	res, err := importWaypoints(r.Context(), s.db, p, principalFrom(r).Name, r.FormValue("keep") == "1", r.FormValue("preview") == "1")
	if err != nil {
		log.Printf("waypoints: import: %v", err)
		writeErr(w, http.StatusInternalServerError, "The import failed; nothing was changed.")
		return
	}
	if !res.Preview {
		log.Printf("waypoints: %s imported %s: %d added, %d updated, %d unchanged, %d removed, %d kept, %d skipped",
			principalFrom(r).Name, res.Format, res.Added, res.Updated, res.Unchanged, res.Removed, res.Kept, res.Skipped)
		s.audit.LogRequest(r, AuditEvent{
			Category: "waypoint",
			Action:   "waypoint.import",
			Outcome:  "success",
			Target:   &AuditTarget{Type: "waypoint", Label: res.Format},
			Summary: fmt.Sprintf("Imported %s waypoints (%d added, %d updated, %d removed, %d total)",
				res.Format, res.Added, res.Updated, res.Removed, res.Total),
			Details: map[string]any{
				"format":    res.Format,
				"added":     res.Added,
				"updated":   res.Updated,
				"unchanged": res.Unchanged,
				"removed":   res.Removed,
				"kept":      res.Kept,
				"skipped":   res.Skipped,
				"invalid":   res.Invalid,
				"total":     res.Total,
			},
		})
	}
	writeJSON(w, res)
}

func (s *server) handleWaypointDelete(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "Bad waypoint ID.")
		return
	}
	var wpName string
	_ = s.db.QueryRowContext(r.Context(), "SELECT name FROM waypoints WHERE id=?", id).Scan(&wpName)
	res, err := s.db.ExecContext(r.Context(), "DELETE FROM waypoints WHERE id=?", id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "Couldn't delete the waypoint.")
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeErr(w, http.StatusNotFound, "That waypoint doesn't exist.")
		return
	}
	idStr := strconv.FormatInt(id, 10)
	s.audit.LogRequest(r, AuditEvent{
		Category: "waypoint",
		Action:   "waypoint.delete",
		Outcome:  "success",
		Target:   &AuditTarget{Type: "waypoint", ID: idStr, Label: wpName},
		Summary:  fmt.Sprintf("Deleted waypoint #%d (%s)", id, wpName),
	})
	w.WriteHeader(http.StatusNoContent)
}
