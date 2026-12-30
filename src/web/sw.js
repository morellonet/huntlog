// Service worker: app shell from cache, list and photos usable offline.
// The server fills in the version, the precache list and the static prefix.
const VERSION = '__VERSION__';
const PRECACHE = '__PRECACHE__';
const STATIC = '__STATIC__';
const SHELL = 'hl-shell-' + VERSION;
const DATA = 'hl-data';
const PHOTOS = 'hl-photos';
const TILES = 'hl-tiles';
const MAX_TILE_CACHE = 800;
let tileWrites = 0;
const TILE_HOSTS = new Set([
  'server.arcgisonline.com',
  'a.tile.opentopomap.org',
  'b.tile.opentopomap.org',
  'c.tile.opentopomap.org',
]);

// The offline outbox (shared with the page). Chrome on Android fires 'sync'
// when signal returns, even with the app closed; iOS has no background sync,
// so there the page uploads whenever the app is open with signal.
importScripts(STATIC + 'js/outbox-core.js');
self.addEventListener('sync', (e) => {
  if (e.tag !== 'hl-outbox') return;
  // A run that couldn't get through must fail, so Chrome tries again later
  // (it backs off over a few attempts); resolving would end the sync for good.
  e.waitUntil(self.HLOutbox.sync().then((r) => {
    if (r.status === 'offline') throw new Error('no signal yet');
    return self.HLOutbox.runUpgrades();
  }));
});

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k.startsWith('hl-shell-') && k !== SHELL) await caches.delete(k);
    }
    await self.clients.claim();
    // No data is fetched here: the worker installs on the first visit, often
    // the login page, and a copy taken then would be the anonymous one. The
    // app warms the cache with the logged-in user's data instead (app.js).
  })());
});

// Network first with a timeout, falling back to the cache: fresh when there's
// signal, still usable when there isn't.
async function networkFirst(req, cacheName, timeoutMs) {
  const cache = await caches.open(cacheName);
  try {
    const res = await Promise.race([
      fetch(req),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
    ]);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req);
    if (hit) return hit;
    throw err;
  }
}

// Data: the phone's copy at once, refreshed in the background. If the fresh
// copy differs, the open pages are told so they can redraw. With no copy yet,
// this waits for the network. On a weak signal this is the difference between
// the log appearing instantly and waiting ~8 s per request for a timeout.
async function staleWhileRevalidate(e, req, timeoutMs) {
  const cache = await caches.open(DATA);
  const hit = await cache.match(req);
  const old = hit && hit.clone();
  const refresh = fetch(req).then(async (res) => {
    if (res.ok) {
      const changed = old && !(await sameBody(old, res.clone()));
      await cache.put(req, res.clone());
      if (changed) await notify(new URL(req.url).pathname);
    }
    return res;
  });
  if (hit) {
    e.waitUntil(refresh.catch(() => {}));
    return hit;
  }
  if (!timeoutMs) return refresh;
  // With nothing cached, give up after a while so the page can fall back
  // (an entry page uses the log's copy) instead of waiting on a dead link.
  e.waitUntil(refresh.catch(() => {}));
  return Promise.race([refresh, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs))]);
}

async function sameBody(a, b) {
  const ea = a.headers.get('ETag'), eb = b.headers.get('ETag');
  if (ea && eb) return ea === eb;
  return (await a.text()) === (await b.text());
}

async function notify(path) {
  for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type: 'data-updated', path });
}

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

self.addEventListener('message', (e) => {
  const msg = e.data;
  if (!msg || typeof msg !== 'object') return;
  const reply = async (payload) => {
    for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage(payload);
  };
  if (msg.type === 'clear-tiles') {
    e.waitUntil(caches.delete(TILES).then(() => reply({ type: 'clear-tiles-done' })));
    return;
  }
  if (msg.type === 'cache-tiles' && Array.isArray(msg.urls)) {
    const urls = msg.urls.filter((u) => {
      try { return TILE_HOSTS.has(new URL(u).hostname); } catch { return false; }
    }).slice(0, 800);
    e.waitUntil((async () => {
      const cache = await caches.open(TILES);
      let done = 0, ok = 0, failed = 0;
      const total = urls.length;
      const batch = 6;
      for (let i = 0; i < total; i += batch) {
        const chunk = urls.slice(i, i + batch);
        await Promise.all(chunk.map(async (u) => {
          try {
            const req = new Request(u, { mode: 'no-cors' });
            const res = await fetch(req);
            if (res && (res.ok || res.type === 'opaque')) {
              await cache.put(u, res);
              ok++;
            } else {
              failed++;
            }
          } catch {
            failed++;
          } finally {
            done++;
          }
        }));
        await reply({ type: 'cache-tiles-progress', done, total, ok, failed });
      }
      await reply({ type: 'cache-tiles-done', ok, failed, total });
    })());
  }
});

async function trimTileCache(cache) {
  const keys = await cache.keys();
  if (keys.length <= MAX_TILE_CACHE) return;
  const drop = keys.length - MAX_TILE_CACHE;
  await Promise.all(keys.slice(0, drop).map((k) => cache.delete(k)));
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (TILE_HOSTS.has(url.hostname)) {
    e.respondWith((async () => {
      const cache = await caches.open(TILES);
      const hit = await cache.match(req.url, { ignoreVary: true });
      if (hit) return hit;
      try {
        const res = await fetch(new Request(req.url, { mode: 'no-cors' }));
        if (res && (res.ok || res.type === 'opaque')) {
          const copy = res.clone();
          e.waitUntil((async () => {
            await cache.put(req.url, copy);
            if (++tileWrites % 20 === 0) await trimTileCache(cache);
          })().catch(() => {}));
        }
        return res;
      } catch {
        return new Response('', { status: 504 });
      }
    })());
    return;
  }
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/export/') || url.pathname.startsWith('/api/admin/')) return;

  if (req.mode === 'navigate') {
    // Network first so a new version arrives, but only briefly: the shell is cached.
    e.respondWith(networkFirst(req, SHELL, 2500).catch(() => caches.match('/')));
    return;
  }
  if (url.pathname.startsWith(STATIC)) {
    e.respondWith(cacheFirst(req, SHELL));
    return;
  }
  if (url.pathname.startsWith('/photos/') && /\/(small|thumb)$/.test(url.pathname)) {
    e.respondWith(cacheFirst(req, PHOTOS));
    return;
  }
  // Larger sizes aren't kept on the phone; with no signal, show the thumbnail
  // (or small copy) if the log already cached it, rather than a broken image.
  if (url.pathname.startsWith('/photos/')) {
    e.respondWith(fetch(req).catch(async (err) => {
      const base = url.origin + url.pathname.replace(/\/[a-z]+$/, '/');
      const cache = await caches.open(PHOTOS);
      const hit = (await cache.match(base + 'thumb', { ignoreSearch: true })) || (await cache.match(base + 'small', { ignoreSearch: true }));
      if (hit) return hit;
      throw err;
    }));
    return;
  }
  if (url.pathname === '/api/hunts' || url.pathname === '/api/me' || url.pathname === '/api/suggest'
      || url.pathname === '/api/waypoints' || url.pathname === '/api/map-features' || url.pathname === '/api/today') {
    e.respondWith(staleWhileRevalidate(e, req));
  } else if (url.pathname.startsWith('/api/hunts/')) {
    e.respondWith(staleWhileRevalidate(e, req, 12000));
  }
});
