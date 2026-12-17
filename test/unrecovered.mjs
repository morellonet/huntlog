// Unrecovered entries, optional last-blood tracking pin, and cohesive SVG map
// iconography (weapon-matched shot markers, hit crosshair, blood drop, and
// species-matched dead-on-back recovery outlines).
// Usage: node unrecovered.mjs <base> <rw user:pass>   (scratch app only)
import { chromium, devices } from 'playwright';
import fs from 'fs';

const base = process.argv[2], [user, pass] = process.argv[3].split(':');
const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices['Pixel 7'] });
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(`${page.url()}: ${e.message}`));
page.on('console', (m) => m.type() === 'error' && !/401|Failed to load resource|tile|arcgisonline|opentopomap/i.test(m.text()) && errs.push(m.text()));
fs.mkdirSync('/w/shots', { recursive: true });
let failed = 0;
const rec = (name, ok, info = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`); };

await page.goto(base + '/login');
await page.fill('#l-name', user); await page.fill('#l-pw', pass);
await page.click('button[type=submit]');
await page.waitForURL((u) => !u.pathname.startsWith('/login'));

const ensureShotOpen = async () => {
  const open = await page.locator('details.shotrec').evaluate((el) => el.open);
  if (!open) await page.click('details.shotrec summary');
};

const pickMapPoint = async (role, dx, dy) => {
  await page.click(`[data-pickpt="${role}"]`);
  await page.waitForSelector('.mapmodal #mpick.leaflet-container', { timeout: 15000 });
  const box = await page.locator('#mpick').boundingBox();
  await page.mouse.click(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy);
  await page.waitForFunction(() => !document.querySelector('#mok')?.disabled);
  await page.click('#mok');
  await page.waitForSelector('.mapmodal', { state: 'detached' });
};

const pickWeapon = async (wt) => {
  const btn = page.locator(`[data-wt="${wt}"]`);
  if ((await btn.getAttribute('aria-pressed')) !== 'true') await btn.click();
};

const saveAndGetId = async () => {
  await page.click('#save');
  await page.waitForURL((u) => /^\/h\/\d+$/.test(u.pathname), { timeout: 20000 });
  await page.waitForSelector('h1', { timeout: 15000 });
  return +/\/h\/(\d+)$/.exec(new URL(page.url()).pathname)[1];
};

const inspectMap = async (id) => {
  await page.goto(base + `/h/${id}`);
  await page.waitForSelector('article.detail', { timeout: 15000 });
  const dmap = page.locator('#dmap');
  if (!(await dmap.count())) return { hasMap: false, markers: {}, legend: [] };
  await dmap.scrollIntoViewIfNeeded();
  await page.waitForSelector('#dmap.leaflet-container', { timeout: 15000 });
  await page.waitForTimeout(300);
  const markers = {};
  for (const role of ['shot', 'hit', 'lastBlood', 'recovered']) {
    const loc = page.locator(`#dmap .mk.${role}`);
    markers[role] = { count: await loc.count(), svg: (await loc.count()) ? await loc.first().innerHTML() : '' };
  }
  const legend = await page.locator('.maplegend .mleg-item').allInnerTexts();
  return { hasMap: true, markers, legend: legend.map((s) => s.replace(/\s+/g, ' ').trim()) };
};

// 1. Recovered deer with Bow + shot, hit, lastBlood, recovered pins.
await page.goto(base + '/new'); await page.waitForSelector('#form');
await page.click('[data-kind="deer"]');
const hn1 = page.locator('#hunters input').first();
if (!(await hn1.inputValue())) await hn1.fill('Test Hunter');
await page.click('[data-pick="sex"][data-v="Buck"]');
await pickWeapon('Bow');
await ensureShotOpen();
await pickMapPoint('shot', -70, 0);
await pickMapPoint('hit', -20, -25);
await pickMapPoint('lastBlood', 25, 15);
await pickMapPoint('recovered', 65, 45);
const recDist = await page.textContent('.srdist');
rec('form: distance summary includes shot, last blood, tracked', /Shot \d+ yd · last blood \d+ yd · tracked \d+ yd/.test(recDist), recDist);
const recDeerId = await saveAndGetId();
const recDeer = await page.evaluate(async (id) => (await fetch(`/api/hunts/${id}`)).json(), recDeerId);
rec('recovered deer: API fields saved', !recDeer.notRecovered && !!recDeer.shot && !!recDeer.hit && !!recDeer.lastBlood && !!recDeer.recovered);

const recMap = await inspectMap(recDeerId);
rec('recovered deer: all 4 custom SVG map markers rendered',
  recMap.markers.shot.count === 1 && recMap.markers.hit.count === 1 && recMap.markers.lastBlood.count === 1 && recMap.markers.recovered.count === 1,
  JSON.stringify(Object.fromEntries(Object.entries(recMap.markers).map(([k, v]) => [k, v.count]))));
rec('recovered deer: 4-item dynamic legend',
  recMap.legend.join(' | ') === 'Shot from (Bow) | Animal when hit | Last blood | Recovered',
  recMap.legend.join(' | '));
const detailText = await page.textContent('main');
rec('recovered deer: tracked distances shown', /Tracked to last blood\s*\d+ yd/.test(detailText) && /Tracked\s*\d+ yd/.test(detailText));
await page.screenshot({ path: '/w/shots/detail-recovered-deer.png', fullPage: true });

// 2. Unrecovered deer with Rifle, last blood pin, and no top-level lat/lon.
await page.goto(base + '/new'); await page.waitForSelector('#form');
await page.click('[data-kind="deer"]');
const hn2 = page.locator('#hunters input').first();
if (!(await hn2.inputValue())) await hn2.fill('Test Hunter');
await page.click('[data-pick="sex"][data-v="Buck"]');
await pickWeapon('Rifle');
const valBefore = await page.locator('#f-val').count();
await ensureShotOpen();
await page.click('[data-outcome="unrecovered"]');
const valAfter = await page.locator('#f-val').count();
const recBtnAfter = await page.locator('[data-pickpt="recovered"]').count();
rec('unrecovered toggle: hides harvest validation and recovered pin row', valBefore === 1 && valAfter === 0 && recBtnAfter === 0);
await pickMapPoint('shot', -60, 10);
await pickMapPoint('hit', 0, -20);
await pickMapPoint('lastBlood', 60, 30);
await page.fill('#f-notes', 'T-unrecovered-deer');
const unrecId = await saveAndGetId();
const unrecDeer = await page.evaluate(async (id) => (await fetch(`/api/hunts/${id}`)).json(), unrecId);
rec('unrecovered deer: API stores notRecovered and lastBlood without recovered or lat',
  unrecDeer.notRecovered === true && !unrecDeer.recovered && !unrecDeer.validation && unrecDeer.lat == null && !!unrecDeer.shot && !!unrecDeer.hit && !!unrecDeer.lastBlood);

const unrecMap = await inspectMap(unrecId);
const unrecText = await page.textContent('main');
rec('unrecovered deer: detail shows badge, Shot by, and Recovery fact',
  (await page.locator('.unrec').count()) === 1 && /Shot by/.test(unrecText) && /Recovery\s*Not recovered/.test(unrecText));
rec('unrecovered deer: map rendered without top-level lat/lon, 3 markers and no recovered marker',
  unrecMap.hasMap && unrecMap.markers.shot.count === 1 && unrecMap.markers.hit.count === 1 && unrecMap.markers.lastBlood.count === 1 && unrecMap.markers.recovered.count === 0);
rec('unrecovered deer: 3-item dynamic legend',
  unrecMap.legend.join(' | ') === 'Shot from (Rifle) | Animal when hit | Last blood',
  unrecMap.legend.join(' | '));
await page.screenshot({ path: '/w/shots/detail-unrecovered-deer.png', fullPage: true });

// 3. Turkey (Shotgun), Hog (Crossbow), and Varmint/Coyote (Handgun) distinct icons.
const others = [];
for (const cfg of [
  { kind: 'turkey', wt: 'Shotgun', prep: async () => { await page.click('[data-pick="sex"][data-v="Adult gobbler"]'); } },
  { kind: 'hog', wt: 'Crossbow', prep: async () => { await page.click('[data-cstep="adult|boar"][data-d="1"]'); } },
  { kind: 'varmint', wt: 'Handgun', prep: async () => { await page.click('[data-vstep="Coyote"][data-d="1"]'); } },
]) {
  await page.goto(base + '/new'); await page.waitForSelector('#form');
  await page.click(`[data-kind="${cfg.kind}"]`);
  const hn = page.locator('#hunters input').first();
  if (!(await hn.inputValue())) await hn.fill('Test Hunter');
  await cfg.prep();
  await pickWeapon(cfg.wt);
  await ensureShotOpen();
  await pickMapPoint('shot', -40, 0);
  await pickMapPoint('recovered', 40, 20);
  const id = await saveAndGetId();
  others.push({ ...cfg, map: await inspectMap(id) });
}
const shotSvgs = new Set([recMap.markers.shot.svg, unrecMap.markers.shot.svg, ...others.map((o) => o.map.markers.shot.svg)]);
const recSvgs = new Set([recMap.markers.recovered.svg, ...others.map((o) => o.map.markers.recovered.svg)]);
rec('weapon icons distinct across Bow, Rifle, Shotgun, Crossbow, Handgun', shotSvgs.size === 5, `unique=${shotSvgs.size}`);
rec('recovery outlines distinct across deer, turkey, hog, coyote', recSvgs.size === 4, `unique=${recSvgs.size}`);

// 4. Log tally & Recovery filter.
const allNow = await page.evaluate(async () => (await fetch('/api/hunts')).json());
const wantDeer = allNow.hunts.filter((h) => h.kind === 'deer' && !h.notRecovered && !h.noHarvest).length;
const wantUnrec = allNow.hunts.filter((h) => h.notRecovered).length;
await page.goto(base + '/'); await page.waitForSelector('#count');
const countLine = await page.textContent('#count');
rec('log tally excludes unrecovered from deer and lists not recovered separately',
  new RegExp(`\\b${wantDeer} deer\\b`).test(countLine) && new RegExp(`\\b${wantUnrec} not recovered\\b`).test(countLine), countLine);
await page.click('#openfilters');
await page.waitForSelector('[data-rec="unrecovered"]');
await page.click('[data-rec="unrecovered"]');
await page.click('#sapply');
await page.waitForSelector('#cards .card');
const filteredCards = await page.locator('#cards .card').count();
const filteredBadge = await page.locator('#cards .card .unrec').count();
rec('filter sheet: Not recovered shows only unrecovered entries', filteredCards === wantUnrec && filteredBadge === wantUnrec, `cards=${filteredCards}`);

// 5. Stats page: deer KPI excludes unrecovered, separate not recovered KPI links to filter.
await page.goto(base + '/stats'); await page.waitForSelector('.kpis');
const kpis = await page.textContent('.kpis');
const unrecLink = await page.locator('.kpis a[href*="rec=unrecovered"]').count();
rec('stats: deer KPI excludes unrecovered and separate not recovered KPI links to log filter',
  new RegExp(`\\b${wantDeer}\\s*deer\\b`).test(kpis) && new RegExp(`\\b${wantUnrec}\\s*not recovered`).test(kpis) && unrecLink === 1, kpis.replace(/\s+/g, ' '));

// 6. Anonymous view: keeps notRecovered status, hides coordinates & map.
const anon = await browser.newContext({ ...devices['Pixel 7'] });
const ap = await anon.newPage();
const listJson = await (await ap.request.get(base + '/api/hunts')).json();
const anonEntry = listJson.hunts.find((h) => h.id === unrecId);
rec('anonymous API: preserves notRecovered, strips lastBlood/shot/hit',
  anonEntry && anonEntry.notRecovered === true && !anonEntry.lastBlood && !anonEntry.shot && !anonEntry.hit);
await ap.goto(base + `/h/${unrecId}`); await ap.waitForSelector('h1');
rec('anonymous detail: shows not recovered badge and no map',
  (await ap.locator('.unrec').count()) === 1 && (await ap.locator('#dmap').count()) === 0);
await anon.close();

// 7. Edit unrecovered back to recovered.
await page.goto(base + `/h/${unrecId}/edit`); await page.waitForSelector('#form');
await page.click('[data-outcome="recovered"]');
rec('edit: toggling back to recovered restores harvest validation field', (await page.locator('#f-val').count()) === 1);
await page.click('#save');
await page.waitForURL(new RegExp(`/h/${unrecId}$`), { timeout: 20000 });
const edited = await page.evaluate(async (id) => (await fetch(`/api/hunts/${id}`)).json(), unrecId);
rec('edit: notRecovered cleared after saving as recovered', !edited.notRecovered);

rec('no page errors', !errs.length, errs.slice(0, 5).join(' | '));
await browser.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
