// App shell: boot, routing, account area.
import { api, store, dropCachedData } from './api.js';
import { html, $, $$, toast, icon } from './util.js';
import { setupInstall } from './install.js';

const main = document.getElementById('main');
let cleanup = null;
let currentUrl = location.href;
let isDirty = null; // set by views with unsaved changes; returns true if there are any
const mayLeave = () => !(isDirty && isDirty()) || confirm('Discard the changes you haven\'t saved?');

const routes = [
  { re: /^\/$/, view: () => import('./list.js'), nav: 'log' },
  { re: /^\/maps?$/, view: () => import('./maps.js'), nav: 'maps', member: true, fullMap: true },
  { re: /^\/waypoints$/, redirect: '/map', member: true },
  { re: /^\/stats$/, view: () => import('./stats.js'), nav: 'stats' },
  { re: /^\/places?$/, view: () => import('./places.js'), nav: 'maps', member: true },
  { re: /^\/settings$/, view: () => import('./settings.js'), nav: 'settings', member: true, admin: true },
  { re: /^\/new$/, view: () => import('./form.js'), write: true },
  { re: /^\/h\/(\d+)$/, view: () => import('./detail.js'), nav: 'log' },
  { re: /^\/h\/(\d+)\/edit$/, view: () => import('./form.js'), write: true },
  { re: /^\/login$/, view: () => import('./login.js'), open: true },
];

export const app = {
  get me() { return store.me; },
  navigate(url, { replace = false } = {}) {
    if (!mayLeave()) return;
    isDirty = null;
    if (replace) history.replaceState(null, '', url);
    else history.pushState(null, '', url);
    render();
  },
  // Update the query string without re-rendering (filters).
  setQuery(qs) {
    history.replaceState(null, '', location.pathname + qs);
    currentUrl = location.href;
  },
  guardLeave(fn) { isDirty = fn; },
  // A save's upload attempt found no signal: try again soon (5 s, then backing off).
  retryOutbox() { retryLater(); },
  updateBadge() { updateBadge(); },
  async refreshMe() {
    store.me = await api.get('/api/me');
    renderAccount();
  },
  // Once logged in, have the service worker keep this user's log and
  // suggestions, so the app works offline from then on.
  warmCache() {
    const u = store.me && store.me.user;
    if (!u || u.anonymous) return;
    // /api/me too: without it the app can't start offline.
    setTimeout(() => ['/api/me', '/api/hunts', '/api/suggest', '/api/waypoints', '/api/map-features', '/api/today'].forEach((p) => fetch(p, { credentials: 'same-origin' }).catch(() => {})), 3000);
  },
};

function renderAccount() {
  const me = store.me;
  const el = document.getElementById('account');
  const u = me && me.user;
  if (!u || u.anonymous) {
    el.innerHTML = location.pathname === '/login' ? '' : html`<a href="/login?next=${encodeURIComponent(location.pathname + location.search)}" data-link>Log in</a>`.s;
  } else {
    el.innerHTML = html`<button type="button" id="logout" title="Logged in as ${u.name}">Log out<span class="role">${u.role}</span></button>`.s;
    $('#logout').onclick = async () => {
      const waiting = self.HLOutbox ? (await self.HLOutbox.all().catch(() => [])).length : 0;
      const warn = waiting ? `\n\n${waiting} saved ${waiting === 1 ? 'entry is' : 'entries are'} still waiting to upload; ${waiting === 1 ? 'it' : 'they'} will upload after you log in again.` : '';
      if (!confirm(`Log out ${u.name}?${warn}`)) return;
      await api.post('/auth/logout').catch(() => {});
      try { localStorage.removeItem('hl-recent-q'); localStorage.removeItem('hl-recent-map'); localStorage.removeItem('hl-map-gps'); localStorage.removeItem('hl-filter-usage'); localStorage.removeItem('hl-filter-usage-anon'); } catch { /* ignore */ }
      if ('caches' in window) await caches.delete('hl-data');
      store.invalidate();
      await app.refreshMe();
      app.navigate(store.me.user ? '/' : '/login', { replace: true });
    };
  }
  // Before login only (anonymous visitors): what logging in adds, quietly,
  // after the page's content. Never for a logged-in user or on /login.
  const note = document.getElementById('guestnote');
  note.hidden = !(u && u.anonymous) || location.pathname === '/login';
  note.innerHTML = note.hidden ? '' : html`<div class="gn">${icon('camera', 'icon gn-ic')}
    <p>Log in to see photos, measurements, and detailed locations</p>
    <a class="btn small" href="/login?next=${encodeURIComponent(location.pathname + location.search)}" data-link>Log in</a></div>`.s;
  const ml = document.querySelector('.topnav a[data-nav="maps"]');
  if (ml) ml.hidden = !(u && !u.anonymous); // property maps are locations: logged-in users only
  const sl = document.querySelector('.topnav a[data-nav="settings"]');
  if (sl) sl.hidden = !(me && me.canAdmin);
  document.getElementById('fab').hidden = !(me && me.canWrite) || /^\/(new|login|maps?|waypoints|settings)$|\/edit$/.test(location.pathname);
}

async function render() {
  currentUrl = location.href;
  const path = location.pathname;
  const route = routes.find((r) => r.re.test(path));
  if (cleanup) { try { cleanup(); } catch { /* ignore */ } cleanup = null; }
  window.scrollTo(0, 0);
  if (!route) {
    document.body.classList.remove('is-map-page');
    main.innerHTML = html`<div class="empty"><h1>Not found</h1><p><a href="/" data-link>Back to the log</a></p></div>`.s;
    return;
  }
  const me = store.me;
  if ((!route.open && !(me && me.user)) || (route.member && me.user.anonymous)) {
    document.body.classList.remove('is-map-page');
    history.replaceState(null, '', '/login?next=' + encodeURIComponent(path + location.search));
    return render();
  }
  if (route.redirect) {
    history.replaceState(null, '', route.redirect + location.search);
    return render();
  }
  document.body.classList.toggle('is-map-page', !!route.fullMap);
  if (route.admin && !(me && me.canAdmin)) {
    main.innerHTML = html`<div class="empty"><h1>Admin access required</h1><p>Only administrators can manage users and view the audit log.</p><p><a href="/" data-link>Back to the log</a></p></div>`.s;
    renderAccount();
    return;
  }
  if (route.write && !(me && me.canWrite)) {
    main.innerHTML = html`<div class="empty"><h1>View only</h1><p>Your account can view the log but not add or change entries.</p><p><a href="/" data-link>Back to the log</a></p></div>`.s;
    renderAccount();
    return;
  }
  $$('.topnav a').forEach((a) => (a.dataset.nav === route.nav ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  renderAccount();
  const params = path.match(route.re).slice(1);
  try {
    const mod = await route.view();
    cleanup = (await mod.render(main, { params, app })) || null;
  } catch (err) {
    console.error(err);
    main.innerHTML = html`<div class="empty"><h1>Couldn't load this page</h1><p>${err.message}</p><p><button class="btn" type="button" id="retry">Try again</button></p></div>`.s;
    $('#retry').onclick = () => render();
  }
}

// Same-site links navigate in place.
document.addEventListener('click', (e) => {
  const a = e.target.closest('a');
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  if (a.target || a.hasAttribute('download') || a.origin !== location.origin) return;
  if (!a.hasAttribute('data-link') && (a.pathname.startsWith('/photos/') || a.pathname.startsWith('/auth/') || a.pathname.startsWith('/api/'))) return;
  e.preventDefault();
  app.navigate(a.pathname + a.search + a.hash);
});

// A file dropped where nothing takes it would make the browser open it,
// leaving the app (and any unsaved entry). The entry form takes dropped photos
// itself; file inputs keep their own drop behaviour.
const takesDrop = (e) => e.target instanceof HTMLInputElement && e.target.type === 'file';
for (const t of ['dragover', 'drop']) {
  window.addEventListener(t, (e) => {
    if (!e.defaultPrevented && !takesDrop(e) && e.dataTransfer && [...e.dataTransfer.types].includes('Files')) {
      e.preventDefault();
      if (t === 'dragover') e.dataTransfer.dropEffect = 'none';
    }
  });
}

window.addEventListener('popstate', () => {
  if (!mayLeave()) {
    history.pushState(null, '', currentUrl); // stay: the back button already changed the URL
    return;
  }
  isDirty = null;
  render();
});

// --- offline outbox: upload saved entries whenever there's a chance -----------
const outbox = self.HLOutbox;

async function updateBadge() {
  const link = $('.topnav a[data-nav="log"]');
  if (!outbox || !link) return;
  const n = (await outbox.all().catch(() => [])).length;
  let b = link.querySelector('.badge');
  if (!n) { if (b) b.remove(); return; }
  if (!b) { b = document.createElement('span'); b.className = 'badge'; link.append(b); }
  b.textContent = `↑${n}`;
  b.title = `${n} saved ${n === 1 ? 'entry' : 'entries'} waiting to upload`;
}

// Outbox news (from this page or the service worker) → views and the badge.
function relay(msg) {
  if (msg.type === 'upgraded') { store.invalidate(); dropCachedData(); } // full-size photos replaced small ones
  if (msg.type === 'uploaded') {
    store.invalidate();
    dropCachedData();
    if (!/^\/new$/.test(location.pathname)) toast('A saved entry uploaded.');
  }
  updateBadge();
  window.dispatchEvent(new CustomEvent('hl-outbox', { detail: msg }));
}

// Upload saved entries, then any full-size photos that went up small on a weak
// signal. When signal comes back the first try often fails (the phone is still
// switching networks), so a failed run retries soon: 5 s, 10 s, 20 s, 40 s,
// then the once-a-minute check takes over.
let retryTimer = null, retryMs = 5000;
function syncOutbox() {
  if (!outbox || !navigator.onLine) return;
  clearTimeout(retryTimer);
  outbox.sync().then((r) => {
    if (r && r.status === 'offline' && retryMs <= 40000) {
      retryTimer = setTimeout(syncOutbox, retryMs);
      retryMs *= 2;
    } else {
      if (!r || r.status !== 'offline') retryMs = 5000;
      return outbox.runUpgrades();
    }
  }).catch(() => {});
}
function syncSoon() { retryMs = 5000; syncOutbox(); }
function retryLater() {
  if (!outbox) return;
  clearTimeout(retryTimer);
  retryMs = 10000;
  retryTimer = setTimeout(syncOutbox, 5000);
}

function startOutbox() {
  if (!outbox) return;
  outbox.onmessage = relay;
  if ('BroadcastChannel' in window) new BroadcastChannel(outbox.channel).onmessage = (e) => relay(e.data);
  updateBadge();
  syncOutbox();
  // iPhones can't upload in the background, so try whenever the app is in use.
  window.addEventListener('online', syncSoon);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncSoon(); });
  setInterval(async () => { if ((await outbox.all().catch(() => [])).length) syncOutbox(); else outbox.runUpgrades().catch(() => {}); }, 60000);
}

let loggedIn = false; // back from a Google login (boot() reads and removes ?loggedin)
async function boot() {
  // Just back from a Google login: the cached copies are from before it.
  const u = new URL(location.href);
  loggedIn = u.searchParams.has('loggedin');
  if (loggedIn) {
    u.searchParams.delete('loggedin');
    history.replaceState(null, '', u.pathname + u.search + u.hash);
    if ('caches' in window) await caches.delete('hl-data').catch(() => {});
  }
  // The log, stats and entry pages all need the entries; /map needs waypoints and
  // map features. Start those downloads now, alongside the account check, instead
  // of waiting until after the page's code loads.
  if (/^\/($|stats$|h\/)/.test(location.pathname)) store.loadHunts().catch(() => {});
  if (/^\/maps?$/.test(location.pathname)) {
    store.loadWaypoints().catch(() => {});
    store.loadMapFeatures().catch(() => {});
  }
  try {
    await app.refreshMe();
  } catch (err) {
    main.innerHTML = html`<div class="empty"><h1>Can't reach the Hunt Log</h1><p>${err.message}</p><p>Entries saved on this phone are safe and upload when there's signal.</p><p><button class="btn" type="button" id="retry">Try again</button></p></div>`.s;
    $('#retry').onclick = () => location.reload();
    startOutbox(); // saved entries still go up when signal returns
    window.addEventListener('online', () => setTimeout(() => location.reload(), 1500), { once: true });
    return;
  }
  await render();
  setupInstall();
  startOutbox();
  app.warmCache();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('service worker', e));
    // The service worker shows the phone's copy first and refreshes it in the
    // background; when the fresh copy differs, redraw (but never under a form).
    // Never while someone is typing (a search box, a filter): wait until they leave the field.
    let pending = null, meChanged = false;
    const typing = () => document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    const redraw = async (updatedPath) => {
      if (typing()) { document.activeElement.addEventListener('blur', () => setTimeout(() => redraw(updatedPath), 0), { once: true }); return; }
      if (meChanged) { meChanged = false; await app.refreshMe().catch(() => {}); }
      store.invalidate();
      if (/^\/(new|login)$|\/edit$/.test(location.pathname)) return;
      // Never tear down the live interactive map (active GPS, pan/zoom, open
      // sheets) on background refreshes; notify it to hydrate in place instead.
      if (/^\/maps?$/.test(location.pathname)) {
        window.dispatchEvent(new CustomEvent('hl-data-updated', { detail: { path: updatedPath } }));
        return;
      }
      const y = window.scrollY;
      await render();
      window.scrollTo(0, y);
    };
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (!e.data || e.data.type !== 'data-updated') return;
      meChanged = meChanged || e.data.path === '/api/me';
      clearTimeout(pending);
      pending = setTimeout(() => redraw(e.data.path), 300);
    });
  }
  if (loggedIn) toast('Logged in.');
}

window.addEventListener('beforeunload', (e) => {
  if (isDirty && isDirty()) { e.preventDefault(); e.returnValue = ''; }
});

boot();
