package main

import (
	"context"
	"math/rand/v2"
	"testing"
	"time"
)

func TestSeedAndPurgeSamples(t *testing.T) {
	cfg := &config{
		DataDir:      t.TempDir(),
		PropertyName: "Sample Club",
		PropertyLat:  39.8283,
		PropertyLon:  -98.5795,
		Loc:          time.UTC,
	}

	db, err := openDB(cfg.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	ws := &weatherService{cfg: cfg, db: db}
	g := &seeder{cfg: cfg, ws: ws, rng: rand.New(rand.NewPCG(42, 2026)), now: time.Date(2026, 11, 15, 12, 0, 0, 0, time.UTC)}
	if err := g.loadFonts(); err != nil {
		t.Fatalf("loadFonts: %v", err)
	}
	plans := g.season(2026, time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC), time.Date(2026, 11, 14, 0, 0, 0, 0, time.UTC))
	if len(plans) == 0 {
		t.Fatal("season generated zero plans")
	}

	// Store the first 3 plans with photos to verify placeholder rendering, photo storage, and purge.
	ctx := context.Background()
	stored := 0
	for _, p := range plans {
		if p.photos == 0 {
			continue
		}
		img := g.placeholder(p, 0)
		ref, err := storePhoto(ctx, db, cfg.DataDir, img, p.in.HarvestedAt, "sample", "")
		if err != nil {
			t.Fatalf("storePhoto: %v", err)
		}
		p.in.PhotoIDs = []string{ref.ID}
		if err := p.in.normalize(cfg.Loc); err != nil {
			t.Fatalf("normalize: %v", err)
		}
		if _, _, err := writeHunt(ctx, db, cfg.DataDir, 0, &p.in, "sample", true); err != nil {
			t.Fatalf("writeHunt: %v", err)
		}
		stored++
		if stored == 3 {
			break
		}
	}
	if stored == 0 {
		t.Fatal("no planned hunts with photos")
	}

	var hunts, photos int
	db.QueryRow("SELECT count(*) FROM hunts WHERE is_sample=1").Scan(&hunts)
	db.QueryRow("SELECT count(*) FROM photos").Scan(&photos)
	db.Close()
	if hunts != stored || photos != stored {
		t.Fatalf("expected %d seeded hunts and photos, got hunts=%d photos=%d", stored, hunts, photos)
	}

	if err := runPurgeSamples(cfg, []string{"--yes"}); err != nil {
		t.Fatalf("runPurgeSamples: %v", err)
	}

	db, err = openDB(cfg.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.QueryRow("SELECT count(*) FROM hunts WHERE is_sample=1").Scan(&hunts)
	db.QueryRow("SELECT count(*) FROM photos").Scan(&photos)
	if hunts != 0 || photos != 0 {
		t.Fatalf("purge left data behind: hunts=%d photos=%d", hunts, photos)
	}
}
