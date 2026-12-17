package main

import (
	"math"
	"time"
)

const rad = math.Pi / 180

func julianDay(t time.Time) float64 {
	return float64(t.UTC().UnixNano())/86400e9 + 2440587.5
}

func norm360(x float64) float64 {
	x = math.Mod(x, 360)
	if x < 0 {
		x += 360
	}
	return x
}

// moonPhase returns the phase (0 = new, 0.25 = first quarter, 0.5 = full,
// 0.75 = last quarter) and the illuminated fraction, from Meeus,
// Astronomical Algorithms ch. 48 (accurate to a fraction of a degree).
func moonPhase(t time.Time) (phase, illum float64) {
	T := (julianDay(t) - 2451545.0) / 36525
	D := norm360(297.8501921 + 445267.1114034*T - 0.0018819*T*T)
	M := norm360(357.5291092 + 35999.0502909*T - 0.0001536*T*T)
	Mp := norm360(134.9633964 + 477198.8675055*T + 0.0087414*T*T)
	i := 180 - D - 6.289*math.Sin(Mp*rad) + 2.100*math.Sin(M*rad) - 1.274*math.Sin((2*D-Mp)*rad) -
		0.658*math.Sin(2*D*rad) - 0.214*math.Sin(2*Mp*rad) - 0.110*math.Sin(D*rad)
	i = norm360(i)
	illum = (1 + math.Cos(i*rad)) / 2
	// Elongation is 180 - i; i in (180, 360) means waning.
	elong := norm360(180 - i)
	return elong / 360, illum
}

var moonNames = []string{"New moon", "Waxing crescent", "First quarter", "Waxing gibbous",
	"Full moon", "Waning gibbous", "Last quarter", "Waning crescent"}

// moonName names the phase; the four principal phases span about ±1 day.
func moonName(phase float64) string {
	const d = 1.0 / 29.53
	switch {
	case phase < d || phase > 1-d:
		return moonNames[0]
	case phase < 0.25-d:
		return moonNames[1]
	case phase <= 0.25+d:
		return moonNames[2]
	case phase < 0.5-d:
		return moonNames[3]
	case phase <= 0.5+d:
		return moonNames[4]
	case phase < 0.75-d:
		return moonNames[5]
	case phase <= 0.75+d:
		return moonNames[6]
	default:
		return moonNames[7]
	}
}

// sunTimes returns local sunrise and sunset ("15:04") for the date of day
// at lat/lon (NOAA solar calculator equations).
func sunTimes(day time.Time, lat, lon float64) (rise, set string) {
	y, m, d := day.Date()
	noon := time.Date(y, m, d, 12, 0, 0, 0, time.UTC)
	jd := julianDay(noon)
	T := (jd - 2451545) / 36525
	L0 := norm360(280.46646 + T*(36000.76983+T*0.0003032))
	M := 357.52911 + T*(35999.05029-0.0001537*T)
	e := 0.016708634 - T*(0.000042037+0.0000001267*T)
	C := math.Sin(M*rad)*(1.914602-T*(0.004817+0.000014*T)) + math.Sin(2*M*rad)*(0.019993-0.000101*T) + math.Sin(3*M*rad)*0.000289
	omega := 125.04 - 1934.136*T
	lambda := L0 + C - 0.00569 - 0.00478*math.Sin(omega*rad)
	eps0 := 23 + (26+(21.448-T*(46.815+T*(0.00059-T*0.001813)))/60)/60
	eps := eps0 + 0.00256*math.Cos(omega*rad)
	decl := math.Asin(math.Sin(eps*rad) * math.Sin(lambda*rad))
	yv := math.Pow(math.Tan(eps*rad/2), 2)
	eqTime := 4 / rad * (yv*math.Sin(2*L0*rad) - 2*e*math.Sin(M*rad) + 4*e*yv*math.Sin(M*rad)*math.Cos(2*L0*rad) -
		0.5*yv*yv*math.Sin(4*L0*rad) - 1.25*e*e*math.Sin(2*M*rad))
	cosH := (math.Cos(90.833*rad) - math.Sin(lat*rad)*math.Sin(decl)) / (math.Cos(lat*rad) * math.Cos(decl))
	if cosH > 1 || cosH < -1 {
		return "", ""
	}
	H := math.Acos(cosH) / rad
	solarNoon := 720 - 4*lon - eqTime // minutes after 00:00 UTC
	at := func(min float64) string {
		t := time.Date(y, m, d, 0, 0, 0, 0, time.UTC).Add(time.Duration(min * float64(time.Minute)))
		return t.In(day.Location()).Format("15:04")
	}
	return at(solarNoon - 4*H), at(solarNoon + 4*H)
}
