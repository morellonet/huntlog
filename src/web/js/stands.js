// Places (stands and waypoints) and their history: pure logic for the places pages.
const NEAR_M = 100; // an entry with no stand this close to a place counts as taken there

export function metres(aLat, aLon, bLat, bLon) {
  const r = Math.PI / 180, x = Math.sin(((bLat - aLat) * r) / 2) ** 2
    + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(((bLon - aLon) * r) / 2) ** 2;
  return 2 * 6371e3 * Math.asin(Math.sqrt(x));
}

const key = (s) => (s || '').trim().toLowerCase();

// One entry per place name (stands from entries and onX waypoints).
export function places(stands) {
  const seen = new Map();
  for (const s of stands || []) if (!seen.has(key(s.stand))) seen.set(key(s.stand), s);
  return [...seen.values()];
}

// Entries taken at a place: by stand name, or with no stand and within NEAR_M.
export function entriesAt(place, hunts) {
  return hunts.filter((h) => key(h.stand) === key(place.stand)
    || (!h.stand && h.lat != null && metres(place.lat, place.lon, h.lat, h.lon) <= NEAR_M));
}
