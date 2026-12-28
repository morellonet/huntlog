package main

import (
	"bufio"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	auditMaxFileSize  = 10 << 20 // 10 MiB per log file
	auditMaxRotations = 5        // retain audit.log.1 .. audit.log.5
)

type AuditActor struct {
	Name string `json:"name"`
	Role string `json:"role,omitempty"`
	Via  string `json:"via,omitempty"`
}

type AuditTarget struct {
	Type  string `json:"type"`
	ID    string `json:"id,omitempty"`
	Label string `json:"label,omitempty"`
}

type AuditEvent struct {
	Timestamp string         `json:"ts"`
	ID        string         `json:"id"`
	Category  string         `json:"category"` // user | auth | hunt | photo | waypoint | audit
	Action    string         `json:"action"`
	Outcome   string         `json:"outcome"` // success | denied | failure
	Actor     AuditActor     `json:"actor"`
	IP        string         `json:"ip,omitempty"`
	UserAgent string         `json:"userAgent,omitempty"`
	Method    string         `json:"method,omitempty"`
	Path      string         `json:"path,omitempty"`
	Target    *AuditTarget   `json:"target,omitempty"`
	Summary   string         `json:"summary"`
	Details   map[string]any `json:"details,omitempty"`
}

type AuditQuery struct {
	Category string
	Action   string
	Actor    string
	Outcome  string
	Q        string
	From     string // YYYY-MM-DD (inclusive UTC start)
	To       string // YYYY-MM-DD (inclusive UTC end)
	Limit    int
	Offset   int
}

type AuditQueryResult struct {
	Entries      []AuditEvent `json:"entries"`
	Total        int          `json:"total"`
	HasMore      bool         `json:"hasMore"`
	LogSizeBytes int64        `json:"logSizeBytes"`
	RotatedFiles int          `json:"rotatedFiles"`
	LogFile      string       `json:"logFile"`
}

type auditLogger struct {
	path      string
	maxSize   int64
	maxRotate int
	mu        sync.Mutex
}

func newAuditLogger(path string) *auditLogger {
	if path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		log.Printf("audit: mkdir %s: %v", filepath.Dir(path), err)
	}
	return &auditLogger{
		path:      path,
		maxSize:   auditMaxFileSize,
		maxRotate: auditMaxRotations,
	}
}

func auditActorFrom(p *Principal) AuditActor {
	if p == nil {
		return AuditActor{Name: "unauthenticated", Via: "none"}
	}
	return AuditActor{Name: p.Name, Role: p.Role, Via: p.Via}
}

func (a *auditLogger) Log(ev AuditEvent) {
	if a == nil || a.path == "" {
		return
	}
	if ev.Timestamp == "" {
		ev.Timestamp = time.Now().UTC().Format(time.RFC3339Nano)
	}
	if ev.ID == "" {
		ev.ID = randHex(6)
	}
	if ev.Outcome == "" {
		ev.Outcome = "success"
	}
	if ev.Actor.Name == "" {
		ev.Actor.Name = "system"
	}
	b, err := json.Marshal(ev)
	if err != nil {
		log.Printf("audit: marshal: %v", err)
		return
	}
	b = append(b, '\n')

	a.mu.Lock()
	defer a.mu.Unlock()
	if err := a.rotateIfNeededLocked(int64(len(b))); err != nil {
		log.Printf("audit: rotate: %v", err)
	}
	f, err := os.OpenFile(a.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		log.Printf("audit: open %s: %v", a.path, err)
		return
	}
	if fi, serr := f.Stat(); serr == nil && fi.Mode().Perm()&0o077 != 0 {
		_ = f.Chmod(0o600)
	}
	if _, err := f.Write(b); err != nil {
		log.Printf("audit: write: %v", err)
	}
	_ = f.Close()
}

func (a *auditLogger) LogRequest(r *http.Request, ev AuditEvent) {
	if a == nil {
		return
	}
	if r != nil {
		if ev.Actor.Name == "" {
			ev.Actor = auditActorFrom(principalFrom(r))
		}
		if ev.IP == "" {
			ev.IP = clientIP(r)
		}
		if ev.UserAgent == "" {
			ev.UserAgent = clip(r.UserAgent(), 200)
		}
		if ev.Method == "" {
			ev.Method = r.Method
		}
		if ev.Path == "" {
			ev.Path = r.URL.Path
		}
	}
	a.Log(ev)
}

func (a *auditLogger) rotatedPath(i int) string {
	return fmt.Sprintf("%s.%d", a.path, i)
}

func (a *auditLogger) rotateIfNeededLocked(incoming int64) error {
	if a.maxSize <= 0 {
		return nil
	}
	fi, err := os.Stat(a.path)
	if err != nil {
		return nil // file does not exist yet
	}
	if fi.Size()+incoming <= a.maxSize {
		return nil
	}
	if a.maxRotate <= 0 {
		return os.Truncate(a.path, 0)
	}
	_ = os.Remove(a.rotatedPath(a.maxRotate))
	for i := a.maxRotate - 1; i >= 1; i-- {
		src := a.rotatedPath(i)
		dst := a.rotatedPath(i + 1)
		if _, err := os.Stat(src); err == nil {
			if err := os.Rename(src, dst); err != nil {
				return err
			}
		}
	}
	if err := os.Rename(a.path, a.rotatedPath(1)); err != nil {
		return err
	}
	_ = os.Chmod(a.rotatedPath(1), 0o600)
	return nil
}

// filePathsNewestFirst returns active audit.log followed by .1, .2, ...
func (a *auditLogger) filePathsNewestFirstLocked() (paths []string, activeSize int64, rotatedCount int) {
	if fi, err := os.Stat(a.path); err == nil {
		paths = append(paths, a.path)
		activeSize = fi.Size()
	}
	for i := 1; i <= a.maxRotate; i++ {
		p := a.rotatedPath(i)
		if _, err := os.Stat(p); err == nil {
			paths = append(paths, p)
			rotatedCount++
		}
	}
	return paths, activeSize, rotatedCount
}

func readAuditFileReverse(path string) ([]AuditEvent, error) {
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	defer f.Close()
	var events []AuditEvent
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64<<10), 2<<20)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var ev AuditEvent
		if json.Unmarshal([]byte(line), &ev) == nil {
			events = append(events, ev)
		}
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	// Reverse to newest-first.
	for i, j := 0, len(events)-1; i < j; i, j = i+1, j-1 {
		events[i], events[j] = events[j], events[i]
	}
	return events, nil
}

func matchAuditEvent(ev AuditEvent, q AuditQuery, fromTime, toTime time.Time) bool {
	if q.Category != "" && !strings.EqualFold(ev.Category, q.Category) {
		return false
	}
	if q.Outcome != "" && !strings.EqualFold(ev.Outcome, q.Outcome) {
		return false
	}
	if q.Action != "" && !strings.Contains(strings.ToLower(ev.Action), strings.ToLower(q.Action)) {
		return false
	}
	if q.Actor != "" && !strings.Contains(strings.ToLower(ev.Actor.Name), strings.ToLower(q.Actor)) {
		return false
	}
	if !fromTime.IsZero() || !toTime.IsZero() {
		ts, err := time.Parse(time.RFC3339Nano, ev.Timestamp)
		if err != nil {
			ts, err = time.Parse(time.RFC3339, ev.Timestamp)
		}
		if err == nil {
			if !fromTime.IsZero() && ts.Before(fromTime) {
				return false
			}
			if !toTime.IsZero() && !ts.Before(toTime) {
				return false
			}
		}
	}
	if q.Q != "" {
		needle := strings.ToLower(q.Q)
		var hay strings.Builder
		hay.WriteString(ev.Action)
		hay.WriteByte(' ')
		hay.WriteString(ev.Category)
		hay.WriteByte(' ')
		hay.WriteString(ev.Actor.Name)
		hay.WriteByte(' ')
		hay.WriteString(ev.IP)
		hay.WriteByte(' ')
		hay.WriteString(ev.Path)
		hay.WriteByte(' ')
		hay.WriteString(ev.Summary)
		if ev.Target != nil {
			hay.WriteByte(' ')
			hay.WriteString(ev.Target.Type)
			hay.WriteByte(' ')
			hay.WriteString(ev.Target.ID)
			hay.WriteByte(' ')
			hay.WriteString(ev.Target.Label)
		}
		if len(ev.Details) > 0 {
			if b, err := json.Marshal(ev.Details); err == nil {
				hay.WriteByte(' ')
				hay.Write(b)
			}
		}
		if !strings.Contains(strings.ToLower(hay.String()), needle) {
			return false
		}
	}
	return true
}

func parseAuditDateBounds(fromStr, toStr string) (fromTime, toTime time.Time) {
	if s := strings.TrimSpace(fromStr); s != "" {
		if t, err := time.Parse("2006-01-02", s); err == nil {
			fromTime = t.UTC()
		} else if t, err := time.Parse(time.RFC3339, s); err == nil {
			fromTime = t.UTC()
		}
	}
	if s := strings.TrimSpace(toStr); s != "" {
		if t, err := time.Parse("2006-01-02", s); err == nil {
			toTime = t.UTC().Add(24 * time.Hour)
		} else if t, err := time.Parse(time.RFC3339, s); err == nil {
			toTime = t.UTC().Add(time.Second)
		}
	}
	return fromTime, toTime
}

func (a *auditLogger) Query(q AuditQuery) (*AuditQueryResult, error) {
	if q.Limit <= 0 {
		q.Limit = 100
	}
	if q.Limit > 500 {
		q.Limit = 500
	}
	if q.Offset < 0 {
		q.Offset = 0
	}
	fromTime, toTime := parseAuditDateBounds(q.From, q.To)

	res := &AuditQueryResult{
		Entries: []AuditEvent{},
		LogFile: filepath.Base(a.path),
	}
	if a == nil || a.path == "" {
		return res, nil
	}

	a.mu.Lock()
	paths, activeSize, rotated := a.filePathsNewestFirstLocked()
	res.LogSizeBytes = activeSize
	res.RotatedFiles = rotated
	var matched []AuditEvent
	for _, p := range paths {
		evs, err := readAuditFileReverse(p)
		if err != nil {
			a.mu.Unlock()
			return nil, err
		}
		for _, ev := range evs {
			if matchAuditEvent(ev, q, fromTime, toTime) {
				matched = append(matched, ev)
			}
		}
	}
	a.mu.Unlock()

	res.Total = len(matched)
	if q.Offset < len(matched) {
		end := min(len(matched), q.Offset+q.Limit)
		res.Entries = matched[q.Offset:end]
		res.HasMore = end < len(matched)
	}
	return res, nil
}

// WriteRawJSONL streams audit log contents in chronological order.
func (a *auditLogger) WriteRawJSONL(w io.Writer, includeRotated bool) error {
	if a == nil || a.path == "" {
		return nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	var paths []string
	if includeRotated {
		for i := a.maxRotate; i >= 1; i-- {
			p := a.rotatedPath(i)
			if _, err := os.Stat(p); err == nil {
				paths = append(paths, p)
			}
		}
	}
	if _, err := os.Stat(a.path); err == nil {
		paths = append(paths, a.path)
	}
	for _, p := range paths {
		f, err := os.Open(p)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return err
		}
		_, cerr := io.Copy(w, f)
		f.Close()
		if cerr != nil {
			return cerr
		}
	}
	return nil
}

// WriteCSV streams matching audit events (newest-first) as CSV.
func (a *auditLogger) WriteCSV(w io.Writer, q AuditQuery) error {
	fromTime, toTime := parseAuditDateBounds(q.From, q.To)
	cw := csv.NewWriter(w)
	if err := cw.Write([]string{
		"timestamp", "id", "category", "action", "outcome",
		"actor_name", "actor_role", "actor_via", "ip", "method", "path",
		"target_type", "target_id", "target_label", "summary", "details_json", "user_agent",
	}); err != nil {
		return err
	}
	if a == nil || a.path == "" {
		cw.Flush()
		return cw.Error()
	}
	a.mu.Lock()
	paths, _, _ := a.filePathsNewestFirstLocked()
	var all []AuditEvent
	for _, p := range paths {
		evs, err := readAuditFileReverse(p)
		if err != nil {
			a.mu.Unlock()
			return err
		}
		for _, ev := range evs {
			if matchAuditEvent(ev, q, fromTime, toTime) {
				all = append(all, ev)
			}
		}
	}
	a.mu.Unlock()

	for _, ev := range all {
		var tType, tID, tLabel string
		if ev.Target != nil {
			tType, tID, tLabel = ev.Target.Type, ev.Target.ID, ev.Target.Label
		}
		det := ""
		if len(ev.Details) > 0 {
			if b, err := json.Marshal(ev.Details); err == nil {
				det = string(b)
			}
		}
		if err := cw.Write([]string{
			ev.Timestamp, ev.ID, ev.Category, ev.Action, ev.Outcome,
			ev.Actor.Name, ev.Actor.Role, ev.Actor.Via, ev.IP, ev.Method, ev.Path,
			tType, tID, tLabel, ev.Summary, det, ev.UserAgent,
		}); err != nil {
			return err
		}
	}
	cw.Flush()
	return cw.Error()
}

// --- Hunt audit helpers ------------------------------------------------------

func huntAuditLabel(h *Hunt) string {
	if h == nil {
		return ""
	}
	parts := []string{h.Kind}
	if h.NoHarvest {
		parts = append(parts, "no-harvest")
	} else if h.Species != "" {
		parts = append(parts, h.Species)
	}
	if h.Stand != "" {
		parts = append(parts, "@ "+h.Stand)
	} else if h.Property != "" {
		parts = append(parts, "@ "+h.Property)
	}
	if h.HarvestedAt != "" {
		parts = append(parts, "("+h.HarvestedAt+")")
	}
	return strings.Join(parts, " ")
}

func huntAuditSnapshot(h *Hunt) map[string]any {
	if h == nil {
		return nil
	}
	hunters := make([]string, 0, len(h.Hunters))
	for _, x := range h.Hunters {
		hunters = append(hunters, x.Name)
	}
	photoIDs := make([]string, 0, len(h.Photos))
	for _, ph := range h.Photos {
		photoIDs = append(photoIDs, ph.ID)
	}
	m := map[string]any{
		"kind":        h.Kind,
		"harvestedAt": h.HarvestedAt,
		"hunters":     hunters,
		"photoCount":  len(photoIDs),
	}
	if h.EndedAt != "" {
		m["endedAt"] = h.EndedAt
	}
	if h.NoHarvest {
		m["noHarvest"] = true
	}
	if h.NotRecovered {
		m["notRecovered"] = true
	}
	if h.Property != "" {
		m["property"] = h.Property
	}
	if h.Area != "" {
		m["area"] = h.Area
	}
	if h.Stand != "" {
		m["stand"] = h.Stand
	}
	if h.Species != "" {
		m["species"] = h.Species
	}
	if h.Sex != "" {
		m["sex"] = h.Sex
	}
	if len(h.Bag) > 0 {
		m["bag"] = h.Bag
	}
	if len(h.Catch) > 0 {
		m["catch"] = h.Catch
	}
	if len(h.Sightings) > 0 {
		m["sightingCount"] = len(h.Sightings)
	}
	if len(photoIDs) > 0 {
		m["photoIds"] = photoIDs
	}
	return m
}

func huntComparableMap(h *Hunt) map[string]any {
	photoIDs := make([]string, 0, len(h.Photos))
	for _, ph := range h.Photos {
		photoIDs = append(photoIDs, ph.ID)
	}
	return map[string]any{
		"kind":           h.Kind,
		"harvestedAt":    h.HarvestedAt,
		"endedAt":        h.EndedAt,
		"noHarvest":      h.NoHarvest,
		"notRecovered":   h.NotRecovered,
		"lat":            h.Lat,
		"lon":            h.Lon,
		"locationSource": h.LocationSource,
		"property":       h.Property,
		"area":           h.Area,
		"stand":          h.Stand,
		"weaponType":     h.WeaponType,
		"weapon":         h.Weapon,
		"species":        h.Species,
		"sex":            h.Sex,
		"weightLb":       h.WeightLb,
		"weightKind":     h.WeightKind,
		"points":         h.Points,
		"rackIn":         h.RackIn,
		"spreadIn":       h.SpreadIn,
		"validation":     h.Validation,
		"notes":          h.Notes,
		"hunters":        h.Hunters,
		"bag":            h.Bag,
		"catch":          h.Catch,
		"sightings":      h.Sightings,
		"photoIds":       photoIDs,
		"shot":           h.Shot,
		"hit":            h.Hit,
		"lastBlood":      h.LastBlood,
		"recovered":      h.Recovered,
		"ageClass":       h.AgeClass,
		"lactating":      h.Lactating,
		"beamIn":         h.BeamIn,
		"baseIn":         h.BaseIn,
		"shotYd":         h.ShotYd,
		"shotPlacement":  h.ShotPlacement,
		"beardIn":        h.BeardIn,
		"beards":         h.Beards,
		"spurLIn":        h.SpurLIn,
		"spurRIn":        h.SpurRIn,
		"tuskIn":         h.TuskIn,
		"activity":       h.Activity,
		"setup":          h.Setup,
		"decoys":         h.Decoys,
		"calls":          h.Calls,
		"shells":         h.Shells,
		"bands":          h.Bands,
		"bait":           h.Bait,
		"escaped":        h.Escaped,
	}
}

func diffHunts(before, after *Hunt) (changed []string, beforeDiff, afterDiff map[string]any) {
	if before == nil || after == nil {
		return nil, nil, nil
	}
	bm := huntComparableMap(before)
	am := huntComparableMap(after)
	beforeDiff = map[string]any{}
	afterDiff = map[string]any{}
	for k, bv := range bm {
		av := am[k]
		if !reflect.DeepEqual(bv, av) {
			changed = append(changed, k)
			beforeDiff[k] = bv
			afterDiff[k] = av
		}
	}
	sort.Strings(changed)
	return changed, beforeDiff, afterDiff
}
