package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

const takeoutSchemaVersion = 1

type takeoutPhotoRow struct {
	ID        string
	HuntID    int64
	Position  int
	Width     int
	Height    int
	TakenAt   string
	CreatedBy string
	CreatedAt string
	DiskPath  string
	DiskSize  int64
}

type takeoutStandWind struct {
	NameKey   string `json:"nameKey"`
	Name      string `json:"name"`
	Winds     string `json:"winds"`
	UpdatedBy string `json:"updatedBy"`
	UpdatedAt string `json:"updatedAt"`
}

type takeoutDataset struct {
	RealHunts      int
	SampleHunts    int
	IncludeSamples bool
	Hunts          []*Hunt
	HourlyByHunt   map[int64]string
	PhotosByHunt   map[int64][]takeoutPhotoRow
	Waypoints      []Waypoint
	MapFeatures    []MapFeature
	StandWinds     []takeoutStandWind
}

type takeoutSummary struct {
	Hunts          int    `json:"hunts"`
	RealHunts      int    `json:"realHunts"`
	SampleHunts    int    `json:"sampleHunts"`
	IncludeSamples bool   `json:"includeSamples"`
	Photos         int    `json:"photos"`
	Waypoints      int    `json:"waypoints"`
	Places         int    `json:"places"`
	Hunters        int    `json:"hunters"`
	EstimatedBytes int64  `json:"estimatedBytes"`
	Filename       string `json:"filename"`
}

type takeoutPhotoMeta struct {
	ID        string `json:"id"`
	File      string `json:"file"`
	Width     int    `json:"w"`
	Height    int    `json:"h"`
	TakenAt   string `json:"takenAt,omitempty"`
	CreatedBy string `json:"createdBy,omitempty"`
	CreatedAt string `json:"createdAt,omitempty"`
	Position  int    `json:"position"`
	IsCover   bool   `json:"isCover"`
	Bytes     int64  `json:"bytes"`
	SHA256    string `json:"sha256,omitempty"`
}

type takeoutHunterMeta struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Variants       []string `json:"variants,omitempty"`
	HuntsCount     int      `json:"huntsCount"`
	HarvestsCount  int      `json:"harvestsCount"`
	ShooterCount   int      `json:"shooterCount"`
	NoHarvestCount int      `json:"noHarvestCount"`
	FirstHuntAt    string   `json:"firstHuntAt,omitempty"`
	LastHuntAt     string   `json:"lastHuntAt,omitempty"`
	Kinds          []string `json:"kinds"`
	HuntIDs        []int64  `json:"huntIds"`
}

type takeoutWindBucket struct {
	Wind    string `json:"wind"`
	Hunts   int    `json:"hunts"`
	SawTook int    `json:"sawOrTook"`
	RatePct int    `json:"ratePct"`
}

type takeoutPlaceMeta struct {
	ID                string              `json:"id"`
	Name              string              `json:"name"`
	Type              string              `json:"type"` // waypoint | stand | landmark
	Lat               *float64            `json:"lat,omitempty"`
	Lon               *float64            `json:"lon,omitempty"`
	CoordSource       string              `json:"coordSource,omitempty"` // waypoint | entries_centroid
	PreferredWinds    []string            `json:"preferredWinds,omitempty"`
	Folder            string              `json:"folder,omitempty"`
	Icon              string              `json:"icon,omitempty"`
	Color             string              `json:"color,omitempty"`
	Notes             string              `json:"notes,omitempty"`
	HuntsCount        int                 `json:"huntsCount"`
	HarvestsCount     int                 `json:"harvestsCount"`
	SitsCount         int                 `json:"sitsCount"`
	SightingsCount    int                 `json:"sightingsCount"`
	SitMinutesTotal   int                 `json:"sitMinutesTotal"`
	WindEffectiveness []takeoutWindBucket `json:"windEffectiveness,omitempty"`
	LastHuntedAt      string              `json:"lastHuntedAt,omitempty"`
	HuntIDs           []int64             `json:"huntIds,omitempty"`
}

type takeoutPropertyMeta struct {
	PropertyName    string  `json:"propertyName"`
	PropertyLat     float64 `json:"propertyLat"`
	PropertyLon     float64 `json:"propertyLon"`
	TimeZone        string  `json:"timeZone"`
	ValidationLabel string  `json:"validationLabel"`
	AppVersion      string  `json:"appVersion"`
}

type takeoutHuntEntry struct {
	*Hunt
	Title       string             `json:"title"`
	Season      string             `json:"season"`
	Folder      string             `json:"folder"`
	DurationMin *int               `json:"durationMin,omitempty"`
	NWTFScore   *float64           `json:"nwtfScore,omitempty"`
	PlaceRef    string             `json:"placeRef,omitempty"`
	HunterRefs  []string           `json:"hunterRefs"`
	PhotoFiles  []takeoutPhotoMeta `json:"photoFiles,omitempty"`
}

type takeoutIndexEntry struct {
	ID           int64  `json:"id"`
	Season       string `json:"season"`
	Folder       string `json:"folder"`
	Kind         string `json:"kind"`
	Title        string `json:"title"`
	HarvestedAt  string `json:"harvestedAt"`
	EndedAt      string `json:"endedAt,omitempty"`
	NoHarvest    bool   `json:"noHarvest,omitempty"`
	NotRecovered bool   `json:"notRecovered,omitempty"`
	Stand        string `json:"stand,omitempty"`
	PlaceRef     string `json:"placeRef,omitempty"`
	PhotoCount   int    `json:"photoCount"`
}

type takeoutManifestFile struct {
	Path   string `json:"path"`
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256"`
}

type takeoutManifest struct {
	SchemaVersion      int                   `json:"schemaVersion"`
	AppVersion         string                `json:"appVersion"`
	ExportedAt         string                `json:"exportedAt"`
	ExportedBy         string                `json:"exportedBy"`
	IncludesSampleData bool                  `json:"includesSampleData"`
	Property           takeoutPropertyMeta   `json:"property"`
	Counts             map[string]int        `json:"counts"`
	Files              []takeoutManifestFile `json:"files"`
}

// parseIncludeSamples reads ?samples=0|1; if omitted, defaults to false when
// any real hunt exists and true when the log holds only sample entries.
func parseIncludeSamples(r *http.Request, realHunts, sampleHunts int) bool {
	switch strings.TrimSpace(r.URL.Query().Get("samples")) {
	case "1", "true", "yes":
		return true
	case "0", "false", "no":
		return false
	default:
		return realHunts == 0 && sampleHunts > 0
	}
}

func resolvePhotoDiskPath(dataDir, id string) (string, int64) {
	for _, size := range []string{"full", "medium"} {
		p := photoPath(dataDir, id, size)
		if p == "" {
			continue
		}
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
			return p, fi.Size()
		}
	}
	return "", 0
}

func loadTakeoutData(ctx context.Context, db *sql.DB, r *http.Request, dataDir string) (*takeoutDataset, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	ds := &takeoutDataset{
		HourlyByHunt: map[int64]string{},
		PhotosByHunt: map[int64][]takeoutPhotoRow{},
	}
	if err := tx.QueryRowContext(ctx,
		`SELECT coalesce(sum(CASE WHEN is_sample = 0 THEN 1 ELSE 0 END), 0),
		        coalesce(sum(CASE WHEN is_sample = 1 THEN 1 ELSE 0 END), 0) FROM hunts`,
	).Scan(&ds.RealHunts, &ds.SampleHunts); err != nil {
		return nil, err
	}
	ds.IncludeSamples = parseIncludeSamples(r, ds.RealHunts, ds.SampleHunts)

	where := ""
	if !ds.IncludeSamples {
		where = "WHERE is_sample = 0"
	}
	rows, err := tx.QueryContext(ctx, "SELECT "+huntCols+", coalesce(weather_hourly, '') FROM hunts "+where+" ORDER BY harvested_at DESC, id DESC")
	if err != nil {
		return nil, err
	}
	byID := map[int64]*Hunt{}
	for rows.Next() {
		var hourly string
		h := &Hunt{Hunters: []Hunter{}, Bag: []BagItem{}, Catch: []CatchItem{}, Sightings: []Sighting{}, Photos: []PhotoRef{}}
		w, k := &h.Weather, &h.KindFields
		var sLat, sLon, hLat, hLon, rLat, rLon, bLat, bLon *float64
		if err := rows.Scan(&h.ID, &h.Kind, &h.HarvestedAt, &h.Lat, &h.Lon, &h.LocationSource, &h.Property, &h.Area, &h.Stand, &h.PlaceLabel,
			&h.WeaponType, &h.Weapon, &h.Species, &h.Sex, &h.WeightLb, &h.WeightKind, &h.Points, &h.RackIn, &h.SpreadIn, &h.Notes,
			&w.TempF, &w.FeelsF, &w.TempChange24h, &w.WindMph, &w.GustMph, &w.WindDir, &w.PressureInHg, &w.PressureTrend,
			&w.Humidity, &w.CloudPct, &w.PrecipIn, &w.Conditions, &w.Sunrise, &w.Sunset, &w.MoonPhase, &w.MoonName, &w.MoonIllum,
			&w.Source, &h.IsSample, &h.CreatedBy, &h.CreatedAt, &h.UpdatedBy, &h.UpdatedAt,
			&h.Validation, &sLat, &sLon, &hLat, &hLon, &rLat, &rLon,
			&h.NotRecovered, &bLat, &bLon, &h.NoHarvest, &h.EndedAt,
			&k.AgeClass, &k.Lactating, &k.BeamIn, &k.BaseIn, &k.ShotYd, &k.ShotPlacement, &k.BeardIn, &k.Beards, &k.SpurLIn, &k.SpurRIn,
			&k.TuskIn, &k.Activity, &k.Setup, &k.Decoys, &k.Calls, &k.Shells, &k.Bands, &k.Bait, &k.Escaped, &hourly); err != nil {
			rows.Close()
			return nil, err
		}
		h.Shot, h.Hit, h.LastBlood, h.Recovered = point(sLat, sLon), point(hLat, hLon), point(bLat, bLon), point(rLat, rLon)
		ds.Hunts = append(ds.Hunts, h)
		byID[h.ID] = h
		if strings.TrimSpace(hourly) != "" {
			ds.HourlyByHunt[h.ID] = hourly
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	if len(ds.Hunts) > 0 {
		if err := loadTakeoutChildren(ctx, tx, ds, byID, dataDir); err != nil {
			return nil, err
		}
	}

	wps, err := listWaypoints(ctx, tx)
	if err != nil {
		return nil, err
	}
	ds.Waypoints = wps

	mfs, err := listMapFeatures(ctx, tx, "")
	if err != nil {
		return nil, err
	}
	ds.MapFeatures = mfs

	swRows, err := tx.QueryContext(ctx, "SELECT name_key, name, winds, updated_by, updated_at FROM stand_winds ORDER BY lower(name)")
	if err != nil {
		return nil, err
	}
	for swRows.Next() {
		var sw takeoutStandWind
		if err := swRows.Scan(&sw.NameKey, &sw.Name, &sw.Winds, &sw.UpdatedBy, &sw.UpdatedAt); err != nil {
			swRows.Close()
			return nil, err
		}
		ds.StandWinds = append(ds.StandWinds, sw)
	}
	if err := swRows.Err(); err != nil {
		swRows.Close()
		return nil, err
	}
	swRows.Close()

	return ds, nil
}

func loadTakeoutChildren(ctx context.Context, tx *sql.Tx, ds *takeoutDataset, byID map[int64]*Hunt, dataDir string) error {
	r, err := tx.QueryContext(ctx, "SELECT hunt_id, name, is_shooter FROM hunt_hunters ORDER BY hunt_id, position")
	if err != nil {
		return err
	}
	for r.Next() {
		var id int64
		var x Hunter
		if err := r.Scan(&id, &x.Name, &x.IsShooter); err != nil {
			r.Close()
			return err
		}
		if h := byID[id]; h != nil {
			h.Hunters = append(h.Hunters, x)
		}
	}
	if err := r.Err(); err != nil {
		r.Close()
		return err
	}
	r.Close()

	r, err = tx.QueryContext(ctx, "SELECT hunt_id, species, count FROM bird_bag ORDER BY hunt_id, position")
	if err != nil {
		return err
	}
	for r.Next() {
		var id int64
		var x BagItem
		if err := r.Scan(&id, &x.Species, &x.Count); err != nil {
			r.Close()
			return err
		}
		if h := byID[id]; h != nil {
			h.Bag = append(h.Bag, x)
		}
	}
	if err := r.Err(); err != nil {
		r.Close()
		return err
	}
	r.Close()

	r, err = tx.QueryContext(ctx, `SELECT hunt_id, size, sex, count FROM hog_catch ORDER BY hunt_id,
		CASE size WHEN 'piglet' THEN 0 WHEN 'yearling' THEN 1 ELSE 2 END, CASE sex WHEN 'boar' THEN 0 WHEN 'sow' THEN 1 ELSE 2 END`)
	if err != nil {
		return err
	}
	for r.Next() {
		var id int64
		var x CatchItem
		if err := r.Scan(&id, &x.Size, &x.Sex, &x.Count); err != nil {
			r.Close()
			return err
		}
		if h := byID[id]; h != nil {
			h.Catch = append(h.Catch, x)
		}
	}
	if err := r.Err(); err != nil {
		r.Close()
		return err
	}
	r.Close()

	r, err = tx.QueryContext(ctx, "SELECT hunt_id, species, count, seen_at, reason, notes FROM hunt_sightings ORDER BY hunt_id, position")
	if err != nil {
		return err
	}
	for r.Next() {
		var id int64
		var x Sighting
		if err := r.Scan(&id, &x.Species, &x.Count, &x.SeenAt, &x.Reason, &x.Notes); err != nil {
			r.Close()
			return err
		}
		if h := byID[id]; h != nil {
			h.Sightings = append(h.Sightings, x)
		}
	}
	if err := r.Err(); err != nil {
		r.Close()
		return err
	}
	r.Close()

	r, err = tx.QueryContext(ctx, `SELECT hunt_id, id, position, width, height, taken_at, created_by, created_at
		FROM photos WHERE hunt_id IS NOT NULL ORDER BY hunt_id, position`)
	if err != nil {
		return err
	}
	for r.Next() {
		var pr takeoutPhotoRow
		if err := r.Scan(&pr.HuntID, &pr.ID, &pr.Position, &pr.Width, &pr.Height, &pr.TakenAt, &pr.CreatedBy, &pr.CreatedAt); err != nil {
			r.Close()
			return err
		}
		if h := byID[pr.HuntID]; h != nil {
			h.Photos = append(h.Photos, PhotoRef{ID: pr.ID, Width: pr.Width, Height: pr.Height})
			pr.DiskPath, pr.DiskSize = resolvePhotoDiskPath(dataDir, pr.ID)
			ds.PhotosByHunt[pr.HuntID] = append(ds.PhotosByHunt[pr.HuntID], pr)
		}
	}
	if err := r.Err(); err != nil {
		r.Close()
		return err
	}
	r.Close()
	return nil
}

// --- metadata derivation & formatting helpers --------------------------------

func slugify(s, fallback string, maxLen int) string {
	var b strings.Builder
	prevDash := false
	for _, r := range strings.ToLower(strings.TrimSpace(s)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevDash = false
		} else if !prevDash && b.Len() > 0 {
			b.WriteByte('-')
			prevDash = true
		}
		if b.Len() >= maxLen {
			break
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return fallback
	}
	return out
}

func uniqueSlug(raw, fallback string, used map[string]bool) string {
	base := slugify(raw, fallback, 48)
	slug := base
	for n := 2; used[slug]; n++ {
		slug = fmt.Sprintf("%s-%d", base, n)
	}
	used[slug] = true
	return slug
}

func huntSeasonLabel(harvestedAt string) string {
	if len(harvestedAt) < 7 {
		return "unknown"
	}
	y, err1 := strconv.Atoi(harvestedAt[:4])
	m, err2 := strconv.Atoi(harvestedAt[5:7])
	if err1 != nil || err2 != nil {
		return "unknown"
	}
	if m < 9 {
		y--
	}
	return fmt.Sprintf("%04d-%02d", y, (y+1)%100)
}

func huntDurationMin(h *Hunt) *int {
	if h.EndedAt == "" || h.HarvestedAt == "" {
		return nil
	}
	t0, err0 := time.Parse("2006-01-02T15:04", h.HarvestedAt)
	t1, err1 := time.Parse("2006-01-02T15:04", h.EndedAt)
	if err0 != nil || err1 != nil {
		return nil
	}
	mins := int(math.Round(t1.Sub(t0).Minutes()))
	if mins <= 0 {
		return nil
	}
	return &mins
}

func fmtDurationLabel(mins int) string {
	if mins <= 0 {
		return ""
	}
	h, m := mins/60, mins%60
	if h > 0 && m > 0 {
		return fmt.Sprintf("%dh %dm", h, m)
	}
	if h > 0 {
		return fmt.Sprintf("%dh", h)
	}
	return fmt.Sprintf("%dm", m)
}

func huntTurkeyScore(h *Hunt) *float64 {
	if h.Kind != "turkey" || h.WeightLb == nil || h.BeardIn == nil {
		return nil
	}
	spL, spR := 0.0, 0.0
	if h.SpurLIn != nil {
		spL = *h.SpurLIn
	}
	if h.SpurRIn != nil {
		spR = *h.SpurRIn
	}
	v := math.Round((*h.WeightLb+2*(*h.BeardIn)+10*(spL+spR))*100) / 100
	return &v
}

func huntCatchTotal(h *Hunt) int {
	n := 0
	for _, c := range h.Catch {
		n += c.Count
	}
	return n
}

func huntBagTotal(h *Hunt) int {
	n := 0
	for _, b := range h.Bag {
		n += b.Count
	}
	return n
}

func huntTitle(h *Hunt) string {
	if h.NoHarvest {
		prefix := map[string]string{
			"deer": "Deer sit", "waterfowl": "Waterfowl hunt", "turkey": "Turkey hunt",
			"dove": "Dove hunt", "hog": "Hog hunt", "trap": "Trap check", "varmint": "Varmint hunt",
		}[h.Kind]
		if prefix == "" {
			prefix = "Hunt"
		}
		if len(h.Sightings) > 0 {
			return fmt.Sprintf("%s · saw %d %s", prefix, h.Sightings[0].Count, strings.ToLower(h.Sightings[0].Species))
		}
		if h.Activity != "" && h.Activity != "None" {
			noun := "flight"
			if h.Kind == "turkey" {
				noun = "gobbling"
			}
			return fmt.Sprintf("%s · %s %s", prefix, strings.ToLower(h.Activity), noun)
		}
		return prefix + " · nothing seen"
	}
	switch h.Kind {
	case "trap":
		n := huntCatchTotal(h)
		return fmt.Sprintf("%d %s trapped", n, pluralizeWord(n, "hog", "hogs"))
	case "hog":
		n := huntCatchTotal(h)
		if n == 1 && len(h.Catch) > 0 && h.Catch[0].Sex != "" && h.Catch[0].Sex != "unknown" {
			return fmt.Sprintf("1 hog · %s", h.Catch[0].Sex)
		}
		return fmt.Sprintf("%d %s", n, pluralizeWord(n, "hog", "hogs"))
	case "waterfowl", "dove":
		tot := huntBagTotal(h)
		noun := "waterfowl"
		if h.Kind == "dove" {
			noun = pluralizeWord(tot, "dove", "doves")
		}
		sp := fmt.Sprintf("%d species", len(h.Bag))
		if len(h.Bag) == 1 {
			sp = h.Bag[0].Species
		}
		return fmt.Sprintf("%d %s · %s", tot, noun, sp)
	case "varmint":
		if len(h.Bag) == 1 {
			b := h.Bag[0]
			if b.Count == 1 {
				return b.Species
			}
			return fmt.Sprintf("%d × %s", b.Count, b.Species)
		}
		return fmt.Sprintf("%d varmints · %d species", huntBagTotal(h), len(h.Bag))
	case "turkey":
		lbl := h.Sex
		if lbl == "" {
			lbl = "Turkey"
		}
		if h.BeardIn != nil {
			return fmt.Sprintf("%s · %.2f″ beard", lbl, *h.BeardIn)
		}
		return lbl
	default:
		if h.Points != nil && *h.Points > 0 {
			return fmt.Sprintf("%d pt buck", *h.Points)
		}
		if h.Sex != "" {
			return h.Sex
		}
		return "Deer"
	}
}

func pluralizeWord(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

func compass16(deg *int) string {
	if deg == nil {
		return ""
	}
	dirs := []string{"N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"}
	idx := int(math.Round(float64(*deg)/22.5)) % 16
	if idx < 0 {
		idx += 16
	}
	return dirs[idx]
}

func compass8Deg(deg *int) string {
	if deg == nil {
		return ""
	}
	dirs := []string{"N", "NE", "E", "SE", "S", "SW", "W", "NW"}
	idx := int(math.Round(float64(*deg)/45.0)) % 8
	if idx < 0 {
		idx += 8
	}
	return dirs[idx]
}

func shooterName(h *Hunt) string {
	for _, x := range h.Hunters {
		if x.IsShooter {
			return x.Name
		}
	}
	if len(h.Hunters) > 0 {
		return h.Hunters[0].Name
	}
	return ""
}

func deriveHunters(hunts []*Hunt) ([]takeoutHunterMeta, map[int64][]string) {
	type acc struct {
		key      string
		counts   map[string]int
		latest   map[string]string
		kindsSet map[string]bool
		huntSeen map[int64]bool
		meta     takeoutHunterMeta
	}
	byKey := map[string]*acc{}
	for _, h := range hunts {
		for _, x := range h.Hunters {
			rawName := strings.TrimSpace(x.Name)
			if rawName == "" {
				continue
			}
			k := strings.ToLower(rawName)
			a := byKey[k]
			if a == nil {
				a = &acc{
					key:      k,
					counts:   map[string]int{},
					latest:   map[string]string{},
					kindsSet: map[string]bool{},
					huntSeen: map[int64]bool{},
				}
				byKey[k] = a
			}
			a.counts[rawName]++
			if h.HarvestedAt > a.latest[rawName] {
				a.latest[rawName] = h.HarvestedAt
			}
			if !a.huntSeen[h.ID] {
				a.huntSeen[h.ID] = true
				a.meta.HuntsCount++
				a.meta.HuntIDs = append(a.meta.HuntIDs, h.ID)
				if h.NoHarvest {
					a.meta.NoHarvestCount++
				} else if !h.NotRecovered {
					a.meta.HarvestsCount++
				}
			}
			if x.IsShooter && !h.NoHarvest {
				a.meta.ShooterCount++
			}
			a.kindsSet[h.Kind] = true
			if a.meta.FirstHuntAt == "" || h.HarvestedAt < a.meta.FirstHuntAt {
				a.meta.FirstHuntAt = h.HarvestedAt
			}
			if a.meta.LastHuntAt == "" || h.HarvestedAt > a.meta.LastHuntAt {
				a.meta.LastHuntAt = h.HarvestedAt
			}
		}
	}

	accs := make([]*acc, 0, len(byKey))
	for _, a := range byKey {
		bestName, bestCount, bestLatest := "", -1, ""
		variants := make([]string, 0, len(a.counts))
		for v, c := range a.counts {
			variants = append(variants, v)
			lt := a.latest[v]
			if c > bestCount || (c == bestCount && (lt > bestLatest || (lt == bestLatest && v < bestName))) {
				bestName, bestCount, bestLatest = v, c, lt
			}
		}
		sort.Strings(variants)
		a.meta.Name = bestName
		if len(variants) > 1 {
			a.meta.Variants = variants
		}
		for k := range a.kindsSet {
			a.meta.Kinds = append(a.meta.Kinds, k)
		}
		sort.Strings(a.meta.Kinds)
		accs = append(accs, a)
	}
	sort.Slice(accs, func(i, j int) bool {
		if accs[i].meta.HuntsCount != accs[j].meta.HuntsCount {
			return accs[i].meta.HuntsCount > accs[j].meta.HuntsCount
		}
		return strings.ToLower(accs[i].meta.Name) < strings.ToLower(accs[j].meta.Name)
	})

	used := map[string]bool{}
	keyToSlug := map[string]string{}
	out := make([]takeoutHunterMeta, 0, len(accs))
	for _, a := range accs {
		a.meta.ID = uniqueSlug(a.meta.Name, "hunter", used)
		keyToSlug[a.key] = a.meta.ID
		out = append(out, a.meta)
	}

	refsByHunt := make(map[int64][]string, len(hunts))
	for _, h := range hunts {
		refs := []string{}
		seen := map[string]bool{}
		for _, x := range h.Hunters {
			k := strings.ToLower(strings.TrimSpace(x.Name))
			if slug := keyToSlug[k]; slug != "" && !seen[slug] {
				seen[slug] = true
				refs = append(refs, slug)
			}
		}
		refsByHunt[h.ID] = refs
	}
	return out, refsByHunt
}

func derivePlaces(hunts []*Hunt, waypoints []Waypoint, standWinds []takeoutStandWind) ([]takeoutPlaceMeta, map[int64]string) {
	byKey := map[string]*takeoutPlaceMeta{}
	ensure := func(name string) *takeoutPlaceMeta {
		k := strings.ToLower(strings.TrimSpace(name))
		if k == "" {
			return nil
		}
		p := byKey[k]
		if p == nil {
			p = &takeoutPlaceMeta{Name: strings.TrimSpace(name), Type: "stand"}
			byKey[k] = p
		}
		return p
	}

	for _, w := range waypoints {
		p := ensure(w.Name)
		if p == nil {
			continue
		}
		lat, lon := w.Lat, w.Lon
		p.Lat, p.Lon = &lat, &lon
		p.CoordSource = "waypoint"
		p.Folder = w.Folder
		p.Icon = w.Icon
		p.Color = w.Color
		p.Notes = w.Notes
		if w.Icon != "" && landmarkIcon.MatchString(w.Icon) {
			p.Type = "landmark"
		} else {
			p.Type = "waypoint"
		}
	}

	for _, sw := range standWinds {
		p := ensure(sw.Name)
		if p == nil {
			continue
		}
		for _, w := range strings.Split(sw.Winds, ",") {
			if t := strings.TrimSpace(w); t != "" {
				p.PreferredWinds = append(p.PreferredWinds, t)
			}
		}
	}

	// Accumulate centroid coordinates from entries for stands without a waypoint.
	type coordSum struct {
		lat, lon float64
		n        int
	}
	centroids := map[string]*coordSum{}
	for _, h := range hunts {
		st := strings.TrimSpace(h.Stand)
		if st == "" {
			continue
		}
		p := ensure(st)
		if p != nil && p.CoordSource == "" && h.Lat != nil && h.Lon != nil {
			k := strings.ToLower(st)
			cs := centroids[k]
			if cs == nil {
				cs = &coordSum{}
				centroids[k] = cs
			}
			cs.lat += *h.Lat
			cs.lon += *h.Lon
			cs.n++
		}
	}
	for k, cs := range centroids {
		if p := byKey[k]; p != nil && p.CoordSource == "" && cs.n > 0 {
			lat := math.Round((cs.lat/float64(cs.n))*1e6) / 1e6
			lon := math.Round((cs.lon/float64(cs.n))*1e6) / 1e6
			p.Lat, p.Lon = &lat, &lon
			p.CoordSource = "entries_centroid"
		}
	}

	// Match each hunt to places identically to stands.js entriesAt() + wind scorecard.
	huntToPlaceKey := map[int64]string{}
	windMaps := map[string]map[string]*takeoutWindBucket{}
	for k, p := range byKey {
		windMaps[k] = map[string]*takeoutWindBucket{}
		for _, h := range hunts {
			matched := strings.EqualFold(strings.TrimSpace(h.Stand), p.Name)
			if !matched && strings.TrimSpace(h.Stand) == "" && h.Lat != nil && h.Lon != nil && p.Lat != nil && p.Lon != nil {
				if metresBetween(*p.Lat, *p.Lon, *h.Lat, *h.Lon) <= 100 {
					matched = true
				}
			}
			if !matched {
				continue
			}
			if _, ok := huntToPlaceKey[h.ID]; !ok {
				huntToPlaceKey[h.ID] = k
			}
			p.HuntsCount++
			p.HuntIDs = append(p.HuntIDs, h.ID)
			if h.NoHarvest {
				p.SitsCount++
			} else if !h.NotRecovered {
				p.HarvestsCount++
			}
			seenHere := 0
			for _, s := range h.Sightings {
				seenHere += s.Count
			}
			p.SightingsCount += seenHere
			if dm := huntDurationMin(h); dm != nil {
				p.SitMinutesTotal += *dm
			}
			if p.LastHuntedAt == "" || h.HarvestedAt > p.LastHuntedAt {
				p.LastHuntedAt = h.HarvestedAt
			}
			if h.Weather.WindMph != nil {
				dir := ""
				if *h.Weather.WindMph < 3 {
					dir = "Calm"
				} else {
					dir = compass8Deg(h.Weather.WindDir)
				}
				if dir != "" {
					wb := windMaps[k][dir]
					if wb == nil {
						wb = &takeoutWindBucket{Wind: dir}
						windMaps[k][dir] = wb
					}
					wb.Hunts++
					if !h.NoHarvest || seenHere > 0 {
						wb.SawTook++
					}
				}
			}
		}
	}

	keys := make([]string, 0, len(byKey))
	for k := range byKey {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		pi, pj := byKey[keys[i]], byKey[keys[j]]
		lmI, lmJ := pi.Type == "landmark", pj.Type == "landmark"
		if lmI != lmJ {
			return !lmI
		}
		if pi.HuntsCount != pj.HuntsCount {
			return pi.HuntsCount > pj.HuntsCount
		}
		return strings.ToLower(pi.Name) < strings.ToLower(pj.Name)
	})

	used := map[string]bool{}
	keyToSlug := map[string]string{}
	places := make([]takeoutPlaceMeta, 0, len(keys))
	for _, k := range keys {
		p := byKey[k]
		p.ID = uniqueSlug(p.Name, "place", used)
		keyToSlug[k] = p.ID
		wm := windMaps[k]
		if len(wm) > 0 {
			buckets := make([]takeoutWindBucket, 0, len(wm))
			for _, wb := range wm {
				wb.RatePct = int(math.Round(float64(wb.SawTook) * 100 / float64(wb.Hunts)))
				buckets = append(buckets, *wb)
			}
			sort.Slice(buckets, func(i, j int) bool {
				if buckets[i].Hunts != buckets[j].Hunts {
					return buckets[i].Hunts > buckets[j].Hunts
				}
				return buckets[i].Wind < buckets[j].Wind
			})
			p.WindEffectiveness = buckets
		}
		places = append(places, *p)
	}

	placeRefs := make(map[int64]string, len(hunts))
	for _, h := range hunts {
		if k, ok := huntToPlaceKey[h.ID]; ok {
			placeRefs[h.ID] = keyToSlug[k]
		}
	}
	return places, placeRefs
}

// --- streaming zip writer --------------------------------------------------

type zipRecorder struct {
	zw    *zip.Writer
	root  string
	files []takeoutManifestFile
}

func newZipRecorder(w io.Writer, root string) *zipRecorder {
	return &zipRecorder{zw: zip.NewWriter(w), root: root}
}

func (zr *zipRecorder) writeBytes(rel string, data []byte, method uint16) error {
	fullPath := zr.root + "/" + rel
	hdr := &zip.FileHeader{
		Name:     fullPath,
		Method:   method,
		Modified: time.Now().UTC(),
	}
	f, err := zr.zw.CreateHeader(hdr)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(data)
	if _, err := f.Write(data); err != nil {
		return err
	}
	zr.files = append(zr.files, takeoutManifestFile{
		Path:   rel,
		Bytes:  int64(len(data)),
		SHA256: hex.EncodeToString(sum[:]),
	})
	return nil
}

func (zr *zipRecorder) writeJSON(rel string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	b = append(b, '\n')
	return zr.writeBytes(rel, b, zip.Deflate)
}

func (zr *zipRecorder) writeCSV(rel string, head []string, rows [][]string) error {
	var buf bytes.Buffer
	buf.WriteString("\xEF\xBB\xBF") // UTF-8 BOM for Excel compatibility
	cw := csv.NewWriter(&buf)
	cw.UseCRLF = true
	if err := cw.Write(head); err != nil {
		return err
	}
	for _, row := range rows {
		if err := cw.Write(row); err != nil {
			return err
		}
	}
	cw.Flush()
	if err := cw.Error(); err != nil {
		return err
	}
	return zr.writeBytes(rel, buf.Bytes(), zip.Deflate)
}

func (zr *zipRecorder) copyFileStore(rel, diskPath string) (int64, string, error) {
	src, err := os.Open(diskPath)
	if err != nil {
		return 0, "", err
	}
	defer src.Close()
	fi, err := src.Stat()
	if err != nil {
		return 0, "", err
	}
	fullPath := zr.root + "/" + rel
	hdr := &zip.FileHeader{
		Name:     fullPath,
		Method:   zip.Store,
		Modified: fi.ModTime().UTC(),
	}
	dst, err := zr.zw.CreateHeader(hdr)
	if err != nil {
		return 0, "", err
	}
	hasher := sha256.New()
	n, err := io.Copy(io.MultiWriter(dst, hasher), src)
	if err != nil {
		return 0, "", err
	}
	shaHex := hex.EncodeToString(hasher.Sum(nil))
	zr.files = append(zr.files, takeoutManifestFile{
		Path:   rel,
		Bytes:  n,
		SHA256: shaHex,
	})
	return n, shaHex, nil
}

// --- HTTP handlers ---------------------------------------------------------

func (s *server) handleTakeoutSummary(w http.ResponseWriter, r *http.Request) {
	ds, err := loadTakeoutData(r.Context(), s.db, r, s.cfg.DataDir)
	if err != nil {
		serverErr(w, err)
		return
	}
	hunters, _ := deriveHunters(ds.Hunts)
	places, _ := derivePlaces(ds.Hunts, ds.Waypoints, ds.StandWinds)

	var photoCount int
	var photoBytes int64
	for _, h := range ds.Hunts {
		for _, p := range ds.PhotosByHunt[h.ID] {
			if p.DiskPath != "" {
				photoCount++
				photoBytes += p.DiskSize
			}
		}
	}
	// Light estimate for JSON/CSV/GPX/Markdown/README metadata overhead.
	est := photoBytes + int64(len(ds.Hunts))*6144 + int64(len(ds.Waypoints))*1024 + 16384
	writeJSON(w, takeoutSummary{
		Hunts:          len(ds.Hunts),
		RealHunts:      ds.RealHunts,
		SampleHunts:    ds.SampleHunts,
		IncludeSamples: ds.IncludeSamples,
		Photos:         photoCount,
		Waypoints:      len(ds.Waypoints),
		Places:         len(places),
		Hunters:        len(hunters),
		EstimatedBytes: est,
		Filename:       "huntlog-takeout-" + time.Now().In(s.cfg.Loc).Format("2006-01-02") + ".zip",
	})
}

func (s *server) handleTakeout(w http.ResponseWriter, r *http.Request) {
	select {
	case s.takeoutSem <- struct{}{}:
		defer func() { <-s.takeoutSem }()
	default:
		writeErr(w, http.StatusTooManyRequests, "Another full archive export is running. Try again in a moment.")
		return
	}

	ds, err := loadTakeoutData(r.Context(), s.db, r, s.cfg.DataDir)
	if err != nil {
		serverErr(w, err)
		return
	}

	nowLocal := time.Now().In(s.cfg.Loc)
	root := "huntlog-takeout-" + nowLocal.Format("2006-01-02")
	filename := root + ".zip"

	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Now().Add(5 * time.Minute))

	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")

	zr := newZipRecorder(w, root)
	if err := s.writeTakeoutArchive(zr, ds, principalFrom(r)); err != nil {
		log.Printf("takeout: streaming archive: %v", err)
		return
	}
	if err := zr.zw.Close(); err != nil {
		log.Printf("takeout: closing archive: %v", err)
	}
}

func (s *server) writeTakeoutArchive(zr *zipRecorder, ds *takeoutDataset, p *Principal) error {
	hunters, hunterRefs := deriveHunters(ds.Hunts)
	places, placeRefs := derivePlaces(ds.Hunts, ds.Waypoints, ds.StandWinds)

	prop := takeoutPropertyMeta{
		PropertyName:    s.cfg.PropertyName,
		PropertyLat:     s.cfg.PropertyLat,
		PropertyLon:     s.cfg.PropertyLon,
		TimeZone:        s.cfg.Loc.String(),
		ValidationLabel: s.cfg.ValidationLabel,
		AppVersion:      version,
	}

	// Build folder assignments for every hunt first so summaries can reference paths cleanly.
	foldersByID := make(map[int64]string, len(ds.Hunts))
	seasonsByID := make(map[int64]string, len(ds.Hunts))
	titlesByID := make(map[int64]string, len(ds.Hunts))
	usedFolders := map[string]bool{}
	for _, h := range ds.Hunts {
		season := huntSeasonLabel(h.HarvestedAt)
		title := huntTitle(h)
		stamp := strings.NewReplacer("-", "", ":", "", "T", "_").Replace(h.HarvestedAt)
		if len(h.HarvestedAt) >= 16 {
			stamp = h.HarvestedAt[:10] + "_" + h.HarvestedAt[11:13] + h.HarvestedAt[14:16]
		}
		slug := slugify(title, h.Kind, 40)
		folder := fmt.Sprintf("hunts/%s/%s_%s_id-%d", season, stamp, slug, h.ID)
		for usedFolders[folder] {
			folder += "-dup"
		}
		usedFolders[folder] = true
		foldersByID[h.ID] = folder
		seasonsByID[h.ID] = season
		titlesByID[h.ID] = title
	}

	// Metadata files
	if err := zr.writeJSON("metadata/property.json", prop); err != nil {
		return err
	}
	if err := zr.writeJSON("metadata/hunters.json", hunters); err != nil {
		return err
	}
	if err := writeHuntersCSV(zr, hunters); err != nil {
		return err
	}
	if err := zr.writeJSON("metadata/places.json", places); err != nil {
		return err
	}
	if err := writePlacesCSV(zr, places); err != nil {
		return err
	}
	if err := zr.writeJSON("metadata/waypoints.json", ds.Waypoints); err != nil {
		return err
	}
	if err := zr.writeBytes("metadata/waypoints.gpx", buildWaypointsGPX(ds.Waypoints), zip.Deflate); err != nil {
		return err
	}
	if err := zr.writeJSON("metadata/waypoints.geojson", buildWaypointsGeoJSON(places, ds.Waypoints)); err != nil {
		return err
	}
	if err := zr.writeJSON("metadata/map_features.json", ds.MapFeatures); err != nil {
		return err
	}
	if err := zr.writeJSON("metadata/map_features.geojson", buildMapFeaturesGeoJSON(ds.MapFeatures)); err != nil {
		return err
	}
	if err := zr.writeJSON("metadata/stand_winds.json", ds.StandWinds); err != nil {
		return err
	}

	// Summary files
	if err := writeHuntsCSV(zr, ds.Hunts, prop.ValidationLabel, titlesByID, foldersByID); err != nil {
		return err
	}
	if err := writeSightingsCSV(zr, ds.Hunts); err != nil {
		return err
	}
	if err := writeBagAndCatchCSV(zr, ds.Hunts); err != nil {
		return err
	}
	if err := zr.writeBytes("summary/hunts.gpx", buildHuntsGPX(ds.Hunts, titlesByID), zip.Deflate); err != nil {
		return err
	}
	if err := zr.writeJSON("summary/hunts.geojson", buildHuntsGeoJSON(ds.Hunts, titlesByID, foldersByID)); err != nil {
		return err
	}

	// Per-hunt folders + photos
	index := make([]takeoutIndexEntry, 0, len(ds.Hunts))
	exportedPhotos := 0
	for _, h := range ds.Hunts {
		folder := foldersByID[h.ID]
		season := seasonsByID[h.ID]
		title := titlesByID[h.ID]

		var photoMetas []takeoutPhotoMeta
		for i, pr := range ds.PhotosByHunt[h.ID] {
			if pr.DiskPath == "" {
				continue
			}
			fileRel := fmt.Sprintf("photos/%02d_%s.jpg", i+1, pr.ID)
			nBytes, shaHex, err := zr.copyFileStore(folder+"/"+fileRel, pr.DiskPath)
			if err != nil {
				return err
			}
			exportedPhotos++
			photoMetas = append(photoMetas, takeoutPhotoMeta{
				ID:        pr.ID,
				File:      fileRel,
				Width:     pr.Width,
				Height:    pr.Height,
				TakenAt:   pr.TakenAt,
				CreatedBy: pr.CreatedBy,
				CreatedAt: pr.CreatedAt,
				Position:  pr.Position,
				IsCover:   i == 0,
				Bytes:     nBytes,
				SHA256:    shaHex,
			})
		}
		if len(photoMetas) > 0 {
			if err := zr.writeJSON(folder+"/photos/photos.json", photoMetas); err != nil {
				return err
			}
		}

		entry := takeoutHuntEntry{
			Hunt:        h,
			Title:       title,
			Season:      season,
			Folder:      folder,
			DurationMin: huntDurationMin(h),
			NWTFScore:   huntTurkeyScore(h),
			PlaceRef:    placeRefs[h.ID],
			HunterRefs:  hunterRefs[h.ID],
			PhotoFiles:  photoMetas,
		}
		if err := zr.writeJSON(folder+"/entry.json", entry); err != nil {
			return err
		}
		if err := zr.writeBytes(folder+"/entry.md", []byte(renderEntryMarkdown(h, title, prop.ValidationLabel, photoMetas)), zip.Deflate); err != nil {
			return err
		}
		if rawHourly := ds.HourlyByHunt[h.ID]; rawHourly != "" {
			var pretty bytes.Buffer
			if json.Indent(&pretty, []byte(rawHourly), "", "  ") == nil {
				pretty.WriteByte('\n')
				if err := zr.writeBytes(folder+"/weather-hourly.json", pretty.Bytes(), zip.Deflate); err != nil {
					return err
				}
			} else {
				if err := zr.writeBytes(folder+"/weather-hourly.json", []byte(rawHourly), zip.Deflate); err != nil {
					return err
				}
			}
		}
		if fc := buildHuntTrackGeoJSON(h, title); fc != nil {
			if err := zr.writeJSON(folder+"/track.geojson", fc); err != nil {
				return err
			}
		}

		index = append(index, takeoutIndexEntry{
			ID:           h.ID,
			Season:       season,
			Folder:       folder,
			Kind:         h.Kind,
			Title:        title,
			HarvestedAt:  h.HarvestedAt,
			EndedAt:      h.EndedAt,
			NoHarvest:    h.NoHarvest,
			NotRecovered: h.NotRecovered,
			Stand:        h.Stand,
			PlaceRef:     placeRefs[h.ID],
			PhotoCount:   len(photoMetas),
		})
	}

	if err := zr.writeJSON("hunts/index.json", index); err != nil {
		return err
	}

	exportedBy := "member"
	if p != nil && p.Name != "" {
		exportedBy = p.Name
	}
	counts := map[string]int{
		"hunts":       len(ds.Hunts),
		"realHunts":   ds.RealHunts,
		"sampleHunts": ds.SampleHunts,
		"photos":      exportedPhotos,
		"waypoints":   len(ds.Waypoints),
		"places":      len(places),
		"hunters":     len(hunters),
		"standWinds":  len(ds.StandWinds),
	}
	if err := zr.writeBytes("README.md", []byte(renderTakeoutREADME(prop, counts, ds.IncludeSamples, exportedBy)), zip.Deflate); err != nil {
		return err
	}

	manifest := takeoutManifest{
		SchemaVersion:      takeoutSchemaVersion,
		AppVersion:         version,
		ExportedAt:         time.Now().UTC().Format(time.RFC3339),
		ExportedBy:         exportedBy,
		IncludesSampleData: ds.IncludeSamples,
		Property:           prop,
		Counts:             counts,
		Files:              zr.files,
	}
	return zr.writeJSON("manifest.json", manifest)
}

// --- CSV generators --------------------------------------------------------

func fmtOptFloat(v *float64, prec int) string {
	if v == nil {
		return ""
	}
	return strconv.FormatFloat(*v, 'f', prec, 64)
}

func fmtOptTrimFloat(v *float64) string {
	if v == nil {
		return ""
	}
	return strconv.FormatFloat(*v, 'f', -1, 64)
}

func fmtOptInt(v *int) string {
	if v == nil {
		return ""
	}
	return strconv.Itoa(*v)
}

func formatSightingsText(h *Hunt) string {
	if len(h.Sightings) == 0 {
		return ""
	}
	parts := make([]string, 0, len(h.Sightings))
	for _, s := range h.Sightings {
		var extra []string
		if s.SeenAt != "" {
			extra = append(extra, s.SeenAt)
		}
		if s.Reason != "" {
			extra = append(extra, s.Reason)
		}
		if s.Notes != "" {
			extra = append(extra, s.Notes)
		}
		item := fmt.Sprintf("%d %s", s.Count, s.Species)
		if len(extra) > 0 {
			item += " (" + strings.Join(extra, ", ") + ")"
		}
		parts = append(parts, item)
	}
	return strings.Join(parts, "; ")
}

func formatBagText(h *Hunt) string {
	if len(h.Bag) == 0 {
		return ""
	}
	parts := make([]string, 0, len(h.Bag))
	for _, b := range h.Bag {
		parts = append(parts, fmt.Sprintf("%d %s", b.Count, b.Species))
	}
	return strings.Join(parts, "; ")
}

func formatCatchText(h *Hunt) string {
	if len(h.Catch) == 0 {
		return ""
	}
	totals := map[string]int{}
	for _, c := range h.Catch {
		totals[c.Size] += c.Count
	}
	var parts []string
	for _, sz := range [][3]string{{"adult", "adult", "adults"}, {"yearling", "yearling", "yearlings"}, {"piglet", "piglet", "piglets"}} {
		if n := totals[sz[0]]; n > 0 {
			parts = append(parts, fmt.Sprintf("%d %s", n, pluralizeWord(n, sz[1], sz[2])))
		}
	}
	return strings.Join(parts, ", ")
}

func writeHuntsCSV(zr *zipRecorder, hunts []*Hunt, valLabel string, titles, folders map[int64]string) error {
	head := []string{
		"ID", "Date", "Time", "End time", "Duration (min)", "Kind", "Outcome", "Title", "Species", "Sex",
		"Shooter", "Hunters", "Property", "Area", "Stand", "Latitude", "Longitude", "Place", "Location source",
		"Weapon type", "Weapon", "Weight (lb)", "Weight kind", "Points", "Rack (in)", "Spread (in)",
		"Main beam (in)", "Beam circumference (in)", "Age (years)", "Lactating", "Beard (in)", "Beards",
		"Left spur (in)", "Right spur (in)", "NWTF score", "Longest tusk (in)", "Recovered",
		"Last blood lat", "Last blood lon", "Shot distance (yd)", "Shot placement",
		"Setup/Habitat/Method", "Activity/Flight/Gobbling", "Decoys", "Calls", "Shells fired", "Bands",
		"Bait", "Got away", "Bird/Varmint bag", "Hog catch", "Animals seen", valLabel,
		"Temp (F)", "Feels (F)", "Wind (mph)", "Wind from (deg)", "Pressure (inHg)", "Pressure trend",
		"Conditions", "Moon", "Moon illumination (%)", "Sunrise", "Sunset", "Photos", "Sample",
		"Notes", "Archive folder",
	}
	rows := make([][]string, 0, len(hunts))
	for _, h := range hunts {
		datePart, timePart := h.HarvestedAt, ""
		if len(h.HarvestedAt) >= 16 {
			datePart, timePart = h.HarvestedAt[:10], h.HarvestedAt[11:16]
		}
		endPart := ""
		if len(h.EndedAt) >= 16 {
			endPart = h.EndedAt[11:16]
		}
		durStr := ""
		if dm := huntDurationMin(h); dm != nil {
			durStr = strconv.Itoa(*dm)
		}
		outcome := "Harvested"
		recStr := "Yes"
		if h.NoHarvest {
			outcome = "No harvest"
			recStr = ""
		} else if h.NotRecovered {
			outcome = "Not recovered"
			recStr = "No"
		}
		hunterNames := make([]string, 0, len(h.Hunters))
		for _, x := range h.Hunters {
			hunterNames = append(hunterNames, x.Name)
		}
		shooter := ""
		if !h.NoHarvest && (h.Kind == "deer" || h.Kind == "turkey") {
			shooter = shooterName(h)
		}
		lact := ""
		if h.Lactating != nil {
			if *h.Lactating {
				lact = "Yes"
			} else {
				lact = "No"
			}
		}
		lbLat, lbLon := "", ""
		if h.LastBlood != nil {
			lbLat = strconv.FormatFloat(h.LastBlood.Lat, 'f', 6, 64)
			lbLon = strconv.FormatFloat(h.LastBlood.Lon, 'f', 6, 64)
		}
		sampleStr := "No"
		if h.IsSample {
			sampleStr = "Yes"
		}
		w := h.Weather
		rows = append(rows, []string{
			strconv.FormatInt(h.ID, 10), datePart, timePart, endPart, durStr, h.Kind, outcome, titles[h.ID],
			h.Species, h.Sex, shooter, strings.Join(hunterNames, "; "), h.Property, h.Area, h.Stand,
			fmtOptFloat(h.Lat, 6), fmtOptFloat(h.Lon, 6), h.PlaceLabel, h.LocationSource,
			h.WeaponType, h.Weapon, fmtOptTrimFloat(h.WeightLb), h.WeightKind, fmtOptInt(h.Points),
			fmtOptTrimFloat(h.RackIn), fmtOptTrimFloat(h.SpreadIn), fmtOptTrimFloat(h.BeamIn), fmtOptTrimFloat(h.BaseIn),
			h.AgeClass, lact, fmtOptTrimFloat(h.BeardIn), fmtOptInt(h.Beards), fmtOptTrimFloat(h.SpurLIn),
			fmtOptTrimFloat(h.SpurRIn), fmtOptFloat(huntTurkeyScore(h), 2), fmtOptTrimFloat(h.TuskIn), recStr,
			lbLat, lbLon, fmtOptInt(h.ShotYd), h.ShotPlacement, h.Setup, h.Activity, h.Decoys, h.Calls,
			fmtOptInt(h.Shells), h.Bands, h.Bait, fmtOptInt(h.Escaped), formatBagText(h), formatCatchText(h),
			formatSightingsText(h), h.Validation, fmtOptTrimFloat(w.TempF), fmtOptTrimFloat(w.FeelsF),
			fmtOptTrimFloat(w.WindMph), fmtOptInt(w.WindDir), fmtOptTrimFloat(w.PressureInHg), w.PressureTrend,
			w.Conditions, w.MoonName, fmtOptInt(w.MoonIllum), w.Sunrise, w.Sunset,
			strconv.Itoa(len(h.Photos)), sampleStr, h.Notes, folders[h.ID],
		})
	}
	return zr.writeCSV("summary/hunts.csv", head, rows)
}

func writeSightingsCSV(zr *zipRecorder, hunts []*Hunt) error {
	head := []string{"Hunt ID", "Date", "Kind", "Stand", "Position", "Species", "Count", "Time seen", "Why not shot", "Notes"}
	var rows [][]string
	for _, h := range hunts {
		for i, s := range h.Sightings {
			rows = append(rows, []string{
				strconv.FormatInt(h.ID, 10), h.HarvestedAt, h.Kind, h.Stand,
				strconv.Itoa(i), s.Species, strconv.Itoa(s.Count), s.SeenAt, s.Reason, s.Notes,
			})
		}
	}
	return zr.writeCSV("summary/sightings.csv", head, rows)
}

func writeBagAndCatchCSV(zr *zipRecorder, hunts []*Hunt) error {
	head := []string{"Hunt ID", "Date", "Kind", "Stand", "Type", "Species / Size", "Sex", "Count"}
	var rows [][]string
	for _, h := range hunts {
		for _, b := range h.Bag {
			rows = append(rows, []string{
				strconv.FormatInt(h.ID, 10), h.HarvestedAt, h.Kind, h.Stand, "bag", b.Species, "", strconv.Itoa(b.Count),
			})
		}
		for _, c := range h.Catch {
			rows = append(rows, []string{
				strconv.FormatInt(h.ID, 10), h.HarvestedAt, h.Kind, h.Stand, "catch", c.Size, c.Sex, strconv.Itoa(c.Count),
			})
		}
	}
	return zr.writeCSV("summary/bag_and_catch.csv", head, rows)
}

func writeHuntersCSV(zr *zipRecorder, hunters []takeoutHunterMeta) error {
	head := []string{"ID", "Name", "Variants", "Hunts", "Harvests", "Shooter", "No harvest", "First hunt", "Last hunt", "Kinds"}
	rows := make([][]string, 0, len(hunters))
	for _, h := range hunters {
		rows = append(rows, []string{
			h.ID, h.Name, strings.Join(h.Variants, "; "), strconv.Itoa(h.HuntsCount),
			strconv.Itoa(h.HarvestsCount), strconv.Itoa(h.ShooterCount), strconv.Itoa(h.NoHarvestCount),
			h.FirstHuntAt, h.LastHuntAt, strings.Join(h.Kinds, "; "),
		})
	}
	return zr.writeCSV("metadata/hunters.csv", head, rows)
}

func writePlacesCSV(zr *zipRecorder, places []takeoutPlaceMeta) error {
	head := []string{"ID", "Name", "Type", "Latitude", "Longitude", "Coord source", "Preferred winds", "Folder", "Icon", "Hunts", "Harvests", "No-harvest sits", "Sightings", "Sit minutes", "Last hunted", "Notes"}
	rows := make([][]string, 0, len(places))
	for _, p := range places {
		rows = append(rows, []string{
			p.ID, p.Name, p.Type, fmtOptFloat(p.Lat, 6), fmtOptFloat(p.Lon, 6), p.CoordSource,
			strings.Join(p.PreferredWinds, ","), p.Folder, p.Icon,
			strconv.Itoa(p.HuntsCount), strconv.Itoa(p.HarvestsCount), strconv.Itoa(p.SitsCount),
			strconv.Itoa(p.SightingsCount), strconv.Itoa(p.SitMinutesTotal), p.LastHuntedAt, p.Notes,
		})
	}
	return zr.writeCSV("metadata/places.csv", head, rows)
}

// --- GPX 1.1 & GeoJSON generators ------------------------------------------

func xmlEscape(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

func buildHuntsGPX(hunts []*Hunt, titles map[int64]string) []byte {
	var b bytes.Buffer
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n")
	b.WriteString(`<gpx version="1.1" creator="Hunt Log Takeout" xmlns="http://www.topografix.com/GPX/1/1">` + "\n")
	b.WriteString("  <metadata><name>Hunt Log Hunts</name><time>" + time.Now().UTC().Format(time.RFC3339) + "</time></metadata>\n")
	syms := map[string]string{"waterfowl": "Ducks", "dove": "Ducks", "turkey": "Turkey", "trap": "Trap", "varmint": "Coyote"}
	for _, h := range hunts {
		if h.Lat == nil || h.Lon == nil {
			continue
		}
		datePart := h.HarvestedAt
		if len(datePart) >= 10 {
			datePart = datePart[:10]
		}
		name := datePart + " " + titles[h.ID]
		if h.Stand != "" {
			name += " · " + h.Stand
		}
		var desc []string
		if h.NoHarvest {
			desc = append(desc, "No harvest")
		} else if h.NotRecovered {
			desc = append(desc, "Not recovered")
		}
		if s := shooterName(h); s != "" && !h.NoHarvest {
			desc = append(desc, s)
		}
		if h.Notes != "" {
			desc = append(desc, h.Notes)
		}
		sym := syms[h.Kind]
		if sym == "" {
			sym = "Deer"
		}
		fmt.Fprintf(&b, "  <wpt lat=\"%.6f\" lon=\"%.6f\">\n", *h.Lat, *h.Lon)
		if t, err := time.Parse("2006-01-02T15:04", h.HarvestedAt); err == nil {
			b.WriteString("    <time>" + t.UTC().Format(time.RFC3339) + "</time>\n")
		}
		b.WriteString("    <name>" + xmlEscape(name) + "</name>\n")
		if len(desc) > 0 {
			b.WriteString("    <desc>" + xmlEscape(strings.Join(desc, ". ")) + "</desc>\n")
		}
		b.WriteString("    <sym>" + xmlEscape(sym) + "</sym>\n")
		b.WriteString("  </wpt>\n")
	}
	b.WriteString("</gpx>\n")
	return b.Bytes()
}

func buildWaypointsGPX(wps []Waypoint) []byte {
	var b bytes.Buffer
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n")
	b.WriteString(`<gpx version="1.1" creator="Hunt Log Takeout" xmlns="http://www.topografix.com/GPX/1/1">` + "\n")
	b.WriteString("  <metadata><name>Hunt Log Waypoints</name><time>" + time.Now().UTC().Format(time.RFC3339) + "</time></metadata>\n")
	for _, w := range wps {
		fmt.Fprintf(&b, "  <wpt lat=\"%.6f\" lon=\"%.6f\">\n", w.Lat, w.Lon)
		b.WriteString("    <name>" + xmlEscape(w.Name) + "</name>\n")
		if w.Notes != "" {
			b.WriteString("    <desc>" + xmlEscape(w.Notes) + "</desc>\n")
		}
		if w.Icon != "" {
			b.WriteString("    <sym>" + xmlEscape(w.Icon) + "</sym>\n")
		}
		if w.Folder != "" {
			b.WriteString("    <type>" + xmlEscape(w.Folder) + "</type>\n")
		}
		b.WriteString("  </wpt>\n")
	}
	b.WriteString("</gpx>\n")
	return b.Bytes()
}

type geoFeature struct {
	Type       string         `json:"type"`
	Geometry   map[string]any `json:"geometry"`
	Properties map[string]any `json:"properties"`
}

type geoFeatureCollection struct {
	Type     string       `json:"type"`
	Features []geoFeature `json:"features"`
}

func buildHuntsGeoJSON(hunts []*Hunt, titles, folders map[int64]string) geoFeatureCollection {
	fc := geoFeatureCollection{Type: "FeatureCollection", Features: []geoFeature{}}
	for _, h := range hunts {
		if h.Lat != nil && h.Lon != nil {
			fc.Features = append(fc.Features, geoFeature{
				Type:     "Feature",
				Geometry: map[string]any{"type": "Point", "coordinates": []float64{*h.Lon, *h.Lat}},
				Properties: map[string]any{
					"id":          h.ID,
					"featureType": "hunt",
					"kind":        h.Kind,
					"title":       titles[h.ID],
					"harvestedAt": h.HarvestedAt,
					"endedAt":     h.EndedAt,
					"noHarvest":   h.NoHarvest,
					"stand":       h.Stand,
					"area":        h.Area,
					"property":    h.Property,
					"folder":      folders[h.ID],
				},
			})
		}
		if line := trackCoords(h); len(line) >= 2 {
			fc.Features = append(fc.Features, geoFeature{
				Type:     "Feature",
				Geometry: map[string]any{"type": "LineString", "coordinates": line},
				Properties: map[string]any{
					"id":           h.ID,
					"featureType":  "recovery_track",
					"kind":         h.Kind,
					"title":        titles[h.ID],
					"notRecovered": h.NotRecovered,
					"folder":       folders[h.ID],
				},
			})
		}
	}
	return fc
}

func buildWaypointsGeoJSON(places []takeoutPlaceMeta, wps []Waypoint) geoFeatureCollection {
	fc := geoFeatureCollection{Type: "FeatureCollection", Features: []geoFeature{}}
	for _, p := range places {
		if p.Lat == nil || p.Lon == nil {
			continue
		}
		fc.Features = append(fc.Features, geoFeature{
			Type:     "Feature",
			Geometry: map[string]any{"type": "Point", "coordinates": []float64{*p.Lon, *p.Lat}},
			Properties: map[string]any{
				"id":             p.ID,
				"name":           p.Name,
				"type":           p.Type,
				"coordSource":    p.CoordSource,
				"preferredWinds": p.PreferredWinds,
				"folder":         p.Folder,
				"icon":           p.Icon,
				"huntsCount":     p.HuntsCount,
				"harvestsCount":  p.HarvestsCount,
			},
		})
	}
	return fc
}

func buildMapFeaturesGeoJSON(features []MapFeature) geoFeatureCollection {
	fc := geoFeatureCollection{Type: "FeatureCollection", Features: []geoFeature{}}
	for _, f := range features {
		var geom map[string]any
		if err := json.Unmarshal(f.Geometry, &geom); err != nil {
			continue
		}
		fc.Features = append(fc.Features, geoFeature{
			Type:     "Feature",
			Geometry: geom,
			Properties: map[string]any{
				"id":          f.ID,
				"kind":        f.Kind,
				"name":        f.Name,
				"notes":       f.Notes,
				"folder":      f.Folder,
				"color":       f.Color,
				"lineStyle":   f.LineStyle,
				"lineWeight":  f.LineWeight,
				"fillOpacity": f.FillOpacity,
				"visible":     f.Visible,
				"lengthM":     f.LengthM,
				"areaSqM":     f.AreaSqM,
			},
		})
	}
	return fc
}

func trackCoords(h *Hunt) [][]float64 {
	var coords [][]float64
	for _, pt := range []*Point{h.Shot, h.Hit, h.LastBlood, h.Recovered} {
		if pt != nil {
			coords = append(coords, []float64{pt.Lon, pt.Lat})
		}
	}
	return coords
}

func buildHuntTrackGeoJSON(h *Hunt, title string) *geoFeatureCollection {
	pts := []struct {
		role string
		pt   *Point
	}{
		{"shot", h.Shot},
		{"hit", h.Hit},
		{"lastBlood", h.LastBlood},
		{"recovered", h.Recovered},
	}
	var features []geoFeature
	var line [][]float64
	for _, item := range pts {
		if item.pt == nil {
			continue
		}
		c := []float64{item.pt.Lon, item.pt.Lat}
		line = append(line, c)
		features = append(features, geoFeature{
			Type:       "Feature",
			Geometry:   map[string]any{"type": "Point", "coordinates": c},
			Properties: map[string]any{"role": item.role, "huntId": h.ID, "title": title},
		})
	}
	if len(features) == 0 {
		return nil
	}
	if len(line) >= 2 {
		features = append(features, geoFeature{
			Type:       "Feature",
			Geometry:   map[string]any{"type": "LineString", "coordinates": line},
			Properties: map[string]any{"role": "track", "huntId": h.ID, "notRecovered": h.NotRecovered},
		})
	}
	return &geoFeatureCollection{Type: "FeatureCollection", Features: features}
}

// --- Markdown generators ---------------------------------------------------

func renderEntryMarkdown(h *Hunt, title, valLabel string, photos []takeoutPhotoMeta) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# %s\n\n", title)

	dateLine := h.HarvestedAt
	if h.EndedAt != "" {
		dateLine += " to " + h.EndedAt
		if dm := huntDurationMin(h); dm != nil {
			dateLine += " (" + fmtDurationLabel(*dm) + ")"
		}
	}
	fmt.Fprintf(&b, "- **When:** %s\n", dateLine)
	fmt.Fprintf(&b, "- **Kind:** %s\n", h.Kind)
	outcome := "Harvested"
	if h.NoHarvest {
		outcome = "No harvest"
	} else if h.NotRecovered {
		outcome = "Not recovered"
	}
	fmt.Fprintf(&b, "- **Outcome:** %s\n", outcome)
	if len(h.Hunters) > 0 {
		var hs []string
		for _, x := range h.Hunters {
			if x.IsShooter && !h.NoHarvest {
				hs = append(hs, x.Name+" (shooter)")
			} else {
				hs = append(hs, x.Name)
			}
		}
		fmt.Fprintf(&b, "- **Hunters:** %s\n", strings.Join(hs, ", "))
	}
	if loc := strings.Trim(strings.Join([]string{h.Stand, h.Area, h.Property}, " · "), " · "); loc != "" {
		fmt.Fprintf(&b, "- **Location:** %s\n", loc)
	}
	if h.Lat != nil && h.Lon != nil {
		fmt.Fprintf(&b, "- **Coordinates:** %.5f, %.5f", *h.Lat, *h.Lon)
		if h.PlaceLabel != "" {
			b.WriteString(" (" + h.PlaceLabel + ")")
		}
		b.WriteByte('\n')
	}
	if w := strings.Trim(strings.Join([]string{h.WeaponType, h.Weapon}, " · "), " · "); w != "" {
		label := "Weapon"
		if h.Kind == "trap" {
			label = "Trap"
		}
		fmt.Fprintf(&b, "- **%s:** %s\n", label, w)
	}
	if h.Validation != "" {
		fmt.Fprintf(&b, "- **%s:** %s\n", valLabel, h.Validation)
	}

	// Measurements & kind details
	var details []string
	if h.Sex != "" {
		details = append(details, fmt.Sprintf("Sex: %s", h.Sex))
	}
	if h.AgeClass != "" {
		details = append(details, fmt.Sprintf("Age: %s years", h.AgeClass))
	}
	if h.WeightLb != nil {
		w := fmt.Sprintf("Weight: %s lb", fmtOptTrimFloat(h.WeightLb))
		if h.WeightKind != "" {
			w += " (" + strings.ToLower(h.WeightKind) + ")"
		}
		details = append(details, w)
	}
	if h.Points != nil {
		details = append(details, fmt.Sprintf("Points: %d", *h.Points))
	}
	if h.RackIn != nil {
		details = append(details, fmt.Sprintf("Rack: %s in", fmtOptTrimFloat(h.RackIn)))
	}
	if h.SpreadIn != nil {
		details = append(details, fmt.Sprintf("Spread: %s in", fmtOptTrimFloat(h.SpreadIn)))
	}
	if h.BeamIn != nil {
		details = append(details, fmt.Sprintf("Main beam: %s in", fmtOptTrimFloat(h.BeamIn)))
	}
	if h.BaseIn != nil {
		details = append(details, fmt.Sprintf("Beam circumference: %s in", fmtOptTrimFloat(h.BaseIn)))
	}
	if h.BeardIn != nil {
		details = append(details, fmt.Sprintf("Beard: %s in", fmtOptTrimFloat(h.BeardIn)))
	}
	if sc := huntTurkeyScore(h); sc != nil {
		details = append(details, fmt.Sprintf("NWTF score: %.2f", *sc))
	}
	if h.TuskIn != nil {
		details = append(details, fmt.Sprintf("Longest tusk: %s in", fmtOptTrimFloat(h.TuskIn)))
	}
	if h.ShotYd != nil {
		details = append(details, fmt.Sprintf("Shot distance: %d yd", *h.ShotYd))
	}
	if h.ShotPlacement != "" {
		details = append(details, "Shot placement: "+h.ShotPlacement)
	}
	if h.Shells != nil {
		details = append(details, fmt.Sprintf("Shells fired: %d", *h.Shells))
	}
	if h.Setup != "" {
		details = append(details, "Setup: "+h.Setup)
	}
	if h.Activity != "" {
		details = append(details, "Activity: "+h.Activity)
	}
	if len(details) > 0 {
		b.WriteString("\n## Harvest & Details\n\n")
		for _, d := range details {
			fmt.Fprintf(&b, "- %s\n", d)
		}
	}

	if len(h.Bag) > 0 {
		b.WriteString("\n## Bag\n\n| Species | Count |\n|---|---:|\n")
		for _, bg := range h.Bag {
			fmt.Fprintf(&b, "| %s | %d |\n", bg.Species, bg.Count)
		}
	}
	if len(h.Catch) > 0 {
		b.WriteString("\n## Catch\n\n| Size | Sex | Count |\n|---|---|---:|\n")
		for _, c := range h.Catch {
			fmt.Fprintf(&b, "| %s | %s | %d |\n", c.Size, c.Sex, c.Count)
		}
	}
	if len(h.Sightings) > 0 {
		b.WriteString("\n## Animals Seen (Not Shot)\n\n| Animal | Count | Time | Reason | Notes |\n|---|---:|---|---|---|\n")
		for _, s := range h.Sightings {
			fmt.Fprintf(&b, "| %s | %d | %s | %s | %s |\n", s.Species, s.Count, s.SeenAt, s.Reason, s.Notes)
		}
	}

	w := h.Weather
	if w.TempF != nil || w.MoonName != "" || w.Sunrise != "" {
		b.WriteString("\n## Conditions\n\n")
		if w.TempF != nil {
			fmt.Fprintf(&b, "- **Temperature:** %s °F", fmtOptTrimFloat(w.TempF))
			if w.FeelsF != nil {
				fmt.Fprintf(&b, " (feels %s °F)", fmtOptTrimFloat(w.FeelsF))
			}
			b.WriteByte('\n')
		}
		if w.Conditions != "" {
			fmt.Fprintf(&b, "- **Sky:** %s\n", w.Conditions)
		}
		if w.WindMph != nil {
			fmt.Fprintf(&b, "- **Wind:** %s %s mph\n", compass16(w.WindDir), fmtOptTrimFloat(w.WindMph))
		}
		if w.PressureInHg != nil {
			fmt.Fprintf(&b, "- **Pressure:** %.2f inHg (%s)\n", *w.PressureInHg, w.PressureTrend)
		}
		if w.MoonName != "" {
			fmt.Fprintf(&b, "- **Moon:** %s (%s%%)\n", w.MoonName, fmtOptInt(w.MoonIllum))
		}
		if w.Sunrise != "" || w.Sunset != "" {
			fmt.Fprintf(&b, "- **Sun:** sunrise %s · sunset %s\n", w.Sunrise, w.Sunset)
		}
	}

	if h.Notes != "" {
		fmt.Fprintf(&b, "\n## Notes\n\n%s\n", h.Notes)
	}
	if len(photos) > 0 {
		b.WriteString("\n## Photos\n\n")
		for i, pm := range photos {
			fmt.Fprintf(&b, "![Photo %d](%s)\n", i+1, pm.File)
		}
	}
	return b.String()
}

func renderTakeoutREADME(prop takeoutPropertyMeta, counts map[string]int, includeSamples bool, exportedBy string) string {
	return fmt.Sprintf(`# Hunt Log Takeout Archive

- **Property:** %s (%.4f, %.4f · TZ: %s)
- **Exported by:** %s
- **Hunt Log version:** %s
- **Includes sample entries:** %v
- **Counts:** %d hunts (%d real, %d sample), %d photos, %d waypoints, %d places, %d hunters

## Structure & Open Formats

- manifest.json — Schema metadata and SHA-256 checksums for every file in this archive.
- summary/
  - hunts.csv, sightings.csv, bag_and_catch.csv — RFC 4180 CSV (UTF-8 BOM + CRLF).
  - hunts.gpx — Topografix GPX 1.1 waypoints for located entries.
  - hunts.geojson — RFC 7946 GeoJSON with entry points and shot/tracking LineStrings.
- metadata/
  - property.json — Property display name, coordinates, time zone, and validation label.
  - hunters.json / hunters.csv — Normalized hunter directory and activity totals.
  - places.json / places.csv — Unified stands, onX waypoints, centroids, and scorecards.
  - waypoints.json / waypoints.gpx / waypoints.geojson — Full waypoint backup (re-importable via GPX).
  - stand_winds.json — Preferred compass wind directions saved per stand.
- hunts/<season>/<entry>/
  - entry.json — Complete lossless JSON record for the hunt.
  - entry.md — Human-readable Markdown journal with relative links to photos/.
  - weather-hourly.json — Hourly weather series around the hunt (when cached).
  - track.geojson — Shot, hit, last-blood, and recovery pins + track (when logged).
  - photos/ — Full-resolution EXIF-stripped JPEGs and photos/photos.json.

No passwords, OAuth keys, or session secrets are ever included in this archive.
`, prop.PropertyName, prop.PropertyLat, prop.PropertyLon, prop.TimeZone, exportedBy,
		prop.AppVersion, includeSamples, counts["hunts"], counts["realHunts"], counts["sampleHunts"],
		counts["photos"], counts["waypoints"], counts["places"], counts["hunters"])
}
