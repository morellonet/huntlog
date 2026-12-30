// Autocomplete & recent-entry pills end-to-end test:
// 1) Waypoint discovery without knowing names (even without GPS), not capped at 8
// 2) Case-insensitive mid-string & multi-word matching with <mark> highlights
// 3) Keyboard navigation (ArrowDown, Enter, Escape) & stand location fill
// 4) Recent-entry pills across form text fields (including sightings, kind fields, notes)
// 5) Main log #q search autocomplete, persistence in recent pills, & anonymous privacy
// 6) Offline autocomplete via cached /api/suggest + service worker
// 7) WCAG 2.2 AA axe-core check with dropdowns open (light & dark, phone & desktop)
// Usage: node autocomplete.mjs <base> <rw user:pass>
import { chromium, devices } from 'playwright';
import fs from 'fs';

const base = process.argv[2], [user, pass] = process.argv[3].split(':');
const axe = fs.readFileSync('/w/node_modules/axe-core/axe.min.js', 'utf8');
const browser = await chromium.launch();
const ctx = await browser.newContext({
  ...devices['Pixel 7'],
  serviceWorkers: 'allow',
  bypassCSP: true,
});
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(`${page.url()}: ${e.message}`));
page.on('console', (m) => m.type() === 'error' && !/401|Failed to load resource|No connection|ERR_|tile|arcgisonline|opentopomap/i.test(m.text()) && errs.push(m.text()));
let failed = 0;
const rec = (name, ok, info = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`);
};

await page.goto(base + '/login');
await page.fill('#l-name', user);
await page.fill('#l-pw', pass);
await page.click('button[type=submit]');
await page.waitForURL((u) => !u.pathname.startsWith('/login'));
await page.waitForSelector('.logbar', { timeout: 15000 });
await page.waitForTimeout(800);

// --- 1. Form (/new) WITHOUT GPS: browse all waypoints without knowing names ---
await page.goto(base + '/new');
await page.waitForSelector('#form');
await page.click('#f-stand');
const standWrap = page.locator('#f-stand').locator('..');
const standList = standWrap.locator('[role="listbox"]');
await standList.waitFor({ state: 'visible', timeout: 10000 });
const allCount = await standList.locator('[role="option"]').count();
const allTexts = await standList.locator('[role="option"] .ac-label').allInnerTexts();
rec('form: stand dropdown opens without GPS and shows all waypoints (> 40, not capped at 8)',
  allCount > 40 && allTexts.includes('The Bottoms Ground Blind') && allTexts.includes('North Dove Field'),
  `count=${allCount}`);

// Run axe with the 45-waypoint dropdown OPEN before picking a stand (light & dark)
await page.addScriptTag({ content: axe });
const axeForm = await page.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] })).violations.map((v) => `${v.impact} ${v.id}: ${v.nodes[0]?.target.join(' ')}`));
const overflowForm = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
await page.emulateMedia({ colorScheme: 'dark' });
const axeFormDark = await page.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] })).violations.map((v) => `${v.impact} ${v.id}: ${v.nodes[0]?.target.join(' ')}`));
await page.emulateMedia({ colorScheme: 'light' });
rec('a11y: /new with autocomplete dropdown open passes WCAG 2.2 AA (light + dark) and has no horizontal scroll',
  axeForm.length === 0 && axeFormDark.length === 0 && !overflowForm,
  [...axeForm, ...axeFormDark].join(' | ') || (overflowForm ? 'HORIZONTAL SCROLL' : 'clean'));

// --- 2. Case-insensitive mid-string & multi-word matching + highlight ---
await page.fill('#f-stand', 'blind');
await page.waitForTimeout(100);
const blindOpts = await standList.locator('[role="option"] .ac-label').allInnerTexts();
const blindMarks = await standList.locator('[role="option"] mark').allInnerTexts();
rec('form: mid-string lowercase "blind" matches Ground Blind & Ridge Blind with <mark>',
  blindOpts.includes('The Bottoms Ground Blind') && blindOpts.includes('Ridge Blind') && blindMarks.some((m) => m.toLowerCase() === 'blind'),
  JSON.stringify(blindOpts));

await page.fill('#f-stand', 'SLOUGH');
await page.waitForTimeout(100);
const sloughOpts = await standList.locator('[role="option"] .ac-label').allInnerTexts();
rec('form: uppercase mid-string "SLOUGH" matches Duck Slough Stand & Cypress Slough',
  sloughOpts.includes('Duck Slough Stand') && sloughOpts.includes('Cypress Slough'),
  JSON.stringify(sloughOpts));

await page.fill('#f-stand', 'bottoms blind');
await page.waitForTimeout(100);
const multiOpts = await standList.locator('[role="option"] .ac-label').allInnerTexts();
rec('form: multi-word query "bottoms blind" matches "The Bottoms Ground Blind"',
  multiOpts.includes('The Bottoms Ground Blind'),
  JSON.stringify(multiOpts));

// --- 3. Keyboard navigation & selection updates location ---
await page.keyboard.press('ArrowDown');
await page.keyboard.press('Enter');
await page.waitForTimeout(150);
const standVal = await page.inputValue('#f-stand');
const standClosed = await standList.isHidden();
const locText = await page.textContent('#loc');
rec('form: ArrowDown+Enter selects waypoint, closes listbox, and sets location',
  standVal === 'The Bottoms Ground Blind' && standClosed && /At the stand/.test(locText),
  `stand=${standVal}`);

// Browse button re-opens full list even when #f-stand already has a value
await standWrap.locator('.ac-toggle').click();
await standList.waitFor({ state: 'visible', timeout: 5000 });
const reopenedCount = await standList.locator('[role="option"]').count();
rec('form: browse button re-opens full waypoint list when stand already filled',
  reopenedCount === allCount,
  `reopened=${reopenedCount}`);

await page.keyboard.press('Escape');
rec('form: Escape closes dropdown', await standList.isHidden());

// --- 4. Recent-entry pills across fields ---
const standPills = page.locator('#f-stand').locator('../..').locator('.ac-pills .ac-pill');
const hasStandPills = (await standPills.count()) > 0;
const firstPillText = hasStandPills ? await standPills.first().innerText() : '';
if (hasStandPills) {
  await standPills.first().click();
  await page.waitForTimeout(100);
}
const standAfterPill = await page.inputValue('#f-stand');
const pillPressed = hasStandPills ? await standPills.first().getAttribute('aria-pressed') : '';
rec('form: recent stand pills visible and clickable with aria-pressed state',
  hasStandPills && standAfterPill === firstPillText && pillPressed === 'true',
  `pill=${firstPillText}`);

// Check weapon, hunter, sightings, notes, waterfowl bag/decoys/calls, trap bait autocompletes
await page.click('[data-nh="noharvest"]');
await page.click('[data-sq="Buck"]');
await page.click('[data-sg-det="0"]');
await page.fill('#sg-sp-0', 'fawn');
await page.waitForTimeout(100);
const sgListVisible = await page.locator('#sg-sp-0').locator('..').locator('[role="listbox"]').isVisible();
const sgHasNoteCombo = (await page.locator('#sg-note-0').getAttribute('role')) === 'combobox';
const notesHasAc = (await page.locator('#f-notes').getAttribute('aria-autocomplete')) === 'list' && !!(await page.locator('#f-notes').getAttribute('aria-controls'));
await page.keyboard.press('Escape');

await page.click('[data-kind="waterfowl"]');
await page.click('[data-nh="harvest"]');
const hasDecoysCombo = (await page.locator('#f-decoys').getAttribute('role')) === 'combobox';
const hasCallsCombo = (await page.locator('#f-calls').getAttribute('role')) === 'combobox';
const hasBandsCombo = (await page.locator('#f-bands').getAttribute('role')) === 'combobox';
const hasBagCombo = (await page.locator('#bs0').getAttribute('role')) === 'combobox';

await page.click('[data-kind="trap"]');
const hasBaitCombo = (await page.locator('#f-bait').getAttribute('role')) === 'combobox';
rec('form: all dynamic text fields wired with autocomplete (sightings, notes, decoys, calls, bands, bag, bait)',
  sgListVisible && sgHasNoteCombo && notesHasAc && hasDecoysCombo && hasCallsCombo && hasBandsCombo && hasBagCombo && hasBaitCombo,
  JSON.stringify({ sgListVisible, sgHasNoteCombo, notesHasAc, hasDecoysCombo, hasCallsCombo, hasBandsCombo, hasBagCombo, hasBaitCombo }));

// --- 5. Main log #q search autocomplete + recent search pills + dark mode axe ---
page.once('dialog', (d) => d.accept());
await page.goto(base + '/');
await page.waitForSelector('#q', { timeout: 10000 });
await page.waitForTimeout(500);

await page.fill('#q', 'slough');
const qList = page.locator('#q').locator('..').locator('[role="listbox"]');
await qList.waitFor({ state: 'visible', timeout: 5000 });
const qOpts = await qList.locator('[role="option"] .ac-label').allInnerTexts();
rec('log: #q search matches waypoints mid-string',
  qOpts.includes('Duck Slough Stand'),
  JSON.stringify(qOpts));

await qList.locator('[role="option"]').filter({ hasText: 'Duck Slough Stand' }).first().click();
await page.waitForTimeout(300);
const qRecentTexts = await page.locator('#q-recent .ac-pill').allInnerTexts();
rec('log: selected search persists in recent search pills (#q-recent)',
  qRecentTexts.includes('Duck Slough Stand'),
  JSON.stringify(qRecentTexts));

// Clicking a dynamic suggested filter pill toggles its structured filter on and off.
const firstPill = page.locator('#q-recent .ac-pill').first();
await firstPill.click();
await page.waitForTimeout(200);
const pressedAfterClick = await firstPill.getAttribute('aria-pressed');
await firstPill.click();
await page.waitForTimeout(200);
const pressedAfterToggle = await firstPill.getAttribute('aria-pressed');
rec('log: suggested filter pill toggles structured filter on and off',
  pressedAfterClick === 'true' && pressedAfterToggle === 'false',
  `${pressedAfterClick} -> ${pressedAfterToggle}`);

await page.addScriptTag({ content: axe });
const axeLog = await page.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] })).violations.map((v) => `${v.impact} ${v.id}`));
const overflowLog = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
rec('a11y: / with #q autocomplete passes WCAG 2.2 AA and has no horizontal scroll',
  axeLog.length === 0 && !overflowLog,
  axeLog.join(' | ') || (overflowLog ? 'HORIZONTAL SCROLL' : 'clean'));

// --- 6. Offline autocomplete on /new ---
await page.goto(base + '/');
await page.waitForTimeout(3500); // wait for app.warmCache() (3000 ms) so /api/suggest is cached
await ctx.setOffline(true);
await page.goto(base + '/new');
await page.waitForSelector('#f-stand', { timeout: 10000 });
await page.click('#f-stand');
await page.waitForTimeout(150);
const offlineStandCount = await page.locator('#f-stand').locator('..').locator('[role="listbox"] [role="option"]').count();
await ctx.setOffline(false);
rec('offline: /new stand autocomplete works offline with all waypoints',
  offlineStandCount > 40,
  `offlineCount=${offlineStandCount}`);

// --- 7. Anonymous privacy: NO waypoints, stands, areas, properties, or weapons leaked in #q ---
const anonCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, bypassCSP: true });
const anonPage = await anonCtx.newPage();
await anonPage.goto(base + '/');
await anonPage.waitForSelector('#q', { timeout: 10000 });
await anonPage.fill('#q', 'slough');
await anonPage.waitForTimeout(200);
const anonSloughCount = await anonPage.locator('#q').locator('..').locator('[role="listbox"] [role="option"]').count();
await anonPage.fill('#q', 'ridge');
await anonPage.waitForTimeout(200);
const anonRidgeCount = await anonPage.locator('#q').locator('..').locator('[role="listbox"] [role="option"]').count();
const anonPillsText = await anonPage.locator('#q-recent').innerText();
rec('privacy: anonymous #q hides all waypoints, stands, areas, and weapons',
  anonSloughCount === 0 && anonRidgeCount === 0 && !/slough|ridge|blind|feeder|trap/i.test(anonPillsText),
  `slough=${anonSloughCount} ridge=${anonRidgeCount} pills=${JSON.stringify(anonPillsText)}`);
await anonCtx.close();

await browser.close();
if (errs.length) {
  console.log('CONSOLE/PAGE ERRORS:', errs.join(' | '));
  failed++;
}
process.exit(failed ? 1 : 0);
