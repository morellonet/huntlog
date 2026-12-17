package main

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"image"
	"image/color"
	"log"
	"math"
	"math/rand/v2"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"golang.org/x/image/draw"
	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/gobold"
	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"
)

// --- sample property -----------------------------------------------------

type spot struct {
	Area, Stand string
	North, East float64 // metres from the property centre
	Use         string  // deer | duck | dove
}

var sampleSpots = []spot{
	{"North Ridge", "Big Oak Ladder", 650, -300, "deer"},
	{"North Ridge", "Ridge Ground Blind", 820, 150, "deer"},
	{"Beaver Creek", "Creek Bottom Box", -200, -700, "deer"},
	{"Beaver Creek", "Hardwood Lock-on", -420, -520, "deer"},
	{"Pipeline", "Pipeline Tower", 100, 600, "deer"},
	{"Back Forty", "Clover Plot Box", -700, 300, "deer"},
	{"South Pines", "Pine Thicket Ladder", -950, -100, "deer"},
	{"Cutover", "Cutover Tripod", 300, 1050, "deer"},
	{"Duck Slough", "Slough Blind", -560, -980, "duck"},
	{"Back Pond", "Pond Pit", -820, 620, "duck"},
	{"Dove Field", "Sunflower Field", 450, 300, "dove"},
	{"Beaver Creek", "Creek Corral Trap", -300, -850, "trap"},
	{"Back Forty", "Back Forty Box Trap", -650, 450, "trap"},
}

type sampleHunter struct {
	Name       string
	Weight     float64
	Rifle, Bow string
	BowType    string
	Shotgun    string
	Muzzle     string
}

var sampleHunters = []sampleHunter{
	{"Alex", 3, ".308 Win", "Mathews V3X 33", "Bow", "12 ga Benelli SBE3", ""},
	{"Sam", 3, "6.5 Creedmoor", "Hoyt RX-8", "Bow", "20 ga Beretta A400", ""},
	{"Jordan", 2, ".270 Win", "Bowtech SR350", "Bow", "12 ga Browning A5", ""},
	{"Casey", 2, ".30-06", "Ravin R26", "Crossbow", "12 ga Stoeger M3000", ""},
	{"Morgan", 1.5, "7mm-08", "", "", "20 ga Benelli Montefeltro", "CVA .50 cal"},
	{"Taylor", 1.5, ".243 Win", "", "", "12 ga Remington 870", ""},
}

var sampleNotes = map[string][]string{
	"deer": {"Came in from the north trail just after first light.", "Grunted him in.", "Followed a doe across the plot.",
		"Short tracking job, about 60 yards.", "Cold, still morning. Deer were moving early.", "Clean pass-through.",
		"Wind switched right before he stepped out.", "Feeding on acorns under the white oaks.", "Last light."},
	"hog":    {"Sounder of six came to the corn.", "Rooting along the creek.", "Dropped at the shot.", "Thermal confirmed after."},
	"turkey": {"Gobbled on the roost; came in to the decoy.", "Beard 10 in, spurs 1 in.", "Strutted for twenty minutes first."},
	"duck":   {"Birds worked well on a north wind.", "Fog until 8.", "Mostly singles and pairs.", "Big flight right at shooting light.", "Slow morning; last birds at 9."},
	"trap":   {"Gate dropped just after midnight.", "Sounder came in on the corn about 2 AM.", "Rebaited and reset.", "Big sow led them in.", "Two got out over the top panel."},
	"dove":   {"Steady flight after 4.", "Hot afternoon, birds on the water at the end.", "Good shooting along the tree line."},
	"coyote": {"Came in hard to the rabbit distress.", "Hung up at the field edge; barked him out.", "Pair answered the howl."},
}

func runSeed(cfg *config, args []string) error {
	fl := flag.NewFlagSet("seed", flag.ExitOnError)
	years := fl.Int("years", 3, "full seasons to generate before the current one")
	replace := fl.Bool("replace", false, "delete existing sample data first")
	noWeather := fl.Bool("no-weather", false, "skip Open-Meteo (weather is filled in later by the server)")
	fl.Parse(args)

	db, err := openDB(cfg.DataDir)
	if err != nil {
		return err
	}
	defer db.Close()
	ctx := context.Background()
	var n int
	db.QueryRow("SELECT count(*) FROM hunts WHERE is_sample=1").Scan(&n)
	if n > 0 && !*replace {
		return fmt.Errorf("%d sample entries already loaded; use --replace to regenerate them", n)
	}
	if n > 0 {
		if err := deleteHunts(ctx, db, cfg.DataDir, "WHERE is_sample = 1"); err != nil {
			return err
		}
		log.Printf("removed %d sample entries", n)
	}

	ws := &weatherService{cfg: cfg, db: db, client: &http.Client{Timeout: 30 * time.Second}}
	geo := &geocoder{db: db, ws: ws}
	g := &seeder{cfg: cfg, ws: ws, rng: rand.New(rand.NewPCG(42, 2026)), now: time.Now().In(cfg.Loc)}
	if err := g.loadFonts(); err != nil {
		return err
	}

	cur := g.now.Year()
	if g.now.Month() < time.September {
		cur--
	}
	var plans []*plannedHunt
	for y := cur - *years; y <= cur; y++ {
		start := time.Date(y, 9, 1, 0, 0, 0, 0, cfg.Loc)
		end := time.Date(y+1, 4, 30, 0, 0, 0, 0, cfg.Loc)
		if end.After(g.now) {
			end = g.now.AddDate(0, 0, -1)
		}
		if !*noWeather {
			log.Printf("season %d-%02d: fetching weather %s .. %s", y, (y+1)%100, start.Format("2006-01-02"), end.Format("2006-01-02"))
			if err := ws.fetchRange(ctx, cfg.PropertyLat, cfg.PropertyLon, start.Format("2006-01-02"), end.Format("2006-01-02")); err != nil {
				log.Printf("  weather unavailable (%v); entries will be filled in later", err)
			}
		}
		plans = append(plans, g.season(y, start, end)...)
	}
	sort.Slice(plans, func(i, j int) bool { return plans[i].in.HarvestedAt < plans[j].in.HarvestedAt })

	for i, p := range plans {
		for k := 0; k < p.photos; k++ {
			img := g.placeholder(p, k)
			ref, err := storePhoto(ctx, db, cfg.DataDir, img, p.in.HarvestedAt, "sample", "")
			if err != nil {
				return err
			}
			p.in.PhotoIDs = append(p.in.PhotoIDs, ref.ID)
		}
		if err := p.in.normalize(cfg.Loc); err != nil {
			return fmt.Errorf("sample %d (%s): %w", i, p.in.HarvestedAt, err)
		}
		id, _, err := writeHunt(ctx, db, cfg.DataDir, 0, &p.in, "sample", true)
		if err != nil {
			return err
		}
		if !*noWeather {
			ws.updateHunt(ctx, id)
			geo.updateHunt(ctx, id)
		}
		if (i+1)%50 == 0 {
			log.Printf("  %d/%d entries", i+1, len(plans))
		}
	}
	log.Printf("loaded %d sample entries (remove them with: purge-samples)", len(plans))
	return nil
}

func runPurgeSamples(cfg *config, args []string) error {
	fl := flag.NewFlagSet("purge-samples", flag.ExitOnError)
	yes := fl.Bool("yes", false, "don't ask for confirmation")
	fl.Parse(args)
	db, err := openDB(cfg.DataDir)
	if err != nil {
		return err
	}
	defer db.Close()
	var n, total int
	db.QueryRow("SELECT count(*) FROM hunts WHERE is_sample=1").Scan(&n)
	db.QueryRow("SELECT count(*) FROM hunts").Scan(&total)
	if n == 0 {
		fmt.Println("No sample entries.")
		return nil
	}
	if !*yes {
		fmt.Printf("Delete %d sample entries and their photos (keeping %d real entries)? Type yes: ", n, total-n)
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		if strings.TrimSpace(line) != "yes" {
			return fmt.Errorf("cancelled")
		}
	}
	if err := deleteHunts(context.Background(), db, cfg.DataDir, "WHERE is_sample = 1"); err != nil {
		return err
	}
	db.Exec("DELETE FROM weather_cache")
	fmt.Printf("Deleted %d sample entries.\n", n)
	return nil
}

// --- generation ----------------------------------------------------------

type plannedHunt struct {
	in     huntInput
	label  string // photo caption, e.g. "8 pt buck"
	photos int
}

type seeder struct {
	cfg  *config
	ws   *weatherService
	rng  *rand.Rand
	now  time.Time
	bold font.Face
	reg  font.Face
	big  font.Face
}

func (g *seeder) loadFonts() error {
	b, err := opentype.Parse(gobold.TTF)
	if err != nil {
		return err
	}
	r, err := opentype.Parse(goregular.TTF)
	if err != nil {
		return err
	}
	g.big, _ = opentype.NewFace(b, &opentype.FaceOptions{Size: 64, DPI: 72, Hinting: font.HintingFull})
	g.bold, _ = opentype.NewFace(b, &opentype.FaceOptions{Size: 40, DPI: 72, Hinting: font.HintingFull})
	g.reg, _ = opentype.NewFace(r, &opentype.FaceOptions{Size: 30, DPI: 72, Hinting: font.HintingFull})
	return nil
}

func (g *seeder) pick(list []string) string { return list[g.rng.IntN(len(list))] }

func (g *seeder) between(a, b float64) float64 { return a + g.rng.Float64()*(b-a) }

func (g *seeder) hunter() sampleHunter {
	var total float64
	for _, h := range sampleHunters {
		total += h.Weight
	}
	x := g.rng.Float64() * total
	for _, h := range sampleHunters {
		if x -= h.Weight; x < 0 {
			return h
		}
	}
	return sampleHunters[0]
}

func (g *seeder) party(lead string, size int) []Hunter {
	out := []Hunter{{Name: lead}}
	for len(out) < size {
		h := g.hunter().Name
		dup := false
		for _, x := range out {
			dup = dup || x.Name == h
		}
		if !dup {
			out = append(out, Hunter{Name: h})
		}
	}
	return out
}

func (g *seeder) spot(use string) spot {
	var c []spot
	for _, s := range sampleSpots {
		if s.Use == use {
			c = append(c, s)
		}
	}
	return c[g.rng.IntN(len(c))]
}

func (g *seeder) offsetPoint(lat, lon, northM, eastM float64) *Point {
	pLat := math.Round((lat+northM/111320)*1e6) / 1e6
	pLon := math.Round((lon+eastM/(111320*math.Cos(g.cfg.PropertyLat*rad)))*1e6) / 1e6
	return &Point{Lat: pLat, Lon: pLon}
}

func (g *seeder) addShotTrail(in *huntInput, unrecovered bool) {
	if in.Lat == nil || in.Lon == nil {
		return
	}
	in.Shot = g.offsetPoint(*in.Lat, *in.Lon, g.between(-20, 20), g.between(-20, 20))
	ang := g.rng.Float64() * 2 * math.Pi
	dist := g.between(35, 130)
	in.Hit = g.offsetPoint(in.Shot.Lat, in.Shot.Lon, math.Sin(ang)*dist, math.Cos(ang)*dist)
	yd := int(math.Round(dist * 1.09361))
	in.ShotYd = &yd
	if unrecovered {
		ang2 := ang + g.between(-0.6, 0.6)
		d2 := g.between(60, 220)
		in.LastBlood = g.offsetPoint(in.Hit.Lat, in.Hit.Lon, math.Sin(ang2)*d2, math.Cos(ang2)*d2)
		return
	}
	ang2 := ang + g.between(-0.5, 0.5)
	d2 := g.between(20, 120)
	in.Recovered = &Point{Lat: *in.Lat, Lon: *in.Lon}
	if g.rng.Float64() < 0.5 {
		in.LastBlood = g.offsetPoint(in.Hit.Lat, in.Hit.Lon, math.Sin(ang2)*d2*0.65, math.Cos(ang2)*d2*0.65)
	}
}

func (g *seeder) place(in *huntInput, s spot, jitter float64) {
	n := s.North + g.between(-jitter, jitter)
	e := s.East + g.between(-jitter, jitter)
	lat := g.cfg.PropertyLat + n/111320
	lon := g.cfg.PropertyLon + e/(111320*math.Cos(g.cfg.PropertyLat*rad))
	lat, lon = math.Round(lat*1e6)/1e6, math.Round(lon*1e6)/1e6
	in.Lat, in.Lon, in.LocationSource = &lat, &lon, "exif"
	in.Property, in.Area, in.Stand = g.cfg.PropertyName, s.Area, s.Stand
}

// dayScore favours cold mornings and a falling thermometer, as deer and
// ducks move better then, so presets and stats show a pattern.
func (g *seeder) dayScore(day time.Time) float64 {
	key, _, _ := cell(g.cfg.PropertyLat, g.cfg.PropertyLon)
	ctx := context.Background()
	cur, _ := g.ws.cachedDay(ctx, key, day.Format("2006-01-02"))
	prev, _ := g.ws.cachedDay(ctx, key, day.AddDate(0, 0, -1).Format("2006-01-02"))
	score := 1.0
	if wd := day.Weekday(); wd == time.Saturday || wd == time.Sunday {
		score *= 2.2
	}
	if cur != nil && cur[7].Temp != nil {
		t := *cur[7].Temp
		score *= 1 + math.Max(0, 62-t)/12
		if prev != nil && prev[7].Temp != nil && *prev[7].Temp-t >= 8 {
			score *= 1.8
		}
	}
	return score
}

// days returns n dates in [from, to] (inclusive, clipped to the season end),
// chosen by dayScore.
func (g *seeder) days(from, to, end time.Time, n int) []time.Time {
	if to.After(end) {
		to = end
	}
	var cand []time.Time
	var w []float64
	for d := from; !d.After(to); d = d.AddDate(0, 0, 1) {
		cand = append(cand, d)
		w = append(w, g.dayScore(d))
	}
	var out []time.Time
	for i := 0; i < n && len(cand) > 0; i++ {
		var total float64
		for _, x := range w {
			total += x
		}
		x := g.rng.Float64() * total
		for j := range cand {
			if x -= w[j]; x < 0 || j == len(cand)-1 {
				out = append(out, cand[j])
				w[j] *= 0.35 // allow a second harvest that day, but less likely
				break
			}
		}
	}
	return out
}

func (g *seeder) at(day time.Time, minutes float64) string {
	t := time.Date(day.Year(), day.Month(), day.Day(), 0, 0, 0, 0, g.cfg.Loc).Add(time.Duration(minutes) * time.Minute)
	if t.After(g.now) {
		t = g.now.Add(-2 * time.Hour)
	}
	return t.Format("2006-01-02T15:04")
}

func hm(s string) float64 {
	var h, m int
	fmt.Sscanf(s, "%d:%d", &h, &m)
	return float64(h*60 + m)
}

func (g *seeder) sun(day time.Time) (rise, set float64) {
	r, s := sunTimes(day, g.cfg.PropertyLat, g.cfg.PropertyLon)
	return hm(r), hm(s)
}

func (g *seeder) season(y int, start, end time.Time) []*plannedHunt {
	loc := g.cfg.Loc
	d := func(m time.Month, day int) time.Time {
		yy := y
		if m < time.July {
			yy++
		}
		return time.Date(yy, m, day, 0, 0, 0, 0, loc)
	}
	var out []*plannedHunt
	add := func(p *plannedHunt) {
		if p.in.HarvestedAt <= g.now.Format("2006-01-02T15:04") {
			out = append(out, p)
		}
	}

	// Deer: archery Oct 1 – Jan 31, muzzleloader early Nov, rifle late Nov – Jan.
	for _, day := range g.days(d(time.October, 1), d(time.November, 20), end, 9+g.rng.IntN(4)) {
		add(g.deer(day, "archery"))
	}
	for _, day := range g.days(d(time.November, 1), d(time.November, 14), end, 2+g.rng.IntN(2)) {
		add(g.deer(day, "muzzleloader"))
	}
	for _, day := range g.days(d(time.November, 21), d(time.January, 31), end, 18+g.rng.IntN(7)) {
		add(g.deer(day, "rifle"))
	}
	// Hogs all season.
	for _, day := range g.days(start, end, end, 9+g.rng.IntN(5)) {
		add(g.hog(day))
	}
	// Hog traps run all year.
	for _, day := range g.days(start, end, end, 8+g.rng.IntN(5)) {
		add(g.trap(day))
	}
	// Spring turkey.
	for _, day := range g.days(d(time.March, 28), d(time.April, 25), end, 1+g.rng.IntN(2)) {
		add(g.turkey(day))
	}
	// Birds: dove, early teal, ducks (two splits).
	for _, day := range g.days(d(time.September, 6), d(time.October, 12), end, 5+g.rng.IntN(3)) {
		add(g.birds(day, "dove"))
	}
	for _, day := range g.days(d(time.September, 13), d(time.September, 28), end, 3+g.rng.IntN(2)) {
		add(g.birds(day, "teal"))
	}
	for _, day := range g.days(d(time.November, 22), d(time.December, 7), end, 5+g.rng.IntN(3)) {
		add(g.birds(day, "duck"))
	}
	for _, day := range g.days(d(time.December, 13), d(time.January, 25), end, 9+g.rng.IntN(4)) {
		add(g.birds(day, "duck"))
	}
	// Varmints: squirrels in the fall, coyotes called in over the winter.
	for _, day := range g.days(d(time.October, 1), d(time.November, 15), end, 3+g.rng.IntN(3)) {
		add(g.varmint(day, "squirrel"))
	}
	for _, day := range g.days(d(time.December, 1), d(time.February, 28), end, 2+g.rng.IntN(3)) {
		add(g.varmint(day, "coyote"))
	}
	return out
}

func f64(v float64) *float64 { v = math.Round(v*10) / 10; return &v }
func iptr(v int) *int        { return &v }

func (g *seeder) deer(day time.Time, method string) *plannedHunt {
	p := &plannedHunt{photos: 1 + g.rng.IntN(3)}
	in := &p.in
	in.Kind = "deer"
	h := g.hunter()
	switch method {
	case "archery":
		for h.Bow == "" {
			h = g.hunter()
		}
		in.WeaponType, in.Weapon = h.BowType, h.Bow
	case "muzzleloader":
		in.WeaponType, in.Weapon = "Muzzleloader", "CVA .50 cal"
		if h.Muzzle != "" {
			in.Weapon = h.Muzzle
		}
	default:
		in.WeaponType, in.Weapon = "Rifle", h.Rifle
	}
	size := 1
	if g.rng.Float64() < 0.3 {
		size = 2
	}
	in.Hunters = g.party(h.Name, size)
	in.Hunters[0].IsShooter = true
	g.rng.Shuffle(len(in.Hunters), func(i, j int) { in.Hunters[i], in.Hunters[j] = in.Hunters[j], in.Hunters[i] })
	g.place(in, g.spot("deer"), 45)
	rise, set := g.sun(day)
	if g.rng.Float64() < 0.55 {
		in.HarvestedAt = g.at(day, rise+g.between(5, 170))
	} else {
		in.HarvestedAt = g.at(day, set-g.between(-10, 130))
	}
	in.WeightKind = "Field dressed"
	if g.rng.Float64() < 0.6 {
		in.Sex = "Buck"
		pts := []int{4, 6, 6, 8, 8, 8, 8, 8, 9, 9, 10, 10, 10, 11, 12}[g.rng.IntN(15)]
		base := map[int][2]float64{4: {45, 70}, 6: {70, 95}, 8: {95, 132}, 9: {105, 138}, 10: {115, 152}, 11: {125, 158}, 12: {135, 168}}[pts]
		rack := g.between(base[0], base[1])
		in.Points, in.RackIn = iptr(pts), f64(rack)
		in.SpreadIn = f64(8 + rack/14 + g.between(-1.5, 2))
		in.WeightLb = f64(math.Round(105 + rack*0.55 + g.between(-15, 25)))
		in.BeamIn, in.BaseIn = f64(10+rack/8+g.between(-1, 1)), f64(3+rack/60+g.between(-0.3, 0.3))
		in.AgeClass = []string{"1½", "2½", "2½", "3½", "3½", "4½", "5½+"}[min(6, pts/2-1+g.rng.IntN(2))]
		p.label = fmt.Sprintf("%d pt buck", pts)
	} else {
		in.Sex = "Doe"
		in.WeightLb = f64(math.Round(g.between(72, 118)))
		in.AgeClass = []string{"1½", "2½", "3½", "4½"}[g.rng.IntN(4)]
		p.label = "Doe"
	}
	if g.rng.Float64() < 0.08 {
		in.NotRecovered = true
		p.photos = 0
		in.Sex = []string{"Buck", "Doe"}[g.rng.IntN(2)]
		in.WeightLb, in.WeightKind = nil, ""
		in.Points, in.RackIn, in.SpreadIn, in.BeamIn, in.BaseIn = nil, nil, nil, nil, nil
		in.ShotPlacement = []string{"Shoulder", "Gut", "Lungs"}[g.rng.IntN(3)]
		g.addShotTrail(in, true)
		in.Notes = "Lost blood trail in thick brush after rain."
		p.label = in.Sex
		return p
	}
	if g.rng.Float64() < 0.15 {
		in.ShotPlacement = []string{"Heart", "Lungs", "Shoulder"}[g.rng.IntN(3)]
		g.addShotTrail(in, false)
	}
	if g.rng.Float64() < 0.5 {
		in.Notes = g.pick(sampleNotes["deer"])
	}
	return p
}

func (g *seeder) hog(day time.Time) *plannedHunt {
	p := &plannedHunt{photos: 1 + g.rng.IntN(2)}
	in := &p.in
	in.Kind, in.Species = "hog", "Feral hog"
	h := g.hunter()
	in.WeaponType, in.Weapon = "Rifle", h.Rifle
	in.Hunters = []Hunter{{Name: h.Name}}
	in.Setup = []string{"Stand", "Spot and stalk", "Night (thermal)"}[g.rng.IntN(3)]
	g.place(in, g.spot("deer"), 120)
	_, set := g.sun(day)
	in.HarvestedAt = g.at(day, set+g.between(-70, 100))
	sex := []string{"boar", "sow"}[g.rng.IntN(2)]
	in.Catch = []CatchItem{{Size: "adult", Sex: sex, Count: 1}}
	in.WeightLb, in.WeightKind = f64(math.Round(g.between(65, 245))), "Estimated"
	if sex == "boar" {
		in.TuskIn = f64(g.between(1, 3.5))
	}
	p.label = sex
	if g.rng.Float64() < 0.15 {
		in.ShotPlacement = "Lungs"
		g.addShotTrail(in, false)
	}
	if g.rng.Float64() < 0.5 {
		in.Notes = g.pick(sampleNotes["hog"])
	}
	return p
}

// trap is one catch: a sounder in the corral trap, or one to three hogs in the box trap.
func (g *seeder) trap(day time.Time) *plannedHunt {
	p := &plannedHunt{photos: 1 + g.rng.IntN(2)}
	in := &p.in
	in.Kind, in.Species, in.WeaponType = "trap", "Feral hog", "Trap"
	h := g.hunter()
	in.Hunters = g.party(h.Name, 1+g.rng.IntN(2))
	s := g.spot("trap")
	g.place(in, s, 8)
	rise, _ := g.sun(day)
	in.HarvestedAt = g.at(day, rise+g.between(-30, 120)) // found on the morning check
	counts := map[[2]string]int{}
	add := func(size string, n int) {
		for i := 0; i < n; i++ {
			sex := []string{"boar", "sow", "sow", "unknown"}[g.rng.IntN(4)]
			if size == "piglet" && g.rng.Float64() < 0.6 {
				sex = "unknown"
			}
			counts[[2]string{size, sex}]++
		}
	}
	if s.Stand == "Creek Corral Trap" {
		in.Weapon = "Corral trap"
		add("adult", 1+g.rng.IntN(4))
		add("yearling", g.rng.IntN(6))
		add("piglet", g.rng.IntN(11))
	} else {
		in.Weapon = "Box trap"
		add([]string{"adult", "yearling", "yearling", "piglet"}[g.rng.IntN(4)], 1+g.rng.IntN(3))
	}
	total, weight := 0, 0.0
	for _, size := range catchSizes {
		for _, sex := range catchSexes {
			if n := counts[[2]string{size, sex}]; n > 0 {
				in.Catch = append(in.Catch, CatchItem{Size: size, Sex: sex, Count: n})
				total += n
				weight += float64(n) * map[string]float64{"piglet": 15, "yearling": 70, "adult": 160}[size]
			}
		}
	}
	if g.rng.Float64() < 0.6 {
		in.WeightLb = f64(math.Round(weight * g.between(0.85, 1.15)))
	}
	if g.rng.Float64() < 0.5 {
		in.Notes = g.pick(sampleNotes["trap"])
	}
	p.label = fmt.Sprintf("%d hogs trapped", total)
	return p
}

func (g *seeder) turkey(day time.Time) *plannedHunt {
	p := &plannedHunt{photos: 2}
	in := &p.in
	in.Kind, in.Species, in.Sex = "turkey", "Wild turkey", "Adult gobbler"
	h := g.hunter()
	in.WeaponType, in.Weapon = "Shotgun", h.Shotgun
	in.Hunters = g.party(h.Name, 1+g.rng.IntN(2))
	in.Hunters[0].IsShooter = true
	g.place(in, g.spot("deer"), 150)
	rise, _ := g.sun(day)
	in.HarvestedAt = g.at(day, rise+g.between(20, 200))
	in.WeightLb = f64(g.between(17, 24))
	in.BeardIn, in.Beards = f64(g.between(8, 11.5)), iptr(1)
	in.SpurLIn, in.SpurRIn = f64(g.between(0.7, 1.4)), f64(g.between(0.7, 1.4))
	in.Activity, in.Setup = []string{"Light", "Heavy"}[g.rng.IntN(2)], []string{"Roost", "Strut zone", "Field edge"}[g.rng.IntN(3)]
	if g.rng.Float64() < 0.15 {
		g.addShotTrail(in, false)
	}
	in.Notes = g.pick(sampleNotes["turkey"])
	p.label = "Gobbler"
	return p
}

// varmint is a squirrel hunt (several squirrels, maybe a raccoon) or a coyote stand.
func (g *seeder) varmint(day time.Time, what string) *plannedHunt {
	p := &plannedHunt{photos: 1}
	in := &p.in
	in.Kind = "varmint"
	h := g.hunter()
	in.Hunters = g.party(h.Name, 1+g.rng.IntN(2))
	g.place(in, g.spot("deer"), 150)
	rise, set := g.sun(day)
	if what == "squirrel" {
		in.WeaponType, in.Weapon, in.Setup = "Rifle", ".22 LR", "Still hunting"
		in.HarvestedAt = g.at(day, rise+g.between(30, 200))
		in.Bag = []BagItem{{Species: "Squirrel", Count: 1 + g.rng.IntN(6)}}
		if g.rng.Float64() < 0.15 {
			in.Bag = append(in.Bag, BagItem{Species: "Raccoon", Count: 1})
		}
		p.label = fmt.Sprintf("%d squirrels", in.Bag[0].Count)
	} else {
		in.WeaponType, in.Weapon, in.Setup, in.Calls = "Rifle", h.Rifle, "Calling", "E-caller, rabbit distress"
		in.HarvestedAt = g.at(day, set+g.between(-90, 20))
		in.Bag = []BagItem{{Species: "Coyote", Count: 1}}
		in.ShotYd = iptr(60 + g.rng.IntN(200))
		in.Notes = g.pick(sampleNotes["coyote"])
		p.label = "Coyote"
	}
	return p
}

func (g *seeder) birds(day time.Time, what string) *plannedHunt {
	p := &plannedHunt{photos: 1 + g.rng.IntN(2)}
	in := &p.in
	in.Kind = "waterfowl"
	if what == "dove" {
		in.Kind = "dove"
	}
	h := g.hunter()
	in.WeaponType, in.Weapon = "Shotgun", h.Shotgun
	in.Hunters = g.party(h.Name, 2+g.rng.IntN(3))
	n := len(in.Hunters)
	rise, set := g.sun(day)
	var mix []string
	var limit int
	switch what {
	case "dove":
		g.place(in, g.spot("dove"), 80)
		in.HarvestedAt = g.at(day, set-g.between(15, 200))
		mix, limit = []string{"Mourning dove", "Mourning dove", "Mourning dove", "Mourning dove", "Eurasian collared-dove"}, 15
		in.Notes = g.pick(sampleNotes["dove"])
	case "teal":
		g.place(in, g.spot("duck"), 25)
		in.HarvestedAt = g.at(day, rise+g.between(30, 140))
		mix, limit = []string{"Blue-winged teal", "Blue-winged teal", "Blue-winged teal", "Green-winged teal"}, 6
	default:
		g.place(in, g.spot("duck"), 25)
		in.HarvestedAt = g.at(day, rise+g.between(30, 180))
		mix, limit = []string{"Mallard", "Mallard", "Wood duck", "Wood duck", "Gadwall", "Gadwall", "Green-winged teal",
			"Northern shoveler", "Northern pintail", "American wigeon", "Ring-necked duck"}, 6
		if g.rng.Float64() < 0.5 {
			in.Notes = g.pick(sampleNotes["duck"])
		}
	}
	total := 1 + int(math.Round(float64(n*limit)*math.Pow(g.rng.Float64(), 1.4)))
	counts := map[string]int{}
	for i := 0; i < total; i++ {
		counts[g.pick(mix)]++
	}
	for _, sp := range mix {
		if c := counts[sp]; c > 0 {
			in.Bag = append(in.Bag, BagItem{Species: sp, Count: c})
			delete(counts, sp)
		}
	}
	in.Shells = iptr(int(math.Round(float64(total) * g.between(2.5, 5))))
	p.label = fmt.Sprintf("%d birds", total)
	return p
}

// --- placeholder photos ---------------------------------------------------

var (
	pine     = color.RGBA{0x1F, 0x3D, 0x2C, 255}
	pineDeep = color.RGBA{0x16, 0x30, 0x1F, 255}
	linen    = color.RGBA{0xEF, 0xE7, 0xD4, 255}
	brass    = color.RGBA{0xA8, 0x88, 0x4E, 255}
	sky      = []color.RGBA{{0x2c, 0x4a, 0x5e, 255}, {0x8a, 0x5a, 0x3c, 255}, {0x4f, 0x5d, 0x46, 255}}
)

func mix(a, b color.RGBA, t float64) color.RGBA {
	l := func(x, y uint8) uint8 { return uint8(float64(x) + (float64(y)-float64(x))*t) }
	return color.RGBA{l(a.R, b.R), l(a.G, b.G), l(a.B, b.B), 255}
}

func (g *seeder) placeholder(p *plannedHunt, k int) image.Image {
	const W, H = 1200, 900
	img := image.NewRGBA(image.Rect(0, 0, W, H))
	top := sky[(k+int(p.in.HarvestedAt[9]))%len(sky)]
	for y := 0; y < H; y++ {
		c := mix(top, pineDeep, float64(y)/H)
		draw.Draw(img, image.Rect(0, y, W, y+1), &image.Uniform{c}, image.Point{}, draw.Src)
	}
	// Tree line: a row of pine silhouettes.
	for x := -40; x < W+40; x += 34 + g.rng.IntN(30) {
		h := 160 + g.rng.IntN(160)
		base := H - 140
		for y := 0; y < h; y++ {
			half := (y * 26) / h
			draw.Draw(img, image.Rect(x-half, base-h+y, x+half+1, base-h+y+1), &image.Uniform{pineDeep}, image.Point{}, draw.Src)
		}
	}
	draw.Draw(img, image.Rect(0, H-140, W, H), &image.Uniform{pineDeep}, image.Point{}, draw.Src)

	title := p.in.Species
	if p.in.Kind == "trap" {
		title = p.in.Stand
	}
	if bagKind(p.in.Kind) {
		title = p.in.Bag[0].Species
		if len(p.in.Bag) > 1 {
			title += " +"
		}
	}
	shooter := p.in.Hunters[0].Name
	for _, h := range p.in.Hunters {
		if h.IsShooter {
			shooter = h.Name
		}
	}
	t, _ := time.Parse("2006-01-02T15:04", p.in.HarvestedAt)
	text(img, g.big, title, 60, 150, linen)
	text(img, g.bold, p.label, 60, 215, brass)
	text(img, g.reg, shooter+"  ·  "+p.in.Stand+"  ·  "+t.Format("Jan 2, 2006 3:04 PM"), 60, H-60, linen)
	text(img, g.reg, fmt.Sprintf("SAMPLE PHOTO %d", k+1), W-310, 70, mix(linen, pine, 0.4))
	return img
}

func text(img *image.RGBA, face font.Face, s string, x, y int, c color.Color) {
	d := &font.Drawer{Dst: img, Src: image.NewUniform(c), Face: face, Dot: fixed.P(x, y)}
	d.DrawString(s)
}
