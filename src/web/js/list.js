// The log: Time Machine presets, search, filters, sortable cards/table.
import { store } from './api.js';
import { attachAutocomplete } from './autocomplete.js';
import { buildSuggestedFilters, isSuggestionActive, toggleSuggestion, recordFilterUsage } from './suggestions.js';
import { html, raw, $, $$, debounce, toast, fmtDate, fmtTime, num, compass, windArrow, moonSvg, icon, titleOf, shooterOf,
  placeOf, trendArrow, seasonOf, seasonLabel, catchTotal, catchSummary, KINDS, KIND, kindIcon, isCatch, bagTotal, upgradeKind,
  durationMin, fmtDuration } from './util.js';
import { readFilters, writeFilters, matches, sortHunts, SORTS, presets, applyPreset, presetActive, describe,
  removeFilter, MOONS, CONDS, COMPASS, TRENDS } from './filters.js';

const PAGE = 60;

export async function render(main, { app }) {
  main.innerHTML = '<p class="loading">Loading the log…</p>';
  const fromMemory = !!store.hunts;
  // Offline with no saved copy of the log: still show what's waiting to upload.
  let noCopy = false;
  const hunts = await store.loadHunts().catch((err) => {
    if (err.status !== 0) throw err;
    noCopy = true;
    return [];
  });
  const anon = !!(app.me.user && app.me.user.anonymous);
  let f = readFilters();
  let shown = PAGE;
  let today = store.today;
  let observer;
  // Only the layout that's showing is built (cards or table), halving the DOM.
  const wide = matchMedia('(min-width: 960px)');
  const relayout = () => draw();
  // Sorting is the table's column headers. Cards (phones) stay newest first, and a
  // guest never sorts by a column they can't see (a shared link may carry one).
  const MEMBER_SORTS = ['place', 'weapon', 'weight', 'points', 'rack', 'spread'];
  const sortKey = () => (wide.matches && SORTS[f.sort] && !(anon && MEMBER_SORTS.includes(f.sort)) ? f.sort : 'date');
  const sorted = (list) => sortHunts(list, sortKey(), sortKey() === f.sort ? f.dir_ : undefined);
  wide.addEventListener('change', relayout);

  main.innerHTML = html`
  <div class="wrap">
    <h1 class="sr">Hunt Log</h1>
    <section class="outbox panel" id="outbox" aria-labelledby="ob-h" hidden></section>
    <div class="logbar">
      <div class="tm-strip">
        <div class="tm-label"><h2>Time Machine</h2><span class="eyebrow">same time, other seasons</span></div>
        <div class="chips" id="tm" role="group" aria-label="Time Machine"></div>
        <div class="chips" id="wx" role="group" aria-label="Condition presets"></div>
      </div>
      <div class="searchcol">
        <div class="searchrow">
          <label class="sr" for="q">Search the log</label>
          <input id="q" class="search" type="search" placeholder="${anon ? 'Search species, hunter, notes…' : 'Search species, hunter, stand, notes…'}" autocomplete="off" enterkeyhint="search">
          <button class="btn" type="button" id="openfilters">${icon('filter')}<span>Filters</span></button>
        </div>
        <div class="quickfilters" id="quickfilters">
          ${!anon ? html`<div class="nhslot" id="nhbar"></div>` : ''}
          <div id="q-recent" class="ac-pills" role="group" aria-label="Suggested filters" hidden></div>
        </div>
      </div>
    </div>
    <div class="active-filters" id="active"></div>
    <div class="resultline">
      <span id="count" aria-live="polite"></span>
      ${app.me.user && !app.me.user.anonymous ? html`<details class="export">
        <summary>${icon('share')}Export</summary>
        <div class="exportmenu">
          <p class="hint">The entries shown (with these filters):</p>
          <button type="button" class="btn small" data-export="csv">Spreadsheet (CSV)</button>
          <button type="button" class="btn small" data-export="gpx">onX waypoints (GPX)</button>
          <hr class="menu-sep">
          <p class="hint">Everything in this log (with photos):</p>
          <button type="button" class="btn small primary" data-export="takeout">Full archive (Takeout ZIP)</button>
        </div>
      </details>` : ''}
    </div>
    <ul class="cards" id="cards"></ul>
    <div class="tablewrap"><table class="log" id="table"></table></div>
    <div class="more" id="more" hidden><button class="btn" type="button">Show more</button></div>
  </div>`.s;

  const q = $('#q', main);
  q.value = f.q || '';

  let suggData = !anon ? (store.suggest || null) : null;
  function searchItems() {
    const out = new Map();
    const add = (val, meta, extra = '', filterType = 'q') => {
      const v = String(val || '').trim();
      if (!v) return;
      const k = v.toLowerCase();
      if (!out.has(k)) out.set(k, { value: v, label: v, meta, filterType, searchText: extra ? `${v} ${extra}` : v });
    };
    if (!anon) {
      const stands = [...(suggData?.stands || [])].sort((a, b) => (!!a.landmark - !!b.landmark) || a.stand.localeCompare(b.stand));
      for (const s of stands) add(s.stand, s.icon || (s.landmark ? 'Landmark' : s.waypoint ? 'onX' : 'Stand'), [s.folder, s.area].filter(Boolean).join(' '), 'stand');
      for (const s of suggData?.stand || []) add(s, 'Stand', '', 'stand');
      for (const h of hunts) add(h.stand, 'Stand', '', 'stand');
      for (const n of suggData?.hunters || []) add(n, 'Hunter', '', 'hunter');
      for (const h of hunts) for (const x of h.hunters || []) add(x.name, 'Hunter', '', 'hunter');
      for (const list of Object.values(suggData?.species || {})) for (const sp of list || []) add(sp, 'Species', '', 'species');
      for (const sp of suggData?.sightingSpecies || []) add(sp, 'Species', '', 'species');
      for (const h of hunts) {
        add(h.species, 'Species', '', 'species');
        for (const b of h.bag || []) add(b.species, 'Species', '', 'species');
        for (const sg of h.sightings || []) add(sg.species, 'Species', '', 'species');
      }
      for (const a of suggData?.area || []) add(a, 'Area', '', 'q');
      for (const h of hunts) add(h.area, 'Area', '', 'q');
      for (const p of suggData?.property || []) add(p, 'Property', '', 'q');
      for (const h of hunts) add(h.property, 'Property', '', 'q');
      for (const w of suggData?.weapon || []) add(w, 'Weapon', '', 'weapon');
      for (const h of hunts) { add(h.weapon, 'Weapon', '', 'weapon'); add(h.weaponType, 'Weapon', '', 'wtype'); }
    } else {
      // Anonymous visitors: only fields already visible in the redacted hunts list.
      for (const h of hunts) {
        add(h.species, 'Species', '', 'species');
        for (const b of h.bag || []) add(b.species, 'Species', '', 'species');
        for (const x of h.hunters || []) add(x.name, 'Hunter', '', 'hunter');
        add(h.weather?.conditions, 'Sky', '', 'q');
        add(h.weather?.moonName, 'Moon', '', 'q');
      }
    }
    return [...out.values()];
  }

  function renderSuggestedPills() {
    const el = $('#q-recent', main);
    if (!el) return;
    const items = buildSuggestedFilters({ hunts, suggData, anon, max: 7 });
    if (!items.length) {
      el.innerHTML = '';
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.innerHTML = items.map((it, i) => {
      const pressed = isSuggestionActive(f, it);
      return html`<button type="button" class="ac-pill" data-sf-idx="${i}" aria-pressed="${String(pressed)}" title="${it.label}">${it.label}</button>`.s;
    }).join('');
    el.querySelectorAll('[data-sf-idx]').forEach((btn) => {
      btn.onclick = () => {
        const chosen = items[+btn.dataset.sfIdx];
        if (!chosen) return;
        const wasActive = isSuggestionActive(f, chosen);
        if (!wasActive) recordFilterUsage(anon, chosen);
        const next = toggleSuggestion(f, chosen);
        if (chosen.type === 'q') q.value = next.q || '';
        update(next);
      };
    });
  }

  const qAc = attachAutocomplete(q, {
    label: 'Log search',
    getItems: searchItems,
    getRecent: () => [],
    browseButton: !anon,
    browseTitle: (shown, total, query) => (!anon
      ? (query ? `${shown} matches` : `${total} searchable stands, hunters & species`)
      : (query ? `${shown} matches` : '')),
    onSelect: (item) => {
      recordFilterUsage(anon, { type: item.filterType || 'q', value: item.value, label: item.label });
      const next = { ...f, q: item.value };
      update(next);
    },
  });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && q.value.trim()) {
      recordFilterUsage(anon, { type: 'q', value: q.value.trim(), label: q.value.trim() });
      renderSuggestedPills();
    }
  });
  q.addEventListener('blur', () => {
    const v = q.value.trim();
    if (v) {
      recordFilterUsage(anon, { type: 'q', value: v, label: v });
      renderSuggestedPills();
    }
  });
  if (!anon && !suggData) {
    store.loadSuggest().then((s) => {
      if (!main.isConnected) return;
      suggData = s;
      qAc.refresh();
      renderSuggestedPills();
    }).catch(() => {});
  }

  // Export the entries the filters show (loaded on demand; works offline).
  $$('[data-export]', main).forEach((b) => (b.onclick = async () => {
    const details = b.closest('details');
    if (b.dataset.export === 'takeout') {
      details.open = false;
      const t = await import('./takeout.js');
      t.openTakeoutSheet({ triggerEl: details.querySelector('summary') });
      return;
    }
    const shownNow = sorted(hunts.filter((h) => matches(h, f)));
    const ex = await import('./export.js');
    if (b.dataset.export === 'csv') {
      toast(`Exported ${ex.exportCSV(shownNow, app.me?.validationLabel)} entries as a spreadsheet.`);
    } else {
      const r = ex.exportGPX(shownNow);
      toast(`Exported ${r.written} entries as waypoints${r.skipped ? ` (${r.skipped} without a location left out)` : ''}. In the onX Web Map: My Content, Import.`);
    }
    details.open = false;
  }));

  const update = (next, { keepPage } = {}) => {
    f = next;
    if (!keepPage) shown = PAGE;
    app.setQuery(writeFilters(f));
    draw();
  };

  q.addEventListener('input', debounce(() => {
    const next = { ...f };
    if (q.value.trim()) next.q = q.value.trim(); else delete next.q;
    update(next);
  }, 200));
  $('#openfilters', main).onclick = () => openSheet(hunts, f, update, anon);
  $('#more button', main).onclick = () => { shown += PAGE; draw(); };

  function drawPresets() {
    const list = presets(today);
    const chip = (p) => html`<button type="button" class="chip${p.group === 'tm' ? ' tm' : ''}" aria-pressed="${String(presetActive(f, p))}" data-preset="${p.key}" title="${p.title || ''}">${p.moon != null ? moonSvg(p.moon) : ''}${p.label}</button>`;
    $('#tm', main).innerHTML = html`${list.filter((p) => p.group === 'tm').map(chip)}
      <button type="button" class="chip tm" id="pickdate">${icon('clock')}Pick a date…</button>
      <input type="date" id="datepick" class="sr" tabindex="-1" aria-label="Show this week of the year, any season">`.s;
    $('#wx', main).innerHTML = list.filter((p) => p.group === 'wx').map((p) => chip(p).s).join('');
    $$('[data-preset]', main).forEach((b) => (b.onclick = () => update(applyPreset(f, list.find((p) => p.key === b.dataset.preset)))));
    const dp = $('#datepick', main);
    $('#pickdate', main).onclick = () => { try { dp.showPicker(); } catch { dp.classList.remove('sr'); dp.focus(); } };
    dp.onchange = () => {
      if (!dp.value) return;
      const next = applyPreset(f, { key: '__none', set: {} });
      update({ ...next, around: dp.value.slice(5) });
    };
    return list;
  }

  function draw() {
    const list = drawPresets();
    const nhBar = $('#nhbar', main);
    if (nhBar) {
      const nhTotal = hunts.filter((h) => h.noHarvest).length;
      const hiding = !f.nh;
      nhBar.innerHTML = html`<button type="button" class="chip nh-pill" id="toggle-nh" aria-pressed="${String(hiding)}">Hide no-harvest${nhTotal ? ` (${nhTotal})` : ''}</button>`.s;
      $('#toggle-nh', nhBar).onclick = () => {
        const next = { ...f };
        if (next.nh) delete next.nh; else { delete next.rec; next.nh = 'all'; }
        update(next);
      };
    }
    renderSuggestedPills();
    const result = sorted(hunts.filter((h) => matches(h, f)));
    const chips = describe(f, list);
    $('#active', main).innerHTML = chips.length
      ? html`${chips.map((c, i) => html`<button type="button" class="chip on" data-i="${i}" aria-label="Remove filter ${c.label}">${c.label} <span class="x" aria-hidden="true">×</span></button>`)}
        <button type="button" class="linkbtn" id="clearall">Clear all</button>`.s
      : '';
    $$('#active [data-i]', main).forEach((b) => (b.onclick = () => update(removeFilter(f, chips[+b.dataset.i]))));
    const ca = $('#clearall', main);
    if (ca) ca.onclick = () => { q.value = ''; update(f.sort ? { sort: f.sort, dir_: f.dir_ } : {}); };
    const nf = chips.length;
    $('#openfilters span', main).textContent = nf ? `Filters (${nf})` : 'Filters';

    $('#count', main).textContent = `${result.length} ${result.length === 1 ? 'entry' : 'entries'}` +
      (result.length ? tally(result).map((t) => ' · ' + t).join('') : '');

    const page = result.slice(0, shown);
    if (wide.matches) {
      $('#cards', main).innerHTML = '';
      drawTable(page);
    } else {
      $('#table', main).innerHTML = '';
      $('#cards', main).innerHTML = page.length ? page.map((h) => card(h, anon)).join('') :
        html`<li class="empty">${noCopy ? 'No signal, and this phone has no saved copy of the log yet. It will load when you have signal.' : hunts.length ? 'No entries match these filters.' : 'No entries yet.'}</li>`.s;
    }
    $('#more', main).hidden = result.length <= shown;
  }

  function drawTable(page) {
    // Rack and Spread live in Entry Detail, Filters, Stats, and Exports; secondary
    // columns progressively appear with viewport width so desktop/landscape never scrolls horizontally.
    const cols = [
      ...(anon ? [] : [['', null, 'tthumb-col']]),
      ['Date', 'date', ''],
      ['Harvest', 'what', ''],
      ['Taken by', 'shooter', ''],
      ...(anon ? [] : [
        ['Stand', 'place', ''],
        ['Weapon', 'weapon', 'col-w1120'],
        ['Weight', 'weight', 'col-w1260'],
        ['Pts', 'points', 'col-w1260'],
      ]),
      ['Temp', 'temp', ''],
      ['Wind', 'wind', ''],
      ['Pressure', 'pressure', anon ? '' : 'col-w1400'],
      ['Sky', 'cond', anon ? '' : 'col-w1120'],
      ['Moon', 'moon', ''],
    ];
    const sk = sortKey();
    const desc = sk === f.sort && f.dir_ ? f.dir_ === 'desc' : !!SORTS[sk].desc;
    const head = cols.map(([label, key, cls]) => key
      ? html`<th scope="col" class="${cls}" ${raw(key === sk ? `aria-sort="${desc ? 'descending' : 'ascending'}"` : '')}><button type="button" data-sort="${key}">${label}</button></th>`
      : html`<th scope="col" class="tthumb-col"><span class="sr">Photo</span></th>`);
    const rows = page.map((h) => {
      const w = h.weather;
      const ph = h.photos[0];
      const dur = fmtDuration(durationMin(h));
      return html`<tr data-id="${h.id}">
        ${anon ? '' : html`<td class="tthumb-col">${ph ? html`<img class="tthumb" src="/photos/${ph.id}/small" alt="" loading="lazy" width="56" height="42">` : ''}</td>`}
        <td><a href="/h/${h.id}" data-link>${fmtDate(h.harvestedAt)}</a><br><span class="muted">${fmtTime(h.harvestedAt)}${dur ? ` · ${dur}` : ''}</span></td>
        <td class="what wrap">${titleOf(h)} ${h.noHarvest ? raw('<span class="noharv">No harvest</span>') : ''} ${h.notRecovered ? raw('<span class="unrec">Not recovered</span>') : ''} ${h.isSample ? raw('<span class="sample">sample</span>') : ''}</td>
        <td>${shooterOf(h)}${h.hunters.length > 1 ? ` +${h.hunters.length - 1}` : ''}</td>
        ${anon ? '' : html`<td class="wrap">${placeOf(h)}</td>
        <td class="wrap col-w1120">${[h.weaponType, h.weapon].filter(Boolean).join(' · ')}</td>
        <td class="num col-w1260">${h.weightLb != null ? num(h.weightLb) + ' lb' : ''}</td>
        <td class="num col-w1260">${num(h.points)}</td>`}
        <td class="num">${w.tempF != null ? num(w.tempF) + '°' : ''}</td>
        <td>${w.windMph != null ? html`${windArrow(w.windDir)} ${compass(w.windDir)} ${num(w.windMph)}` : ''}</td>
        <td class="num ${anon ? '' : 'col-w1400'}">${w.pressureInHg != null ? num(w.pressureInHg, 2) + ' ' + trendArrow(w.pressureTrend) : ''}</td>
        <td class="${anon ? '' : 'col-w1120'}">${w.conditions}</td>
        <td>${moonSvg(w.moonPhase)} <span class="sr">${w.moonName}</span>${w.moonIllum != null ? ` ${w.moonIllum}%` : ''}</td>
      </tr>`;
    });
    const t = $('#table', main);
    t.innerHTML = html`<thead><tr>${head}</tr></thead><tbody>${rows}</tbody>`.s;
    $$('[data-sort]', t).forEach((b) => (b.onclick = () => {
      const key = b.dataset.sort;
      const cur = sortKey();
      const curDesc = cur === f.sort && f.dir_ ? f.dir_ === 'desc' : !!SORTS[cur].desc;
      const next = { ...f, sort: key };
      next.dir_ = key === cur ? (curDesc ? 'asc' : 'desc') : (SORTS[key].desc ? 'desc' : 'asc');
      update(next, { keepPage: true });
    }));
    $$('tbody tr', t).forEach((tr) => (tr.onclick = (e) => { if (!e.target.closest('a')) app.navigate('/h/' + tr.dataset.id); }));
  }

  draw();

  // --- entries saved on this phone, waiting to upload ---------------------------
  let obUrls = [];
  async function drawOutbox() {
    const ob = self.HLOutbox;
    const box = $('#outbox', main);
    if (!ob || !box) return;
    const recs = await ob.all().catch(() => []);
    obUrls.forEach((u) => URL.revokeObjectURL(u)); obUrls = [];
    box.hidden = !recs.length;
    if (!recs.length) { box.innerHTML = ''; return; }
    const offline = !navigator.onLine;
    box.innerHTML = html`
      <div class="ob-head"><h2 id="ob-h">Waiting to upload (${recs.length})</h2>
        <button type="button" class="btn small primary" id="ob-sync" ${raw(offline ? 'disabled' : '')}>Upload now</button></div>
      <p class="hint">${offline ? 'No signal. These are saved on this phone and upload when there\'s signal and the app is open.'
        : 'Saved on this phone. They upload automatically while the app is open.'}</p>
      <ul class="cards">${recs.map((r) => {
        const fake = upgradeKind({ ...r.body, bag: r.body.bag || [], catch: r.body.catch || [], hunters: r.body.hunters || [] });
        const blob = (r.photos.find((p) => p.blob) || {}).blob;
        const url = blob ? URL.createObjectURL(blob) : '';
        if (url) obUrls.push(url);
        const n = r.photos.length;
        return html`<li class="card"><div class="pcard">
          ${url ? html`<img class="thumb" src="${url}" alt="" width="96" height="96">` : html`<span class="thumb nothumb">${kindIcon(fake.kind)}</span>`}
          <span class="body">
            <span class="top"><span class="title">${titleOf(fake)}</span><span class="date">${fmtDate(r.body.harvestedAt)}</span></span>
            <span class="sub">${n} photo${n === 1 ? '' : 's'}${r.body.stand ? ' · ' + r.body.stand : ''}${r.body.noHarvest ? raw(' <span class="noharv">no harvest</span>') : ''}</span>
            <span class="${r.state === 'error' ? 'error' : 'muted'} obstate">${r.state === 'error' ? r.error : (r.error || 'Waiting to upload')}</span>
            <span class="actions">
              ${r.state === 'error' ? html`<button type="button" class="btn small" data-ob-retry="${r.clientId}">Try again</button>` : ''}
              <a class="btn small" href="/new?outbox=${encodeURIComponent(r.clientId)}" data-link>Edit</a>
              <button type="button" class="btn small danger" data-ob-del="${r.clientId}">Delete</button>
            </span>
          </span></div></li>`;
      })}</ul>`.s;
    const s = $('#ob-sync', box);
    if (s) s.onclick = () => { s.disabled = true; s.textContent = 'Uploading…'; ob.sync().catch(() => {}); };
    $$('[data-ob-retry]', box).forEach((b) => (b.onclick = () => ob.retry(b.dataset.obRetry).catch(() => {})));
    $$('[data-ob-del]', box).forEach((b) => (b.onclick = async () => {
      if (!confirm('Delete this saved entry and its photos from the phone? It hasn\'t been uploaded, so it will be gone.')) return;
      await ob.remove(b.dataset.obDel);
      app.updateBadge();
      drawOutbox();
    }));
  }
  const onOutbox = (e) => {
    drawOutbox();
    if (e.detail.type === 'uploaded') {
      store.loadHunts(true).then((fresh) => {
        if (main.isConnected) { hunts.splice(0, hunts.length, ...fresh); store.hunts = hunts; draw(); }
      }).catch(() => {});
    }
  };
  window.addEventListener('hl-outbox', onOutbox);
  window.addEventListener('online', drawOutbox);
  window.addEventListener('offline', drawOutbox);
  drawOutbox();

  // Auto "show more" as the user scrolls.
  if ('IntersectionObserver' in window) {
    observer = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting) && !$('#more', main).hidden) { shown += PAGE; draw(); }
    }, { rootMargin: '600px' });
    observer.observe($('#more', main));
  }

  // Today's conditions arrive later; presets update when they do.
  if (!today) {
    store.loadToday().then((t) => { today = t; drawPresets(); }).catch(() => {});
  }
  // A list kept in memory may be stale (weather fills in later); refresh it quietly.
  if (fromMemory) {
    store.loadHunts(true).then((fresh) => {
      if (main.isConnected) { hunts.splice(0, hunts.length, ...fresh); store.hunts = hunts; draw(); }
    }).catch(() => {});
  }

  return () => {
    qAc.destroy();
    observer && observer.disconnect();
    wide.removeEventListener('change', relayout);
    window.removeEventListener('hl-outbox', onOutbox);
    window.removeEventListener('online', drawOutbox);
    window.removeEventListener('offline', drawOutbox);
    obUrls.forEach((u) => URL.revokeObjectURL(u));
  };
}

export function card(h, anon) {
  const w = h.weather;
  const ph = h.photos[0];
  const party = h.hunters.length > 1 ? ` +${h.hunters.length - 1}` : '';
  const dur = fmtDuration(durationMin(h));
  return html`<li class="card"><a href="/h/${h.id}" data-link>
    ${ph ? html`<img class="thumb" src="/photos/${ph.id}/small" alt="" loading="lazy" width="96" height="96">`
      : html`<span class="thumb nothumb">${kindIcon(h.kind)}</span>`}
    <span class="body">
      <span class="top"><span class="title">${titleOf(h)}</span><span class="date">${fmtDate(h.harvestedAt)}</span></span>
      <span class="sub">${!h.noHarvest && isCatch(h.kind) ? catchSummary(h) : shooterOf(h) + party}${!anon && placeOf(h) ? ' · ' + placeOf(h) : ''}</span>
      <span class="wx">
        ${w.tempF != null ? html`<span>${icon('temp')}${num(w.tempF)}°F</span>` : ''}
        ${w.windMph != null ? html`<span>${windArrow(w.windDir)}${compass(w.windDir)} ${num(w.windMph)}</span>` : ''}
        ${w.moonName ? html`<span>${moonSvg(w.moonPhase)}${w.moonIllum}%</span>` : ''}
        <span class="muted">${fmtTime(h.harvestedAt)}</span>
        ${dur ? html`<span class="muted card-dur">${dur}</span>` : ''}
        ${h.noHarvest ? raw('<span class="noharv">no harvest</span>') : ''}
        ${h.notRecovered ? raw('<span class="unrec">not recovered</span>') : ''}
        ${h.isSample ? raw('<span class="sample">sample</span>') : ''}
      </span>
    </span></a></li>`.s;
}

// --- filter sheet ---------------------------------------------------------------

function distinct(values) {
  const m = new Map();
  for (const v of values) {
    if (!v) continue;
    const e = m.get(v.toLowerCase()) || { v, n: 0 };
    e.n++;
    m.set(v.toLowerCase(), e);
  }
  return [...m.values()].sort((a, b) => b.n - a.n).map((x) => x.v);
}

function openSheet(hunts, f, update, anon) {
  let draft = structuredClone(f);
  delete draft.preset; // editing filters by hand ends a preset
  const opts = {
    season: [...new Set(hunts.map((h) => String(seasonOf(h.harvestedAt))))].sort().reverse(),
    species: distinct(hunts.flatMap((h) => h.bag.map((b) => b.species))),
    shooter: distinct(hunts.map(shooterOf)),
    hunter: distinct(hunts.flatMap((h) => h.hunters.map((x) => x.name))),
    stand: distinct(hunts.map((h) => h.stand)),
    area: distinct(hunts.map((h) => h.area)),
    wtype: distinct(hunts.map((h) => h.weaponType)),
    weapon: distinct(hunts.map((h) => h.weapon)),
  };
  const back = document.createElement('div');
  back.className = 'sheet-backdrop';
  const sheet = document.createElement('section');
  sheet.className = 'sheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-label', 'Filters');

  const multi = (key, legend, values, labelOf = (v) => v) => values.length ? html`<fieldset><legend>${legend}</legend><div class="chips">
    ${values.map((v) => html`<button type="button" class="chip" data-k="${key}" data-v="${v}" aria-pressed="${String((draft[key] || []).includes(v))}">${labelOf(v)}</button>`)}
  </div></fieldset>` : '';
  const numIn = (key, label, ph) => html`<label class="field"><span class="lbl">${label}</span><input type="number" inputmode="decimal" data-n="${key}" value="${draft[key] ?? ''}" placeholder="${ph}"></label>`;

  const body = () => html`
    <header><h2>Filters</h2><button type="button" class="iconbtn" id="sclose" aria-label="Close">${icon('close')}</button></header>
    <fieldset><legend>Kind</legend><div class="chips">
      ${KINDS.map((k) => html`<button type="button" class="chip" data-kind="${k.key}" aria-pressed="${String(draft.kind === k.key)}">${k.label}</button>`)}
    </div></fieldset>
    ${anon ? html`<fieldset><legend>Recovery</legend><div class="chips">
      ${[['recovered', 'Recovered'], ['unrecovered', 'Not recovered']].map(([v, l]) => html`<button type="button" class="chip" data-rec="${v}" aria-pressed="${String(draft.rec === v)}">${l}</button>`)}
    </div></fieldset>` : html`<fieldset><legend>Outcome</legend><div class="chips">
      ${[['harvested', 'Harvested (default)', !draft.nh && !draft.rec],
        ['all', 'All hunts', draft.nh === 'all' && !draft.rec],
        ['only', 'No harvest only', draft.nh === 'only'],
        ['recovered', 'Recovered only', draft.rec === 'recovered'],
        ['unrecovered', 'Not recovered', draft.rec === 'unrecovered']].map(([v, l, on]) =>
          html`<button type="button" class="chip" data-outcome="${v}" ${raw(v === 'recovered' || v === 'unrecovered' ? `data-rec="${v}"` : '')} aria-pressed="${String(on)}">${l}</button>`)}
    </div></fieldset>`}
    ${multi('season', 'Season', opts.season, (v) => seasonLabel(+v))}
    ${multi('species', 'Species (birds and varmints)', opts.species)}
    ${multi('shooter', 'Taken by', opts.shooter)}
    ${multi('hunter', 'In the party', opts.hunter)}
    ${multi('area', 'Area', opts.area)}
    ${multi('stand', 'Stand or blind', opts.stand)}
    ${multi('wtype', 'Weapon', opts.wtype)}
    ${multi('weapon', 'Caliber, gauge or model', opts.weapon)}
    <fieldset><legend>Dates</legend><div class="row2">
      <label class="field"><span class="lbl">From</span><input type="date" data-d="from" value="${draft.from || ''}"></label>
      <label class="field"><span class="lbl">To</span><input type="date" data-d="to" value="${draft.to || ''}"></label>
    </div></fieldset>
    <fieldset><legend>Temperature °F</legend><div class="row2">${numIn('tmin', 'At least', 'e.g. 30')}${numIn('tmax', 'At most', 'e.g. 50')}</div></fieldset>
    <fieldset><legend>Wind mph</legend><div class="row2">${numIn('wmin', 'At least', '')}${numIn('wmax', 'At most', 'e.g. 8')}</div></fieldset>
    ${multi('dir', 'Wind from', COMPASS)}
    ${multi('cond', 'Sky', CONDS)}
    ${multi('trend', 'Pressure', TRENDS, (v) => v[0].toUpperCase() + v.slice(1))}
    ${multi('moon', 'Moon phase', MOONS)}
    ${anon ? '' : html`<fieldset><legend>Deer</legend><div class="row3">${numIn('pmin', 'Points ≥', '8')}${numIn('rmin', 'Rack ≥ in', '120')}${numIn('wtmin', 'Weight ≥ lb', '150')}</div></fieldset>
    <fieldset><legend>Turkey</legend><div class="row3">${numIn('bmin', 'Beard ≥ in', '10')}</div></fieldset>`}
    <footer><button type="button" class="btn" id="sclear">Clear</button><button type="button" class="btn primary" id="sapply"></button></footer>`;

  const count = () => {
    const n = hunts.filter((h) => matches(h, draft)).length;
    $('#sapply', sheet).textContent = `Show ${n} ${n === 1 ? 'entry' : 'entries'}`;
  };
  const wire = () => {
    $$('[data-k]', sheet).forEach((b) => (b.onclick = () => {
      const k = b.dataset.k, v = b.dataset.v;
      const cur = new Set(draft[k] || []);
      cur.has(v) ? cur.delete(v) : cur.add(v);
      draft[k] = [...cur];
      if (!draft[k].length) delete draft[k];
      b.setAttribute('aria-pressed', cur.has(v));
      count();
    }));
    $$('[data-kind]', sheet).forEach((b) => (b.onclick = () => {
      draft.kind = draft.kind === b.dataset.kind ? undefined : b.dataset.kind;
      if (!draft.kind) delete draft.kind;
      $$('[data-kind]', sheet).forEach((x) => x.setAttribute('aria-pressed', draft.kind === x.dataset.kind));
      count();
    }));
    $$('[data-rec]', sheet).forEach((b) => (b.onclick = () => {
      draft.rec = draft.rec === b.dataset.rec ? undefined : b.dataset.rec;
      if (!draft.rec) delete draft.rec;
      $$('[data-rec]', sheet).forEach((x) => x.setAttribute('aria-pressed', draft.rec === x.dataset.rec));
      count();
    }));
    $$('[data-outcome]', sheet).forEach((b) => (b.onclick = () => {
      const v = b.dataset.outcome;
      delete draft.nh; delete draft.rec;
      if (v === 'all') draft.nh = 'all';
      else if (v === 'only') draft.nh = 'only';
      else if (v === 'recovered') draft.rec = 'recovered';
      else if (v === 'unrecovered') draft.rec = 'unrecovered';
      $$('[data-outcome]', sheet).forEach((x) => {
        const xv = x.dataset.outcome;
        const on = (xv === 'harvested' && !draft.nh && !draft.rec)
          || (xv === 'all' && draft.nh === 'all' && !draft.rec)
          || (xv === 'only' && draft.nh === 'only')
          || (xv === 'recovered' && draft.rec === 'recovered')
          || (xv === 'unrecovered' && draft.rec === 'unrecovered');
        x.setAttribute('aria-pressed', String(on));
      });
      count();
    }));
    $$('[data-n]', sheet).forEach((i) => (i.oninput = () => {
      if (i.value === '' || isNaN(+i.value)) delete draft[i.dataset.n]; else draft[i.dataset.n] = +i.value;
      count();
    }));
    $$('[data-d]', sheet).forEach((i) => (i.onchange = () => {
      if (i.value) draft[i.dataset.d] = i.value; else delete draft[i.dataset.d];
      count();
    }));
    $('#sclose', sheet).onclick = close;
    $('#sclear', sheet).onclick = () => {
      draft = { ...(f.q ? { q: f.q } : {}), ...(f.sort ? { sort: f.sort, dir_: f.dir_ } : {}) };
      sheet.innerHTML = body().s; wire(); count();
    };
    $('#sapply', sheet).onclick = () => {
      // Record newly applied structured filters into dynamic suggestion usage.
      if (draft.kind && draft.kind !== f.kind && KIND[draft.kind]) {
        recordFilterUsage(anon, { type: 'kind', value: draft.kind, label: KIND[draft.kind].label });
      }
      for (const [k, type] of [['stand', 'stand'], ['species', 'species'], ['hunter', 'hunter'], ['shooter', 'hunter'], ['wtype', 'wtype'], ['weapon', 'weapon']]) {
        const prev = new Set((f[k] || []).map((x) => x.toLowerCase()));
        for (const v of draft[k] || []) {
          if (!prev.has(v.toLowerCase())) recordFilterUsage(anon, { type, value: v, label: v });
        }
      }
      close();
      update(draft);
    };
  };
  function close() {
    back.remove(); sheet.remove();
    document.removeEventListener('keydown', esc);
    $('#openfilters')?.focus();
  }
  const esc = (e) => e.key === 'Escape' && close();
  sheet.innerHTML = body().s;
  back.onclick = close;
  document.addEventListener('keydown', esc);
  document.body.append(back, sheet);
  wire(); count();
  $('#sclose', sheet).focus();
}


// "3 deer · 14 waterfowl · 6 hogs trapped · 1 not recovered": what a list of
// entries adds up to. Unrecovered shots are counted separately from harvests.
export function tally(list) {
  const rec = list.filter((h) => !h.noHarvest && !h.notRecovered);
  const unrec = list.filter((h) => !h.noHarvest && h.notRecovered).length;
  const noHarv = list.filter((h) => h.noHarvest).length;
  const of = (kind) => rec.filter((h) => h.kind === kind);
  const birds = (kind) => of(kind).reduce((a, h) => a + bagTotal(h), 0);
  const hogs = (kind) => of(kind).reduce((a, h) => a + catchTotal(h), 0);
  return [
    [of('deer').length, 'deer'], [birds('waterfowl'), 'waterfowl'], [of('turkey').length, 'turkey'],
    [birds('dove'), 'doves'], [hogs('hog'), 'hogs shot'], [hogs('trap'), 'hogs trapped'], [birds('varmint'), 'varmints'],
    [unrec, 'not recovered'],
    [noHarv, noHarv === 1 ? 'no-harvest sit' : 'no-harvest sits'],
  ].filter(([n]) => n).map(([n, l]) => `${n} ${l}`);
}
