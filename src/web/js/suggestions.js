// Dynamic suggested filters for the Log toolbar: ranks stands, hunt kinds,
// species, hunters, and user searches by combining personal usage (frequency
// with 14-day decay) and property log data (45-day decay + current-season boost).
import { parseLocal, seasonOf, ymd, KIND } from './util.js';

const MAX_USAGE_RECORDS = 40;
const DAY_MS = 864e5;
const lc = (s) => String(s || '').trim().toLowerCase();

export function usageStorageKey(anon) {
  return anon ? 'hl-filter-usage-anon' : 'hl-filter-usage';
}

export function clearFilterUsage() {
  try {
    localStorage.removeItem('hl-filter-usage');
    localStorage.removeItem('hl-filter-usage-anon');
    localStorage.removeItem('hl-recent-q');
  } catch { /* private mode / blocked storage */ }
}

function readUsage(anon) {
  try {
    const raw = JSON.parse(localStorage.getItem(usageStorageKey(anon)) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter((x) => x && typeof x.type === 'string' && typeof x.value === 'string' && x.value.trim());
  } catch {
    return [];
  }
}

function writeUsage(anon, list) {
  try {
    localStorage.setItem(usageStorageKey(anon), JSON.stringify(list.slice(0, MAX_USAGE_RECORDS)));
  } catch { /* private mode / blocked storage */ }
}

export function recordFilterUsage(anon, { type, value, label }) {
  const val = String(value || '').trim();
  if (!type || !val) return;
  if (type === 'q' && val.length < 2) return;
  const lbl = String(label || val).trim();
  const key = `${type}:${lc(val)}`;
  const now = Date.now();
  const list = readUsage(anon);
  const idx = list.findIndex((x) => `${x.type}:${lc(x.value)}` === key);
  if (idx >= 0) {
    const cur = list[idx];
    list.splice(idx, 1);
    list.unshift({ ...cur, value: val, label: lbl, count: (cur.count || 1) + 1, lastUsedAt: now });
  } else {
    list.unshift({ type, value: val, label: lbl, count: 1, lastUsedAt: now });
  }
  writeUsage(anon, list);
}

export function isSuggestionActive(f, item) {
  if (!f || !item) return false;
  const v = lc(item.value);
  switch (item.type) {
    case 'kind': return lc(f.kind) === v;
    case 'stand': return Array.isArray(f.stand) && f.stand.some((x) => lc(x) === v);
    case 'species': return Array.isArray(f.species) && f.species.some((x) => lc(x) === v);
    case 'hunter': return Array.isArray(f.hunter) && f.hunter.some((x) => lc(x) === v);
    case 'wtype': return Array.isArray(f.wtype) && f.wtype.some((x) => lc(x) === v);
    case 'weapon': return Array.isArray(f.weapon) && f.weapon.some((x) => lc(x) === v);
    case 'q': return lc(f.q) === v;
    default: return false;
  }
}

export function toggleSuggestion(f, item) {
  const next = { ...f };
  const v = lc(item.value);
  const toggleList = (key) => {
    const cur = Array.isArray(next[key]) ? [...next[key]] : [];
    const exists = cur.some((x) => lc(x) === v);
    const updated = exists ? cur.filter((x) => lc(x) !== v) : [...cur, item.value];
    if (updated.length) next[key] = updated;
    else delete next[key];
  };
  switch (item.type) {
    case 'kind':
      if (lc(next.kind) === v) delete next.kind;
      else next.kind = item.value;
      break;
    case 'stand': toggleList('stand'); break;
    case 'species': toggleList('species'); break;
    case 'hunter': toggleList('hunter'); break;
    case 'wtype': toggleList('wtype'); break;
    case 'weapon': toggleList('weapon'); break;
    case 'q':
      if (lc(next.q) === v) delete next.q;
      else next.q = item.value;
      break;
  }
  return next;
}

const DIVERSITY_CAPS = {
  stand: 3,
  kind: 2,
  species: 2,
  hunter: 2,
  wtype: 1,
  weapon: 1,
  q: 3,
};

export function buildSuggestedFilters({ hunts = [], suggData = null, anon = false, max = 7 } = {}) {
  const now = Date.now();
  const curSeason = seasonOf(ymd(new Date(now)));
  const candidates = new Map();

  const addScore = (type, value, label, delta, extra = {}) => {
    const val = String(value || '').trim();
    if (!val) return;
    const lbl = String(label || val).trim();
    if (anon && (type === 'stand' || type === 'wtype' || type === 'weapon' || (type === 'kind' && val === 'trap'))) return;
    const key = `${type}:${lc(val)}`;
    const cur = candidates.get(key) || { type, value: val, label: lbl, score: 0, lastUsedAt: 0, ...extra };
    cur.score += delta;
    if (extra.lastUsedAt && extra.lastUsedAt > cur.lastUsedAt) cur.lastUsedAt = extra.lastUsedAt;
    candidates.set(key, cur);
  };

  // 1. Data & seasonal relevance from hunts already in memory (offline-capable).
  for (const h of hunts) {
    if (!h || !h.harvestedAt) continue;
    const dt = parseLocal(h.harvestedAt);
    const ageDays = Math.max(0, (now - dt.getTime()) / DAY_MS);
    const seasonBoost = seasonOf(h.harvestedAt) === curSeason ? 1.5 : 1.0;
    const w = (1 / (1 + ageDays / 45)) * seasonBoost;

    if (h.kind && KIND[h.kind]) {
      // Avoid suggesting 'Hog trap' for anonymous guests (redaction test guards /trap/i).
      if (!(anon && h.kind === 'trap')) {
        addScore('kind', h.kind, KIND[h.kind].label, w * 0.9);
      }
    }
    for (const b of h.bag || []) {
      if (b && b.species) addScore('species', b.species, b.species, w * 0.75);
    }
    if (!anon) {
      if (h.stand) addScore('stand', h.stand, h.stand, w * 1.15);
      for (const x of h.hunters || []) {
        if (x && x.name) addScore('hunter', x.name, x.name, w * 0.8);
      }
    } else {
      if (h.species && !/trap/i.test(h.species)) addScore('species', h.species, h.species, w * 0.7);
      for (const x of h.hunters || []) {
        if (x && x.name && !/trap/i.test(x.name)) addScore('hunter', x.name, x.name, w * 0.65);
      }
    }
  }

  // Light fallback from server's recent stands when hunts are sparse.
  if (!anon) {
    const recentStands = suggData?.recentByField?.stand || [];
    recentStands.forEach((st, idx) => {
      addScore('stand', st, st, Math.max(0.2, 0.9 - idx * 0.1));
    });
  }

  // 2. Personal usage score (frequency × 14-day recency decay + immediate freshness boost).
  for (const u of readUsage(anon)) {
    const days = Math.max(0, (now - (u.lastUsedAt || 0)) / DAY_MS);
    const freqScore = ((u.count || 1) * 3.0) / (1 + days / 14);
    const freshBoost = days < 0.005 ? 40 : days < 1 ? 8 : 0; // < ~7 min stays right up front
    addScore(u.type, u.value, u.label, freqScore + freshBoost, { lastUsedAt: u.lastUsedAt || 0 });
  }

  // Sort highest score first; break ties by most recently used, then label.
  const ranked = [...candidates.values()].sort((a, b) =>
    (b.score - a.score) || (b.lastUsedAt - a.lastUsedAt) || a.label.localeCompare(b.label));

  // 3. Pick balanced diverse set without duplicate labels.
  const picked = [];
  const seenLabels = new Set();
  const typeCounts = {};

  const tryPick = (item, enforceCap) => {
    const lk = lc(item.label);
    if (seenLabels.has(lk)) return false;
    const cap = DIVERSITY_CAPS[item.type] ?? 2;
    const curCount = typeCounts[item.type] || 0;
    if (enforceCap && curCount >= cap) return false;
    seenLabels.add(lk);
    typeCounts[item.type] = curCount + 1;
    picked.push(item);
    return true;
  };

  for (const item of ranked) {
    if (picked.length >= max) break;
    tryPick(item, true);
  }
  if (picked.length < max) {
    for (const item of ranked) {
      if (picked.length >= max) break;
      tryPick(item, false);
    }
  }
  return picked;
}
