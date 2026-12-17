import { chromium } from 'playwright';
const B = 'http://127.0.0.1:9292', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
// An "old tab": holds the outbox database open at version 1 and never closes it.
const old = await ctx.newPage(); await old.goto(B + '/robots.txt');
console.log('old tab:', await old.evaluate(() => new Promise((res) => { indexedDB.deleteDatabase('hl-outbox').onsuccess = () => { const r = indexedDB.open('hl-outbox', 1); r.onupgradeneeded = () => r.result.createObjectStore('entries', { keyPath: 'clientId' }); r.onsuccess = () => { window.keep = r.result; res('holding v1'); }; }; })));
const p = await ctx.newPage(); const t0 = Date.now(); const T = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
p.on('pageerror', (e) => console.log(T(), 'PAGEERROR', e.message));
p.on('request', (r) => { if (r.method() !== 'GET') console.log(T(), 'REQ', r.method(), new URL(r.url()).pathname); });
await p.goto(B + '/login'); await p.fill('#l-name', 'testrw'); await p.fill('#l-pw', 'rw-pass-123'); await p.click('button[type=submit]');
await p.waitForURL((u) => !u.pathname.startsWith('/login')); await sleep(2000);
await p.click('#fab'); await p.waitForSelector('#form'); await p.setInputFiles('#files', '/w/gps.jpg');
await p.waitForFunction(() => !/Reading|still to upload/.test(document.querySelector('#status').textContent), null, { timeout: 30000 }).catch(() => {});
await p.click('#save'); console.log(T(), 'clicked save');
for (let i = 0; i < 15; i++) { await sleep(1000); const s = await p.evaluate(() => [location.pathname, document.querySelector('#status')?.textContent, document.querySelector('#formerr')?.textContent, document.querySelector('#save')?.disabled]); if (i % 4 === 0 || s[0] !== '/new') console.log(T(), JSON.stringify(s)); if (s[0] !== '/new') break; }
await b.close();
