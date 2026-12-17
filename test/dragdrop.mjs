import { chromium } from 'playwright';
import fs from 'fs';
const B = 'http://127.0.0.1:9292', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b = await chromium.launch(); const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
p.on('pageerror', (e) => console.log('PAGEERROR', e.message));
await p.goto(B + '/login'); await p.fill('#l-name', 'testrw'); await p.fill('#l-pw', 'rw-pass-123'); await p.click('button[type=submit]');
await p.waitForURL((u) => !u.pathname.startsWith('/login')); await sleep(1500);
const b64 = fs.readFileSync('/w/gps.jpg').toString('base64');
const dropOn = (sel) => p.evaluate(async ([sel, b64]) => {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const dt = new DataTransfer(); dt.items.add(new File([bytes], 'deer.jpg', { type: 'image/jpeg' }));
  const el = document.querySelector(sel);
  const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }); el.dispatchEvent(over);
  const ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }); el.dispatchEvent(ev);
  return { overPrevented: over.defaultPrevented, dropPrevented: ev.defaultPrevented };
}, [sel, b64]);
// On the log page: the browser must not open the file
console.log('drop on log page:', JSON.stringify(await dropOn('main')), 'still at', new URL(p.url()).pathname);
await p.click('#fab'); await p.waitForSelector('#form');
console.log('drop on photo box:', JSON.stringify(await dropOn('#drop')));
await sleep(2500);
console.log('drop on a heading:', JSON.stringify(await dropOn('h1')));
await p.waitForFunction(() => !/Reading|still to upload/.test(document.querySelector('#status').textContent), null, { timeout: 30000 }).catch(() => {});
console.log('photos in form:', await p.locator('#photos .ph').count(), '| notice:', (await p.textContent('#notice')).slice(0, 90));
await p.click('#save'); await p.waitForURL((u) => /\/h\/\d+/.test(u.pathname), { timeout: 15000 }).catch(() => {});
console.log('after save:', new URL(p.url()).pathname, '| photos on entry:', await p.locator('.gallery img').count());
await b.close();
