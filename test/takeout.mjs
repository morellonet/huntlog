// Full-archive ("Takeout" ZIP) UI, RBAC, download, and WCAG 2.2 AA a11y tests.
// Usage: node takeout.mjs <base> <rw user:pass> <ro user:pass>
import { chromium, devices } from 'playwright';
import fs from 'fs';

const base = process.argv[2];
const [rwUser, rwPass] = process.argv[3].split(':');
const [roUser, roPass] = process.argv[4].split(':');
const axe = fs.readFileSync('/w/node_modules/axe-core/axe.min.js', 'utf8');

let failed = 0;
const errs = [];
const rec = (name, ok, info = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`);
};

const browser = await chromium.launch();

// 1. Anonymous visitor cannot see Export menu or download Takeout archive.
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errs.push(`anon: ${e.message}`));
  await page.goto(`${base}/`);
  await page.waitForSelector('.logbar', { timeout: 15000 });
  const exportCount = await page.locator('details.export').count();
  const sumStatus = await page.evaluate(async () => (await fetch('/api/export/takeout/summary')).status);
  const dlStatus = await page.evaluate(async () => (await fetch('/api/export/takeout')).status);
  rec(
    'rbac: anonymous sees no export menu and gets 401 on takeout endpoints',
    exportCount === 0 && sumStatus === 401 && dlStatus === 401,
    `exportCount=${exportCount} sum=${sumStatus} dl=${dlStatus}`
  );
  await ctx.close();
}

// 2. Logged-in rw & ro users can open the Takeout sheet, toggle samples, and download a valid ZIP.
for (const [label, user, pass, vp, isMobile] of [
  ['ro desktop', roUser, roPass, { viewport: { width: 1280, height: 800 } }, false],
  ['rw mobile', rwUser, rwPass, devices['Pixel 7'], true],
]) {
  const ctx = await browser.newContext({ ...vp, bypassCSP: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errs.push(`${label}: ${e.message}`));

  await page.goto(`${base}/login`);
  await page.fill('#l-name', user);
  await page.fill('#l-pw', pass);
  await page.click('button[type=submit]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
  await page.waitForSelector('details.export > summary', { timeout: 15000 });

  await page.click('details.export > summary');
  await page.click('[data-export="takeout"]');
  await page.waitForSelector('.takeoutsheet .takeout-stats', { timeout: 15000 });

  const sheetText = await page.textContent('.takeoutsheet');
  const dlHrefBefore = await page.getAttribute('#takeout-dl', 'href');
  rec(
    `${label}: opens .takeoutsheet with summary counts and formats`,
    /Export full archive/.test(sheetText) && /manifest\.json/.test(sheetText) && /huntlog-takeout/i.test(await page.getAttribute('#takeout-dl', 'download') || ''),
    `href=${dlHrefBefore}`
  );

  // Toggle Include sample entries checkbox if present and verify href updates.
  const cb = page.locator('#takeout-samples');
  if ((await cb.count()) > 0) {
    const wasChecked = await cb.isChecked();
    await cb.click();
    await page.waitForFunction((exp) => document.querySelector('#takeout-dl')?.getAttribute('href')?.includes(`samples=${exp}`), wasChecked ? '0' : '1', { timeout: 10000 });
    const dlHrefAfter = await page.getAttribute('#takeout-dl', 'href');
    rec(`${label}: sample entries toggle updates download query`, dlHrefAfter !== dlHrefBefore, `${dlHrefBefore} -> ${dlHrefAfter}`);
  }

  // Verify the archive download endpoint returns valid PK\x03\x04 ZIP bytes and headers.
  const dlCheck = await page.evaluate(async () => {
    const href = document.querySelector('#takeout-dl').getAttribute('href');
    const res = await fetch(href);
    const buf = new Uint8Array(await res.arrayBuffer());
    return {
      status: res.status,
      ct: res.headers.get('content-type'),
      cd: res.headers.get('content-disposition'),
      len: buf.length,
      pk: buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04,
    };
  });
  rec(
    `${label}: /api/export/takeout returns 200 application/zip with PK magic bytes`,
    dlCheck.status === 200 && dlCheck.ct === 'application/zip' && /huntlog-takeout-.*\.zip/.test(dlCheck.cd || '') && dlCheck.pk && dlCheck.len > 500,
    JSON.stringify(dlCheck)
  );

  // WCAG 2.2 AA axe-core check + zero horizontal scroll on mobile/desktop.
  await page.addScriptTag({ content: axe });
  const a11y = await page.evaluate(async () => {
    const r = await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] });
    return {
      v: r.violations.map((x) => `${x.impact} ${x.id}: ${x.nodes[0].target.join(' ')}`),
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });
  rec(`${label}: .takeoutsheet WCAG 2.2 AA clean (${isMobile ? 'mobile' : 'desktop'})`, a11y.v.length === 0 && !a11y.overflow, JSON.stringify(a11y));

  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  rec(`${label}: Escape closes .takeoutsheet`, (await page.locator('.takeoutsheet').count()) === 0);

  await ctx.close();
}

// Dark mode mobile a11y check on .takeoutsheet.
{
  const ctx = await browser.newContext({ ...devices['Pixel 7'], colorScheme: 'dark', bypassCSP: true });
  const page = await ctx.newPage();
  await page.goto(`${base}/login`);
  await page.fill('#l-name', rwUser);
  await page.fill('#l-pw', rwPass);
  await page.click('button[type=submit]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
  await page.waitForSelector('details.export > summary', { timeout: 15000 });
  await page.click('details.export > summary');
  await page.click('[data-export="takeout"]');
  await page.waitForSelector('.takeoutsheet .takeout-stats', { timeout: 15000 });
  await page.addScriptTag({ content: axe });
  const darkV = await page.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] })).violations.map((x) => `${x.impact} ${x.id}`));
  rec('rw mobile-dark: .takeoutsheet axe clean', darkV.length === 0, darkV.join(', '));
  await ctx.close();
}

await browser.close();
rec('no unexpected page errors', errs.length === 0, errs.join('; '));
process.exit(failed ? 1 : 0);
