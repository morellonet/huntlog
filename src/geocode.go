package main

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"net/url"
	"strings"
	"sync"
	"time"
)

// geocoder labels entries with "County/Parish, ST" from OpenStreetMap
// Nominatim. Its usage policy allows at most one request per second with an
// identifying User-Agent; results are cached per ~5 km cell.
type geocoder struct {
	db *sql.DB
	ws *weatherService // for getJSON

	mu   sync.Mutex
	last time.Time
}

func (g *geocoder) label(ctx context.Context, lat, lon float64) (string, error) {
	key, _, _ := cell(lat, lon)
	var label string
	if g.db.QueryRowContext(ctx, "SELECT label FROM geocode_cache WHERE cell=?", key).Scan(&label) == nil {
		return label, nil
	}
	g.mu.Lock()
	if wait := time.Second - time.Since(g.last); wait > 0 {
		time.Sleep(wait)
	}
	g.last = time.Now()
	g.mu.Unlock()
	q := url.Values{"format": {"jsonv2"}, "lat": {fmt.Sprintf("%.4f", lat)}, "lon": {fmt.Sprintf("%.4f", lon)},
		"zoom": {"10"}, "addressdetails": {"1"}}
	var res struct {
		Address map[string]string `json:"address"`
	}
	if err := g.ws.getJSON(ctx, "https://nominatim.openstreetmap.org/reverse?"+q.Encode(), &res); err != nil {
		return "", err
	}
	a := res.Address
	county := a["county"]
	if county == "" {
		county = firstNonEmpty(a["city"], a["town"], a["village"])
	}
	state := a["state"]
	if iso := a["ISO3166-2-lvl4"]; strings.HasPrefix(iso, "US-") {
		state = strings.TrimPrefix(iso, "US-")
	}
	label = strings.Trim(county+", "+state, ", ")
	if label == "" {
		label = "Unmapped area" // cached, so it isn't looked up again
	}
	g.db.ExecContext(ctx, "INSERT OR REPLACE INTO geocode_cache (cell, label) VALUES (?, ?)", key, label)
	return label, nil
}

func firstNonEmpty(s ...string) string {
	for _, v := range s {
		if v != "" {
			return v
		}
	}
	return ""
}

func (g *geocoder) updateHunt(ctx context.Context, id int64) {
	var lat, lon *float64
	if g.db.QueryRowContext(ctx, "SELECT lat, lon FROM hunts WHERE id=?", id).Scan(&lat, &lon) != nil || lat == nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	label, err := g.label(ctx, *lat, *lon)
	if err != nil {
		log.Printf("geocode: entry %d: %v", id, err)
		return
	}
	g.db.ExecContext(ctx, "UPDATE hunts SET place_label=? WHERE id=?", label, id)
}

func (g *geocoder) pending(ctx context.Context) []int64 {
	ids, _ := queryColumn[int64](ctx, g.db, "SELECT id FROM hunts WHERE place_label='' AND lat IS NOT NULL ORDER BY id DESC LIMIT 20")
	return ids
}
