// API access and the in-memory store of entries.
import { upgradeKind } from './util.js';

export class ApiError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

async function call(method, url, body) {
  const opt = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
  if (body !== undefined) {
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, opt);
  } catch {
    throw new ApiError(0, 'No connection. Check your signal and try again.');
  }
  if (res.status === 204) return null;
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `Request failed (${res.status}).`);
  if (method !== 'GET') { dropCachedData(); store.invalidateMap(); }
  return data;
}

// After a change, the service worker's copies of the log and suggestions are
// stale; drop them so the next read comes from the server.
export function dropCachedData() {
  if (!('caches' in window)) return;
  caches.open('hl-data').then((c) => c.keys().then((ks) => Promise.all(ks
    .filter((k) => /\/api\/(hunts|suggest|waypoints|map-features)/.test(new URL(k.url).pathname)).map((k) => c.delete(k))))).catch(() => {});
}

export const api = {
  get: (u) => call('GET', u),
  post: (u, b) => call('POST', u, b ?? {}),
  put: (u, b) => call('PUT', u, b),
  del: (u) => call('DELETE', u),
};

// Uploads one photo with progress; resolves to {id, w, h}. onXhr gets the
// request so the caller can cancel it.
export function uploadPhoto(blob, takenAt, onProgress, clientId, onXhr) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/photos');
    xhr.responseType = 'json';
    xhr.timeout = 30e3 + blob.size / 2; // 30 s plus the bytes at 16 kbit/s: a stalled upload gives up
    xhr.ontimeout = () => reject(new ApiError(0, 'Upload timed out: weak signal.'));
    xhr.onabort = () => reject(new ApiError(0, 'Upload cancelled.'));
    if (onXhr) onXhr(xhr);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response);
      else reject(new ApiError(xhr.status, (xhr.response && xhr.response.error) || `Upload failed (${xhr.status}).`));
    };
    xhr.onerror = () => reject(new ApiError(0, 'Upload failed: no connection.'));
    const fd = new FormData();
    fd.append('photo', blob, 'photo.jpg');
    if (takenAt) fd.append('takenAt', takenAt);
    if (clientId) fd.append('clientId', clientId); // lets the server spot a retried upload
    xhr.send(fd);
  });
}

// Store: the full list is small, so it's loaded once and filtered locally.
export const store = {
  me: null,
  hunts: null,
  suggest: null,
  today: null,
  waypoints: null,
  mapFeatures: null,
  // One request at a time: boot starts it early, and the page reuses it.
  async loadHunts(force) {
    if (this.hunts && !force) return this.hunts;
    if (!this.huntsLoading || force) {
      this.huntsLoading = api.get('/api/hunts').then((d) => { this.hunts = d.hunts.map(upgradeKind); return this.hunts; })
        .finally(() => { this.huntsLoading = null; });
    }
    return this.huntsLoading;
  },
  async loadWaypoints(force) {
    if (this.waypoints && !force) return this.waypoints;
    if (!this.waypointsLoading || force) {
      this.waypointsLoading = api.get('/api/waypoints').then((d) => { this.waypoints = d; return this.waypoints; })
        .finally(() => { this.waypointsLoading = null; });
    }
    return this.waypointsLoading;
  },
  async loadMapFeatures(force) {
    if (this.mapFeatures && !force) return this.mapFeatures;
    if (!this.mapFeaturesLoading || force) {
      this.mapFeaturesLoading = api.get('/api/map-features').then((d) => { this.mapFeatures = d; return this.mapFeatures; })
        .finally(() => { this.mapFeaturesLoading = null; });
    }
    return this.mapFeaturesLoading;
  },
  async loadSuggest(force) {
    if (this.suggest && !force) return this.suggest;
    this.suggest = await api.get('/api/suggest');
    return this.suggest;
  },
  async loadToday() {
    if (this.today && Date.now() - this.today._at < 20 * 60e3) return this.today;
    this.today = await api.get('/api/today');
    this.today._at = Date.now();
    return this.today;
  },
  invalidateMap() {
    this.waypoints = null; this.waypointsLoading = null;
    this.mapFeatures = null; this.mapFeaturesLoading = null;
  },
  invalidate() {
    this.hunts = null; this.huntsLoading = null; this.suggest = null;
    this.invalidateMap();
  },
  upsert(h) {
    if (!this.hunts) return;
    const i = this.hunts.findIndex((x) => x.id === h.id);
    const copy = { ...h };
    delete copy.hourly;
    if (i >= 0) this.hunts[i] = copy; else this.hunts.unshift(copy);
    this.hunts.sort((a, b) => (a.harvestedAt < b.harvestedAt ? 1 : a.harvestedAt > b.harvestedAt ? -1 : b.id - a.id));
    this.suggest = null;
  },
  remove(id) { if (this.hunts) this.hunts = this.hunts.filter((x) => x.id !== id); this.suggest = null; },
};
