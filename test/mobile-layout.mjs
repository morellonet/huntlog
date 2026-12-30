// Cross-engine (WebKit + Chromium) responsive layout & truncation regression tests.
// Verifies native date/time inputs, sit duration (.sit-dur), cards, filter dates,
// /places table visibility on mobile, /place & /stats KPIs, and WCAG 2.2 AA a11y.
// Usage: node mobile-layout.mjs <base> <rw user:pass>
import { chromium, webkit } from 'playwright';
import fs from 'fs';

const base = process.argv[2];
const [user, pass] = process.argv[3].split(':');
const origin = new URL(base).origin;
const axePath = '/w/node_modules/axe-core/axe.min.js';
const axe = fs.existsSync(axePath) ? fs.readFileSync(axePath, 'utf8') : '';

let failed = 0;
const errs = [];
const rec = (name, ok, info = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`);
};

async function apiLogin() {
  const res = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ name: user, password: pass }),
  });
  if (!res.ok) throw new Error(`api login failed: ${res.status}`);
  return res.headers.get('set-cookie').split(';')[0];
}

async function createHunt(cookie, payload) {
  const res = await fetch(`${base}/api/hunts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`create hunt failed: ${res.status} ${await res.text()}`);
  return res.json();
}

async function deleteHunt(cookie, id) {
  await fetch(`${base}/api/hunts/${id}`, {
    method: 'DELETE',
    headers: { Origin: origin, Cookie: cookie },
  }).catch(() => {});
}

async function uiLogin(page) {
  await page.goto(`${base}/login`);
  await page.fill('#l-name', user);
  await page.fill('#l-pw', pass);
  await page.click('button[type=submit]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
  await page.waitForSelector('.logbar', { timeout: 15000 });
}

function evalGeometryHelpers() {
  return `
    const rectsOverlap = (a, b) => (
      a.left < b.right - 1 && a.right > b.left + 1 &&
      a.top < b.bottom - 1 && a.bottom > b.top + 1
    );
    const checkVisibleUnclipped = (el) => {
      if (!el) return { ok: false, reason: 'missing' };
      const r = el.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const sw = document.documentElement.scrollWidth;
      if (r.width <= 0 || r.height <= 0) return { ok: false, reason: 'zero-size', r };
      if (el.scrollWidth > el.clientWidth + 1) return { ok: false, reason: 'self-overflow', scrollW: el.scrollWidth, clientW: el.clientWidth };
      if (r.left < -1 || r.right > vw + 1) return { ok: false, reason: 'viewport-clip', r, vw };
      if (sw > vw + 1) return { ok: false, reason: 'page-hscroll', sw, vw };
      let p = el.parentElement;
      while (p) {
        const cs = getComputedStyle(p);
        if (['hidden', 'clip', 'auto', 'scroll'].includes(cs.overflowX)) {
          const pr = p.getBoundingClientRect();
          if (r.left < pr.left - 1 || r.right > pr.right + 1) {
            return { ok: false, reason: 'ancestor-clip:' + p.tagName + '.' + p.className, r, pr };
          }
        }
        p = p.parentElement;
      }
      return { ok: true, rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }, vw, sw };
    };
  `;
}

const MOBILE_VIEWPORTS = [
  { name: '320x568', width: 320, height: 568 },
  { name: '375x812', width: 375, height: 812 },
  { name: '390x844', width: 390, height: 844 },
];

const cookie = await apiLogin();
const createdIds = [];

try {
  const entryA = await createHunt(cookie, {
    kind: 'deer',
    noHarvest: true,
    harvestedAt: '2026-12-18T14:45',
    endedAt: '2026-12-18T17:36',
    stand: 'Test North Stand',
    property: 'Oak Creek Club',
    hunters: [{ name: 'Alex', isShooter: false }],
    sightings: [{ species: 'Doe', count: 1, seenAt: '16:10', notes: 'Stepped out along ridge edge' }],
  });
  createdIds.push(entryA.id);

  const entryB = await createHunt(cookie, {
    kind: 'deer',
    noHarvest: true,
    harvestedAt: '2026-12-17T22:30',
    endedAt: '2026-12-18T11:21',
    stand: 'Test North Stand',
    property: 'Oak Creek Club',
    hunters: [{ name: 'Alex', isShooter: false }],
    sightings: [],
  });
  createdIds.push(entryB.id);

  for (const [engineName, engineType] of [['webkit', webkit], ['chromium', chromium]]) {
    const browser = await engineType.launch();

    for (const vp of MOBILE_VIEWPORTS) {
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        isMobile: true,
        hasTouch: true,
      });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errs.push(`${engineName} ${vp.name} ${page.url()}: ${e.message}`));
      await uiLogin(page);

      // 1. Entry A edit (/h/<A>/edit): 2h 51m duration below #f-end, no overlap, inputs inside section
      await page.goto(`${base}/h/${entryA.id}/edit`);
      await page.waitForSelector('.sit-dur', { timeout: 15000 });
      const editARes = await page.evaluate(`(() => {
        ${evalGeometryHelpers()}
        const durEl = document.querySelector('.sit-dur');
        const endEl = document.querySelector('#f-end');
        const endField = endEl?.closest('.field');
        const atEl = document.querySelector('#f-at');
        const sec = endEl?.closest('section');
        const durCheck = checkVisibleUnclipped(durEl);
        const endR = endEl.getBoundingClientRect();
        const fieldR = endField.getBoundingClientRect();
        const durR = durEl.getBoundingClientRect();
        const atR = atEl.getBoundingClientRect();
        const secR = sec.getBoundingClientRect();
        const csEnd = getComputedStyle(endEl);
        return {
          text: durEl.textContent.trim(),
          durCheck,
          overlapEnd: rectsOverlap(endR, durR),
          overlapField: rectsOverlap(fieldR, durR),
          stackedBelow: durR.top >= endR.bottom - 1,
          atInsideSec: atR.left >= secR.left - 1 && atR.right <= secR.right + 1,
          endInsideSec: endR.left >= secR.left - 1 && endR.right <= secR.right + 1,
          minWidth: csEnd.minWidth,
          maxWidth: csEnd.maxWidth,
        };
      })()`);
      rec(
        `${engineName} ${vp.name}: edit A .sit-dur unclipped & stacked cleanly`,
        editARes.text === '2h 51m' && editARes.durCheck.ok && !editARes.overlapEnd && !editARes.overlapField &&
        editARes.stackedBelow && editARes.atInsideSec && editARes.endInsideSec &&
        editARes.minWidth === '0px' && editARes.maxWidth === '100%',
        JSON.stringify(editARes)
      );

      // 2. Entry A sighting details expanded: #sg-at-0 and #sg-note-0 unclipped & non-overlapping
      if ((await page.getAttribute('[data-sg-det="0"]', 'aria-expanded')) !== 'true') {
        await page.click('[data-sg-det="0"]');
      }
      await page.waitForSelector('#sg-at-0', { timeout: 5000 });
      const sightRes = await page.evaluate(`(() => {
        ${evalGeometryHelpers()}
        const tm = document.querySelector('#sg-at-0');
        const nt = document.querySelector('#sg-note-0');
        const card = tm?.closest('.sight-card');
        const tmR = tm.getBoundingClientRect();
        const ntR = nt.getBoundingClientRect();
        const cR = card.getBoundingClientRect();
        const vw = document.documentElement.clientWidth;
        const sw = document.documentElement.scrollWidth;
        return {
          overlap: rectsOverlap(tmR, ntR),
          tmCheck: checkVisibleUnclipped(tm),
          ntBoxOk: ntR.width > 0 && ntR.height > 0 && ntR.left >= cR.left - 1 && ntR.right <= cR.right + 1 && ntR.right <= vw + 1 && sw <= vw + 1,
          tmInCard: tmR.right <= cR.right + 1 && tmR.left >= cR.left - 1,
        };
      })()`);
      rec(
        `${engineName} ${vp.name}: sighting time/note fit without overlap`,
        !sightRes.overlap && sightRes.tmCheck.ok && sightRes.ntBoxOk && sightRes.tmInCard,
        JSON.stringify(sightRes)
      );

      // 3. Entry B edit (/h/<B>/edit): 12h 51m (next day) unclipped & non-overlapping
      await page.goto(`${base}/h/${entryB.id}/edit`);
      await page.waitForSelector('.sit-dur', { timeout: 15000 });
      const editBRes = await page.evaluate(`(() => {
        ${evalGeometryHelpers()}
        const durEl = document.querySelector('.sit-dur');
        const endEl = document.querySelector('#f-end');
        return {
          text: durEl.textContent.trim(),
          durCheck: checkVisibleUnclipped(durEl),
          overlap: rectsOverlap(endEl.getBoundingClientRect(), durEl.getBoundingClientRect()),
        };
      })()`);
      rec(
        `${engineName} ${vp.name}: edit B (next day) duration unclipped`,
        editBRes.text === '12h 51m (next day)' && editBRes.durCheck.ok && !editBRes.overlap,
        JSON.stringify(editBRes)
      );

      // 4. Mobile log card & filter sheet From/To date inputs (only full pass on 375x812 + 320x568 + 390x844)
      await page.goto(`${base}/?nh=all`);
      await page.waitForSelector(`a[href="/h/${entryA.id}"] .card-dur`, { timeout: 15000 });
      const cardRes = await page.evaluate(`((id) => {
        ${evalGeometryHelpers()}
        const cardDur = document.querySelector('a[href="/h/' + id + '"] .card-dur');
        return {
          text: cardDur?.textContent.trim() || '',
          check: checkVisibleUnclipped(cardDur),
        };
      })(${entryA.id})`);
      rec(
        `${engineName} ${vp.name}: mobile log card shows full duration`,
        cardRes.text === '2h 51m' && cardRes.check.ok,
        JSON.stringify(cardRes)
      );

      await page.click('#openfilters');
      await page.waitForSelector('.sheet input[data-d="from"]', { timeout: 5000 });
      const filterRes = await page.evaluate(`(() => {
        ${evalGeometryHelpers()}
        const fromEl = document.querySelector('.sheet input[data-d="from"]');
        const toEl = document.querySelector('.sheet input[data-d="to"]');
        const sheet = document.querySelector('.sheet');
        const fR = fromEl.getBoundingClientRect(), tR = toEl.getBoundingClientRect(), sR = sheet.getBoundingClientRect();
        return {
          overlap: rectsOverlap(fR, tR),
          fromCheck: checkVisibleUnclipped(fromEl),
          toCheck: checkVisibleUnclipped(toEl),
          inSheet: fR.right <= sR.right + 1 && tR.right <= sR.right + 1,
        };
      })()`);
      rec(
        `${engineName} ${vp.name}: filter From/To dates unclipped & non-overlapping`,
        !filterRes.overlap && filterRes.fromCheck.ok && filterRes.toCheck.ok && filterRes.inSheet,
        JSON.stringify(filterRes)
      );

      if (vp.name === '375x812') {
        // 5. Detail eyebrow duration
        await page.goto(`${base}/h/${entryA.id}`);
        await page.waitForSelector('article.detail .eyebrow', { timeout: 15000 });
        const detRes = await page.evaluate(() => ({
          eyebrow: document.querySelector('article.detail .eyebrow')?.textContent || '',
          sw: document.documentElement.scrollWidth,
          vw: document.documentElement.clientWidth,
        }));
        rec(
          `${engineName} 375x812: detail eyebrow includes 2h 51m without scroll`,
          detRes.eyebrow.includes('2h 51m') && detRes.sw <= detRes.vw + 1,
          detRes.eyebrow
        );

        // 6. /places visible on mobile
        await page.goto(`${base}/places`);
        await page.waitForSelector('table.places', { timeout: 15000 });
        const placesRes = await page.evaluate(() => {
          const tbl = document.querySelector('table.places');
          return {
            w: tbl?.offsetWidth || 0,
            h: tbl?.offsetHeight || 0,
            sw: document.documentElement.scrollWidth,
            vw: document.documentElement.clientWidth,
          };
        });
        rec(
          `${engineName} 375x812: /places table visible on mobile`,
          placesRes.w > 0 && placesRes.h > 0 && placesRes.sw <= placesRes.vw + 1,
          JSON.stringify(placesRes)
        );

        // 7. /place & /stats KPI overflow checks
        for (const p of [`/place?name=${encodeURIComponent('Test North Stand')}`, '/stats?nh=all']) {
          await page.goto(`${base}${p}`);
          await page.waitForSelector('.kpi b', { timeout: 15000 });
          const kpiRes = await page.evaluate(() => {
            const bad = [];
            for (const b of document.querySelectorAll('.kpi b')) {
              const card = b.closest('.kpi');
              if (b.scrollWidth > card.clientWidth + 1 || b.scrollWidth > b.clientWidth + 1) {
                bad.push({ text: b.textContent, bsw: b.scrollWidth, bcw: b.clientWidth, kcw: card.clientWidth });
              }
            }
            return { bad, sw: document.documentElement.scrollWidth, vw: document.documentElement.clientWidth };
          });
          rec(
            `${engineName} 375x812: KPIs fit cleanly on ${p.split('?')[0]}`,
            kpiRes.bad.length === 0 && kpiRes.sw <= kpiRes.vw + 1,
            JSON.stringify(kpiRes)
          );
        }
      }

      await ctx.close();
    }

    // 8. Desktop layout verification (side-by-side .sit-dur + table duration)
    const dctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const dpage = await dctx.newPage();
    dpage.on('pageerror', (e) => errs.push(`${engineName} desktop ${dpage.url()}: ${e.message}`));
    await uiLogin(dpage);
    await dpage.goto(`${base}/h/${entryA.id}/edit`);
    await dpage.waitForSelector('.sit-dur', { timeout: 15000 });
    const dEdit = await dpage.evaluate(`(() => {
      ${evalGeometryHelpers()}
      const durEl = document.querySelector('.sit-dur');
      const endEl = document.querySelector('#f-end');
      const durR = durEl.getBoundingClientRect();
      const endR = endEl.getBoundingClientRect();
      return {
        text: durEl.textContent.trim(),
        durCheck: checkVisibleUnclipped(durEl),
        overlap: rectsOverlap(endR, durR),
        sideBySide: durR.left >= endR.right - 1,
      };
    })()`);
    rec(
      `${engineName} desktop: .sit-dur renders side-by-side cleanly`,
      dEdit.text === '2h 51m' && dEdit.durCheck.ok && !dEdit.overlap && dEdit.sideBySide,
      JSON.stringify(dEdit)
    );

    await dpage.goto(`${base}/?nh=all`);
    await dpage.waitForSelector(`tr[data-id="${entryA.id}"]`, { timeout: 15000 });
    const rowText = await dpage.textContent(`tr[data-id="${entryA.id}"]`);
    rec(`${engineName} desktop: log table includes 2h 51m duration`, rowText.includes('2h 51m'), rowText.slice(0, 80));

    // Photo thumbnail regression across 1024x800 and 1280x800 when toggling Hide no-harvest.
    const waitAndCheckThumbs = async (expectNoHarvRows) => {
      await dpage.waitForSelector('table.log tbody tr img.tthumb', { timeout: 15000 });
      // Scroll the first photo row into view so lazy-loaded thumbnails decode in WebKit even
      // when earlier tests inserted photo-less entries at the top of the table.
      await dpage.evaluate(() => {
        document.querySelector('table.log tbody tr img.tthumb')?.scrollIntoView({ block: 'center' });
      });
      await dpage.waitForFunction(() => {
        const imgs = [...document.querySelectorAll('table.log tbody tr img.tthumb')];
        return imgs.length > 0 && imgs.slice(0, 3).every((img) => img.complete && img.naturalWidth > 0);
      }, null, { timeout: 15000 });

      const res = await dpage.evaluate(({ idA, idB, expectNoHarv }) => {
        const rows = [...document.querySelectorAll('table.log tbody tr')];
        const imgs = [...document.querySelectorAll('table.log tbody tr img.tthumb')].slice(0, 10);
        const badImgs = [];
        imgs.forEach((img, idx) => {
          const r = img.getBoundingClientRect();
          const td = img.closest('td.tthumb-col');
          const tdr = td ? td.getBoundingClientRect() : null;
          const needLoaded = idx < 3;
          if ((needLoaded && (!img.complete || img.naturalWidth <= 0)) || r.width < 55 || r.width > 57 || r.height < 41 || r.height > 43 || !tdr || tdr.width < 75) {
            badImgs.push({
              src: img.getAttribute('src'),
              complete: img.complete,
              natW: img.naturalWidth,
              w: Math.round(r.width * 10) / 10,
              h: Math.round(r.height * 10) / 10,
              tdW: tdr ? Math.round(tdr.width * 10) / 10 : null,
            });
          }
        });
        const rowA = document.querySelector(`table.log tbody tr[data-id="${idA}"]`);
        const rowB = document.querySelector(`table.log tbody tr[data-id="${idB}"]`);
        const noHarvCheck = [rowA, rowB].map((tr, i) => {
          if (!tr) return { idx: i, present: false };
          const td = tr.querySelector('td.tthumb-col');
          const tdr = td ? td.getBoundingClientRect() : null;
          return {
            idx: i,
            present: true,
            hasImg: !!tr.querySelector('td.tthumb-col img'),
            tdW: tdr ? Math.round(tdr.width * 10) / 10 : null,
          };
        });
        const noHarvOk = expectNoHarv
          ? noHarvCheck.every((x) => x.present && !x.hasImg && x.tdW >= 75)
          : noHarvCheck.every((x) => !x.present);
        return { rows: rows.length, checkedImgs: imgs.length, badImgs, noHarvCheck, noHarvOk };
      }, { idA: entryA.id, idB: entryB.id, expectNoHarv: expectNoHarvRows });

      await dpage.evaluate(() => {
        const tw = document.querySelector('.tablewrap');
        if (tw) tw.scrollTop = 0;
        window.scrollTo(0, 0);
      });
      return res;
    };

    for (const vp of [
      { name: '1024x800', width: 1024, height: 800 },
      { name: '1280x800', width: 1280, height: 800 },
      { name: '1440x900', width: 1440, height: 900 },
    ]) {
      await dpage.setViewportSize({ width: vp.width, height: vp.height });
      await dpage.goto(`${base}/`);

      const beforeRes = await waitAndCheckThumbs(false);
      rec(
        `${engineName} desktop ${vp.name}: thumbnails 56x42 with Hide no-harvest ON`,
        beforeRes.checkedImgs > 0 && beforeRes.badImgs.length === 0 && beforeRes.noHarvOk,
        JSON.stringify(beforeRes)
      );

      const layoutRes = await dpage.evaluate(() => {
        const fBtn = document.querySelector('#openfilters');
        const nhBtn = document.querySelector('#toggle-nh');
        const firstPill = document.querySelector('#q-recent .ac-pill');
        const tw = document.querySelector('.tablewrap');
        const tbl = document.querySelector('table.log');
        if (!fBtn || !nhBtn || !tw || !tbl) return { ok: false, reason: 'missing' };
        const fR = fBtn.getBoundingClientRect();
        const nhR = nhBtn.getBoundingClientRect();
        const pillR = firstPill ? firstPill.getBoundingClientRect() : null;
        const headers = [...tbl.querySelectorAll('thead th')].map((th) => th.innerText.trim().toLowerCase());
        const noRackSpread = !headers.includes('rack') && !headers.includes('spread');
        const noHorizScroll = tbl.scrollWidth <= tw.clientWidth + 1;
        const belowSearch = nhR.top >= fR.bottom - 1;
        const leftOfPills = !pillR || (nhR.left < pillR.left && Math.abs(nhR.top - pillR.top) <= 6);
        return {
          ok: noRackSpread && noHorizScroll && belowSearch && leftOfPills,
          noRackSpread,
          noHorizScroll,
          belowSearch,
          leftOfPills,
          tblW: Math.round(tbl.scrollWidth),
          wrapW: Math.round(tw.clientWidth),
          headers,
        };
      });
      rec(
        `${engineName} desktop ${vp.name}: no horizontal table scroll, Rack/Spread omitted, Hide no-harvest leftmost in suggested filters row`,
        layoutRes.ok,
        JSON.stringify(layoutRes)
      );

      await dpage.click('#toggle-nh');
      await dpage.waitForSelector(`table.log tbody tr[data-id="${entryA.id}"]`, { timeout: 10000 });
      const afterOffRes = await waitAndCheckThumbs(true);
      rec(
        `${engineName} desktop ${vp.name}: thumbnails stay 56x42 & no-harvest rows empty with Hide no-harvest OFF`,
        afterOffRes.checkedImgs > 0 && afterOffRes.badImgs.length === 0 && afterOffRes.noHarvOk,
        JSON.stringify(afterOffRes)
      );

      await dpage.click('#toggle-nh');
      await dpage.waitForFunction((idA) => !document.querySelector(`table.log tbody tr[data-id="${idA}"]`), entryA.id, { timeout: 10000 });
      const afterOnRes = await waitAndCheckThumbs(false);
      rec(
        `${engineName} desktop ${vp.name}: thumbnails stay 56x42 after Hide no-harvest ON again`,
        afterOnRes.checkedImgs > 0 && afterOnRes.badImgs.length === 0 && afterOnRes.noHarvOk,
        JSON.stringify(afterOnRes)
      );
    }

    // Verify onX-style SVG waypoint pins render on /places map (not collapsed white blips).
    await dpage.goto(`${base}/places`);
    await dpage.waitForSelector('#pmap .wptwrap .wpt-pin svg', { timeout: 15000 });
    const pinRes = await dpage.evaluate(() => {
      const pins = [...document.querySelectorAll('#pmap .wptwrap .wpt-pin')];
      const bad = [];
      for (const pin of pins.slice(0, 10)) {
        const r = pin.getBoundingClientRect();
        const body = pin.querySelector('path.wpt-body');
        if (r.width < 22 || r.height < 28 || !body) {
          bad.push({ w: r.width, h: r.height, hasBody: !!body });
        }
      }
      return { count: pins.length, bad };
    });
    rec(
      `${engineName} desktop: /places waypoint map markers render as full onX-style SVG pins`,
      pinRes.count > 0 && pinRes.bad.length === 0,
      JSON.stringify(pinRes)
    );
    await dctx.close();

    // 9. WCAG 2.2 AA axe-core checks on Chromium mobile (light + dark) for edit & /places
    if (engineName === 'chromium' && axe) {
      for (const scheme of ['light', 'dark']) {
        const actx = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, colorScheme: scheme, bypassCSP: true });
        const apage = await actx.newPage();
        await uiLogin(apage);

        await apage.goto(`${base}/h/${entryA.id}/edit`);
        await apage.waitForSelector('[data-sg-det="0"]', { timeout: 15000 });
        if ((await apage.getAttribute('[data-sg-det="0"]', 'aria-expanded')) !== 'true') {
          await apage.click('[data-sg-det="0"]');
        }
        await apage.waitForSelector('#sg-at-0', { timeout: 5000 });
        await apage.addScriptTag({ content: axe });
        const editAxe = await apage.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] })).violations.map((v) => `${v.impact} ${v.id}`));
        rec(`chromium mobile-${scheme}: /h/:id/edit axe clean`, editAxe.length === 0, editAxe.join(', '));

        await apage.goto(`${base}/places`);
        await apage.waitForSelector('table.places', { timeout: 15000 });
        await apage.addScriptTag({ content: axe });
        const placesAxe = await apage.evaluate(async () => (await axe.run(
          { exclude: [['#pmap']] },
          { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice'] }
        )).violations.map((v) => `${v.impact} ${v.id}`));
        rec(`chromium mobile-${scheme}: /places axe clean`, placesAxe.length === 0, placesAxe.join(', '));
        await actx.close();
      }
    }

    await browser.close();
  }
} finally {
  for (const id of createdIds) await deleteHunt(cookie, id);
}

rec('no unexpected page errors', errs.length === 0, errs.join('; '));
process.exit(failed ? 1 : 0);
