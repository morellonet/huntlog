package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

type Hunter struct {
	Name      string `json:"name"`
	IsShooter bool   `json:"isShooter,omitempty"`
}

type BagItem struct {
	Species string `json:"species"`
	Count   int    `json:"count"`
}

// CatchItem is one cell of a hog-trap catch: how many of a size and sex.
type CatchItem struct {
	Size  string `json:"size"` // piglet | yearling | adult
	Sex   string `json:"sex"`  // boar | sow | unknown
	Count int    `json:"count"`
}

// Sighting is an animal (or group) seen during a hunt but not shot.
type Sighting struct {
	Species string `json:"species"`
	Count   int    `json:"count"`
	SeenAt  string `json:"seenAt,omitempty"`
	Reason  string `json:"reason,omitempty"`
	Notes   string `json:"notes,omitempty"`
}

var (
	catchSizes = []string{"piglet", "yearling", "adult"}
	catchSexes = []string{"boar", "sow", "unknown"}
)

type PhotoRef struct {
	ID     string `json:"id"`
	Width  int    `json:"w"`
	Height int    `json:"h"`
}

// Weather is the snapshot at the harvest hour, plus sun and moon.
type Weather struct {
	TempF         *float64 `json:"tempF,omitempty"`
	FeelsF        *float64 `json:"feelsF,omitempty"`
	TempChange24h *float64 `json:"tempChange24h,omitempty"`
	WindMph       *float64 `json:"windMph,omitempty"`
	GustMph       *float64 `json:"gustMph,omitempty"`
	WindDir       *int     `json:"windDir,omitempty"`
	PressureInHg  *float64 `json:"pressureInHg,omitempty"`
	PressureTrend string   `json:"pressureTrend,omitempty"`
	Humidity      *int     `json:"humidity,omitempty"`
	CloudPct      *int     `json:"cloudPct,omitempty"`
	PrecipIn      *float64 `json:"precipIn,omitempty"`
	Conditions    string   `json:"conditions,omitempty"`
	Sunrise       string   `json:"sunrise,omitempty"`
	Sunset        string   `json:"sunset,omitempty"`
	MoonPhase     *float64 `json:"moonPhase,omitempty"`
	MoonName      string   `json:"moonName,omitempty"`
	MoonIllum     *int     `json:"moonIllum,omitempty"`
	Source        string   `json:"source,omitempty"`
}

type Hunt struct {
	ID             int64           `json:"id"`
	Kind           string          `json:"kind"`
	HarvestedAt    string          `json:"harvestedAt"`
	Lat            *float64        `json:"lat,omitempty"`
	Lon            *float64        `json:"lon,omitempty"`
	LocationSource string          `json:"locationSource,omitempty"`
	Property       string          `json:"property,omitempty"`
	Area           string          `json:"area,omitempty"`
	Stand          string          `json:"stand,omitempty"`
	PlaceLabel     string          `json:"placeLabel,omitempty"`
	WeaponType     string          `json:"weaponType,omitempty"`
	Weapon         string          `json:"weapon,omitempty"`
	Species        string          `json:"species"`
	Sex            string          `json:"sex,omitempty"`
	WeightLb       *float64        `json:"weightLb,omitempty"`
	WeightKind     string          `json:"weightKind,omitempty"`
	Points         *int            `json:"points,omitempty"`
	RackIn         *float64        `json:"rackIn,omitempty"`
	SpreadIn       *float64        `json:"spreadIn,omitempty"`
	Notes          string          `json:"notes,omitempty"`
	Hunters        []Hunter        `json:"hunters"`
	Bag            []BagItem       `json:"bag"`
	Catch          []CatchItem     `json:"catch"`
	Sightings      []Sighting      `json:"sightings"`
	Photos         []PhotoRef      `json:"photos"`
	Weather        Weather         `json:"weather"`
	Hourly         json.RawMessage `json:"hourly,omitempty"`
	IsSample       bool            `json:"isSample,omitempty"`
	CreatedBy      string          `json:"createdBy"`
	CreatedAt      string          `json:"createdAt"`
	UpdatedBy      string          `json:"updatedBy"`
	UpdatedAt      string          `json:"updatedAt"`
	Validation     string          `json:"validation,omitempty"` // harvest validation or tag number
	Shot           *Point          `json:"shot,omitempty"`       // where the hunter shot from
	Hit            *Point          `json:"hit,omitempty"`        // where the animal was when hit
	LastBlood      *Point          `json:"lastBlood,omitempty"`  // optional approximate spot of last blood
	Recovered      *Point          `json:"recovered,omitempty"`  // where it was found
	NotRecovered   bool            `json:"notRecovered,omitempty"` // shot but not recovered
	NoHarvest      bool            `json:"noHarvest,omitempty"`    // hunt with no harvest taken
	EndedAt        string          `json:"endedAt,omitempty"`      // optional sit end time
	KindFields
}

// KindFields are what only some kinds record (see migrations/007_kinds.sql).
type KindFields struct {
	AgeClass      string   `json:"ageClass,omitempty"`  // deer
	Lactating     *bool    `json:"lactating,omitempty"` // does
	BeamIn        *float64 `json:"beamIn,omitempty"`    // deer: main beam length
	BaseIn        *float64 `json:"baseIn,omitempty"`    // deer: main beam circumference
	ShotYd        *int     `json:"shotYd,omitempty"`    // deer, turkey, hogs
	ShotPlacement string   `json:"shotPlacement,omitempty"`
	BeardIn       *float64 `json:"beardIn,omitempty"` // turkey: all beards together
	Beards        *int     `json:"beards,omitempty"`
	SpurLIn       *float64 `json:"spurLIn,omitempty"`
	SpurRIn       *float64 `json:"spurRIn,omitempty"`
	TuskIn        *float64 `json:"tuskIn,omitempty"`   // hogs: longest tusk
	Activity      string   `json:"activity,omitempty"` // turkey: gobbling; waterfowl, doves: flight
	Setup         string   `json:"setup,omitempty"`    // turkey setup, habitat, dove field, hog method, trap trigger
	Decoys        string   `json:"decoys,omitempty"`
	Calls         string   `json:"calls,omitempty"`
	Shells        *int     `json:"shells,omitempty"` // waterfowl, doves
	Bands         string   `json:"bands,omitempty"`
	Bait          string   `json:"bait,omitempty"`    // traps
	Escaped       *int     `json:"escaped,omitempty"` // traps
}

// Entry kinds, in the order the app shows them.
var kinds = []string{"deer", "waterfowl", "turkey", "dove", "hog", "trap", "varmint"}

// bagKind: a hunt's whole bag counted by species (birds and varmints).
// birdKind: the bird hunts, with shells, bands, flight and decoys.
// catchKind: hogs counted by size and sex.
func bagKind(k string) bool   { return birdKind(k) || k == "varmint" }
func birdKind(k string) bool  { return k == "waterfowl" || k == "dove" }
func catchKind(k string) bool { return k == "hog" || k == "trap" }

// shotKind: kinds with a shot distance and shot, hit and recovery points.
func shotKind(k string) bool { return k == "deer" || k == "turkey" || k == "hog" || k == "varmint" }

var kindSpecies = map[string]string{"deer": "White-tailed deer", "turkey": "Wild turkey", "hog": "Feral hog", "trap": "Feral hog"}

type Point struct {
	Lat float64 `json:"lat"`
	Lon float64 `json:"lon"`
}

func point(lat, lon *float64) *Point {
	if lat == nil || lon == nil {
		return nil
	}
	return &Point{*lat, *lon}
}

func latLon(p *Point) (any, any) {
	if p == nil {
		return nil, nil
	}
	return p.Lat, p.Lon
}

const huntCols = `id, kind, harvested_at, lat, lon, location_source, property, area, stand, place_label,
	weapon_type, weapon, species, sex, weight_lb, weight_kind, points, rack_in, spread_in, notes,
	temp_f, feels_f, temp_change_24h, wind_mph, gust_mph, wind_dir, pressure_inhg, pressure_trend,
	humidity, cloud_pct, precip_in, conditions, sunrise, sunset, moon_phase, moon_name, moon_illum,
	weather_source, is_sample, created_by, created_at, updated_by, updated_at,
	validation, shot_lat, shot_lon, hit_lat, hit_lon, recovered_lat, recovered_lon,
	not_recovered, last_blood_lat, last_blood_lon, no_harvest, ended_at,
	age_class, lactating, beam_in, base_in, shot_yd, shot_placement, beard_in, beards, spur_l_in, spur_r_in,
	tusk_in, activity, setup, decoys, calls, shells, bands, bait, escaped`

func scanHunt(sc interface{ Scan(...any) error }) (*Hunt, error) {
	h := &Hunt{Hunters: []Hunter{}, Bag: []BagItem{}, Catch: []CatchItem{}, Sightings: []Sighting{}, Photos: []PhotoRef{}}
	w, k := &h.Weather, &h.KindFields
	var sLat, sLon, hLat, hLon, rLat, rLon, bLat, bLon *float64
	err := sc.Scan(&h.ID, &h.Kind, &h.HarvestedAt, &h.Lat, &h.Lon, &h.LocationSource, &h.Property, &h.Area, &h.Stand, &h.PlaceLabel,
		&h.WeaponType, &h.Weapon, &h.Species, &h.Sex, &h.WeightLb, &h.WeightKind, &h.Points, &h.RackIn, &h.SpreadIn, &h.Notes,
		&w.TempF, &w.FeelsF, &w.TempChange24h, &w.WindMph, &w.GustMph, &w.WindDir, &w.PressureInHg, &w.PressureTrend,
		&w.Humidity, &w.CloudPct, &w.PrecipIn, &w.Conditions, &w.Sunrise, &w.Sunset, &w.MoonPhase, &w.MoonName, &w.MoonIllum,
		&w.Source, &h.IsSample, &h.CreatedBy, &h.CreatedAt, &h.UpdatedBy, &h.UpdatedAt,
		&h.Validation, &sLat, &sLon, &hLat, &hLon, &rLat, &rLon,
		&h.NotRecovered, &bLat, &bLon, &h.NoHarvest, &h.EndedAt,
		&k.AgeClass, &k.Lactating, &k.BeamIn, &k.BaseIn, &k.ShotYd, &k.ShotPlacement, &k.BeardIn, &k.Beards, &k.SpurLIn, &k.SpurRIn,
		&k.TuskIn, &k.Activity, &k.Setup, &k.Decoys, &k.Calls, &k.Shells, &k.Bands, &k.Bait, &k.Escaped)
	h.Shot, h.Hit, h.LastBlood, h.Recovered = point(sLat, sLon), point(hLat, hLon), point(bLat, bLon), point(rLat, rLon)
	return h, err
}

// loadHunts returns hunts (all, or those with the given ids) with hunters,
// bag and photos attached, newest first.
func loadHunts(ctx context.Context, db *sql.DB, where string, args ...any) ([]*Hunt, error) {
	rows, err := db.QueryContext(ctx, "SELECT "+huntCols+" FROM hunts "+where+" ORDER BY harvested_at DESC, id DESC", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []*Hunt{} // an empty log is [], not null: the app filters it
	byID := map[int64]*Hunt{}
	for rows.Next() {
		h, err := scanHunt(rows)
		if err != nil {
			return nil, err
		}
		list = append(list, h)
		byID[h.ID] = h
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return list, nil
	}
	if r, err := db.QueryContext(ctx, "SELECT hunt_id, name, is_shooter FROM hunt_hunters ORDER BY hunt_id, position"); err == nil {
		for r.Next() {
			var id int64
			var x Hunter
			r.Scan(&id, &x.Name, &x.IsShooter)
			if h := byID[id]; h != nil {
				h.Hunters = append(h.Hunters, x)
			}
		}
		r.Close()
		if err := r.Err(); err != nil {
			return nil, err
		}
	} else {
		return nil, err
	}
	if r, err := db.QueryContext(ctx, "SELECT hunt_id, species, count FROM bird_bag ORDER BY hunt_id, position"); err == nil {
		for r.Next() {
			var id int64
			var x BagItem
			r.Scan(&id, &x.Species, &x.Count)
			if h := byID[id]; h != nil {
				h.Bag = append(h.Bag, x)
			}
		}
		r.Close()
		if err := r.Err(); err != nil {
			return nil, err
		}
	} else {
		return nil, err
	}
	if r, err := db.QueryContext(ctx, `SELECT hunt_id, size, sex, count FROM hog_catch ORDER BY hunt_id,
		CASE size WHEN 'piglet' THEN 0 WHEN 'yearling' THEN 1 ELSE 2 END, CASE sex WHEN 'boar' THEN 0 WHEN 'sow' THEN 1 ELSE 2 END`); err == nil {
		for r.Next() {
			var id int64
			var x CatchItem
			r.Scan(&id, &x.Size, &x.Sex, &x.Count)
			if h := byID[id]; h != nil {
				h.Catch = append(h.Catch, x)
			}
		}
		r.Close()
		if err := r.Err(); err != nil {
			return nil, err
		}
	} else {
		return nil, err
	}
	if r, err := db.QueryContext(ctx, "SELECT hunt_id, species, count, seen_at, reason, notes FROM hunt_sightings ORDER BY hunt_id, position"); err == nil {
		for r.Next() {
			var id int64
			var x Sighting
			r.Scan(&id, &x.Species, &x.Count, &x.SeenAt, &x.Reason, &x.Notes)
			if h := byID[id]; h != nil {
				h.Sightings = append(h.Sightings, x)
			}
		}
		r.Close()
		if err := r.Err(); err != nil {
			return nil, err
		}
	} else {
		return nil, err
	}
	if r, err := db.QueryContext(ctx, "SELECT hunt_id, id, width, height FROM photos WHERE hunt_id IS NOT NULL ORDER BY hunt_id, position"); err == nil {
		for r.Next() {
			var id int64
			var x PhotoRef
			r.Scan(&id, &x.ID, &x.Width, &x.Height)
			if h := byID[id]; h != nil {
				h.Photos = append(h.Photos, x)
			}
		}
		r.Close()
		if err := r.Err(); err != nil {
			return nil, err
		}
	} else {
		return nil, err
	}
	return list, nil
}

func getHunt(ctx context.Context, db *sql.DB, id int64, withHourly bool) (*Hunt, error) {
	list, err := loadHunts(ctx, db, "WHERE id = ?", id)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return nil, sql.ErrNoRows
	}
	h := list[0]
	if withHourly {
		var raw string
		db.QueryRowContext(ctx, "SELECT weather_hourly FROM hunts WHERE id = ?", id).Scan(&raw)
		if raw != "" {
			h.Hourly = json.RawMessage(raw)
		}
	}
	return h, nil
}

// redact gives anonymous visitors only what their pages show: an allowlist,
// so a field added later stays members-only until it's listed here. Left
// out: exact locations, area, stand, weapon, notes (free text can name a
// stand), the validation number, who logged the entry and when (account
// names may be email addresses), photos and trophy measurements (weight,
// antlers, beard, spurs, tusks).
func redact(h *Hunt, p *Principal) {
	if p != nil && !p.Anonymous {
		return
	}
	k := h.KindFields
	*h = Hunt{
		ID: h.ID, Kind: h.Kind, HarvestedAt: h.HarvestedAt, Property: h.Property, PlaceLabel: h.PlaceLabel,
		Species: h.Species, Sex: h.Sex, NotRecovered: h.NotRecovered, Hunters: h.Hunters, Bag: h.Bag, Catch: h.Catch,
		Sightings: []Sighting{}, Photos: []PhotoRef{}, Weather: h.Weather, Hourly: guestHourly(h.Hourly), IsSample: h.IsSample,
		KindFields: KindFields{AgeClass: k.AgeClass, Lactating: k.Lactating, ShotYd: k.ShotYd, ShotPlacement: k.ShotPlacement,
			Activity: k.Activity, Setup: k.Setup, Decoys: k.Decoys, Calls: k.Calls, Shells: k.Shells, Bands: k.Bands,
			Bait: k.Bait, Escaped: k.Escaped},
	}
}

// guestHourly keeps the hour-by-hour strip's time, temperature and wind.
func guestHourly(raw json.RawMessage) json.RawMessage {
	var pts []struct {
		Time string   `json:"time"`
		Temp *float64 `json:"temp"`
		Wind *float64 `json:"wind"`
		Dir  *int     `json:"dir"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &pts) != nil {
		return nil
	}
	b, _ := json.Marshal(pts)
	return b
}

// --- input ---------------------------------------------------------------

type huntInput struct {
	Kind           string      `json:"kind"`
	HarvestedAt    string      `json:"harvestedAt"`
	Lat            *float64    `json:"lat"`
	Lon            *float64    `json:"lon"`
	LocationSource string      `json:"locationSource"`
	Property       string      `json:"property"`
	Area           string      `json:"area"`
	Stand          string      `json:"stand"`
	WeaponType     string      `json:"weaponType"`
	Weapon         string      `json:"weapon"`
	Species        string      `json:"species"`
	Sex            string      `json:"sex"`
	WeightLb       *float64    `json:"weightLb"`
	WeightKind     string      `json:"weightKind"`
	Points         *int        `json:"points"`
	RackIn         *float64    `json:"rackIn"`
	SpreadIn       *float64    `json:"spreadIn"`
	Notes          string      `json:"notes"`
	Hunters        []Hunter    `json:"hunters"`
	Bag            []BagItem   `json:"bag"`
	Catch          []CatchItem `json:"catch"`
	Sightings      []Sighting  `json:"sightings"`
	PhotoIDs       []string    `json:"photoIds"`
	ClientID       string      `json:"clientId"` // set by the phone's outbox; makes retries idempotent
	Validation     string      `json:"validation"`
	Shot           *Point      `json:"shot"`
	Hit            *Point      `json:"hit"`
	LastBlood      *Point      `json:"lastBlood"`
	Recovered      *Point      `json:"recovered"`
	NotRecovered   bool        `json:"notRecovered"`
	NoHarvest      bool        `json:"noHarvest"`
	EndedAt        string      `json:"endedAt"`
	KindFields
}

// clientIDRe matches the IDs phones give entries and photos (UUIDs, in practice).
var clientIDRe = regexp.MustCompile(`^[A-Za-z0-9-]{8,64}$`)
var seenAtRe = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)

type inputError string

func (e inputError) Error() string { return string(e) }

func clean(s string, max int) string {
	s = strings.Join(strings.Fields(s), " ")
	if len([]rune(s)) > max {
		s = string([]rune(s)[:max])
	}
	return s
}

// legacyKind turns the kinds before 2026-10-25 (game, bird) into today's, for
// entries saved on a phone before the change and uploaded after it.
func (in *huntInput) legacyKind() {
	sp := strings.ToLower(in.Species)
	switch in.Kind {
	case "game":
		switch {
		case strings.Contains(sp, "turkey"):
			in.Kind = "turkey"
			switch in.Sex {
			case "Gobbler":
				in.Sex = "Adult gobbler"
			case "Hen":
				in.Sex = "Bearded hen"
			}
		case strings.Contains(sp, "hog") || strings.Contains(sp, "pig") || strings.Contains(sp, "boar"):
			in.Kind = "hog"
			if len(in.Catch) == 0 {
				sex := strings.ToLower(in.Sex)
				if sex != "boar" && sex != "sow" {
					sex = "unknown"
				}
				in.Catch = []CatchItem{{Size: "adult", Sex: sex, Count: 1}}
			}
		default:
			in.Kind = "deer"
		}
	case "bird":
		in.Kind = "dove"
		for _, b := range in.Bag {
			if !strings.Contains(strings.ToLower(b.Species), "dove") {
				in.Kind = "waterfowl"
			}
		}
	}
}

func (in *huntInput) normalize(loc *time.Location) error {
	in.Kind = strings.ToLower(strings.TrimSpace(in.Kind))
	in.legacyKind()
	if !slices.Contains(kinds, in.Kind) {
		return inputError("Choose deer, waterfowl, turkey, doves, hogs, hog trap or varmints.")
	}
	ts := strings.TrimSpace(in.HarvestedAt)
	if len(ts) > 16 {
		ts = ts[:16] // drop seconds
	}
	t, err := time.ParseInLocation("2006-01-02T15:04", ts, loc)
	if err != nil {
		return inputError("Enter the date and time of the harvest.")
	}
	if t.After(time.Now().Add(24 * time.Hour)) {
		return inputError("The harvest time is in the future.")
	}
	in.HarvestedAt = t.Format("2006-01-02T15:04")
	in.EndedAt = strings.TrimSpace(in.EndedAt)
	if in.EndedAt != "" {
		ets := in.EndedAt
		if len(ets) > 16 {
			ets = ets[:16]
		}
		et, err := time.ParseInLocation("2006-01-02T15:04", ets, loc)
		if err != nil {
			return inputError("Enter a valid end time.")
		}
		if !et.After(t) {
			return inputError("End time must be after the start time.")
		}
		if et.Sub(t) > 24*time.Hour {
			return inputError("Sit duration can't be more than 24 hours.")
		}
		if et.After(time.Now().Add(24 * time.Hour)) {
			return inputError("The end time is in the future.")
		}
		in.EndedAt = et.Format("2006-01-02T15:04")
	}
	if (in.Lat == nil) != (in.Lon == nil) {
		return inputError("Location needs both latitude and longitude.")
	}
	if in.Lat != nil && (math.Abs(*in.Lat) > 90 || math.Abs(*in.Lon) > 180 || math.IsNaN(*in.Lat) || math.IsNaN(*in.Lon)) {
		return inputError("Location is out of range.")
	}
	if in.Lat == nil {
		in.LocationSource = ""
	} else {
		switch in.LocationSource {
		case "exif", "device", "map", "stand":
		default:
			in.LocationSource = "map"
		}
	}
	k := &in.KindFields
	for _, p := range []*string{&in.Property, &in.Area, &in.Stand, &in.WeaponType, &in.Weapon, &in.Species, &in.Sex, &in.WeightKind} {
		*p = clean(*p, 120)
	}
	for _, p := range []*string{&k.AgeClass, &k.ShotPlacement, &k.Activity, &k.Setup} {
		*p = clean(*p, 40)
	}
	for _, p := range []*string{&k.Decoys, &k.Calls, &k.Bands, &k.Bait} {
		*p = clean(*p, 200)
	}
	in.Validation = clean(in.Validation, 40)
	in.keepKindFields()
	for _, p := range []*Point{in.Shot, in.Hit, in.LastBlood, in.Recovered} {
		if p != nil && (math.Abs(p.Lat) > 90 || math.Abs(p.Lon) > 180 || math.IsNaN(p.Lat) || math.IsNaN(p.Lon) || (p.Lat == 0 && p.Lon == 0)) {
			return inputError("A shot or recovery point is out of range.")
		}
	}
	in.Notes = strings.TrimSpace(in.Notes)
	if len(in.Notes) > 5000 {
		in.Notes = in.Notes[:5000]
	}
	var hunters []Hunter
	seen := map[string]bool{}
	for _, h := range in.Hunters {
		h.Name = clean(h.Name, 80)
		if h.Name == "" || seen[strings.ToLower(h.Name)] {
			continue
		}
		seen[strings.ToLower(h.Name)] = true
		hunters = append(hunters, h)
	}
	if len(hunters) == 0 {
		if in.Kind == "trap" {
			return inputError("Add who checked the trap.")
		}
		return inputError("Add at least one hunter.")
	}
	if len(hunters) > 20 {
		return inputError("Too many hunters (20 at most).")
	}
	// Deer and turkey are one animal, taken by one of the party.
	if !in.NoHarvest && (in.Kind == "deer" || in.Kind == "turkey") {
		shooters := 0
		for _, h := range hunters {
			if h.IsShooter {
				shooters++
			}
		}
		if len(hunters) == 1 {
			hunters[0].IsShooter = true
		} else if shooters != 1 {
			return inputError("Mark which hunter took the animal.")
		}
	} else {
		for i := range hunters {
			hunters[i].IsShooter = false
		}
	}
	in.Hunters = hunters
	if !in.NoHarvest && catchKind(in.Kind) {
		// Merge the catch into one count per size and sex.
		counts := map[[2]string]int{}
		total := 0
		for _, c := range in.Catch {
			c.Size, c.Sex = strings.ToLower(strings.TrimSpace(c.Size)), strings.ToLower(strings.TrimSpace(c.Sex))
			if !slices.Contains(catchSizes, c.Size) || !slices.Contains(catchSexes, c.Sex) {
				return inputError("Unknown hog size or sex.")
			}
			if c.Count < 0 || c.Count > 500 {
				return inputError("A hog count is out of range.")
			}
			counts[[2]string{c.Size, c.Sex}] += c.Count
			total += c.Count
		}
		if total == 0 {
			return inputError("Count at least one hog.")
		}
		if total > 500 {
			return inputError("A hog count is out of range.")
		}
		in.Catch = nil
		for _, size := range catchSizes {
			for _, sex := range catchSexes {
				if n := counts[[2]string{size, sex}]; n > 0 {
					in.Catch = append(in.Catch, CatchItem{Size: size, Sex: sex, Count: n})
				}
			}
		}
	}
	if !in.NoHarvest && bagKind(in.Kind) {
		var bag []BagItem
		for _, b := range in.Bag {
			b.Species = clean(b.Species, 80)
			if b.Species == "" || b.Count <= 0 {
				continue
			}
			if b.Count > 1000 {
				return inputError("A bag count is too large.")
			}
			bag = append(bag, b)
		}
		if len(bag) == 0 {
			return inputError("Add at least one species and count to the bag.")
		}
		in.Bag = bag
	}
	var sightings []Sighting
	for _, s := range in.Sightings {
		s.Species = clean(s.Species, 80)
		s.Reason = clean(s.Reason, 40)
		s.Notes = clean(s.Notes, 200)
		s.SeenAt = strings.TrimSpace(s.SeenAt)
		if s.Species == "" || s.Count <= 0 {
			continue
		}
		if s.Count > 500 {
			return inputError("A sighting count is too large.")
		}
		if s.SeenAt != "" && !seenAtRe.MatchString(s.SeenAt) {
			return inputError("Enter sighting time as HH:MM.")
		}
		sightings = append(sightings, s)
	}
	if len(sightings) > 50 {
		return inputError("Too many sightings (50 at most).")
	}
	in.Sightings = sightings
	for _, m := range []struct {
		v   *float64
		max float64
	}{{in.WeightLb, 5000}, {in.RackIn, 400}, {in.SpreadIn, 50}, {k.BeamIn, 50}, {k.BaseIn, 20},
		{k.BeardIn, 80}, {k.SpurLIn, 4}, {k.SpurRIn, 4}, {k.TuskIn, 12}} {
		if m.v != nil && (*m.v < 0 || *m.v > m.max || math.IsNaN(*m.v)) {
			return inputError("A measurement is out of range.")
		}
	}
	for _, m := range []struct {
		v   *int
		max int
		msg string
	}{{in.Points, 80, "Points are out of range."}, {k.Beards, 20, "The number of beards is out of range."},
		{k.ShotYd, 2000, "The shot distance is out of range."}, {k.Shells, 2000, "Shells fired is out of range."},
		{k.Escaped, 500, "The number that got away is out of range."}} {
		if m.v != nil && (*m.v < 0 || *m.v > m.max) {
			return inputError(m.msg)
		}
	}
	if in.ClientID != "" && !clientIDRe.MatchString(in.ClientID) {
		return inputError("Bad client ID.")
	}
	if len(in.PhotoIDs) > 10 {
		return inputError("10 photos at most.")
	}
	return nil
}

// keepKindFields clears what this kind doesn't record, so an entry switched
// from one kind to another keeps nothing from the first.
func (in *huntInput) keepKindFields() {
	k := &in.KindFields
	kind := in.Kind
	deer, turkey, hog, trap, bird := kind == "deer", kind == "turkey", kind == "hog", kind == "trap", birdKind(kind)
	in.Species = kindSpecies[kind]
	if !deer && !turkey {
		in.Sex, in.Validation = "", ""
	}
	if !deer || in.Sex == "Doe" || in.Sex == "Button buck" {
		in.Points, in.RackIn, in.SpreadIn, k.BeamIn, k.BaseIn = nil, nil, nil, nil, nil
	}
	if !deer {
		k.AgeClass = ""
	}
	if !deer || in.Sex != "Doe" {
		k.Lactating = nil
	}
	if !turkey {
		k.BeardIn, k.Beards, k.SpurLIn, k.SpurRIn = nil, nil, nil, nil
	}
	if !hog {
		k.TuskIn = nil
	}
	if !shotKind(kind) {
		k.ShotYd, in.Shot, in.Hit, in.LastBlood, in.Recovered, in.NotRecovered = nil, nil, nil, nil, nil, false
	}
	if in.NotRecovered {
		in.Recovered = nil
		in.Validation = "" // unrecovered animals are not validated
	}
	if !deer && !hog {
		k.ShotPlacement = ""
	}
	if !turkey && !bird {
		k.Activity, k.Decoys = "", ""
	}
	if !turkey && kind != "waterfowl" && kind != "varmint" {
		k.Calls = ""
	}
	if !bird {
		k.Shells, k.Bands = nil, ""
	}
	if bagKind(kind) {
		in.WeightLb = nil // a bag has no one weight
	}
	if !trap {
		k.Bait, k.Escaped = "", nil
	}
	if deer {
		k.Setup = ""
	}
	if !catchKind(kind) {
		in.Catch = nil
	}
	if !bagKind(kind) {
		in.Bag = nil
	}
	switch {
	case trap:
		in.WeaponType = "Trap"
		in.WeightKind = ""
		if in.WeightLb != nil {
			in.WeightKind = "Estimated total"
		}
	case deer || hog:
		if in.WeightLb == nil {
			in.WeightKind = ""
		}
	default:
		in.WeightKind = "" // a turkey is weighed whole
	}
	if in.NoHarvest {
		in.Sex, in.Validation, in.WeightKind = "", "", ""
		in.WeightLb, in.Points, in.RackIn, in.SpreadIn = nil, nil, nil, nil
		k.AgeClass, k.Lactating, k.BeamIn, k.BaseIn = "", nil, nil, nil
		k.BeardIn, k.Beards, k.SpurLIn, k.SpurRIn, k.TuskIn = nil, nil, nil, nil, nil
		k.ShotYd, k.ShotPlacement = nil, ""
		in.Shot, in.Hit, in.LastBlood, in.Recovered, in.NotRecovered = nil, nil, nil, nil, false
		k.Bands = ""
		in.Bag, in.Catch = nil, nil
	}
}

// --- handlers ------------------------------------------------------------

func (s *server) listETag(ctx context.Context, p *Principal) string {
	var n, maxID int64
	var maxUp sql.NullString
	s.db.QueryRowContext(ctx, "SELECT count(*), coalesce(max(id),0), max(updated_at) FROM hunts").Scan(&n, &maxID, &maxUp)
	sum := sha256.Sum256([]byte(fmt.Sprintf("%d/%d/%s/%v/%d/%s", n, maxID, maxUp.String, p.Anonymous, s.dataGen.Load(), version)))
	return `W/"` + hex.EncodeToString(sum[:8]) + `"`
}

func (s *server) handleList(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r)
	etag := s.listETag(r.Context(), p)
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "private, no-cache")
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	where := ""
	if p != nil && p.Anonymous {
		where = "WHERE no_harvest = 0"
	}
	list, err := loadHunts(r.Context(), s.db, where)
	if err != nil {
		serverErr(w, err)
		return
	}
	for _, h := range list {
		redact(h, p)
	}
	writeJSON(w, map[string]any{"hunts": list})
}

func pathID(r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	return id, err == nil && id > 0
}

func (s *server) handleGet(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		http.NotFound(w, r)
		return
	}
	h, err := getHunt(r.Context(), s.db, id, true)
	if errors.Is(err, sql.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "Entry not found.")
		return
	} else if err != nil {
		serverErr(w, err)
		return
	}
	p := principalFrom(r)
	if p != nil && p.Anonymous && h.NoHarvest {
		writeErr(w, http.StatusNotFound, "Entry not found.")
		return
	}
	redact(h, p)
	writeJSON(w, h)
}

func (s *server) handleCreate(w http.ResponseWriter, r *http.Request) {
	s.saveHunt(w, r, 0)
}

func (s *server) handleUpdate(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		http.NotFound(w, r)
		return
	}
	s.saveHunt(w, r, id)
}

func (s *server) huntByClientID(r *http.Request, clientID string) *Hunt {
	if clientID == "" {
		return nil
	}
	var id int64
	if s.db.QueryRowContext(r.Context(), "SELECT id FROM hunts WHERE client_id = ?", clientID).Scan(&id) != nil {
		return nil
	}
	h, err := getHunt(r.Context(), s.db, id, true)
	if err != nil {
		return nil
	}
	return h
}

func (s *server) saveHunt(w http.ResponseWriter, r *http.Request, id int64) {
	p := principalFrom(r)
	var in huntInput
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&in); err != nil {
		writeErr(w, http.StatusBadRequest, "Bad request.")
		return
	}
	if err := in.normalize(s.cfg.Loc); err != nil {
		writeErr(w, http.StatusUnprocessableEntity, err.Error())
		return
	}
	var before *Hunt
	if id != 0 {
		in.ClientID = "" // only new entries carry one
		before, _ = getHunt(r.Context(), s.db, id, false)
	} else if existing := s.huntByClientID(r, in.ClientID); existing != nil {
		writeJSON(w, existing) // a retry of an upload that already arrived
		return
	}
	newID, refetch, err := writeHunt(r.Context(), s.db, s.cfg.DataDir, id, &in, p.Name, false)
	if err != nil && in.ClientID != "" && strings.Contains(err.Error(), "UNIQUE") {
		if existing := s.huntByClientID(r, in.ClientID); existing != nil {
			writeJSON(w, existing) // the same entry arrived twice at once
			return
		}
	}
	var ie inputError
	if errors.As(err, &ie) {
		writeErr(w, http.StatusUnprocessableEntity, ie.Error())
		return
	} else if errors.Is(err, sql.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "Entry not found.")
		return
	} else if err != nil {
		serverErr(w, err)
		return
	}
	if refetch {
		// Give the weather a few seconds so it shows right away; if a third
		// party is slow or down, the background worker finishes the job.
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		s.wx.updateHunt(ctx, newID)
		cancel()
		go s.geo.updateHunt(context.Background(), newID)
	}
	h, err := getHunt(r.Context(), s.db, newID, true)
	if err != nil {
		serverErr(w, err)
		return
	}
	idStr := strconv.FormatInt(newID, 10)
	if id == 0 {
		details := map[string]any{"hunt": huntAuditSnapshot(h)}
		if in.ClientID != "" {
			details["clientId"] = in.ClientID
		}
		s.audit.LogRequest(r, AuditEvent{
			Category: "hunt",
			Action:   "hunt.create",
			Outcome:  "success",
			Target:   &AuditTarget{Type: "hunt", ID: idStr, Label: huntAuditLabel(h)},
			Summary:  fmt.Sprintf("Created hunt #%d (%s)", newID, huntAuditLabel(h)),
			Details:  details,
		})
		w.WriteHeader(http.StatusCreated)
	} else {
		changed, beforeDiff, afterDiff := diffHunts(before, h)
		summary := fmt.Sprintf("Updated hunt #%d (%s)", newID, huntAuditLabel(h))
		if len(changed) > 0 {
			summary = fmt.Sprintf("Updated hunt #%d (%s): changed %s", newID, huntAuditLabel(h), strings.Join(changed, ", "))
		}
		s.audit.LogRequest(r, AuditEvent{
			Category: "hunt",
			Action:   "hunt.update",
			Outcome:  "success",
			Target:   &AuditTarget{Type: "hunt", ID: idStr, Label: huntAuditLabel(h)},
			Summary:  summary,
			Details: map[string]any{
				"changedFields": changed,
				"before":        beforeDiff,
				"after":         afterDiff,
			},
		})
	}
	writeJSON(w, h)
}

// writeHunt inserts (id == 0) or updates a hunt with its hunters, bag and
// photos. It reports whether weather and place need (re)fetching.
func writeHunt(ctx context.Context, db *sql.DB, dataDir string, id int64, in *huntInput, user string, sample bool) (int64, bool, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, false, err
	}
	defer tx.Rollback()
	now := nowUTC()
	refetch := true
	if id == 0 {
		var clientID *string
		if in.ClientID != "" {
			clientID = &in.ClientID
		}
		res, err := tx.ExecContext(ctx, `INSERT INTO hunts (kind, harvested_at, is_sample, client_id, created_by, created_at, updated_by, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, in.Kind, in.HarvestedAt, sample, clientID, user, now, user, now)
		if err != nil {
			return 0, false, err
		}
		id, _ = res.LastInsertId()
	} else {
		var oldAt string
		var oldLat, oldLon *float64
		err := tx.QueryRowContext(ctx, "SELECT harvested_at, lat, lon FROM hunts WHERE id = ?", id).Scan(&oldAt, &oldLat, &oldLon)
		if err != nil {
			return 0, false, err
		}
		refetch = oldAt != in.HarvestedAt || !sameFloat(oldLat, in.Lat) || !sameFloat(oldLon, in.Lon)
	}
	k := &in.KindFields
	sLat, sLon := latLon(in.Shot)
	hLat, hLon := latLon(in.Hit)
	bLat, bLon := latLon(in.LastBlood)
	rLat, rLon := latLon(in.Recovered)
	_, err = tx.ExecContext(ctx, `UPDATE hunts SET kind=?, harvested_at=?, lat=?, lon=?, location_source=?, property=?, area=?, stand=?,
		weapon_type=?, weapon=?, species=?, sex=?, weight_lb=?, weight_kind=?, points=?, rack_in=?, spread_in=?, notes=?,
		validation=?, shot_lat=?, shot_lon=?, hit_lat=?, hit_lon=?, recovered_lat=?, recovered_lon=?,
		not_recovered=?, last_blood_lat=?, last_blood_lon=?, no_harvest=?, ended_at=?,
		age_class=?, lactating=?, beam_in=?, base_in=?, shot_yd=?, shot_placement=?, beard_in=?, beards=?, spur_l_in=?, spur_r_in=?,
		tusk_in=?, activity=?, setup=?, decoys=?, calls=?, shells=?, bands=?, bait=?, escaped=?,
		updated_by=?, updated_at=? WHERE id=?`,
		in.Kind, in.HarvestedAt, in.Lat, in.Lon, in.LocationSource, in.Property, in.Area, in.Stand,
		in.WeaponType, in.Weapon, in.Species, in.Sex, in.WeightLb, in.WeightKind, in.Points, in.RackIn, in.SpreadIn, in.Notes,
		in.Validation, sLat, sLon, hLat, hLon, rLat, rLon,
		in.NotRecovered, bLat, bLon, in.NoHarvest, in.EndedAt,
		k.AgeClass, k.Lactating, k.BeamIn, k.BaseIn, k.ShotYd, k.ShotPlacement, k.BeardIn, k.Beards, k.SpurLIn, k.SpurRIn,
		k.TuskIn, k.Activity, k.Setup, k.Decoys, k.Calls, k.Shells, k.Bands, k.Bait, k.Escaped,
		user, now, id)
	if err != nil {
		return 0, false, err
	}
	if refetch {
		if _, err := tx.ExecContext(ctx, `UPDATE hunts SET weather_source='', weather_tries=0, place_label='' WHERE id=?`, id); err != nil {
			return 0, false, err
		}
	}
	tx.ExecContext(ctx, "DELETE FROM hunt_hunters WHERE hunt_id=?", id)
	for i, h := range in.Hunters {
		if _, err := tx.ExecContext(ctx, "INSERT INTO hunt_hunters (hunt_id, position, name, is_shooter) VALUES (?,?,?,?)", id, i, h.Name, h.IsShooter); err != nil {
			return 0, false, err
		}
	}
	tx.ExecContext(ctx, "DELETE FROM hog_catch WHERE hunt_id=?", id)
	for _, c := range in.Catch {
		if _, err := tx.ExecContext(ctx, "INSERT INTO hog_catch (hunt_id, size, sex, count) VALUES (?,?,?,?)", id, c.Size, c.Sex, c.Count); err != nil {
			return 0, false, err
		}
	}
	tx.ExecContext(ctx, "DELETE FROM bird_bag WHERE hunt_id=?", id)
	for i, b := range in.Bag {
		if _, err := tx.ExecContext(ctx, "INSERT INTO bird_bag (hunt_id, position, species, count) VALUES (?,?,?,?)", id, i, b.Species, b.Count); err != nil {
			return 0, false, err
		}
	}
	tx.ExecContext(ctx, "DELETE FROM hunt_sightings WHERE hunt_id=?", id)
	for i, sg := range in.Sightings {
		if _, err := tx.ExecContext(ctx, "INSERT INTO hunt_sightings (hunt_id, position, species, count, seen_at, reason, notes) VALUES (?,?,?,?,?,?,?)",
			id, i, sg.Species, sg.Count, sg.SeenAt, sg.Reason, sg.Notes); err != nil {
			return 0, false, err
		}
	}
	// Photos: keep the listed ones in order; drop the rest of this hunt's.
	keep := map[string]bool{}
	for i, pid := range in.PhotoIDs {
		res, err := tx.ExecContext(ctx, "UPDATE photos SET hunt_id=?, position=? WHERE id=? AND (hunt_id IS NULL OR hunt_id=?)", id, i, pid, id)
		if err != nil {
			return 0, false, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return 0, false, inputError("A photo is missing; upload it again.")
		}
		keep[pid] = true
	}
	var drop []string
	have, err := queryColumn[string](ctx, tx, "SELECT id FROM photos WHERE hunt_id=?", id)
	if err != nil {
		return 0, false, err
	}
	for _, pid := range have {
		if !keep[pid] {
			drop = append(drop, pid)
		}
	}
	for _, pid := range drop {
		tx.ExecContext(ctx, "DELETE FROM photos WHERE id=?", pid)
	}
	if err := tx.Commit(); err != nil {
		return 0, false, err
	}
	for _, pid := range drop {
		removePhotoFiles(dataDir, pid)
	}
	return id, refetch, nil
}

func sameFloat(a, b *float64) bool {
	if a == nil || b == nil {
		return a == b
	}
	return math.Abs(*a-*b) < 1e-7
}

func (s *server) handleDelete(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		http.NotFound(w, r)
		return
	}
	before, _ := getHunt(r.Context(), s.db, id, false)
	if err := deleteHunts(r.Context(), s.db, s.cfg.DataDir, "WHERE id = ?", id); err != nil {
		serverErr(w, err)
		return
	}
	if before != nil {
		idStr := strconv.FormatInt(id, 10)
		s.audit.LogRequest(r, AuditEvent{
			Category: "hunt",
			Action:   "hunt.delete",
			Outcome:  "success",
			Target:   &AuditTarget{Type: "hunt", ID: idStr, Label: huntAuditLabel(before)},
			Summary:  fmt.Sprintf("Deleted hunt #%d (%s)", id, huntAuditLabel(before)),
			Details:  map[string]any{"hunt": huntAuditSnapshot(before)},
		})
	}
	w.WriteHeader(http.StatusNoContent)
}

func deleteHunts(ctx context.Context, db *sql.DB, dataDir, where string, args ...any) error {
	ids, err := queryColumn[string](ctx, db, "SELECT id FROM photos WHERE hunt_id IN (SELECT id FROM hunts "+where+")", args...)
	if err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "DELETE FROM photos WHERE hunt_id IN (SELECT id FROM hunts "+where+")", args...); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM hunts "+where, args...); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	for _, pid := range ids {
		removePhotoFiles(dataDir, pid)
	}
	return nil
}
