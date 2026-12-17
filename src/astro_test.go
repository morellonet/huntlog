package main

import (
	"testing"
	"time"
)

func TestMoonPhaseAndName(t *testing.T) {
	// Known new moon: 2026-10-10 ~15:50 UTC.
	newMoon := time.Date(2026, 10, 10, 16, 0, 0, 0, time.UTC)
	phase, illum := moonPhase(newMoon)
	if illum > 0.05 {
		t.Fatalf("expected near-zero illumination at new moon, got %.3f (phase %.3f)", illum, phase)
	}
	if got := moonName(phase); got != "New moon" {
		t.Fatalf("new moon name = %q (phase %.3f)", got, phase)
	}

	// Known full moon: 2026-10-26 ~04:12 UTC.
	fullMoon := time.Date(2026, 10, 26, 4, 0, 0, 0, time.UTC)
	phase, illum = moonPhase(fullMoon)
	if illum < 0.95 {
		t.Fatalf("expected near-full illumination at full moon, got %.3f (phase %.3f)", illum, phase)
	}
	if got := moonName(phase); got != "Full moon" {
		t.Fatalf("full moon name = %q (phase %.3f)", got, phase)
	}

	// Quarter phases.
	if got := moonName(0.25); got != "First quarter" {
		t.Fatalf("first quarter = %q", got)
	}
	if got := moonName(0.75); got != "Last quarter" {
		t.Fatalf("last quarter = %q", got)
	}
}

func TestSunTimes(t *testing.T) {
	loc, err := time.LoadLocation("America/Chicago")
	if err != nil {
		t.Fatal(err)
	}
	// Autumn equinox at center of US (39.8283, -98.5795).
	day := time.Date(2026, 9, 22, 12, 0, 0, 0, loc)
	rise, set := sunTimes(day, 39.8283, -98.5795)
	if rise == "" || set == "" {
		t.Fatalf("missing sunTimes: rise=%q set=%q", rise, set)
	}
	if rise >= set {
		t.Fatalf("sunrise %q must be before sunset %q", rise, set)
	}
	if rise < "06:00" || rise > "08:30" || set < "18:00" || set > "20:30" {
		t.Fatalf("unexpected equinox sunTimes: rise=%q set=%q", rise, set)
	}
}
