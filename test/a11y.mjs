import { chromium, devices } from 'playwright';
import fs from 'fs';
const base = process.argv[2], pages = process.argv[3].split(','), login = process.argv[4];
const axe = fs.readFileSync('/w/node_modules/axe-core/axe.min.js', 'utf8');
const browser = await chromium.launch();
fs.mkdirSync('/w/dom', { recursive: true });
for (const [label, dev, scheme] of [['phone', devices['Pixel 7'], 'light'], ['phone-dark', devices['Pixel 7'], 'dark'], ['desktop', { viewport: { width: 1440, height: 900 } }, 'light']]) {
  const ctx = await browser.newContext({ ...dev, colorScheme: scheme, bypassCSP: true });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message)); page.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
  if (login) { await page.goto(base + '/login'); await page.fill('#l-name', login.split(':')[0]); await page.fill('#l-pw', login.split(':')[1]); await page.click('button[type=submit]'); await page.waitForURL((u) => !u.pathname.startsWith('/login')); }
  for (const p of pages) {
    await page.goto(base + p, { waitUntil: 'networkidle' }); await page.waitForTimeout(800);
    await page.addScriptTag({ content: axe });
    const r = await page.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] })).violations.map((v) => `${v.impact} ${v.id} (${v.nodes.length}): ${v.nodes[0].target.join(' ')}`));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    console.log(`${label} ${p}: axe ${r.length ? r.join(' | ') : 'clean'}${overflow ? ' | HORIZONTAL SCROLL' : ''}`);
    if (label === 'phone') fs.writeFileSync(`/w/dom/${(login ? 'in' : 'anon') + p.replace(/\W/g, '_')}.html`, '<!doctype html>\n' + await page.evaluate(() => document.documentElement.outerHTML));
  }
  if (errs.length) console.log(label, 'errors:', errs.slice(0, 5).join(' | '));
  await ctx.close();
}
await browser.close();
