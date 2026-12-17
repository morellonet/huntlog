package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// hourRec is one hour of Open-Meteo data (imperial units except pressure, hPa).
type hourRec struct {
	Temp   *float64 `json:"t"`
	Feels  *float64 `json:"f"`
	Hum    *float64 `json:"h"`
	Press  *float64 `json:"p"`
	Cloud  *float64 `json:"c"`
	Precip *float64 `json:"r"`
	Code   *float64 `json:"w"`
	Wind   *float64 `json:"s"`
	Dir    *float64 `json:"d"`
	Gust   *float64 `json:"g"`
}

type weatherService struct {
	cfg    *config
	db     *sql.DB
	client *http.Client

	mu        sync.Mutex
	today     *todayConditions
	todayTime time.Time
}

const hourlyVars = "temperature_2m,apparent_temperature,relative_humidity_2m,pressure_msl,cloud_cover,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m"

// cell snaps a location to a ~5 km grid (Open-Meteo's models are coarser),
// so nearby stands share cached weather.
func cell(lat, lon float64) (key string, clat, clon float64) {
	clat, clon = math.Round(lat*20)/20, math.Round(lon*20)/20
	return fmt.Sprintf("%.2f,%.2f", clat, clon), clat, clon
}

func (ws *weatherService) archiveCutoff() string {
	return time.Now().In(ws.cfg.Loc).AddDate(0, 0, -6).Format("2006-01-02")
}

// fetchRange downloads hourly data for [start, end] (local dates) into the
// cache, using the archive API for days old enough and the forecast API for
// recent ones.
func (ws *weatherService) fetchRange(ctx context.Context, lat, lon float64, start, end string) error {
	cut := ws.archiveCutoff()
	if start <= cut {
		e := end
		if e > cut {
			e = cut
		}
		if err := ws.fetch(ctx, "archive", lat, lon, start, e); err != nil {
			return err
		}
	}
	if end > cut {
		s := start
		if s <= cut {
			t, _ := time.Parse("2006-01-02", cut)
			s = t.AddDate(0, 0, 1).Format("2006-01-02")
		}
		return ws.fetch(ctx, "forecast", lat, lon, s, end)
	}
	return nil
}

func (ws *weatherService) fetch(ctx context.Context, source string, lat, lon float64, start, end string) error {
	key, clat, clon := cell(lat, lon)
	base := "https://archive-api.open-meteo.com/v1/archive"
	if source == "forecast" {
		base = "https://api.open-meteo.com/v1/forecast"
	}
	q := url.Values{
		"latitude": {fmt.Sprintf("%.2f", clat)}, "longitude": {fmt.Sprintf("%.2f", clon)},
		"start_date": {start}, "end_date": {end}, "hourly": {hourlyVars},
		"temperature_unit": {"fahrenheit"}, "wind_speed_unit": {"mph"}, "precipitation_unit": {"inch"},
		"timezone": {ws.cfg.Loc.String()},
	}
	var data struct {
		Hourly map[string][]*float64      `json:"-"`
		Raw    map[string]json.RawMessage `json:"hourly"`
		Reason string                     `json:"reason"`
	}
	if err := ws.getJSON(ctx, base+"?"+q.Encode(), &data); err != nil {
		return err
	}
	var times []string
	if err := json.Unmarshal(data.Raw["time"], &times); err != nil {
		return fmt.Errorf("open-meteo: no hourly times: %s", data.Reason)
	}
	vals := map[string][]*float64{}
	for _, v := range strings.Split(hourlyVars, ",") {
		var arr []*float64
		json.Unmarshal(data.Raw[v], &arr)
		vals[v] = arr
	}
	at := func(v string, i int) *float64 {
		if i < len(vals[v]) {
			return vals[v][i]
		}
		return nil
	}
	days := map[string][]hourRec{}
	for i, t := range times {
		if len(t) < 13 {
			continue
		}
		day := t[:10]
		if days[day] == nil {
			days[day] = make([]hourRec, 24)
		}
		var hr int
		fmt.Sscanf(t[11:13], "%d", &hr)
		if hr < 0 || hr > 23 {
			continue
		}
		days[day][hr] = hourRec{at("temperature_2m", i), at("apparent_temperature", i), at("relative_humidity_2m", i),
			at("pressure_msl", i), at("cloud_cover", i), at("precipitation", i), at("weather_code", i),
			at("wind_speed_10m", i), at("wind_direction_10m", i), at("wind_gusts_10m", i)}
	}
	now := nowUTC()
	for day, hours := range days {
		if hours[12].Temp == nil && hours[0].Temp == nil {
			continue // not available yet
		}
		b, _ := json.Marshal(hours)
		if _, err := ws.db.ExecContext(ctx, `INSERT INTO weather_cache (cell, day, source, hours, fetched_at) VALUES (?,?,?,?,?)
			ON CONFLICT (cell, day) DO UPDATE SET source=excluded.source, hours=excluded.hours, fetched_at=excluded.fetched_at`,
			key, day, source, string(b), now); err != nil {
			return err
		}
	}
	return nil
}

func (ws *weatherService) getJSON(ctx context.Context, u string, v any) error {
	req, _ := http.NewRequestWithContext(ctx, "GET", u, nil)
	req.Header.Set("User-Agent", "huntlog/"+version+" ("+ws.cfg.BaseURL+")")
	resp, err := ws.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		var e struct{ Reason string }
		json.NewDecoder(resp.Body).Decode(&e)
		return fmt.Errorf("%s: HTTP %d %s", req.URL.Host, resp.StatusCode, e.Reason)
	}
	return json.NewDecoder(resp.Body).Decode(v)
}

// cachedDay returns a cached day, or nil. A day cached from the forecast API
// is treated as missing once the archive should have it.
func (ws *weatherService) cachedDay(ctx context.Context, key, day string) ([]hourRec, string) {
	var src, raw string
	if ws.db.QueryRowContext(ctx, "SELECT source, hours FROM weather_cache WHERE cell=? AND day=?", key, day).Scan(&src, &raw) != nil {
		return nil, ""
	}
	if src == "forecast" && day <= ws.archiveCutoff() {
		return nil, ""
	}
	if src == "forecast" {
		var fetched string
		ws.db.QueryRowContext(ctx, "SELECT fetched_at FROM weather_cache WHERE cell=? AND day=?", key, day).Scan(&fetched)
		if t, err := time.Parse(time.RFC3339, fetched); err == nil && time.Since(t) > 3*time.Hour {
			return nil, "" // recent forecast-model data firms up; refresh
		}
	}
	var hours []hourRec
	if json.Unmarshal([]byte(raw), &hours) != nil || len(hours) != 24 {
		return nil, ""
	}
	return hours, src
}

// hoursAround returns 48 hours (the day before and the harvest day) for a
// location, fetching what's not cached.
func (ws *weatherService) hoursAround(ctx context.Context, lat, lon float64, day time.Time) ([]hourRec, string, error) {
	key, _, _ := cell(lat, lon)
	d0, d1 := day.AddDate(0, 0, -1).Format("2006-01-02"), day.Format("2006-01-02")
	prev, _ := ws.cachedDay(ctx, key, d0)
	cur, src := ws.cachedDay(ctx, key, d1)
	if prev == nil || cur == nil {
		if err := ws.fetchRange(ctx, lat, lon, d0, d1); err != nil {
			return nil, "", err
		}
		prev, _ = ws.cachedDay(ctx, key, d0)
		cur, src = ws.cachedDay(ctx, key, d1)
		if cur == nil {
			return nil, "", fmt.Errorf("no weather data for %s yet", d1)
		}
	}
	if prev == nil {
		prev = make([]hourRec, 24)
	}
	return append(append([]hourRec{}, prev...), cur...), src, nil
}

func conditionsFor(code *float64, cloud *float64) string {
	if code == nil {
		return ""
	}
	switch c := int(*code); {
	case c == 0 || c == 1:
		return "Clear"
	case c == 2:
		return "Partly cloudy"
	case c == 3:
		return "Overcast"
	case c == 45 || c == 48:
		return "Fog"
	case c >= 51 && c <= 67, c >= 80 && c <= 82:
		return "Rain"
	case c >= 71 && c <= 77, c == 85 || c == 86:
		return "Snow"
	case c >= 95:
		return "Storm"
	}
	return ""
}

const hpaToInHg = 0.0295300

func round1(p *float64) *float64 {
	if p == nil {
		return nil
	}
	v := math.Round(*p*10) / 10
	return &v
}

func toInt(p *float64) *int {
	if p == nil {
		return nil
	}
	v := int(math.Round(*p))
	return &v
}

// snapshot derives the weather at hour index i (24..47) of a 48-hour block.
func snapshot(h []hourRec, i int) Weather {
	r := h[i]
	w := Weather{TempF: round1(r.Temp), FeelsF: round1(r.Feels), WindMph: round1(r.Wind), GustMph: round1(r.Gust),
		WindDir: toInt(r.Dir), Humidity: toInt(r.Hum), CloudPct: toInt(r.Cloud), PrecipIn: r.Precip,
		Conditions: conditionsFor(r.Code, r.Cloud)}
	if r.Press != nil {
		v := math.Round(*r.Press*hpaToInHg*100) / 100
		w.PressureInHg = &v
		if p3 := h[i-3].Press; p3 != nil {
			switch d := *r.Press - *p3; {
			case d >= 0.8:
				w.PressureTrend = "rising"
			case d <= -0.8:
				w.PressureTrend = "falling"
			default:
				w.PressureTrend = "steady"
			}
		}
	}
	if r.Temp != nil && h[i-24].Temp != nil {
		d := math.Round((*r.Temp-*h[i-24].Temp)*10) / 10
		w.TempChange24h = &d
	}
	return w
}

type hourlyPoint struct {
	Time string   `json:"time"`
	Temp *float64 `json:"temp"`
	Wind *float64 `json:"wind"`
	Gust *float64 `json:"gust"`
	Dir  *int     `json:"dir"`
	Cond string   `json:"cond"`
}

func astroFor(w *Weather, t time.Time, lat, lon float64) {
	ph, il := moonPhase(t)
	ph = math.Round(ph*1000) / 1000
	illum := int(math.Round(il * 100))
	w.MoonPhase, w.MoonName, w.MoonIllum = &ph, moonName(ph), &illum
	w.Sunrise, w.Sunset = sunTimes(t, lat, lon)
}

// updateHunt fills in weather, sun and moon for one entry. Sun and moon are
// always written; weather only when Open-Meteo answers.
func (ws *weatherService) updateHunt(ctx context.Context, id int64) error {
	var at string
	var lat, lon *float64
	if err := ws.db.QueryRowContext(ctx, "SELECT harvested_at, lat, lon FROM hunts WHERE id=?", id).Scan(&at, &lat, &lon); err != nil {
		return err
	}
	plat, plon := ws.cfg.PropertyLat, ws.cfg.PropertyLon
	if lat != nil {
		plat, plon = *lat, *lon
	}
	t, err := time.ParseInLocation("2006-01-02T15:04", at, ws.cfg.Loc)
	if err != nil {
		return err
	}
	var w Weather
	astroFor(&w, t, plat, plon)
	hours, src, ferr := ws.hoursAround(ctx, plat, plon, t)
	hourly := ""
	if ferr == nil {
		idx := 24 + t.Hour()
		if t.Minute() >= 30 && idx < 47 {
			idx++
		}
		snap := snapshot(hours, idx)
		snap.MoonPhase, snap.MoonName, snap.MoonIllum, snap.Sunrise, snap.Sunset = w.MoonPhase, w.MoonName, w.MoonIllum, w.Sunrise, w.Sunset
		w = snap
		w.Source = src
		var pts []hourlyPoint
		dayStart := time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, ws.cfg.Loc).AddDate(0, 0, -1)
		for i := max(0, idx-6); i <= min(47, idx+3); i++ {
			r := hours[i]
			pts = append(pts, hourlyPoint{Time: dayStart.Add(time.Duration(i) * time.Hour).Format("2006-01-02T15:04"),
				Temp: round1(r.Temp), Wind: round1(r.Wind), Gust: round1(r.Gust), Dir: toInt(r.Dir), Cond: conditionsFor(r.Code, r.Cloud)})
		}
		b, _ := json.Marshal(pts)
		hourly = string(b)
	} else {
		log.Printf("weather: entry %d: %v", id, ferr)
	}
	_, err = ws.db.ExecContext(ctx, `UPDATE hunts SET temp_f=?, feels_f=?, temp_change_24h=?, wind_mph=?, gust_mph=?, wind_dir=?,
		pressure_inhg=?, pressure_trend=?, humidity=?, cloud_pct=?, precip_in=?, conditions=?, sunrise=?, sunset=?,
		moon_phase=?, moon_name=?, moon_illum=?, weather_hourly=?, weather_source=?, weather_at=?,
		weather_tries = weather_tries + ? WHERE id=?`,
		w.TempF, w.FeelsF, w.TempChange24h, w.WindMph, w.GustMph, w.WindDir, w.PressureInHg, w.PressureTrend,
		w.Humidity, w.CloudPct, w.PrecipIn, w.Conditions, w.Sunrise, w.Sunset, w.MoonPhase, w.MoonName, w.MoonIllum,
		hourly, w.Source, nowUTC(), boolInt(ferr != nil), id)
	if err != nil {
		return err
	}
	return ferr
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// pending returns entries whose weather is missing, or came from the
// forecast model and can now be replaced by archive data.
func (ws *weatherService) pending(ctx context.Context) []int64 {
	cut := ws.archiveCutoff()
	ids, err := queryColumn[int64](ctx, ws.db, `SELECT id FROM hunts
		WHERE (weather_source = '' AND weather_tries < 40) OR (weather_source = 'forecast' AND harvested_at < ?)
		ORDER BY id DESC LIMIT 50`, cut)
	if err != nil {
		log.Printf("weather: %v", err)
	}
	return ids
}

// --- today's conditions, for the "like today" presets ---------------------

type todayConditions struct {
	Time    string       `json:"time"`
	Weather Weather      `json:"weather"`
	High    *float64     `json:"highF"`
	Low     *float64     `json:"lowF"`
}

func (ws *weatherService) todayAt(ctx context.Context) (*todayConditions, error) {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	if ws.today != nil && time.Since(ws.todayTime) < 30*time.Minute {
		return ws.today, nil
	}
	now := time.Now().In(ws.cfg.Loc)
	tc := &todayConditions{Time: now.Format("2006-01-02T15:04")}
	astroFor(&tc.Weather, now, ws.cfg.PropertyLat, ws.cfg.PropertyLon)
	_, clat, clon := cell(ws.cfg.PropertyLat, ws.cfg.PropertyLon)
	q := url.Values{
		"latitude": {fmt.Sprintf("%.2f", clat)}, "longitude": {fmt.Sprintf("%.2f", clon)},
		"hourly": {hourlyVars}, "past_days": {"1"}, "forecast_days": {"1"},
		"daily":            {"temperature_2m_max,temperature_2m_min"},
		"temperature_unit": {"fahrenheit"}, "wind_speed_unit": {"mph"}, "precipitation_unit": {"inch"},
		"timezone": {ws.cfg.Loc.String()},
	}
	var data struct {
		Hourly map[string][]*float64 `json:"hourly"`
		Daily  map[string][]*float64 `json:"daily"`
	}
	var raw struct {
		Hourly map[string]json.RawMessage `json:"hourly"`
		Daily  map[string]json.RawMessage `json:"daily"`
	}
	if err := ws.getJSON(ctx, "https://api.open-meteo.com/v1/forecast?"+q.Encode(), &raw); err != nil {
		return nil, err
	}
	data.Hourly, data.Daily = map[string][]*float64{}, map[string][]*float64{}
	for k, v := range raw.Hourly {
		var arr []*float64
		if json.Unmarshal(v, &arr) == nil {
			data.Hourly[k] = arr
		}
	}
	for k, v := range raw.Daily {
		var arr []*float64
		if json.Unmarshal(v, &arr) == nil {
			data.Daily[k] = arr
		}
	}
	get := func(v string, i int) *float64 {
		if i < len(data.Hourly[v]) {
			return data.Hourly[v][i]
		}
		return nil
	}
	hours := make([]hourRec, 48)
	for i := range hours {
		hours[i] = hourRec{get("temperature_2m", i), get("apparent_temperature", i), get("relative_humidity_2m", i),
			get("pressure_msl", i), get("cloud_cover", i), get("precipitation", i), get("weather_code", i),
			get("wind_speed_10m", i), get("wind_direction_10m", i), get("wind_gusts_10m", i)}
	}
	snap := snapshot(hours, 24+now.Hour())
	snap.MoonPhase, snap.MoonName, snap.MoonIllum, snap.Sunrise, snap.Sunset =
		tc.Weather.MoonPhase, tc.Weather.MoonName, tc.Weather.MoonIllum, tc.Weather.Sunrise, tc.Weather.Sunset
	snap.Source = "forecast"
	tc.Weather = snap
	if v := data.Daily["temperature_2m_max"]; len(v) > 1 {
		tc.High = round1(v[1])
	}
	if v := data.Daily["temperature_2m_min"]; len(v) > 1 {
		tc.Low = round1(v[1])
	}
	ws.today, ws.todayTime = tc, time.Now()
	return tc, nil
}

func (s *server) handleToday(w http.ResponseWriter, r *http.Request) {
	tc, err := s.wx.todayAt(r.Context())
	if err != nil {
		// Moon and sun still work without the weather service.
		now := time.Now().In(s.cfg.Loc)
		tc = &todayConditions{Time: now.Format("2006-01-02T15:04")}
		astroFor(&tc.Weather, now, s.cfg.PropertyLat, s.cfg.PropertyLon)
		log.Printf("weather: today: %v", err)
	}
	w.Header().Set("Cache-Control", "private, max-age=600")
	writeJSON(w, tc)
}
