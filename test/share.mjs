// Share Hunt unit, RBAC, mobile/desktop flow, clipboard, and WCAG 2.2 AA tests.
// Usage: node share.mjs <base> <rw user:pass> <ro user:pass>
import { chromium, devices } from 'playwright';
import fs from 'fs';

const base = process.argv[2];
const [rwUser, rwPass] = process.argv[3].split(':');
const [roUser, roPass] = process.argv[4].split(':');
const axe = fs.readFileSync('/w/node_modules/axe-core/axe.min.js', 'utf8');

const browser = await chromium.launch();
const errs = [];
let failed = 0;
const rec = (name, ok, info = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`);
};

const hookErrors = (page) => {
  page.on('pageerror', (e) => errs.push(`${page.url()}: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && !/401|Failed to load resource|tile|arcgisonline|opentopomap/i.test(m.text()) && errs.push(m.text()));
};

async function login(page, user, pass) {
  await page.goto(base + '/login');
  await page.fill('#l-name', user);
  await page.fill('#l-pw', pass);
  await page.click('button[type=submit]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
  await page.waitForSelector('.logbar', { timeout: 15000 });
}

// Create a rich test deer entry with sightings via API so we have deterministic data + URL.
const rwCtx = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  permissions: ['clipboard-read', 'clipboard-write'],
  bypassCSP: true,
});
await rwCtx.addInitScript(() => {
  delete Navigator.prototype.share;
  delete navigator.share;
});
const rwPage = await rwCtx.newPage();
hookErrors(rwPage);
await login(rwPage, rwUser, rwPass);

const huntId = await rwPage.evaluate(async () => {
  const res = await fetch('/api/hunts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'deer',
      harvestedAt: '2026-11-12T06:45',
      endedAt: '2026-11-12T09:30',
      stand: 'Ridge Blind',
      area: 'North Ridge',
      property: 'Oak Creek Club',
      weaponType: 'Rifle',
      weapon: '.308 Win',
      sex: 'Buck',
      points: 8,
      weightLb: 185,
      weightKind: 'Field dressed',
      rackIn: 138.5,
      spreadIn: 17.2,
      shotYd: 110,
      hunters: [{ name: 'Alex', isShooter: true }, { name: 'Sam', isShooter: false }],
      sightings: [
        { species: 'Doe', count: 2, seenAt: '07:15', reason: 'Passed' },
        { species: 'Coyote', count: 1, seenAt: '08:00', reason: 'Out of range' },
      ],
      notes: 'T-share-hunt-test',
    }),
  });
  if (!res.ok) throw new Error('create hunt failed: ' + res.status);
  const data = await res.json();
  return data.id;
});

// 1. Unit checks for formatHuntShare across hunt kinds & weather states.
const unitRes = await rwPage.evaluate(async (id) => {
  const appScript = document.querySelector('script[src*="/js/app.js"]')?.src;
  const shareUrl = appScript.replace(/app\.js$/, 'share.js');
  const { formatHuntShare } = await import(shareUrl);

  const deer = formatHuntShare({
    id,
    kind: 'deer',
    harvestedAt: '2026-11-12T06:45',
    endedAt: '2026-11-12T09:30',
    stand: 'Ridge Blind',
    weaponType: 'Rifle',
    weapon: '.308 Win',
    sex: 'Buck',
    points: 8,
    weightLb: 185,
    weightKind: 'Field dressed',
    rackIn: 138.5,
    spreadIn: 17.2,
    shotYd: 110,
    hunters: [{ name: 'Alex', isShooter: true }, { name: 'Sam', isShooter: false }],
    sightings: [{ species: 'Doe', count: 2, seenAt: '07:15', reason: 'Passed' }],
    weather: { tempF: 44, feelsF: 40, conditions: 'Clear', windMph: 8, windDir: 330, pressureInHg: 30.14, pressureTrend: 'rising', moonName: 'Waxing gibbous', moonPhase: 0.35, moonIllum: 72 },
  }, { origin: 'https://huntlog.example.com', propertyName: 'Oak Creek Club' });

  const turkey = formatHuntShare({
    id: 2,
    kind: 'turkey',
    harvestedAt: '2026-04-10T06:50',
    stand: 'South Timber',
    sex: 'Adult gobbler',
    weightLb: 20.5,
    beardIn: 10.25,
    spurLIn: 1.12,
    spurRIn: 1.15,
    weaponType: 'Shotgun',
    weapon: '12 ga',
    hunters: [{ name: 'Jordan', isShooter: true }],
    weather: { tempF: 61, conditions: 'Partly cloudy', windMph: 5, windDir: 180 },
  }, { origin: 'https://huntlog.example.com' });

  const waterfowl = formatHuntShare({
    id: 3,
    kind: 'waterfowl',
    harvestedAt: '2026-12-01T07:05',
    stand: 'Duck Slough',
    bag: [{ species: 'Mallard', count: 4 }, { species: 'Wood duck', count: 2 }],
    shells: 11,
    hunters: [{ name: 'Alex' }, { name: 'Sam' }],
    weather: {},
  }, { origin: 'https://huntlog.example.com' });

  const trap = formatHuntShare({
    id: 4,
    kind: 'trap',
    harvestedAt: '2026-10-15T08:00',
    stand: 'Creek Corral Trap',
    catch: [{ size: 'adult', sex: 'sow', count: 2 }, { size: 'piglet', sex: 'unknown', count: 4 }],
    weightLb: 360,
    weapon: 'Corral trap',
    hunters: [{ name: 'Casey' }],
    weather: {},
  }, { origin: 'https://huntlog.example.com' });

  const unrec = formatHuntShare({
    id: 5,
    kind: 'deer',
    notRecovered: true,
    harvestedAt: '2026-11-18T17:15',
    stand: 'Pipeline Tower',
    sex: 'Buck',
    points: 10,
    hunters: [{ name: 'Alex', isShooter: true }],
    weather: {},
  }, { origin: 'https://huntlog.example.com' });

  const noHarv = formatHuntShare({
    id: 6,
    kind: 'deer',
    noHarvest: true,
    harvestedAt: '2026-11-20T06:00',
    endedAt: '2026-11-20T09:00',
    stand: 'Oak Ridge',
    hunters: [{ name: 'Alex' }],
    sightings: [{ species: 'Buck', count: 1, reason: 'Out of range' }, { species: 'Coyote', count: 1 }],
    weather: { moonName: 'Full moon', moonPhase: 0.5, moonIllum: 100 },
  }, { origin: 'https://huntlog.example.com' });

  return { deer, turkey, waterfowl, trap, unrec, noHarv };
}, huntId);

rec('unit: deer share includes hunter, emojis, time window, harvest, sightings, weather, moon, and link',
  unitRes.deer.text.includes('🦌 Alex & Sam hunted deer at Ridge Blind') &&
  unitRes.deer.text.includes('2h 45m') &&
  unitRes.deer.text.includes('🎯 Harvested: 8 pt buck') &&
  unitRes.deer.text.includes('138.5″ rack') &&
  unitRes.deer.text.includes('👀 Saw: 🦌 2 Doe') &&
  unitRes.deer.text.includes('☀️ 44°F') &&
  unitRes.deer.text.includes('💨 NNW 8 mph') &&
  unitRes.deer.text.includes('Waxing gibbous (72%)') &&
  unitRes.deer.text.includes(`🔗 https://huntlog.example.com/h/${huntId}`),
  unitRes.deer.text);

rec('unit: turkey share formats beard, spurs, NWTF score, and emoji',
  unitRes.turkey.text.includes('🦃 Jordan hunted turkey at South Timber') &&
  unitRes.turkey.text.includes('NWTF') &&
  unitRes.turkey.text.includes('⛅ 61°F, Partly cloudy'),
  unitRes.turkey.text);

rec('unit: waterfowl share formats bag counts and omits missing weather',
  unitRes.waterfowl.text.includes('🦆 Alex & Sam hunted waterfowl at Duck Slough') &&
  unitRes.waterfowl.text.includes('6 waterfowl (4 Mallard, 2 Wood duck)') &&
  unitRes.waterfowl.text.includes('11 shells') &&
  !unitRes.waterfowl.text.includes('undefined'),
  unitRes.waterfowl.text);

rec('unit: trap share uses Trapped and hog trap wording',
  unitRes.trap.text.includes('🐗 Casey checked the hog trap at Creek Corral Trap') &&
  unitRes.trap.text.includes('🎯 Trapped: 6 hogs trapped'),
  unitRes.trap.text);

rec('unit: unrecovered and no-harvest shares format outcome emojis cleanly',
  unitRes.unrec.text.includes('⚠️ Shot (not recovered): 10 pt buck') &&
  unitRes.noHarv.text.includes('🚫 No harvest') &&
  unitRes.noHarv.text.includes('🐺 1 Coyote') &&
  unitRes.noHarv.text.includes('🌕 Full moon (100%)'));

// 2. Anonymous guest does NOT see Share button.
const anonCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, bypassCSP: true });
const anonPage = await anonCtx.newPage();
hookErrors(anonPage);
await anonPage.goto(`${base}/h/${huntId}`, { waitUntil: 'networkidle' });
await anonPage.waitForSelector('h1');
rec('rbac: anonymous visitor sees no #share-btn', (await anonPage.locator('#share-btn').count()) === 0);
await anonCtx.close();

// 3. Logged-in ro user DOES see Share button (and no Edit/Delete).
const roCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, bypassCSP: true });
const roPage = await roCtx.newPage();
hookErrors(roPage);
await login(roPage, roUser, roPass);
await roPage.goto(`${base}/h/${huntId}`, { waitUntil: 'networkidle' });
await roPage.waitForSelector('h1');
rec('rbac: ro user sees #share-btn and no #del',
  (await roPage.locator('#share-btn').count()) === 1 && (await roPage.locator('#del').count()) === 0);
await roCtx.close();

// 4. Desktop without navigator.share: opens preview/copy sheet, passes axe (light + dark), copies to clipboard.
await rwPage.goto(`${base}/h/${huntId}`, { waitUntil: 'networkidle' });
await rwPage.waitForSelector('#share-btn');
await rwPage.click('#share-btn');
await rwPage.waitForSelector('.sharesheet', { state: 'visible' });
const deskText = await rwPage.inputValue('#share-text');
const hasNativeBtnNoApi = await rwPage.locator('#share-native').count();
rec('desktop (no navigator.share): opens .sharesheet without OS button and populates summary',
  hasNativeBtnNoApi === 0 && deskText.includes('🦌 Alex & Sam hunted deer at Ridge Blind') && deskText.includes(`/h/${huntId}`),
  `nativeCount=${hasNativeBtnNoApi}`);

await rwPage.addScriptTag({ content: axe });
const axeLight = await rwPage.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] })).violations.map((v) => `${v.impact} ${v.id}: ${v.nodes[0]?.target.join(' ')}`));
await rwPage.emulateMedia({ colorScheme: 'dark' });
const axeDark = await rwPage.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] })).violations.map((v) => `${v.impact} ${v.id}: ${v.nodes[0]?.target.join(' ')}`));
await rwPage.emulateMedia({ colorScheme: 'light' });
const deskOverflow = await rwPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
rec('a11y: desktop .sharesheet passes WCAG 2.2 AA (light + dark) with no horizontal scroll',
  axeLight.length === 0 && axeDark.length === 0 && !deskOverflow,
  [...axeLight, ...axeDark].join(' | ') || (deskOverflow ? 'OVERFLOW' : 'clean'));

await rwPage.click('#share-copy');
await rwPage.waitForTimeout(150);
const clipText = await rwPage.evaluate(() => navigator.clipboard.readText());
const toastMsg = await rwPage.textContent('#toast');
rec('desktop: Copy to clipboard copies summary and shows toast',
  clipText === deskText && /copied/i.test(toastMsg),
  `toast=${JSON.stringify(toastMsg)}`);

await rwPage.keyboard.press('Escape');
rec('desktop: Escape closes .sharesheet', (await rwPage.locator('.sharesheet').count()) === 0);
await rwCtx.close();

// 5. Desktop WITH navigator.share: still opens preview/copy sheet, exposes "Share via OS…", and sends edited text.
const deskOsCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, bypassCSP: true });
await deskOsCtx.addInitScript(() => {
  window.__sharedPayloads = [];
  navigator.share = async (data) => { window.__sharedPayloads.push(data); };
});
const deskOsPage = await deskOsCtx.newPage();
hookErrors(deskOsPage);
await login(deskOsPage, rwUser, rwPass);
await deskOsPage.goto(`${base}/h/${huntId}`, { waitUntil: 'networkidle' });
await deskOsPage.click('#share-btn');
await deskOsPage.waitForSelector('.sharesheet', { state: 'visible' });
const hasNativeBtnWithApi = await deskOsPage.locator('#share-native').count();
const origText = await deskOsPage.inputValue('#share-text');
await deskOsPage.fill('#share-text', origText + '\nSee you at camp!');
await deskOsPage.click('#share-native');
await deskOsPage.waitForTimeout(100);
const deskShared = await deskOsPage.evaluate(() => window.__sharedPayloads);
rec('desktop (with navigator.share): opens sheet with Share via OS button and shares edited text',
  hasNativeBtnWithApi === 1 && deskShared.length === 1 && deskShared[0].text.endsWith('See you at camp!') && (await deskOsPage.locator('.sharesheet').count()) === 0,
  JSON.stringify(deskShared));
await deskOsCtx.close();

// 6. Mobile (Pixel 7) WITH navigator.share: invokes native share sheet directly without opening .sharesheet.
const mobCtx = await browser.newContext({ ...devices['Pixel 7'], bypassCSP: true });
await mobCtx.addInitScript(() => {
  window.__sharedPayloads = [];
  navigator.share = async (data) => { window.__sharedPayloads.push(data); };
});
const mobPage = await mobCtx.newPage();
hookErrors(mobPage);
await login(mobPage, rwUser, rwPass);
await mobPage.goto(`${base}/h/${huntId}`, { waitUntil: 'networkidle' });
await mobPage.click('#share-btn');
await mobPage.waitForTimeout(150);
const mobShared = await mobPage.evaluate(() => window.__sharedPayloads);
rec('mobile (with navigator.share): triggers OS share directly without opening preview sheet',
  mobShared.length === 1 && mobShared[0].text.includes('🦌 Alex & Sam hunted deer at Ridge Blind') && mobShared[0].text.includes(`/h/${huntId}`) && (await mobPage.locator('.sharesheet').count()) === 0,
  JSON.stringify(mobShared));
await mobCtx.close();

// 7. Mobile fallback WITHOUT navigator.share: opens .sharesheet cleanly with 0 horizontal scroll and working copy.
const mobFbCtx = await browser.newContext({
  ...devices['Pixel 7'],
  permissions: ['clipboard-read', 'clipboard-write'],
  bypassCSP: true,
});
await mobFbCtx.addInitScript(() => {
  delete Navigator.prototype.share;
  delete navigator.share;
});
const mobFbPage = await mobFbCtx.newPage();
hookErrors(mobFbPage);
await login(mobFbPage, rwUser, rwPass);
await mobFbPage.goto(`${base}/h/${huntId}`, { waitUntil: 'networkidle' });
await mobFbPage.click('#share-btn');
await mobFbPage.waitForSelector('.sharesheet', { state: 'visible' });
await mobFbPage.addScriptTag({ content: axe });
const mobAxe = await mobFbPage.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] })).violations.map((v) => `${v.impact} ${v.id}`));
const mobOverflow = await mobFbPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
await mobFbPage.click('#share-copy');
await mobFbPage.waitForTimeout(150);
const mobClip = await mobFbPage.evaluate(() => navigator.clipboard.readText());
rec('mobile fallback (no navigator.share): opens accessible sheet, no overflow, copies to clipboard',
  mobAxe.length === 0 && !mobOverflow && mobClip.includes('🦌 Alex & Sam hunted deer at Ridge Blind'),
  mobAxe.join(' | ') || (mobOverflow ? 'OVERFLOW' : 'clean'));
await mobFbCtx.close();

// Clean up created test entry.
const cleanCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, bypassCSP: true });
const cleanPage = await cleanCtx.newPage();
await login(cleanPage, rwUser, rwPass);
await cleanPage.evaluate((id) => fetch(`/api/hunts/${id}`, { method: 'DELETE' }), huntId);
await cleanCtx.close();

await browser.close();
if (errs.length) {
  console.log('CONSOLE/PAGE ERRORS:', errs.join(' | '));
  failed++;
}
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
