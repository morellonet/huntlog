// Filter state lives in the URL query, so any view can be bookmarked or shared.
import { parseLocal, ymd, seasonOf, seasonLabel, titleOf, shooterOf, placeOf, compass8, KIND, isBag, isCatch, bagTotal, catchTotal, sightingTotal } from './util.js';

export const LIST_KEYS = ['species', 'hunter', 'shooter', 'property', 'area', 'stand', 'wtype', 'weapon', 'season', 'dir', 'cond', 'trend', 'moon'];
export const NUM_KEYS = ['tmin', 'tmax', 'wmin', 'wmax', 'pmin', 'rmin', 'wtmin', 'bmin'];
const OTHER_KEYS = ['q', 'kind', 'rec', 'nh', 'from', 'to', 'around', 'mwin', 'front', 'sort', 'dir_', 'preset'];

const OLD_KINDS = { game: 'deer', bird: 'waterfowl' }; // bookmarks from before the kinds split

export const MOONS = ['New moon', 'Waxing crescent', 'First quarter', 'Waxing gibbous', 'Full moon', 'Waning gibbous', 'Last quarter', 'Waning crescent'];
export const CONDS = ['Clear', 'Partly cloudy', 'Overcast', 'Fog', 'Rain', 'Storm', 'Snow'];
export const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
export const TRENDS = ['rising', 'steady', 'falling'];
const COND_GROUPS = [['Clear', 'Partly cloudy'], ['Overcast', 'Fog'], ['Rain', 'Storm', 'Snow']];

export function readFilters(search = location.search) {
  const p = new URLSearchParams(search);
  const f = {};
  for (const k of LIST_KEYS) if (p.get(k)) f[k] = p.get(k).split('|').filter(Boolean);
  for (const k of NUM_KEYS) if (p.get(k) !== null && p.get(k) !== '' && !isNaN(+p.get(k))) f[k] = +p.get(k);
  for (const k of OTHER_KEYS) if (p.get(k)) f[k] = p.get(k);
  if (OLD_KINDS[f.kind]) f.kind = OLD_KINDS[f.kind];
  return f;
}

export function writeFilters(f) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) {
    if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
    p.set(k, Array.isArray(v) ? v.join('|') : v);
  }
  const s = p.toString();
  return s ? '?' + s : '';
}

const lc = (s) => (s || '').toLowerCase();
const inList = (list, v) => list.some((x) => lc(x) === lc(v));

function haystack(h) {
  if (!h._hay) {
    h._hay = [h.species, h.sex, h.property, h.area, h.stand, h.placeLabel, h.weaponType, h.weapon, h.notes,
      h.weather.conditions, h.weather.moonName, (KIND[h.kind] || {}).label, h.kind === 'trap' ? 'trapped' : '',
      h.notRecovered ? 'not recovered unrecovered' : '',
      h.noHarvest ? 'no harvest sit sighting nothing seen' : '',
      h.setup, h.activity, h.decoys, h.calls, h.bands, h.bait, h.shotPlacement,
      ...h.hunters.map((x) => x.name), ...h.bag.map((b) => b.species),
      ...(h.sightings || []).flatMap((s) => [s.species, s.reason, s.notes])]
      .join(' ').toLowerCase();
  }
  return h._hay;
}

// Day-of-year distance between two dates, ignoring the year (wraps at New Year).
function dayDistance(a, mmdd) {
  const [m, d] = mmdd.split('-').map(Number);
  let best = Infinity;
  for (const y of [a.getFullYear() - 1, a.getFullYear(), a.getFullYear() + 1]) {
    best = Math.min(best, Math.abs((a - new Date(y, m - 1, d)) / 864e5));
  }
  return best;
}

export function matches(h, f) {
  if (f.q) {
    const hay = haystack(h);
    if (!f.q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w))) return false;
  }
  if (f.kind && h.kind !== f.kind) return false;
  if (!f.nh && h.noHarvest) return false;
  if (f.nh === 'only' && !h.noHarvest) return false;
  if (f.rec === 'recovered' && (h.notRecovered || h.noHarvest)) return false;
  if (f.rec === 'unrecovered' && !h.notRecovered) return false;
  if (f.species && !f.species.some((s) => lc(s) === lc(h.species) || h.bag.some((b) => lc(b.species) === lc(s)))) return false;
  if (f.hunter && !h.hunters.some((x) => inList(f.hunter, x.name))) return false;
  if (f.shooter && !inList(f.shooter, shooterOf(h))) return false;
  if (f.property && !inList(f.property, h.property)) return false;
  if (f.area && !inList(f.area, h.area)) return false;
  if (f.stand && !inList(f.stand, h.stand)) return false;
  if (f.wtype && !inList(f.wtype, h.weaponType)) return false;
  if (f.weapon && !inList(f.weapon, h.weapon)) return false;
  if (f.season && !f.season.includes(String(seasonOf(h.harvestedAt)))) return false;
  const day = h.harvestedAt.slice(0, 10);
  if (f.from && day < f.from) return false;
  if (f.to && day > f.to) return false;
  if (f.around && dayDistance(parseLocal(h.harvestedAt), f.around) > 7) return false;
  const w = h.weather;
  if (f.tmin != null && !(w.tempF >= f.tmin)) return false;
  if (f.tmax != null && !(w.tempF <= f.tmax)) return false;
  if (f.wmin != null && !(w.windMph >= f.wmin)) return false;
  if (f.wmax != null && !(w.windMph <= f.wmax)) return false;
  if (f.dir && !f.dir.includes(compass8(w.windDir))) return false;
  if (f.cond && !inList(f.cond, w.conditions)) return false;
  if (f.trend && !f.trend.includes(w.pressureTrend)) return false;
  if (f.moon && !f.moon.includes(w.moonName)) return false;
  if (f.mwin) {
    const target = f.mwin === 'full' ? 0.5 : 0;
    const p = w.moonPhase;
    if (p == null) return false;
    const dist = Math.min(Math.abs(p - target), Math.abs(p - target - 1), Math.abs(p - target + 1));
    if (dist > 2 / 29.53) return false;
  }
  if (f.front && !(w.tempChange24h <= -8)) return false;
  if (f.pmin != null && !(h.points >= f.pmin)) return false;
  if (f.rmin != null && !(h.rackIn >= f.rmin)) return false;
  if (f.wtmin != null && !(h.weightLb >= f.wtmin)) return false;
  if (f.bmin != null && !(h.beardIn >= f.bmin)) return false;
  return true;
}

// --- sorting ------------------------------------------------------------------

export const SORTS = {
  date: { label: 'Date', get: (h) => h.harvestedAt, desc: true },
  what: { label: 'Species', get: (h) => titleOf(h).toLowerCase() },
  shooter: { label: 'Hunter', get: (h) => shooterOf(h).toLowerCase() },
  place: { label: 'Stand', get: (h) => placeOf(h).toLowerCase() },
  weight: { label: 'Weight', get: (h) => h.weightLb, desc: true },
  points: { label: 'Points', get: (h) => h.points, desc: true },
  rack: { label: 'Rack', get: (h) => h.rackIn, desc: true },
  spread: { label: 'Spread', get: (h) => h.spreadIn, desc: true },
  count: { label: 'Count', get: (h) => (isBag(h.kind) ? bagTotal(h) : isCatch(h.kind) ? catchTotal(h) : null), desc: true },
  seen: { label: 'Seen', get: (h) => sightingTotal(h) || null, desc: true },
  weapon: { label: 'Weapon', get: (h) => `${h.weaponType} ${h.weapon}`.toLowerCase() },
  temp: { label: 'Temp', get: (h) => h.weather.tempF },
  wind: { label: 'Wind', get: (h) => h.weather.windMph },
  dirn: { label: 'Wind dir', get: (h) => h.weather.windDir },
  pressure: { label: 'Pressure', get: (h) => h.weather.pressureInHg },
  cond: { label: 'Conditions', get: (h) => h.weather.conditions || null },
  moon: { label: 'Moon', get: (h) => h.weather.moonIllum },
};

export function sortHunts(list, key = 'date', dir) {
  const s = SORTS[key] || SORTS.date;
  const desc = dir ? dir === 'desc' : !!s.desc;
  return [...list].sort((a, b) => {
    const x = s.get(a), y = s.get(b);
    if (x == null && y == null) return b.harvestedAt.localeCompare(a.harvestedAt);
    if (x == null) return 1; // blanks last either way
    if (y == null) return -1;
    const c = x < y ? -1 : x > y ? 1 : 0;
    return (desc ? -c : c) || b.harvestedAt.localeCompare(a.harvestedAt);
  });
}

// --- presets ----------------------------------------------------------------

const PRESET_KEYS = ['from', 'to', 'around', 'tmin', 'tmax', 'wmin', 'wmax', 'dir', 'cond', 'trend', 'moon', 'mwin', 'front', 'preset'];

function neighbours(deg) {
  const i = Math.round(deg / 45) % 8;
  return [COMPASS[(i + 7) % 8], COMPASS[i], COMPASS[(i + 1) % 8]];
}

// Returns the time machine / condition presets for today. `today` comes from
// /api/today (may lack weather when offline).
export function presets(today) {
  const now = new Date();
  const mmdd = ymd(now).slice(5);
  const ly = new Date(now); ly.setFullYear(now.getFullYear() - 1);
  const a = new Date(ly); a.setDate(a.getDate() - 7);
  const b = new Date(ly); b.setDate(b.getDate() + 7);
  const out = [
    { key: 'lastyear', group: 'tm', label: 'This week last year', set: { from: ymd(a), to: ymd(b) } },
    { key: 'allyears', group: 'tm', label: 'This week, every year', set: { around: mmdd } },
  ];
  const w = today && today.weather;
  if (w && w.tempF != null) {
    const t = Math.round(w.tempF);
    const set = { tmin: t - 5, tmax: t + 5 };
    const grp = COND_GROUPS.find((g) => g.includes(w.conditions));
    if (grp) set.cond = grp;
    if (w.windDir != null && w.windMph >= 3) set.dir = neighbours(w.windDir);
    const desc = `${t}°F${w.windDir != null ? ', ' + compass8(w.windDir) + ' ' + Math.round(w.windMph) + ' mph' : ''}${w.conditions ? ', ' + w.conditions.toLowerCase() : ''}`;
    out.push({ key: 'wxtoday', group: 'wx', label: 'Weather like today', title: desc, set });
  }
  if (w && w.windMph != null) {
    // Same direction (±45°) and within 5 mph; a calm day matches calm days, whatever the direction.
    const s = Math.round(w.windMph);
    const calm = w.windDir == null || w.windMph < 3;
    const set = calm ? { wmax: 5 } : { dir: neighbours(w.windDir), ...(s > 5 ? { wmin: s - 5 } : {}), wmax: s + 5 };
    out.push({ key: 'windtoday', group: 'wx', label: 'Wind like today', title: calm ? `calm, ${s} mph` : `${compass8(w.windDir)} ${s} mph`, set });
  }
  if (w && w.moonName) {
    out.push({ key: 'moontoday', group: 'wx', label: 'Moon like today', title: w.moonName, set: { moon: [w.moonName] }, moon: w.moonPhase });
  }
  out.push(
    { key: 'front', group: 'wx', label: 'After a cold front', title: 'Temperature down 8°F or more in 24 hours', set: { front: '1' } },
    { key: 'full', group: 'wx', label: 'Full moon ±2 days', set: { mwin: 'full' }, moon: 0.5 },
    { key: 'new', group: 'wx', label: 'New moon ±2 days', set: { mwin: 'new' }, moon: 0 },
    { key: 'cold', group: 'wx', label: 'Below 40°F', set: { tmax: 40 } },
    { key: 'calm', group: 'wx', label: 'Calm (under 5 mph)', set: { wmax: 5 } },
    { key: 'falling', group: 'wx', label: 'Falling pressure', set: { trend: ['falling'] } },
    { key: 'rain', group: 'wx', label: 'Rain', set: { cond: ['Rain', 'Storm'] } },
  );
  return out;
}

export const presetActive = (f, p) => f.preset === p.key;

// Applying a preset replaces any other time/condition filters; applying the
// active one again clears it.
export function applyPreset(f, p) {
  const next = { ...f };
  for (const k of PRESET_KEYS) delete next[k];
  if (f.preset === p.key) return next;
  return { ...next, ...p.set, preset: p.key };
}

// Human labels for active filter chips: [{key, value?, label}]
export function describe(f, presetList) {
  const out = [];
  const p = f.preset && presetList.find((x) => x.key === f.preset);
  const fromPreset = new Set(p ? Object.keys(p.set) : []);
  if (p) out.push({ key: 'preset', label: p.label + (p.title ? ` (${p.title})` : '') });
  if (f.q) out.push({ key: 'q', label: `“${f.q}”` });
  if (f.kind) out.push({ key: 'kind', label: (KIND[f.kind] || {}).label || f.kind });
  if (f.nh === 'only') out.push({ key: 'nh', label: 'No harvest only' });
  if (f.rec) out.push({ key: 'rec', label: f.rec === 'unrecovered' ? 'Not recovered' : 'Recovered' });
  const named = { species: '', hunter: 'Party: ', shooter: 'Taken by ', property: '', area: '', stand: '', wtype: '', weapon: '',
    season: 'Season ', dir: 'Wind from ', cond: '', trend: 'Pressure ', moon: '' };
  for (const k of LIST_KEYS) {
    if (!f[k] || fromPreset.has(k)) continue;
    for (const v of f[k]) out.push({ key: k, value: v, label: named[k] + (k === 'season' ? seasonLabel(+v) : v) });
  }
  const nums = { tmin: '≥ %°F', tmax: '≤ %°F', wmin: 'Wind ≥ % mph', wmax: 'Wind ≤ % mph', pmin: '≥ % points', rmin: 'Rack ≥ % in', wtmin: '≥ % lb', bmin: 'Beard ≥ % in' };
  for (const k of NUM_KEYS) if (f[k] != null && !fromPreset.has(k)) out.push({ key: k, label: nums[k].replace('%', f[k]) });
  if (f.from && !fromPreset.has('from')) out.push({ key: 'from', label: `From ${f.from}` });
  if (f.to && !fromPreset.has('to')) out.push({ key: 'to', label: `To ${f.to}` });
  if (f.around && !fromPreset.has('around')) out.push({ key: 'around', label: `Around ${f.around} (±7 days, any year)` });
  return out;
}

export function removeFilter(f, chip) {
  const next = { ...f };
  if (chip.key === 'preset') {
    for (const k of PRESET_KEYS) delete next[k];
    return next;
  }
  if (chip.value !== undefined && Array.isArray(next[chip.key])) {
    next[chip.key] = next[chip.key].filter((v) => v !== chip.value);
    if (!next[chip.key].length) delete next[chip.key];
  } else delete next[chip.key];
  return next;
}

export const hasFilters = (f) => Object.keys(f).some((k) => k !== 'sort' && k !== 'dir_');
