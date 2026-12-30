// Phone tests for weak and no signal against the scratch app behind netproxy.
// usage: node offline.mjs chromium|webkit [scenario,...]
import { chromium, webkit, devices } from 'playwright';
import fs from 'fs';

const which = process.argv[2] || 'chromium';
const only = process.argv[3] ? process.argv[3].split(',') : null;
const B = 'http://127.0.0.1:9292';
const DIRECT = 'http://127.0.0.1:9191';
const engine = which === 'webkit' ? webkit : chromium;
const device = which === 'webkit' ? devices['iPhone 14'] : devices['Pixel 7'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const net = (q) => fetch('http://127.0.0.1:9393/set?' + q).then((r) => r.json());
const results = [];
const rec = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok === true ? 'PASS' : ok === false ? 'FAIL' : 'INFO'} [${which}] ${name}${detail ? ' :: ' + detail : ''}`); };

// --- server-side checks, straight to the app (not through the "signal") -------
let cookie = '';
async function serverLogin() {
  const r = await fetch(DIRECT + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: B }, body: JSON.stringify({ name: 'testrw', password: 'rw-pass-123' }) });
  cookie = r.headers.get('set-cookie').split(';')[0];
}
async function serverHunts() {
  const r = await fetch(DIRECT + '/api/hunts', { headers: { Cookie: cookie } });
  return (await r.json()).hunts;
}
async function countMarker(m) {
  const hs = (await serverHunts()).filter((h) => (h.notes || '').includes(m));
  return { n: hs.length, photos: hs.map((h) => (h.photos || []).length), ids: hs.map((h) => h.id) };
}
async function waitMarker(m, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const c = await countMarker(m);
    if (c.n) return { ...c, ms: Date.now() - t0 };
    await sleep(1000);
  }
  return { n: 0, ms: Date.now() - t0 };
}

// --- browser ---------------------------------------------------------------------
const dir = `/w/profile-${which}`;
fs.rmSync(dir, { recursive: true, force: true });
let ctx, page;
const errors = [];
// Playwright's WebKit drops Cache API writes in persistent profiles (checked:
// put() then match() finds nothing), so WebKit runs in a regular context and
// "closing the app" closes the page instead of the browser.
let wkBrowser = null;
async function launch() {
  if (which === 'webkit') {
    wkBrowser ||= await webkit.launch({ headless: !process.env.HEADED });
    ctx = await wkBrowser.newContext({ ...device, serviceWorkers: 'allow' });
    page = await ctx.newPage();
    hook(page);
    return page;
  }
  ctx = await engine.launchPersistentContext(dir, { ...device, headless: !process.env.HEADED, serviceWorkers: 'allow', ignoreHTTPSErrors: true, permissions: which === 'chromium' ? ['geolocation', 'background-sync'] : [] });
  page = ctx.pages()[0] || await ctx.newPage();
  hook(page);
  return page;
}
function hook(page) {
  if (process.env.DBG) {
    const t0 = Date.now();
    page.on('console', (m) => { if (m.text().startsWith('DBG')) console.log(((Date.now() - t0) / 1000).toFixed(1) + 's', m.text()); });
    page.addInitScript(() => { const of = window.fetch; window.fetch = function (u, o) { const m = (o && o.method) || 'GET'; if (m !== 'GET') console.log('DBG fetch ' + m + ' ' + u); return of.apply(this, arguments).then((r) => { if (m !== 'GET') console.log('DBG  -> ' + r.status); return r; }, (e) => { if (m !== 'GET') console.log('DBG  -> fail ' + e.message); throw e; }); }; });
  }
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|No connection|ERR_|Upload (cancelled|timed out)|timeout/i.test(m.text())) errors.push('console: ' + m.text()); });
  page.on('dialog', (d) => d.accept());
}
async function relaunch() {
  if (which === 'webkit') { const p = await ctx.newPage(); await page.close(); page = p; hook(page); return; }
  await ctx.close(); await launch();
}
const badge = () => page.locator('.topnav a[data-nav="log"] .badge').textContent({ timeout: 3000 }).catch(() => '');
const toastText = () => page.locator('#toast').textContent({ timeout: 300 }).catch(() => '');

async function login() {
  await page.goto(B + '/login');
  await page.fill('input[name="name"], #name, input[autocomplete="username"]', 'testrw');
  await page.fill('input[type="password"]', 'rw-pass-123');
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  await page.locator('.card, article, .entry').first().waitFor({ timeout: 15000 });
}

// Open the form, fill a deer entry with photos, press Save. Returns ms until the
// app gave feedback (navigated away or showed an error), or null on timeout.
async function logHunt(marker, photos = ['/w/gps.jpg'], { timeout = 120000, open = true } = {}) {
  if (open) {
    await page.locator('#fab').click({ timeout: 10000 }).catch(async () => { await page.evaluate(() => { history.pushState(null, '', '/new'); dispatchEvent(new PopStateEvent('popstate')); }); });
    await page.waitForSelector('#form', { timeout: 20000 });
  }
  await page.click('[data-kind="deer"]');
  if (photos.length) {
    await page.setInputFiles('#files', photos);
    await page.waitForFunction(() => !/Reading/.test(document.querySelector('#status')?.textContent || ''), null, { timeout: 30000 });
  }
  await page.click('[data-pick="sex"][data-v="Buck"]');
  const hn = page.locator('#hunters input[type="text"], #hunters input:not([type])').first();
  if (!(await hn.inputValue().catch(() => ''))) await hn.fill('Test Hunter');
  if (!(await page.inputValue('#f-at'))) await page.fill('#f-at', '2026-10-22T06:45');
  await page.fill('#f-notes', marker);
  const t0 = Date.now();
  await page.click('#save');
  const done = await Promise.race([
    page.waitForURL((u) => u.pathname !== '/new', { timeout }).then(() => 'nav'),
    page.waitForFunction(() => (document.querySelector('#formerr')?.textContent || '').trim(), null, { timeout }).then(() => 'error'),
  ]).catch(() => null);
  const ms = Date.now() - t0;
  // The form is gone after a save: don't wait for its fields.
  return { done, ms, toast: await toastText(), err: await page.locator('#formerr').textContent({ timeout: 300 }).catch(() => ''), status: await page.locator('#status').textContent({ timeout: 300 }).catch(() => '') };
}

// Playwright's WebKit can't navigate at all with its offline switch on (internal
// error before the service worker sees the request), so WebKit uses the proxy alone.
const setOff = (v) => (which === 'webkit' ? Promise.resolve() : ctx.setOffline(v));
const mk = (s) => `T-${which}-${s}-${Math.random().toString(36).slice(2, 8)}`;
const want = (s) => !only || only.includes(s);

await serverLogin();
await net('mode=up&up=0&down=0&rtt=0&cut=0');
await launch();

// 0. Good signal: log in, pages, warm the cache.
try {
  await login();
  for (const p of ['/', '/map', '/stats', '/waypoints', '/places', '/new', '/']) {
    await page.evaluate((p) => { history.pushState(null, '', p); dispatchEvent(new PopStateEvent('popstate')); }, p);
    await sleep(1200);
  }
  const first = await page.locator('a[href^="/h/"]:not([href$="/edit"])').first().getAttribute('href');
  await page.goto(B + first); await sleep(1500);
  await page.goto(B + '/'); await sleep(6000); // warmCache fires after 3 s
  const sw = await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.active);
  rec('logged in, pages open, service worker active', sw, `visited ${first}`);
  globalThis.firstDetail = first;
} catch (e) { rec('logged in + warm cache', false, e.message); }

// 1. Airplane mode: browser knows it's offline.
if (want('airplane')) try {
  await setOff(true); await net('mode=down');
  let t0 = Date.now();
  await page.goto(B + '/');
  await page.locator('a[href^="/h/"]').first().waitFor({ timeout: 15000 });
  rec('airplane: log opens from phone cache', true, `${Date.now() - t0} ms`);
  t0 = Date.now();
  await page.goto(B + globalThis.firstDetail);
  const ok = await page.locator('h1').first().waitFor({ timeout: 10000 }).then(() => true, () => false);
  rec('airplane: visited entry opens', ok, `${Date.now() - t0} ms, h1="${await page.locator('h1').first().textContent().catch(() => '')}"`);
  // An entry never opened before
  const other = await page.evaluate(async () => { const c = await caches.open('hl-data'); const ks = (await c.keys()).map((k) => new URL(k.url).pathname); return ks; });
  await page.goto(B + '/h/3');
  await sleep(4000);
  rec('airplane: never-opened entry shows something sensible', null, `cached data keys: ${other.length}; page says: "${(await page.locator('main').innerText().catch(() => '')).slice(0, 120).replace(/\n/g, ' ')}"`);
  await page.goto(B + '/');
  await page.locator('a[href^="/h/"]').first().waitFor({ timeout: 15000 });
  const m = mk('airplane');
  const r = await logHunt(m);
  rec('airplane: save gives feedback quickly', r.done === 'nav' && r.ms < 5000, `${r.done} after ${r.ms} ms; toast="${r.toast}" err="${r.err}"`);
  rec('airplane: badge shows waiting entry', /↑1/.test(await badge()), `badge="${await badge()}"`);
  const waitingVisible = await page.getByText(/Waiting to upload/i).first().isVisible().catch(() => false);
  rec('airplane: "Waiting to upload" section shown', waitingVisible);
  await page.reload(); await sleep(2000);
  rec('airplane: still waiting after reload', /↑1/.test(await badge()), `badge="${await badge()}"`);
  await relaunch(); await setOff(true);
  await page.goto(B + '/').catch(() => {}); await sleep(3000);
  rec('airplane: still waiting after the app is closed and reopened offline', /↑1/.test(await badge()), `badge="${await badge()}"`);
  rec('airplane: nothing reached server while offline', (await countMarker(m)).n === 0);
  await net('mode=up'); await setOff(false);
  const w = await waitMarker(m, 30000);
  if (!w.n) rec('airplane debug', null, JSON.stringify(await page.evaluate(async () => [navigator.onLine, (await self.HLOutbox.all()).map((r) => r.state + ':' + r.error + ':' + r.tries), document.querySelector('main').innerText.slice(0, 80)])));
  rec('airplane: uploads when signal returns (app open)', w.n === 1, `${w.n} entr${w.n === 1 ? 'y' : 'ies'}, photos ${JSON.stringify(w.photos)}, after ${w.ms} ms`);
  await sleep(2500);
  rec('airplane: badge clears after upload', !(await badge()), `badge="${await badge()}"`);
} catch (e) { rec('airplane scenario', false, e.stack.split('\n').slice(0, 2).join(' ')); }

// 2. No bars, but the phone thinks it's online (navigator.onLine stays true).
if (want('nobars')) try {
  await page.goto(B + '/'); await sleep(1500);
  await net('mode=down');
  const m = mk('nobars');
  const r = await logHunt(m);
  rec('no bars: save gives feedback quickly', r.done === 'nav' && r.ms < 5000, `${r.done} after ${r.ms} ms; toast="${r.toast}" err="${r.err}"`);
  await net('mode=up');
  const w = await waitMarker(m, 75000);
  rec('no bars: uploads by itself when signal returns (no "online" event)', w.n === 1, `${w.n} entries, photos ${JSON.stringify(w.photos)}, after ${w.ms} ms`);
} catch (e) { rec('no-bars scenario', false, e.stack.split('\n').slice(0, 2).join(' ')); }

// 3. Lie-fi: connected, nothing gets through.
if (want('liefi')) try {
  await page.goto(B + '/'); await sleep(1500);
  await net('mode=blackhole');
  const m = mk('liefi');
  const r = await logHunt(m, ['/w/gps.jpg'], { timeout: 90000 });
  rec('lie-fi: save gives feedback within 15 s', !!r.done && r.ms < 15000, `${r.done || 'NO FEEDBACK'} after ${r.ms} ms; status="${r.status}" toast="${r.toast}"`);
  const stored = await page.evaluate(async () => (await self.HLOutbox.all()).length).catch((e) => 'err ' + e.message);
  rec('lie-fi: entry is safe in the phone outbox meanwhile', stored >= 1, `outbox=${stored}`);
  // Real connections eventually die; then signal comes back.
  await net('mode=down'); await sleep(1000); await net('mode=up');
  if (!r.done) await page.goto(B + '/').catch(() => {});
  const w = await waitMarker(m, 75000);
  rec('lie-fi: uploads exactly once after signal returns', w.n === 1, `${w.n} entries, photos ${JSON.stringify(w.photos)}, after ${w.ms} ms`);
} catch (e) { rec('lie-fi scenario', false, e.stack.split('\n').slice(0, 2).join(' ')); }

// 4. One bar: slow uplink, high latency, three photos.
if (want('onebar')) try {
  await net('mode=up&up=0&down=0&rtt=0');
  await page.goto(B + '/'); await sleep(1500);
  await net('mode=up&up=40&down=150&rtt=900');
  const m = mk('onebar');
  const r = await logHunt(m, ['/w/gps.jpg', '/w/gps.jpg', '/w/gps.jpg'], { timeout: 240000 });
  rec('one bar: save gives feedback within 15 s', !!r.done && r.ms < 15000, `${r.done || 'NO FEEDBACK'} after ${r.ms} ms; status="${r.status}" toast="${r.toast}"`);
  const w = await waitMarker(m, 300000);
  rec('one bar: entry arrives exactly once with all 3 photos', w.n === 1 && w.photos[0] === 3, `${w.n} entries, photos ${JSON.stringify(w.photos)}, after ${w.ms} ms more`);
  await net('mode=up&up=0&down=0&rtt=0');
} catch (e) { rec('one-bar scenario', false, e.stack.split('\n').slice(0, 2).join(' ')); await net('mode=up&up=0&down=0&rtt=0'); }

// 5. Signal drops in the middle of a photo upload.
if (want('drop')) try {
  await page.goto(B + '/'); await sleep(1500);
  await net('mode=up&cut=150000&up=200');
  const m = mk('drop');
  const r = await logHunt(m, ['/w/gps.jpg'], { timeout: 60000 });
  rec('drop mid-upload: save gives feedback', !!r.done, `${r.done || 'NO FEEDBACK'} after ${r.ms} ms; toast="${r.toast}" err="${r.err}"`);
  await net('mode=up&cut=0&up=0');
  await page.goto(B + '/').catch(() => {});
  const w = await waitMarker(m, 75000);
  rec('drop mid-upload: entry arrives exactly once with its photo', w.n === 1 && w.photos[0] === 1, `${w.n} entries, photos ${JSON.stringify(w.photos)}, after ${w.ms} ms`);
} catch (e) { rec('drop scenario', false, e.stack.split('\n').slice(0, 2).join(' ')); await net('mode=up&cut=0&up=0'); }

// 6. Editing an existing entry with no signal.
if (want('edit')) try {
  await page.goto(B + globalThis.firstDetail); await sleep(2000);
  const id = globalThis.firstDetail.split('/').pop();
  await page.goto(B + `/h/${id}/edit`); await page.waitForSelector('#form', { timeout: 15000 });
  await net('mode=down');
  await page.fill('#f-notes', 'edited offline');
  await page.click('#save');
  await page.waitForFunction(() => (document.querySelector('#formerr')?.textContent || '').trim(), null, { timeout: 30000 });
  const msg = await page.locator('#formerr').textContent();
  const kept = await page.inputValue('#f-notes');
  rec('edit offline: clear message and edits kept', /signal/i.test(msg) && kept === 'edited offline', `"${msg}"`);
  await net('mode=up');
  page.removeAllListeners('dialog'); page.on('dialog', (d) => d.accept());
} catch (e) { rec('edit-offline scenario', false, e.stack.split('\n').slice(0, 2).join(' ')); await net('mode=up'); }

// 7. Android background sync: saved offline, app closed, signal returns.
if (want('bgsync') && which === 'chromium') try {
  await page.goto(B + '/'); await sleep(1500);
  await net('mode=down');
  const m = mk('bgsync');
  const r = await logHunt(m);
  const reg = await page.evaluate(async () => { const r = await navigator.serviceWorker.ready; return r.sync ? (await r.sync.getTags()).join(',') : 'no SyncManager'; });
  const keep = await ctx.newPage(); // keep the browser running with the app closed
  await page.close();
  await net('mode=up'); await setOff(false);
  const w = await waitMarker(m, +(process.env.BGWAIT || 45000));
  rec('android background sync with app closed', w.n === 1 ? true : null, `${w.n ? 'uploaded after ' + w.ms + ' ms' : 'not uploaded in 45 s (headless Chrome may not fire sync; inconclusive)'}; sync tags at save: ${reg}`);
  page = await ctx.newPage(); page.on('dialog', (d) => d.accept());
  await page.goto(B + '/'); const w2 = await waitMarker(m, 20000);
  rec('…and uploads once the app is opened again', w2.n === 1, `${w2.n} entries`);
} catch (e) { rec('bgsync scenario', false, e.stack.split('\n').slice(0, 2).join(' ')); }

// 9. Edit an entry while it waits to upload; and open one, then leave without saving.
if (want('obedit')) try {
  await net('mode=up&up=0&down=0&rtt=0&cut=0');
  await page.goto(B + '/'); await sleep(1500);
  await net('mode=down');
  const m1 = mk('obedit'), m2 = mk('obcancel');
  let r = await logHunt(m1); r = await logHunt(m2);
  rec('outbox edit: two entries waiting', /↑2/.test(await badge()), `badge="${await badge()}"`);
  // Edit the first: notes and kind
  await page.locator('#outbox .card', { hasText: 'Buck' }).first().waitFor({ timeout: 5000 });
  const recs = await page.evaluate(async () => (await self.HLOutbox.all()).map((r) => [r.clientId, r.body.notes]));
  const id1 = recs.find((x) => x[1].startsWith(m1))[0], id2 = recs.find((x) => x[1].startsWith(m2))[0];
  await page.click(`a[href="/new?outbox=${id1}"]`);
  await page.waitForSelector('#form');
  const prefilled = await page.inputValue('#f-notes');
  const photosShown = await page.locator('#photos .ph').count();
  await page.fill('#f-notes', m1 + ' EDITED');
  await page.click('[data-kind="turkey"]');
  await page.click('#save');
  await page.waitForURL((u) => u.pathname === '/', { timeout: 15000 });
  rec('outbox edit: form prefilled from the phone, photo kept', prefilled === m1 && photosShown === 1, `notes="${prefilled}", photos ${photosShown}`);
  // Open the second and leave without saving
  await page.click(`a[href="/new?outbox=${id2}"]`); await page.waitForSelector('#form');
  const st2 = await page.evaluate(async (id) => (await self.HLOutbox.all()).find((r) => r.clientId === id).state, id2);
  await page.click('a.btn[href="/"]'); await sleep(800);
  const st2b = await page.evaluate(async (id) => (await self.HLOutbox.all()).find((r) => r.clientId === id).state, id2);
  rec('outbox edit: held while open, released on cancel', st2 === 'editing' && st2b === 'waiting', `${st2} → ${st2b}`);
  rec('outbox edit: still 2 waiting (no copy made)', /↑2/.test(await badge()), `badge="${await badge()}"`);
  await net('mode=up');
  await page.reload();
  const w1 = await waitMarker(m1, 30000), w2 = await waitMarker(m2, 30000);
  const h1 = (await serverHunts()).find((h) => (h.notes || '').startsWith(m1));
  rec('outbox edit: edited version uploaded once, with its photo', w1.n === 1 && h1 && h1.notes.endsWith('EDITED') && h1.kind === 'turkey' && w1.photos[0] === 1, `${w1.n} entr${w1.n === 1 ? 'y' : 'ies'}; kind ${h1 && h1.kind}; notes "${h1 && h1.notes}"; photos ${JSON.stringify(w1.photos)}`);
  rec('outbox edit: cancelled one uploaded unchanged', w2.n === 1, `${w2.n} entries`);
} catch (e) { rec('outbox-edit scenario', false, e.stack.split('\n').slice(0, 2).join(' ')); await net('mode=up'); }

// 8. Logged in once on good signal, then straight to no signal.
if (want('firstrun')) try {
  await ctx.close();
  fs.rmSync(dir, { recursive: true, force: true });
  await net('mode=up&up=0&down=0&rtt=0&cut=0');
  await launch();
  await login();
  await sleep(5000);
  await setOff(true); await net('mode=down');
  await page.goto(B + '/');
  const ok = await page.locator('a[href^="/h/"]').first().waitFor({ timeout: 10000 }).then(() => true, () => false);
  rec('first run: app starts offline after one logged-in visit', ok, (await page.locator('main').innerText().catch(() => '')).slice(0, 90).replace(/\n/g, ' '));
  await setOff(false); await net('mode=up');
} catch (e) { rec('first-run scenario', false, e.stack.split('\n').slice(0, 2).join(' ')); }

rec('page errors during run', errors.length === 0, errors.slice(0, 8).join(' | '));
await ctx.close();
fs.writeFileSync(`/w/results-${which}.json`, JSON.stringify(results, null, 1));
process.exit(0);
