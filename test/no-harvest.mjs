// No-harvest hunt logging, sightings, default filter toggle, Sit Window duration,
// Stand Productivity & Wind Scorecard, offline HLOutbox sync, and anonymous redaction.
// Usage: node no-harvest.mjs <base> <rw user:pass>   (scratch app only)
import { chromium, devices } from 'playwright';

const base = process.argv[2], [user, pass] = process.argv[3].split(':');
const browser = await chromium.launch();
const ctx = await browser.newContext({
  ...devices['Pixel 7'],
  serviceWorkers: 'allow',
  permissions: ['geolocation'],
  geolocation: { latitude: 39.8285, longitude: -98.5795 },
});
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(`${page.url()}: ${e.message}`));
page.on('console', (m) => m.type() === 'error' && !/401|Failed to load resource|No connection|ERR_|tile|arcgisonline|opentopomap/i.test(m.text()) && errs.push(m.text()));
let failed = 0;
const rec = (name, ok, info = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`); };

await page.goto(base + '/login');
await page.fill('#l-name', user); await page.fill('#l-pw', pass);
await page.click('button[type=submit]');
await page.waitForURL((u) => !u.pathname.startsWith('/login'));
await page.waitForSelector('.logbar', { timeout: 15000 });

// Wait briefly for SW registration & initial precache if available.
await page.waitForTimeout(800);

// 1. Log a no-harvest deer sit online with Morning preset + sightings.
await page.goto(base + '/new'); await page.waitForSelector('#form');
await page.click('[data-kind="deer"]');
await page.click('[data-nh="noharvest"]');
await page.click('[data-sit="am"]');
const durText = await page.textContent('.sit-dur');
rec('form: Morning sit preset calculates 4h duration', /4h/.test(durText), durText);

await page.click('#here');
await page.waitForFunction(() => /Your phone/.test(document.querySelector('#loc')?.innerText || ''), null, { timeout: 10000 });
await page.fill('#f-stand', 'Test North Stand');
const hn = page.locator('#hunters input').first();
if (!(await hn.inputValue())) await hn.fill('Test Hunter');

// Quick-add Buck with Details (Out of range, 07:15) + 2 Does.
await page.click('[data-sq="Buck"]');
await page.click('[data-sg-det="0"]');
await page.fill('#sg-at-0', '07:15');
await page.click('[data-sg-rs="0"][data-v="Out of range"]');
await page.fill('#sg-note-0', '8pt cruising ridge');
await page.click('[data-sq="Doe"]');
await page.click('[data-sq="Doe"]');
await page.fill('#f-notes', 'T-noharvest-online');

await page.click('#save');
await page.waitForURL((u) => /^\/h\/\d+$/.test(u.pathname), { timeout: 20000 });
await page.waitForSelector('article.detail', { timeout: 15000 });
const onlineId = +/\/h\/(\d+)$/.exec(new URL(page.url()).pathname)[1];

const detailText = await page.textContent('main');
rec('detail: shows no harvest badge, duration, and sightings table',
  (await page.locator('.noharv').count()) === 1 && /4h/.test(detailText) && /Out of range/.test(detailText) && /8pt cruising ridge/.test(detailText));

// 2. Log a no-harvest deer sit with "nothing seen" while offline (HLOutbox -> reconnect).
await page.goto(base + '/new'); await page.waitForSelector('#form');
await page.click('[data-kind="deer"]');
await page.click('[data-nh="noharvest"]');
await page.click('#here');
await page.waitForFunction(() => /Your phone/.test(document.querySelector('#loc')?.innerText || ''), null, { timeout: 10000 });
await page.fill('#f-stand', 'Test North Stand');
await page.fill('#f-notes', 'T-noharvest-offline');

await ctx.setOffline(true);
await page.click('#save');
await page.waitForURL((u) => u.pathname === '/', { timeout: 15000 });
await page.waitForSelector('#outbox:not([hidden])', { timeout: 10000 });
const obText = await page.textContent('#outbox');
rec('offline: no-harvest entry saved to outbox', /nothing seen/i.test(obText) && /no harvest/i.test(obText), obText.slice(0, 100));

await ctx.setOffline(false);
await page.evaluate(() => window.HLOutbox.sync());
await page.waitForFunction(() => document.querySelector('#outbox')?.hidden === true, null, { timeout: 20000 });
await page.waitForTimeout(400);

// 3. Default main log filter hides no-harvest entries; one-tap toggle shows them and persists in URL.
await page.goto(base + '/'); await page.waitForSelector('#toggle-nh', { timeout: 15000 });
const pressedDefault = await page.getAttribute('#toggle-nh', 'aria-pressed');
const hiddenByDefault = await page.evaluate(() => !document.body.innerText.includes('T-noharvest-online') && !document.querySelector('#cards')?.innerText.includes('nothing seen'));
const toggleLabel = await page.textContent('#toggle-nh');
rec('log: hides no-harvest entries by default with pressed toggle', pressedDefault === 'true' && hiddenByDefault && /Hide no-harvest \(\d+\)/.test(toggleLabel), toggleLabel);

await page.click('#toggle-nh');
await page.waitForTimeout(200);
const shownAfterToggle = await page.evaluate(() => location.search.includes('nh=all') && document.querySelector('#cards')?.innerText.includes('nothing seen'));
rec('log: one-tap toggle reveals no-harvest entries and sets ?nh=all', shownAfterToggle, page.url());

await page.reload();
await page.waitForSelector('#toggle-nh', { timeout: 15000 });
const persistedAfterReload = await page.evaluate(() => document.querySelector('#toggle-nh')?.getAttribute('aria-pressed') === 'false' && document.querySelector('#cards')?.innerText.includes('nothing seen'));
rec('log: ?nh=all persists across reload', persistedAfterReload);

await page.click('#toggle-nh');
await page.waitForTimeout(200);
rec('log: tapping toggle again hides no-harvest entries', (await page.getAttribute('#toggle-nh', 'aria-pressed')) === 'true');

// 4. Stats page: default Harvests mode excludes no-harvest from harvest counts; All sits & movement works.
await page.goto(base + '/stats'); await page.waitForSelector('.kpis', { timeout: 15000 });
await page.click('[data-mode="sits"]');
await page.waitForTimeout(200);
const statsText = await page.textContent('main');
rec('stats: All sits & movement mode shows sightings and sit time',
  /Animals seen by species/.test(statsText) && /Why not shot/.test(statsText) && /sit time logged/.test(statsText));

// 5. Place scorecard page.
await page.goto(base + '/place?name=' + encodeURIComponent('Test North Stand'));
await page.waitForSelector('.kpis', { timeout: 15000 });
const placeText = await page.textContent('main');
rec('place: Stand scorecard shows sighting rate and animals seen',
  /Stand scorecard/.test(placeText) && /saw or took/.test(placeText) && /animals seen/.test(placeText));

// 6. Anonymous user cannot see no-harvest entries in API or UI.
const anonCtx = await browser.newContext({ ...devices['Pixel 7'] });
const anonPage = await anonCtx.newPage();
await anonPage.goto(base + '/');
await anonPage.waitForSelector('.logbar', { timeout: 15000 });
const anonHasToggle = (await anonPage.locator('#toggle-nh').count()) > 0;
const anonList = await anonPage.evaluate(async () => (await fetch('/api/hunts')).json());
const anonGetStatus = await anonPage.evaluate(async (id) => (await fetch(`/api/hunts/${id}`)).status, onlineId);
rec('anon: API and UI hide no-harvest hunts and return 404 on direct get',
  !anonHasToggle && anonList.hunts.every((h) => !h.noHarvest) && anonGetStatus === 404, `anonGetStatus=${anonGetStatus}`);
await anonCtx.close();

rec('no unexpected console/page errors', errs.length === 0, errs.join('; '));
await browser.close();
process.exit(failed ? 1 : 0);
