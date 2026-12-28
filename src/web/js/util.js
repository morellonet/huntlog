// Small shared helpers: HTML escaping, formatting, icons.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

// Tagged template that escapes interpolations; raw() opts out.
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(s);
export function html(strings, ...vals) {
  let out = strings[0];
  vals.forEach((v, i) => {
    if (Array.isArray(v)) out += v.map((x) => (x instanceof Raw ? x.s : esc(x))).join('');
    else out += v instanceof Raw ? v.s : (v === false || v == null ? '' : esc(v));
    out += strings[i + 1];
  });
  return raw(out);
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

let toastTimer;
export function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

// --- dates (entries are local "YYYY-MM-DDTHH:MM") ---------------------------
export const parseLocal = (s) => {
  const [d, t = '00:00'] = s.split('T');
  const [y, m, dd] = d.split('-').map(Number);
  const [hh, mm] = t.split(':').map(Number);
  return new Date(y, m - 1, dd, hh, mm);
};
export const toLocalInput = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
export const ymd = (d) => toLocalInput(d).slice(0, 10);
const dfShort = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const dfLong = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const tf = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
export const fmtDate = (s) => dfShort.format(parseLocal(s));
export const fmtDateLong = (s) => dfLong.format(parseLocal(s));
export const fmtTime = (s) => tf.format(parseLocal(s));
export const fmtClock = (hhmm) => (hhmm ? tf.format(parseLocal('2000-01-01T' + hhmm)) : '');

// Season label: Sep–Aug, e.g. "2025–26".
export const seasonOf = (s) => {
  const d = parseLocal(s);
  const y = d.getMonth() >= 8 ? d.getFullYear() : d.getFullYear() - 1;
  return y;
};
export const seasonLabel = (y) => `${y}–${String((y + 1) % 100).padStart(2, '0')}`;

// --- numbers and weather ------------------------------------------------------
export const num = (v, digits = 0) => (v == null ? '' : Number(v).toLocaleString(undefined, { maximumFractionDigits: digits }));
const DIRS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const compass = (deg) => (deg == null ? '' : DIRS[Math.round(deg / 22.5) % 16]);
export const compass8 = (deg) => (deg == null ? '' : ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8]);

export const ICONS = {
  temp: '<path d="M14 14.8V4a2 2 0 1 0-4 0v10.8a4 4 0 1 0 4 0z"/>',
  wind: '<path d="M3 8h10a3 3 0 1 0-3-3M3 12h15a3 3 0 1 1-3 3M3 16h8"/>',
  pressure: '<circle cx="12" cy="12" r="9"/><path d="M12 12l4-4"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  pin: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  filter: '<path d="M4 5h16l-6 7v6l-4 2v-8z"/>',
  locate: '<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  map: '<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2z"/><path d="M9 4v14M15 6v14"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  deer: '<path d="M7 3c0 3 1 4 3 5M17 3c0 3-1 4-3 5M5 5l2 1M19 5l-2 1M10 8h4l1 4-3 8-3-8z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  drop: '<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  share: '<path d="M12 3v12M8 7l4-4 4 4M5 11v9h14v-9"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  trap: '<path d="M3 20h18M4 20V9h16v11M8 9v11M12 9v11M16 9v11M4 9l3-4h10l3 4"/>',
  duck: '<path d="M3 13c0 4 3 6 8 6h4c4 0 6-3 6-6-3 1-6 0-8-2V8a3 3 0 0 0-6 0v1L5 10l2 1"/>',
  turkey: '<path d="M12 21v-4M9 21h6M12 17c-4 0-6-3-6-6a6 6 0 0 1 12 0c0 3-2 6-6 6zM12 8V5a2 2 0 0 1 3 0M6 9 3 6M18 9l3-3M12 5V2"/>',
  dove: '<path d="M2 12c4 0 7-2 9-6 1 4 4 6 8 6l3-2-1 3c-2 4-6 6-11 6-3 0-6-2-8-7z"/>',
  paw: '<path d="M12 21c-3 0-5-1.5-5-3.5S9.5 12 12 12s5 3.5 5 5.5-2 3.5-5 3.5z"/><circle cx="5.5" cy="10" r="2"/><circle cx="9.5" cy="5.5" r="2"/><circle cx="14.5" cy="5.5" r="2"/><circle cx="18.5" cy="10" r="2"/>',
  hog: '<path d="M4 12c0-3 3-5 8-5s8 2 8 5-3 5-8 5-8-2-8-5zM20 11h2v3h-2M7 17v3M17 17v3M8 7 6 4M7 11h.01"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>',
};
export const icon = (name, cls = 'icon') => raw(`<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`);

// Arrow pointing where the wind blows to (from `deg`).
export const windArrow = (deg) => (deg == null ? '' : raw(
  `<svg class="arrow" viewBox="0 0 24 24" aria-hidden="true" style="transform:rotate(${(deg + 180) % 360}deg)"><path d="M12 3v18M6 9l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`));

// Moon drawn for a phase 0..1 (0 new, .5 full); lit side right while waxing.
export function moonSvg(p, cls = 'moon') {
  if (p == null) return '';
  const r = 9, cx = 10, cy = 10;
  const k = Math.cos(2 * Math.PI * p);
  const rx = Math.abs(k) * r;
  const waxing = p < 0.5;
  const outer = waxing ? 1 : 0;
  const term = waxing ? (k > 0 ? 0 : 1) : (k > 0 ? 1 : 0);
  const d = `M${cx},${cy - r} A${r},${r} 0 0 ${outer} ${cx},${cy + r} A${rx},${r} 0 0 ${term} ${cx},${cy - r}Z`;
  return raw(`<svg class="${cls}" viewBox="0 0 20 20" aria-hidden="true"><circle class="dark" cx="10" cy="10" r="9"/><path class="lit" d="${d}"/><circle class="rim" cx="10" cy="10" r="9"/></svg>`);
}

export const trendArrow = (t) => ({ rising: '↗', falling: '↘', steady: '→' }[t] || '');

// Hog-trap catch: totals and a "2 adults, 4 yearlings, 6 piglets" summary.
export const SIZES = [['adult', 'Adults', 'adult', 'adults'], ['yearling', 'Yearlings', 'yearling', 'yearlings'], ['piglet', 'Piglets', 'piglet', 'piglets']];
export const SEXES = [['boar', 'Boars', 'boar', 'boars'], ['sow', 'Sows', 'sow', 'sows'], ['unknown', 'Unknown', 'unknown', 'unknown']];
export const catchTotal = (h, size, sex) => (h.catch || [])
  .filter((c) => (!size || c.size === size) && (!sex || c.sex === sex)).reduce((a, c) => a + c.count, 0);
export function catchSummary(h) {
  return SIZES.map(([k, , one, many]) => [catchTotal(h, k), one, many]).filter(([n]) => n)
    .map(([n, one, many]) => `${n} ${n === 1 ? one : many}`).join(', ');
}

// --- kinds of entry -------------------------------------------------------------
// In the order the app shows them. setup and activity are one column each,
// named for what they mean to that kind.
export const KINDS = [
  { key: 'deer', label: 'Deer', icon: 'deer' },
  { key: 'waterfowl', label: 'Waterfowl', icon: 'duck', setup: 'Habitat', activity: 'Flight' },
  { key: 'turkey', label: 'Turkey', icon: 'turkey', setup: 'Setup', activity: 'Gobbling' },
  { key: 'dove', label: 'Doves', icon: 'dove', setup: 'Field', activity: 'Flight' },
  { key: 'hog', label: 'Hogs', icon: 'hog', setup: 'Method' },
  { key: 'trap', label: 'Hog trap', icon: 'trap', setup: 'Trigger' },
  { key: 'varmint', label: 'Varmints', icon: 'paw', setup: 'Method' },
];
// Varmints with their own counter on the form; anything else is "Other", named.
export const VARMINTS = ['Coyote', 'Squirrel', 'Raccoon'];
export const KIND = Object.fromEntries(KINDS.map((k) => [k.key, k]));
export const isBird = (kind) => kind === 'waterfowl' || kind === 'dove';
export const isBag = (kind) => isBird(kind) || kind === 'varmint'; // counted by species
export const isCatch = (kind) => kind === 'hog' || kind === 'trap';
export const hasShooter = (kind) => kind === 'deer' || kind === 'turkey'; // one animal, taken by one of the party
export const hasShot = (kind) => kind === 'deer' || kind === 'turkey' || kind === 'hog' || kind === 'varmint';
export const kindIcon = (kind) => icon((KIND[kind] || KIND.deer).icon);

// Entries from before the kinds split (game, bird), as a phone may still
// have them saved or cached; the server converts them the same way.
export function upgradeKind(h) {
  if (h.kind === 'game') {
    const sp = (h.species || '').toLowerCase();
    if (sp.includes('turkey')) Object.assign(h, { kind: 'turkey', sex: { Gobbler: 'Adult gobbler', Hen: 'Bearded hen' }[h.sex] || h.sex });
    else if (/hog|pig|boar/.test(sp)) {
      const sex = (h.sex || '').toLowerCase();
      Object.assign(h, { kind: 'hog', catch: h.catch && h.catch.length ? h.catch : [{ size: 'adult', sex: sex === 'boar' || sex === 'sow' ? sex : 'unknown', count: 1 }], sex: '' });
    } else h.kind = 'deer';
  } else if (h.kind === 'bird') h.kind = (h.bag || []).every((b) => /dove/i.test(b.species)) ? 'dove' : 'waterfowl';
  return h;
}

// NWTF score: weight + 2 × beard + 10 × both spurs. Needs the weight and the beard.
export const turkeyScore = (h) => (h.weightLb != null && h.beardIn != null
  ? Math.round((h.weightLb + 2 * h.beardIn + 10 * ((h.spurLIn || 0) + (h.spurRIn || 0))) * 100) / 100 : null);

export const bagTotal = (h) => (h.bag || []).reduce((a, b) => a + b.count, 0);
export const sightingTotal = (h) => (h.sightings || []).reduce((a, s) => a + (+s.count || 0), 0);

const IRREG_PLURAL = {
  deer: 'deer', 'unknown deer': 'unknown deer', teal: 'teal', goose: 'geese',
  'wild turkey': 'wild turkeys', turkey: 'turkeys',
};
function pluralSpecies(sp, n) {
  const low = (sp || '').trim().toLowerCase();
  if (n === 1) return low;
  if (IRREG_PLURAL[low]) return IRREG_PLURAL[low];
  if (/(?:s|x|z|ch|sh)$/.test(low)) return low + 'es';
  if (/[^aeiou]y$/.test(low)) return low.slice(0, -1) + 'ies';
  return low + 's';
}

export function sightingSummary(h) {
  const m = new Map();
  for (const s of h.sightings || []) {
    if (!s.species || !(s.count > 0)) continue;
    const k = s.species.trim().toLowerCase();
    const cur = m.get(k) || { sp: s.species.trim(), n: 0 };
    cur.n += s.count;
    m.set(k, cur);
  }
  const items = [...m.values()];
  if (!items.length) return '';
  const shown = items.slice(0, 3).map((x) => `${x.n} ${pluralSpecies(x.sp, x.n)}`);
  return items.length > 3 ? shown.join(', ') + ', …' : shown.join(', ');
}

export function durationMin(h) {
  if (!h.endedAt || !h.harvestedAt) return null;
  const mins = Math.round((parseLocal(h.endedAt) - parseLocal(h.harvestedAt)) / 60000);
  return mins > 0 && Number.isFinite(mins) ? mins : null;
}

export function fmtDuration(mins) {
  if (mins == null || mins <= 0) return '';
  const h = Math.floor(mins / 60), m = mins % 60;
  if (h && m) return `${h}h ${m}m`;
  return h ? `${h}h` : `${m}m`;
}

export const SIGHTING_REASONS = ['Passed', 'Out of range', 'No shot', 'Wrong sex', 'Winded', 'Missed'];
export const SIGHTING_QUICK = {
  deer: ['Buck', 'Doe', 'Fawn', 'Feral hog', 'Wild turkey', 'Coyote'],
  turkey: ['Gobbler', 'Jake', 'Hen', 'Buck', 'Doe', 'Feral hog'],
  waterfowl: ['Mallard', 'Wood duck', 'Teal', 'Goose', 'Deer', 'Feral hog'],
  dove: ['Mourning dove', 'Collared-dove', 'Deer', 'Feral hog'],
  hog: ['Feral hog', 'Buck', 'Doe', 'Coyote', 'Raccoon'],
  trap: ['Feral hog', 'Raccoon', 'Deer', 'Coyote'],
  varmint: ['Coyote', 'Squirrel', 'Raccoon', 'Bobcat', 'Feral hog', 'Deer'],
};

const NO_HARVEST_PREFIX = {
  deer: 'Deer sit', waterfowl: 'Waterfowl hunt', turkey: 'Turkey hunt', dove: 'Dove hunt',
  hog: 'Hog hunt', trap: 'Trap check', varmint: 'Varmint hunt',
};

// One-line headline for an entry.
export function titleOf(h) {
  if (h.noHarvest) {
    const prefix = NO_HARVEST_PREFIX[h.kind] || 'Hunt';
    const seen = sightingSummary(h);
    if (seen) return `${prefix} · saw ${seen}`;
    if (h.activity && h.activity !== 'None') {
      return `${prefix} · ${h.activity.toLowerCase()} ${h.kind === 'turkey' ? 'gobbling' : 'flight'}`;
    }
    return `${prefix} · nothing seen`;
  }
  const n = catchTotal(h);
  switch (h.kind) {
    case 'trap':
      return `${n} ${n === 1 ? 'hog' : 'hogs'} trapped`;
    case 'hog':
      return `${n} ${n === 1 ? 'hog' : 'hogs'}${n === 1 && h.catch[0].sex !== 'unknown' ? ' · ' + h.catch[0].sex : ''}`;
    case 'waterfowl': case 'dove': {
      const total = bagTotal(h);
      const sp = h.bag.length === 1 ? h.bag[0].species : `${h.bag.length} species`;
      return `${total} ${h.kind === 'dove' ? (total === 1 ? 'dove' : 'doves') : 'waterfowl'} · ${sp}`;
    }
    case 'varmint': {
      if (h.bag.length !== 1) return `${bagTotal(h)} varmints · ${h.bag.length} species`;
      const [{ species, count }] = h.bag;
      return count === 1 ? species : VARMINTS.includes(species) ? `${count} ${species.toLowerCase()}s` : `${count} × ${species}`;
    }
    case 'turkey':
      return [h.sex || 'Turkey', h.beardIn != null && `${num(h.beardIn, 2)}″ beard`].filter(Boolean).join(' · ');
    default:
      return h.points ? `${h.points} pt buck` : h.sex || 'Deer';
  }
}
export const shooterOf = (h) => (h.hunters.find((x) => x.isShooter) || h.hunters[0] || {}).name || '';
export const placeOf = (h) => [h.stand, h.area].filter(Boolean).join(', ') || h.property || h.placeLabel || '';

// Deer and turkey entries get an optional harvest validation number.
export const needsValidation = (h) => h.kind === 'deer' || h.kind === 'turkey';
