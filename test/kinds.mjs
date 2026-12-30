// One entry of each kind (all seven) through the form (phone size), checked against what
// the server stored, then the same entries as an anonymous visitor sees them.
// Usage: node kinds.mjs <base> <rw user:pass>   (scratch app only)
import { chromium, devices } from 'playwright';
import fs from 'fs';

const base = process.argv[2], [user, pass] = process.argv[3].split(':');
const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices['Pixel 7'] });
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => m.type() === 'error' && !/401|Failed to load resource/.test(m.text()) && errs.push(m.text()));
fs.mkdirSync('/w/shots', { recursive: true });
let failed = 0;
const rec = (name, ok, info = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`); };

await page.goto(base + '/login');
await page.fill('#l-name', user); await page.fill('#l-pw', pass);
await page.click('button[type=submit]');
await page.waitForURL((u) => !u.pathname.startsWith('/login'));

const pick = (f, v) => page.click(`[data-pick="${f}"][data-v="${v}"]`);
const fill = (f, v) => page.fill(`[data-f="${f}"]`, String(v));
const steps = {
  deer: async () => { await pick('sex', 'Buck'); await pick('ageClass', '3½'); await fill('weightLb', 168); await fill('points', 8); await fill('rackIn', 124.5);
    await fill('spreadIn', 16.25); await fill('beamIn', 20.5); await fill('baseIn', 4.25); await fill('shotYd', 85); await pick('shotPlacement', 'Lungs'); await fill('validation', 'LA-777'); },
  waterfowl: async () => { await page.fill('#bs0', 'Mallard'); await page.click('[data-step="0"][data-d="1"]'); await fill('shells', 9); await pick('setup', 'Flooded timber');
    await pick('activity', 'Moderate'); await fill('decoys', '3 dozen mallards'); await fill('calls', 'single reed'); await fill('bands', '1234-56789'); },
  turkey: async () => { await pick('sex', 'Adult gobbler'); await fill('weightLb', 21.5); await fill('beardIn', 10.25); await fill('beards', 1); await fill('spurLIn', 1.125);
    await fill('spurRIn', 1); await pick('activity', 'Heavy'); await pick('setup', 'Strut zone'); await fill('calls', 'box, slate'); await fill('shotYd', 32); },
  dove: async () => { await page.fill('#bs0', 'Mourning dove'); await page.fill('[data-count="0"]', '12'); await fill('shells', 40); await pick('setup', 'Sunflower'); await pick('activity', 'Heavy'); },
  hog: async () => { await page.click('[data-cstep="adult|boar"][data-d="1"]'); await page.click('[data-cstep="yearling|sow"][data-d="1"]'); await page.click('[data-cstep="yearling|sow"][data-d="1"]');
    await fill('weightLb', 210); await fill('tuskIn', 2.5); await pick('setup', 'Night (thermal)'); await fill('shotYd', 120); await pick('shotPlacement', 'Neck'); },
  trap: async () => { await page.click('[data-cstep="piglet|unknown"][data-d="1"]'); await fill('bait', 'soured corn'); await pick('setup', 'Cell gate'); await fill('escaped', 2); },
  varmint: async () => { for (let i = 0; i < 4; i++) await page.click('[data-vstep="Squirrel"][data-d="1"]');
    await page.click('[data-vstep="Coyote"][data-d="1"]'); await page.click('[data-vstep="Coyote"][data-d="-1"]'); // back to zero: dropped on save
    await page.click('[data-vstep="Raccoon"][data-d="1"]'); await page.click('#addother'); await page.fill('#harvest [data-vother]', 'Armadillo');
    await pick('setup', 'Still hunting'); await fill('shotYd', 25); },
};
const want = {
  deer: { kind: 'deer', sex: 'Buck', ageClass: '3½', weightLb: 168, points: 8, rackIn: 124.5, spreadIn: 16.25, beamIn: 20.5, baseIn: 4.25, shotYd: 85, shotPlacement: 'Lungs', validation: 'LA-777' },
  waterfowl: { kind: 'waterfowl', shells: 9, setup: 'Flooded timber', activity: 'Moderate', decoys: '3 dozen mallards', calls: 'single reed', bands: '1234-56789', bag: [{ species: 'Mallard', count: 2 }] },
  turkey: { kind: 'turkey', sex: 'Adult gobbler', weightLb: 21.5, beardIn: 10.25, beards: 1, spurLIn: 1.125, spurRIn: 1, activity: 'Heavy', setup: 'Strut zone', calls: 'box, slate', shotYd: 32 },
  dove: { kind: 'dove', shells: 40, setup: 'Sunflower', activity: 'Heavy', bag: [{ species: 'Mourning dove', count: 12 }] },
  hog: { kind: 'hog', weightLb: 210, tuskIn: 2.5, setup: 'Night (thermal)', shotYd: 120, shotPlacement: 'Neck', catch: [{ size: 'yearling', sex: 'sow', count: 2 }, { size: 'adult', sex: 'boar', count: 1 }] },
  trap: { kind: 'trap', bait: 'soured corn', setup: 'Cell gate', escaped: 2, catch: [{ size: 'piglet', sex: 'unknown', count: 1 }] },
  varmint: { kind: 'varmint', setup: 'Still hunting', shotYd: 25, bag: [{ species: 'Squirrel', count: 4 }, { species: 'Raccoon', count: 1 }, { species: 'Armadillo', count: 1 }] },
};
const ids = {};
for (const kind of Object.keys(steps)) {
  await page.goto(base + '/new'); await page.waitForSelector('#form');
  await page.click(`[data-kind="${kind}"]`);
  const hn = page.locator('#hunters input').first();
  if (!(await hn.inputValue())) await hn.fill('Test Hunter');
  await steps[kind]();
  if (kind === 'turkey') rec('turkey: live NWTF score', /63\.25/.test(await page.textContent('#tscore')), await page.textContent('#tscore'));
  await page.fill('#f-notes', `T-kinds-${kind}`);
  await page.screenshot({ path: `/w/shots/form-${kind}.png`, fullPage: true });
  await page.click('#save');
  await page.waitForURL((u) => /^\/h\/\d+$/.test(u.pathname), { timeout: 20000 }).catch(() => {});
  const m = /\/h\/(\d+)$/.exec(new URL(page.url()).pathname);
  if (!m) { rec(`${kind}: saved`, false, await page.textContent('#formerr').catch(() => '?')); continue; }
  ids[kind] = +m[1];
  const h = await page.evaluate(async (id) => (await fetch(`/api/hunts/${id}`)).json(), ids[kind]);
  const bad = Object.entries(want[kind]).filter(([k, v]) => JSON.stringify(h[k]) !== JSON.stringify(v)).map(([k, v]) => `${k}: ${JSON.stringify(h[k])} ≠ ${JSON.stringify(v)}`);
  rec(`${kind}: stored as entered`, !bad.length, bad.join('; '));
  // Nothing from another kind slipped in.
  const stray = ['beardIn', 'tuskIn', 'shells', 'bait', 'rackIn', 'lactating'].filter((k) => h[k] != null && !(k in want[kind]));
  rec(`${kind}: no other kind's fields`, !stray.length, stray.join(', '));
  await page.screenshot({ path: `/w/shots/detail-${kind}.png`, fullPage: true });
}
await page.goto(base + `/h/${ids.turkey}`); rec('turkey detail: NWTF score 63.25', /NWTF score\s*63\.25/.test(await page.textContent('main')));
await page.goto(base + `/h/${ids.varmint}`); rec('varmint detail title', /6 varmints · 3 species/.test(await page.textContent('h1')), await page.textContent('h1'));
await page.goto(base + `/h/${ids.dove}`); rec('dove detail: shots per bird', /40 \(3\.3 per bird\)/.test(await page.textContent('main')));
await page.goto(base + '/'); await page.waitForSelector('#count');
rec('log count line', /deer.*waterfowl.*turkey.*doves.*hogs shot.*hogs trapped.*varmints/.test(await page.textContent('#count')), await page.textContent('#count'));
await page.screenshot({ path: '/w/shots/log.png', fullPage: true });
await page.goto(base + '/stats'); await page.waitForSelector('.kpis');
await page.screenshot({ path: '/w/shots/stats.png', fullPage: true });
rec('stats: top turkey score', /63\.3\s*top turkey score/.test(await page.textContent('.kpis')), (await page.textContent('.kpis')).replace(/\s+/g, ' '));

// Switching an entry's kind keeps nothing from the old one.
await page.goto(base + `/h/${ids.turkey}/edit`); await page.waitForSelector('#form');
await page.click('[data-kind="deer"]'); await pick('sex', 'Doe'); await page.click('#save');
await page.waitForURL((u) => /^\/h\/\d+$/.test(u.pathname), { timeout: 20000 });
const sw = await page.evaluate(async (id) => (await fetch(`/api/hunts/${id}`)).json(), ids.turkey);
rec('turkey → deer: turkey fields dropped', sw.kind === 'deer' && sw.beardIn == null && sw.calls == null && sw.setup == null, JSON.stringify({ kind: sw.kind, beard: sw.beardIn, calls: sw.calls, setup: sw.setup }));

// Anonymous: no trophy measurements.
const anon = await browser.newContext({ ...devices['Pixel 7'] });
const ap = await anon.newPage();
const all = await (await ap.request.get(base + '/api/hunts')).json();
const leaks = all.hunts.filter((h) => ['weightLb', 'points', 'rackIn', 'spreadIn', 'beamIn', 'baseIn', 'beardIn', 'beards', 'spurLIn', 'spurRIn', 'tuskIn'].some((k) => k in h) || h.photos.length);
rec('anonymous: no photos or measurements', !leaks.length, leaks.map((h) => h.id).join(','));
await ap.goto(base + `/h/${ids.hog}`);
rec('anonymous: hog detail has no tusk', !/tusk/i.test(await ap.textContent('main')));
const note = ap.locator('#guestnote');
rec('anonymous: login note with a link back here', await note.isVisible() && (await note.locator('a').getAttribute('href')) === `/login?next=${encodeURIComponent(`/h/${ids.hog}`)}`);
rec('anonymous: note text', (await note.innerText()).replace(/\s+/g, ' ').trim() === 'Log in to see photos, measurements, and detailed locations Log in', await note.innerText());
await note.locator('a').click(); await ap.waitForURL((u) => u.pathname === '/login');
rec('anonymous: no note on the login page', !(await note.isVisible()));
// Logging in from the note (no reload) takes the note away; logging out brings it back.
await ap.fill('#l-name', user); await ap.fill('#l-pw', pass); await ap.click('button[type=submit]');
await ap.waitForURL((u) => u.pathname === `/h/${ids.hog}`);
rec('just logged in: back on the entry, no note', !(await note.isVisible()) && !(await ap.locator('#guestnote *').count()));
for (const path of ['/', '/stats', `/h/${ids.hog}`]) {
  await ap.goto(base + path); await ap.waitForTimeout(500);
  if (await note.isVisible()) rec(`logged in: no note on ${path}`, false);
}
ap.once('dialog', (d) => d.accept());
await ap.click('#logout'); await ap.waitForTimeout(1500);
await ap.goto(base + '/'); await ap.waitForTimeout(800);
rec('logged out again: note back', await note.isVisible());
rec('wording: top bar says Log in when logged out', (await ap.textContent('#account')).trim() === 'Log in');
rec('logged in: no note', !(await page.locator('#guestnote').isVisible()));
rec('wording: top bar says Log out when logged in', /^Log out/.test((await page.textContent('#account')).trim()));
await page.goto(base + '/login');
rec('wording: login page', /Logged in as/.test(await page.textContent('main')));
// Nothing anywhere still says "sign in" / "sign out" (text, labels, titles, placeholders).
const signWords = async (p) => p.evaluate(() => {
  const bits = [document.body.innerText, document.title];
  document.querySelectorAll('[aria-label],[title],[placeholder],[alt]').forEach((e) => bits.push(e.getAttribute('aria-label'), e.getAttribute('title'), e.getAttribute('placeholder'), e.getAttribute('alt')));
  return bits.filter(Boolean).join(' | ').match(/sign[ -]?(in|out|ed in|ed out)\b/gi) || [];
});
const sweep = [];
for (const [who, p, paths] of [['logged in', page, ['/', '/map', '/stats', '/new', '/waypoints', '/places', `/h/${ids.hog}`, '/login']], ['anonymous', ap, ['/', '/stats', `/h/${ids.hog}`, '/login']]]) {
  for (const path of paths) {
    await p.goto(base + path); await p.waitForTimeout(600);
    const hits = await signWords(p);
    if (hits.length) sweep.push(`${who} ${path}: ${hits.join(', ')}`);
  }
}
rec('wording: no "sign in/out" on any page', !sweep.length, sweep.join('; '));

// Install: no banner; the hint shows only while the button is hovered or
// keyboard-focused. Headless Chromium reports no hover-capable pointer, so
// the hover rule is checked in the CSS and the focus path is exercised.
const desk = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
await desk.goto(base + '/');
const tip = desk.locator('#installbtn .itip');
const before = await tip.isVisible();
for (let i = 0; i < 12 && !(await desk.evaluate(() => document.activeElement?.id === 'installbtn')); i++) await desk.keyboard.press('Tab');
await desk.waitForTimeout(300);
const during = await tip.isVisible();
await desk.keyboard.press('Tab'); await desk.waitForTimeout(300);
rec('install hint: hidden, shown on focus, hidden after', !before && during && !(await tip.isVisible()), `${before} → ${during} → ${await tip.isVisible()}`);
const css = await (await desk.request.get(await desk.evaluate(() => document.querySelector('link[rel=stylesheet]').href))).text();
rec('install hint: hover rule only where hover exists', /@media \(hover: ?hover\) ?\{ ?\.installbtn:hover \.itip/.test(css));
rec('install: no banner to dismiss', !(await desk.locator('#install, aside.install').count()));

rec('no page errors', !errs.length, errs.slice(0, 5).join(' | '));
await browser.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
