// Admin role, Settings user management, immediate session effect, Audit Log & a11y E2E test.
// Usage: node admin.mjs <base> <admin user:pass> <writer user:pass> <reader user:pass>
import { chromium } from 'playwright';
import fs from 'fs';

const base = process.argv[2];
const [adminUser, adminPass] = process.argv[3].split(':');
const [writerUser, writerPass] = process.argv[4].split(':');
const [readerUser, readerPass] = process.argv[5].split(':');
const origin = new URL(base).origin;
const axePath = '/w/node_modules/axe-core/axe.min.js';
const axe = fs.existsSync(axePath) ? fs.readFileSync(axePath, 'utf8') : '';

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

async function apiLogin(user, pass) {
  const res = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ name: user, password: pass }),
  });
  const cookieHeader = res.headers.get('set-cookie');
  return { status: res.status, cookie: cookieHeader ? cookieHeader.split(';')[0] : null };
}

const browser = await chromium.launch();

try {
  // 1. Reader and Writer cannot see Settings nav link or access /settings or /api/admin/*.
  for (const [label, user, pass] of [['reader', readerUser, readerPass], ['writer', writerUser, writerPass]]) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errs.push(`${label}: ${e.message}`));
    await uiLogin(page, user, pass);

    const navHidden = await page.locator('a[data-nav="settings"]').isHidden();
    rec(`${label}: Settings nav link hidden`, navHidden);

    await page.goto(`${base}/settings`);
    await page.waitForSelector('h1', { timeout: 10000 });
    const h1 = await page.textContent('h1');
    rec(`${label}: /settings shows Admin access required`, h1.includes('Admin access required'), h1);

    const apiStatus = await page.evaluate(async () => {
      const r1 = await fetch('/api/admin/users', { credentials: 'same-origin' });
      const r2 = await fetch('/api/admin/audit', { credentials: 'same-origin' });
      return [r1.status, r2.status];
    });
    rec(`${label}: /api/admin/* returns 403`, apiStatus[0] === 403 && apiStatus[1] === 403, JSON.stringify(apiStatus));
    await ctx.close();
  }

  // 2. Admin Settings UX: provider indicators, user CRUD, immediate session effects, guest toggle, audit log.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errs.push(`admin: ${e.message}`));
  page.on('dialog', (d) => d.accept());

  await uiLogin(page, adminUser, adminPass);
  rec('admin: Settings nav link visible', await page.locator('a[data-nav="settings"]').isVisible());

  await page.click('a[data-nav="settings"]');
  await page.waitForSelector('#u-add', { timeout: 15000 });

  const provText = await page.textContent('.prov-bar');
  const docLinks = await page.locator('.prov-bar a.docs-link').evaluateAll((els) => els.map((a) => a.href));
  rec(
    'admin: auth provider indicators and docs links rendered',
    provText.includes('Local password: Available') &&
    provText.includes('Google Sign-In: Not configured') &&
    provText.includes('Sign in with Apple: Not configured') &&
    docLinks.some((u) => u.includes('#google-oauth')) &&
    docLinks.some((u) => u.includes('#sign-in-with-apple')),
    `${provText.trim()} | ${docLinks.join(', ')}`
  );

  // Last-admin protection on sole admin account.
  const selfDelDisabled = await page.locator(`button[data-del="${adminUser}"]`).isDisabled();
  const selfToggleDisabled = await page.locator(`button[data-toggle="${adminUser}"]`).isDisabled();
  rec('admin: sole admin delete/disable controls disabled', selfDelDisabled && selfToggleDisabled);

  // Create local reader user via Settings UI.
  await page.click('#u-add');
  await page.waitForSelector('#user-form', { timeout: 5000 });
  const formProvLinks = await page.locator('#user-form-panel a.docs-link').count();
  rec('admin: Add User form shows provider docs links', formProvLinks >= 2, `links=${formProvLinks}`);

  await page.fill('#uf-name', 'e2enew');
  await page.check('input[name="role"][value="reader"]');
  await page.fill('#uf-pw', 'e2e-pass-one');
  await page.click('#uf-save');
  await page.waitForSelector('li.user-row[data-user="e2enew"]', { timeout: 10000 });
  rec('admin: created e2enew appears in Users list', true);

  // Immediately log in as e2enew via API and confirm reader role.
  const login1 = await apiLogin('e2enew', 'e2e-pass-one');
  const me1 = await (await fetch(`${base}/api/me`, { headers: { Cookie: login1.cookie } })).json();
  rec('e2enew: immediate login with reader role', login1.status === 200 && me1.user?.role === 'reader' && !me1.canWrite && !me1.canAdmin, JSON.stringify(me1.user));

  // Promote e2enew to writer -> immediate effect on existing session.
  await page.click('button[data-edit="e2enew"]');
  await page.waitForSelector('#user-form', { timeout: 5000 });
  await page.check('input[name="role"][value="writer"]');
  await page.click('#uf-save');
  await page.waitForFunction(() => document.querySelector('li.user-row[data-user="e2enew"]')?.textContent?.includes('Writer'), null, { timeout: 10000 });
  const me2 = await (await fetch(`${base}/api/me`, { headers: { Cookie: login1.cookie } })).json();
  rec('e2enew: promotion to writer immediately effective', me2.user?.role === 'writer' && me2.canWrite && !me2.canAdmin, JSON.stringify(me2.user));

  // Change e2enew password -> old session immediately invalidated, new password immediately works.
  await page.click('button[data-edit="e2enew"]');
  await page.waitForSelector('#user-form', { timeout: 5000 });
  await page.fill('#uf-pw', 'e2e-pass-two');
  await page.click('#uf-save');
  await page.waitForSelector('#user-form', { state: 'detached', timeout: 10000 });
  const meAfterPw = await (await fetch(`${base}/api/me`, { headers: { Cookie: login1.cookie } })).json();
  const login2 = await apiLogin('e2enew', 'e2e-pass-two');
  rec(
    'e2enew: password change immediately ends old session & accepts new password',
    (!meAfterPw.user || meAfterPw.user.anonymous) && login2.status === 200,
    `oldUser=${JSON.stringify(meAfterPw.user)} newStatus=${login2.status}`
  );

  // Disable then delete e2enew -> session immediately terminated.
  await page.click('button[data-toggle="e2enew"]');
  await page.waitForFunction(() => document.querySelector('li.user-row[data-user="e2enew"]')?.classList.contains('is-disabled'), null, { timeout: 10000 });
  const meAfterDis = await (await fetch(`${base}/api/me`, { headers: { Cookie: login2.cookie } })).json();
  rec('e2enew: disable immediately ends session', !meAfterDis.user || meAfterDis.user.anonymous);

  await page.click('button[data-del="e2enew"]');
  await page.waitForSelector('li.user-row[data-user="e2enew"]', { state: 'detached', timeout: 10000 });
  rec('e2enew: deleted from Users list', true);

  // Toggle anonymous guest access off and back on.
  await page.click('#anon-toggle');
  await page.waitForFunction(() => document.querySelector('#anon-toggle')?.textContent?.includes('Enable'), null, { timeout: 10000 });
  const anonOff = await (await fetch(`${base}/api/me`)).json();
  await page.click('#anon-toggle');
  await page.waitForFunction(() => document.querySelector('#anon-toggle')?.textContent?.includes('Disable'), null, { timeout: 10000 });
  const anonOn = await (await fetch(`${base}/api/me`)).json();
  rec('admin: anonymous guest toggle works immediately', anonOff.anonymousOK === false && anonOn.anonymousOK === true);

  // Create & delete a hunt as admin so hunt CRUD appears in Audit Log too.
  const adminSess = await apiLogin(adminUser, adminPass);
  const hRes = await fetch(`${base}/api/hunts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: adminSess.cookie },
    body: JSON.stringify({
      kind: 'deer',
      harvestedAt: '2026-11-15T07:20',
      stand: 'Audit Stand',
      sex: 'Buck',
      points: 9,
      hunters: [{ name: 'Admin Hunter', isShooter: true }],
    }),
  });
  const createdHunt = await hRes.json();
  await fetch(`${base}/api/hunts/${createdHunt.id}`, {
    method: 'DELETE',
    headers: { Origin: origin, Cookie: adminSess.cookie },
  });

  // Switch to Audit Log tab and verify user + hunt events & zero secret leakage.
  await page.click('#tab-audit');
  await page.waitForSelector('.al-list .al-item', { timeout: 15000 });
  const auditText = await page.textContent('#panel-audit');
  rec(
    'admin: audit log lists user management and hunt CRUD events without secrets',
    auditText.includes('user.create') &&
    auditText.includes('user.update') &&
    auditText.includes('user.delete') &&
    auditText.includes('hunt.create') &&
    auditText.includes('hunt.delete') &&
    !auditText.includes('e2e-pass-one') &&
    !auditText.includes('e2e-pass-two'),
    auditText.slice(0, 220)
  );

  // Verify JSONL & CSV downloads work for admin.
  const dlJsonl = await fetch(`${base}/api/admin/audit/download?format=jsonl&all=1`, { headers: { Cookie: adminSess.cookie } });
  const dlJsonlBody = await dlJsonl.text();
  const dlCsv = await fetch(`${base}/api/admin/audit/download?format=csv`, { headers: { Cookie: adminSess.cookie } });
  const dlCsvBody = await dlCsv.text();
  rec(
    'admin: audit log JSONL & CSV downloads succeed without secrets',
    dlJsonl.ok && dlCsv.ok &&
    dlJsonlBody.includes('"action":"user.create"') &&
    dlCsvBody.startsWith('timestamp,id,category,action') &&
    !dlJsonlBody.includes('e2e-pass-one') &&
    !dlJsonlBody.includes('e2e-pass-two')
  );

  await ctx.close();

  // 3. Mobile layout + WCAG 2.2 AA axe-core checks on /settings (light & dark).
  if (axe) {
    for (const scheme of ['light', 'dark']) {
      const actx = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, colorScheme: scheme, bypassCSP: true });
      const apage = await actx.newPage();
      await uiLogin(apage, adminUser, adminPass);
      await apage.goto(`${base}/settings`, { waitUntil: 'networkidle' });
      await apage.waitForSelector('#u-add', { timeout: 15000 });
      await apage.click('#u-add');
      await apage.waitForSelector('#user-form', { timeout: 5000 });
      await apage.addScriptTag({ content: axe });
      const uAxe = await apage.evaluate(async () => ({
        violations: (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] })).violations.map((v) => `${v.impact} ${v.id}`),
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      }));
      rec(`mobile-${scheme}: /settings Users + Add Form axe & overflow clean`, uAxe.violations.length === 0 && !uAxe.overflow, JSON.stringify(uAxe));

      await apage.click('#tab-audit');
      await apage.waitForSelector('.al-list', { timeout: 15000 });
      const aAxe = await apage.evaluate(async () => ({
        violations: (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] })).violations.map((v) => `${v.impact} ${v.id}`),
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      }));
      rec(`mobile-${scheme}: /settings Audit Log axe & overflow clean`, aAxe.violations.length === 0 && !aAxe.overflow, JSON.stringify(aAxe));
      await actx.close();
    }
  }
} finally {
  await browser.close();
}

rec('no unexpected page errors', errs.length === 0, errs.join('; '));
process.exit(failed ? 1 : 0);
