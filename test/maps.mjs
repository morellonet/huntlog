// Maps feature E2E: nav placement, /waypoints redirect, Settings Map Data import/CRUD (Admin-only),
// full-viewport responsive layout (mobile portrait, mobile landscape, desktop),
// autocomplete + recent bubbles, selected waypoint sheet -> Stand Scorecard & /new prefill, measure tool & a11y.
// Usage: node maps.mjs <base> <admin user:pass> <writer user:pass>
import { chromium } from 'playwright';
import fs from 'fs';

const base = process.argv[2];
const [adminUser, adminPass] = process.argv[3].split(':');
const [writerUser, writerPass] = process.argv[4].split(':');
const axePath = '/w/node_modules/axe-core/axe.min.js';
const axe = fs.existsSync(axePath) ? fs.readFileSync(axePath, 'utf8') : '';

const sampleKML = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
<Document>
  <Folder><name>Access</name>
    <Placemark id="e2e-tr-1"><name>North ATV Trail</name>
      <description>name=North ATV Trail notes=Ridge road id=e2e-tr-1 color=#5AC8FA style=dashed weight=3</description>
      <LineString><coordinates>-98.5820,39.8220,0 -98.5800,39.8260,0 -98.5785,39.8295,0</coordinates></LineString>
    </Placemark>
  </Folder>
  <Folder><name>Boundaries</name>
    <Placemark id="e2e-bd-1"><name>Oak Creek Perimeter</name>
      <description>Main property boundary</description>
      <Polygon><outerBoundaryIs><LinearRing>
        <coordinates>-98.5880,39.8120,0 -98.5740,39.8120,0 -98.5740,39.8360,0 -98.5880,39.8360,0 -98.5880,39.8120,0</coordinates>
      </LinearRing></outerBoundaryIs></Polygon>
    </Placemark>
  </Folder>
</Document>
</kml>`;

let failed = 0;
const errs = [];
const rec = (name, ok, info = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`);
};

async function uiLogin(page, user, pass) {
  await page.goto(`${base}/login`);
  await page.fill('#l-name', user);
  await page.fill('#l-pw', pass);
  await page.click('button[type=submit]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
  await page.waitForSelector('.topnav', { timeout: 15000 });
}

const browser = await chromium.launch();

try {
  // 1. Admin Settings -> Map Data tab: import KML (trail + border), add & delete manual waypoint.
  const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await adminCtx.newPage();
  page.on('pageerror', (e) => errs.push(`admin: ${e.message}`));
  page.on('dialog', (d) => d.accept());
  await uiLogin(page, adminUser, adminPass);

  // Verify top nav order: Log, Maps, Stats, Settings
  const navOrder = await page.locator('.topnav a:visible').evaluateAll((els) => els.map((a) => a.dataset.nav));
  rec('nav: Maps is second option right of Log', navOrder.join(',') === 'log,maps,stats,settings', navOrder.join(','));

  // /waypoints redirects to /map
  await page.goto(`${base}/waypoints`);
  await page.waitForSelector('#maps-canvas', { timeout: 15000 });
  rec('routing: /waypoints redirects to /map', new URL(page.url()).pathname === '/map', page.url());

  // Settings -> Map Data tab
  await page.goto(`${base}/settings?tab=map`);
  await page.waitForSelector('#map-import-form', { timeout: 15000 });
  await page.setInputFiles('#mi-file', {
    name: 'property.kml',
    mimeType: 'application/vnd.google-earth.kml+xml',
    buffer: Buffer.from(sampleKML, 'utf8'),
  });
  await page.selectOption('#mi-scope', 'all');
  await page.click('#mi-go');
  await page.waitForSelector('#mi-apply', { timeout: 10000 });
  await page.click('#mi-apply');
  await page.waitForFunction(() => document.body.innerText.includes('North ATV Trail') && document.body.innerText.includes('Oak Creek Perimeter'), null, { timeout: 10000 });
  rec('settings map tab: KML trail & border imported via Preview -> Apply', true);

  // Manual waypoint add & delete
  await page.click('#wp-add-btn');
  await page.waitForSelector('#wp-edit-form', { timeout: 5000 });
  await page.fill('#wpf-name', 'E2E Lookout Stand');
  await page.fill('#wpf-lat', '39.8275');
  await page.fill('#wpf-lon', '-98.5802');
  await page.fill('#wpf-notes', 'Manual test pin');
  await page.click('#wpf-save');
  await page.waitForFunction(() => document.body.innerText.includes('E2E Lookout Stand'), null, { timeout: 10000 });
  rec('settings map tab: manual waypoint created', true);

  // 2. Maps view on Desktop, Mobile Portrait, and Mobile Landscape as regular writer
  await adminCtx.close();

  for (const [label, vp] of [
    ['desktop 1280x800', { width: 1280, height: 800 }],
    ['mobile portrait 375x812', { width: 375, height: 812 }],
    ['mobile landscape 812x375', { width: 812, height: 375 }],
  ]) {
    const ctx = await browser.newContext({ viewport: vp, bypassCSP: true });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errs.push(`${label}: ${e.message}`));
    await uiLogin(p, writerUser, writerPass);
    await p.click('a[data-nav="maps"]');
    await p.waitForSelector('#maps-canvas.leaflet-container', { timeout: 15000 });
    await p.waitForTimeout(400);

    const geom = await p.evaluate(() => {
      const box = document.getElementById('maps-canvas').getBoundingClientRect();
      const markers = document.querySelectorAll('.wpt-pin').length;
      const paths = document.querySelectorAll('.leaflet-overlay-pane path').length;
      const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1;
      return { w: Math.round(box.width), h: Math.round(box.height), markers, paths, overflowX };
    });
    rec(`${label}: full-viewport map renders waypoints, trails & borders cleanly`,
      geom.w >= vp.width - 2 && geom.h >= vp.height - 90 && geom.markers > 0 && geom.paths >= 2 && !geom.overflowX,
      JSON.stringify(geom));

    if (label.startsWith('desktop')) {
      const topCheck = await p.evaluate(() => {
        const box = document.getElementById('maps-top').getBoundingClientRect();
        const chips = [...document.querySelectorAll('#maps-top .ac-pill, #maps-top .maps-cat')];
        const clipped = chips.filter((el) => {
          const r = el.getBoundingClientRect();
          return r.right > box.right + 1 || r.left < box.left - 1;
        }).map((el) => el.innerText.trim());
        return { ok: clipped.length === 0, count: chips.length, clipped };
      });
      rec('maps desktop: control panel wraps search & filter pills with zero horizontal truncation',
        topCheck.ok && topCheck.count > 0, JSON.stringify(topCheck));

      // Search autocomplete -> select waypoint -> sheet opens -> Stand history + Log a hunt here
      await p.fill('#map-q', 'E2E Lookout');
      await p.waitForSelector('.ac-opt', { timeout: 5000 });
      await p.click('.ac-opt >> nth=0');
      await p.waitForSelector('#maps-sheet:not([hidden])', { timeout: 5000 });
      const sheetTxt = await p.textContent('#maps-sheet');
      const hasHistoryLink = await p.locator('#maps-sheet a[href^="/place?name="]').isVisible();
      const hasLogLink = await p.locator('#maps-sheet a[href^="/new?stand="]').isVisible();
      rec('maps search: autocomplete opens waypoint sheet with history & log links',
        sheetTxt.includes('E2E Lookout Stand') && hasHistoryLink && hasLogLink);

      // Recent bubble appears after selection
      const pillTxt = await p.textContent('#map-recent');
      rec('maps search: recently used bubble added', pillTxt.includes('E2E Lookout Stand'), pillTxt);

      // Measure tool toggles cleanly
      await p.click('#btn-measure');
      await p.waitForSelector('#maps-measure-bar:not([hidden])', { timeout: 5000 });
      await p.click('#mm-done');
      rec('maps tools: distance measure bar toggles', await p.locator('#maps-measure-bar').isHidden());

      // Jump to "Log a hunt here" prefills stand on /new
      await p.click('#map-recent button >> nth=0');
      await p.waitForSelector('#maps-sheet a[href^="/new?stand="]', { timeout: 5000 });
      await p.click('#maps-sheet a[href^="/new?stand="]');
      await p.waitForSelector('#form', { timeout: 10000 });
      const prefilledStand = await p.inputValue('#f-stand');
      rec('maps -> /new: stand prefilled from selected waypoint', prefilledStand === 'E2E Lookout Stand', prefilledStand);

      // Writer cannot write map data via API
      const wrStatus = await p.evaluate(async () => {
        const r = await fetch('/api/waypoints', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Blocked', lat: 39.82, lon: -98.58 }),
        });
        return r.status;
      });
      rec('rbac: writer blocked (403) from POST /api/waypoints', wrStatus === 403, `status=${wrStatus}`);
    }

    if (axe && label.startsWith('mobile portrait')) {
      await p.addScriptTag({ content: axe });
      const res = await p.evaluate(() => window.axe.run({ exclude: [['.leaflet-container']] }));
      rec('a11y: /map mobile axe clean', res.violations.length === 0, res.violations.map((v) => v.id).join(', '));
    }
    await ctx.close();
  }
} finally {
  await browser.close();
}

rec('no page errors', errs.length === 0, errs.slice(0, 5).join(' | '));
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
