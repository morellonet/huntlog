// Add / edit an entry. Photos first: their EXIF date and GPS prefill the form,
// and they're shrunk in the browser before upload (fast on weak signal).
import { api, store, uploadPhoto } from './api.js';
import { attachAutocomplete } from './autocomplete.js';
import { html, raw, $, $$, icon, toast, toLocalInput, parseLocal, num, SIZES, SEXES, needsValidation, KINDS, KIND, isBag, isCatch, hasShooter, hasShot,
  turkeyScore, upgradeKind, isBird, VARMINTS, sightingTotal, durationMin, fmtDuration, SIGHTING_REASONS, SIGHTING_QUICK } from './util.js';

const MAX_PHOTOS = 10;
const SAVE_WAIT_MS = 6000; // how long Save waits for the upload before leaving it to the outbox
const STAND_RADIUS_M = 150;
const OFFER_RADIUS_M = 800; // beyond STAND_RADIUS_M, the nearest is offered (not filled in) up to this far

let exifrLoading;
function loadExifr() {
  if (window.exifr) return Promise.resolve(window.exifr);
  exifrLoading ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL('../vendor/exifr-lite.umd.js', import.meta.url).href;
    s.onload = () => resolve(window.exifr);
    s.onerror = () => { exifrLoading = null; reject(new Error('exifr')); };
    document.head.append(s);
  });
  return exifrLoading;
}

function metres(aLat, aLon, bLat, bLon) {
  const R = 6371e3, r = Math.PI / 180;
  const dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// Resized for upload: the 2048 px copy the server keeps, and a 1280 px one
// sent first on a weak signal (about 40% of the bytes; the full one follows
// when the signal is good). small is null when the photo is 1280 px or less.
async function shrink(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return { blob: null, small: null }; // e.g. HEIC outside Safari: upload the original instead
  }
  const scaled = (src, w0, h0, edge) => {
    const s = Math.min(1, edge / Math.max(w0, h0));
    const c = document.createElement('canvas');
    c.width = Math.round(w0 * s);
    c.height = Math.round(h0 * s);
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    return c;
  };
  const big = scaled(bmp, bmp.width, bmp.height, 2048);
  bmp.close?.();
  const jpeg = (c, q) => new Promise((r) => c.toBlob(r, 'image/jpeg', q));
  const blob = await jpeg(big, 0.82);
  const small = Math.max(big.width, big.height) > 1280 ? await jpeg(scaled(big, big.width, big.height, 1280), 0.8) : null;
  return { blob, small };
}

// Choices offered as chips (the server takes any short text, so a new
// choice needs no server change).
const SEX = { deer: ['Buck', 'Doe', 'Button buck'], turkey: ['Adult gobbler', 'Jake', 'Bearded hen'] };
const DEER_AGES = ['½', '1½', '2½', '3½', '4½', '5½+'];
const PLACEMENTS = ['Heart', 'Lungs', 'Shoulder', 'Liver', 'Neck', 'Head', 'Gut', 'Hindquarter'];
const FLIGHT = ['None', 'Light', 'Moderate', 'Heavy'];
const ACTIVITY = { turkey: ['None', 'Light', 'Heavy'], waterfowl: FLIGHT, dove: FLIGHT };
const SETUPS = {
  turkey: ['Roost', 'Strut zone', 'Field edge', 'Travel route', 'Food plot'],
  waterfowl: ['Flooded timber', 'Marsh', 'Ag field', 'Open water', 'Pond'],
  dove: ['Sunflower', 'Millet', 'Harvested grain', 'Water hole', 'Pasture'],
  hog: ['Stand', 'Spot and stalk', 'Dogs', 'Night (thermal)', 'Night (light)'],
  trap: ['Root stick', 'Trip wire', 'Remote gate', 'Cell gate'],
  varmint: ['Calling', 'Stand', 'Still hunting', 'Dogs', 'Night (thermal)', 'Night (light)'],
};
const KIND_HINTS = {
  deer: 'One entry per deer, even when two are taken the same day.',
  waterfowl: 'One entry per hunt, with the whole bag. Log separate hunts on the same day separately.',
  turkey: 'One entry per bird.',
  dove: 'One entry per hunt, with the whole bag. Count the shells to see shots per bird.',
  hog: 'One entry per outing. Count every hog shot by size and sex.',
  trap: 'One entry per trap catch. Count every hog by size and sex.',
  varmint: 'One entry per outing. Count each animal taken.',
};
// What only some kinds record (see KindFields in hunts.go).
const KIND_FIELDS = ['ageClass', 'lactating', 'beamIn', 'baseIn', 'shotYd', 'shotPlacement', 'beardIn', 'beards', 'spurLIn', 'spurRIn',
  'tuskIn', 'activity', 'setup', 'decoys', 'calls', 'shells', 'bands', 'bait', 'escaped'];
const TEXT_FIELDS = new Set(['ageClass', 'shotPlacement', 'activity', 'setup', 'decoys', 'calls', 'bands', 'bait']);
const kindFields = (src) => Object.fromEntries(KIND_FIELDS.map((k) => [k, src[k] ?? (TEXT_FIELDS.has(k) ? '' : null)]));

export async function render(main, { params, app }) {
  const editId = params[0] ? +params[0] : null;
  main.innerHTML = '<p class="loading">Loading…</p>';
  const [sugg, existing] = await Promise.all([
    store.loadSuggest().catch(() => ({ hunters: [], species: {}, sightingSpecies: [], sightingNotes: [], property: [], area: [], stand: [], weapon: [], weaponTypes: [], trapTypes: [], trapBait: [], decoys: [], calls: [], bands: [], validation: [], notes: [], stands: [], recent: {}, recentByField: {}, weapons: {} })),
    editId ? api.get(`/api/hunts/${editId}`) : null,
  ]);
  // An entry saved on this phone and still waiting to upload (/new?outbox=<id>).
  const obId = !editId && new URLSearchParams(location.search).get('outbox');
  const saved = obId ? await self.HLOutbox.claim(obId).catch(() => null) : null;
  if (saved) upgradeKind(saved.body); // saved before the kinds split
  if (existing) upgradeKind(existing);
  if (obId && !saved) {
    toast('That entry has just uploaded. Open it from the log to edit it.');
    app.navigate('/', { replace: true });
    return;
  }
  const me = app.me;
  const touched = new Set();
  let dirty = false;
  let notice = '';
  let saving = false;
  let pkey = 0;

  const st = existing ? {
    kind: existing.kind, harvestedAt: existing.harvestedAt, lat: existing.lat, lon: existing.lon,
    locationSource: existing.locationSource, property: existing.property, area: existing.area, stand: existing.stand,
    weaponType: existing.weaponType, weapon: existing.weapon, species: existing.species, sex: existing.sex,
    weightLb: existing.weightLb, weightKind: existing.weightKind || 'Field dressed', points: existing.points,
    rackIn: existing.rackIn, spreadIn: existing.spreadIn, notes: existing.notes,
    validation: existing.validation || '', shot: existing.shot || null, hit: existing.hit || null, lastBlood: existing.lastBlood || null,
    recovered: existing.recovered || null, notRecovered: !!existing.notRecovered,
    noHarvest: !!existing.noHarvest, endedAt: existing.endedAt || '',
    ...kindFields(existing),
    hunters: existing.hunters.map((x) => ({ ...x })), bag: existing.bag.map((b) => ({ ...b })),
    catch: catchGrid(existing.catch),
    sightings: (existing.sightings || []).map((x) => ({ ...x })),
    photos: existing.photos.map((p) => ({ key: ++pkey, id: p.id, url: `/photos/${p.id}/small`, status: 'done' })),
  } : saved ? {
    ...Object.fromEntries(['kind', 'harvestedAt', 'lat', 'lon', 'locationSource', 'property', 'area', 'stand', 'weaponType', 'weapon',
      'species', 'sex', 'weightLb', 'points', 'rackIn', 'spreadIn', 'notes'].map((k) => [k, saved.body[k] ?? null])),
    weightKind: saved.body.weightKind || 'Field dressed', validation: saved.body.validation || '',
    shot: saved.body.shot || null, hit: saved.body.hit || null, lastBlood: saved.body.lastBlood || null,
    recovered: saved.body.recovered || null, notRecovered: !!saved.body.notRecovered,
    noHarvest: !!saved.body.noHarvest, endedAt: saved.body.endedAt || '',
    ...kindFields(saved.body),
    hunters: (saved.body.hunters || []).map((x) => ({ ...x })), bag: (saved.body.bag || []).map((b) => ({ ...b })),
    catch: catchGrid(saved.body.catch),
    sightings: (saved.body.sightings || []).map((x) => ({ ...x })),
    clientId: saved.clientId,
    // Already on the phone (or already uploaded): nothing to send from the form.
    photos: saved.photos.map((p) => ({ key: ++pkey, clientId: p.clientId, id: p.serverId || undefined, blob: p.blob, small: p.small, takenAt: p.takenAt,
      url: p.blob ? URL.createObjectURL(p.blob) : `/photos/${p.serverId}/small`, status: 'done' })),
  } : {
    kind: 'deer', harvestedAt: toLocalInput(new Date()), lat: null, lon: null, locationSource: '',
    property: '', area: '', stand: '', weaponType: '', weapon: '', species: '', sex: '', weightLb: null,
    weightKind: 'Field dressed', points: null, rackIn: null, spreadIn: null, notes: '', hunters: [], bag: [], sightings: [], photos: [],
    catch: catchGrid([]), validation: '', shot: null, hit: null, lastBlood: null, recovered: null, notRecovered: false,
    noHarvest: false, endedAt: '', ...kindFields({}),
  };
  if (existing || saved) [...Object.keys(st), 'location'].forEach((k) => touched.add(k)); // never overwrite saved values
  if (!existing && !saved) {
    const qp = new URLSearchParams(location.search);
    const qStand = (qp.get('stand') || '').trim();
    const qLat = qp.get('lat'), qLon = qp.get('lon');
    if (qStand) { st.stand = qStand; touched.add('stand'); }
    if (qLat !== null && qLon !== null && !isNaN(+qLat) && !isNaN(+qLon)) {
      st.lat = +qLat; st.lon = +qLon; st.locationSource = 'map'; touched.add('location');
    }
  }

  function prefillKind() {
    const r = (sugg.recent || {})[st.kind] || {};
    if (!touched.has('species') && isBird(st.kind)) st.bag = [{ species: r.species || '', count: 1 }];
    if (!touched.has('species') && st.kind === 'varmint') st.bag = r.species ? [{ species: r.species, count: 1 }] : [];
    if (!touched.has('hunters') && !st.hunters.length) {
      // First entry by this user: start with their login name, unless it's an email address.
      const self = me.user.name.includes('@') ? '' : me.user.name[0].toUpperCase() + me.user.name.slice(1);
      st.hunters = (r.hunters && r.hunters.length ? r.hunters : [self]).map((n, i) => ({ name: n, isShooter: i === 0 }));
    }
    if (!touched.has('property') && !st.property) st.property = r.property || me.property.name || '';
    prefillWeapon();
  }
  function prefillWeapon() {
    if (touched.has('weaponType') || touched.has('weapon')) return;
    const sh = (st.hunters.find((x) => x.isShooter) || st.hunters[0] || {}).name || '';
    const pick = ((sugg.weapons || {})[sh.toLowerCase()] || {})[st.kind];
    const r = (sugg.recent || {})[st.kind] || {};
    st.weaponType = st.kind === 'trap' ? 'Trap' : (pick && pick.type) || r.weaponType || (isBird(st.kind) || st.kind === 'turkey' ? 'Shotgun' : '');
    st.weapon = (pick && pick.weapon) || r.weapon || '';
  }
  if (!existing && !saved) prefillKind();

  const markDirty = () => { dirty = true; };
  app.guardLeave(() => dirty && !saving);

  // --- layout -----------------------------------------------------------------
  main.innerHTML = html`
  <div class="wrap narrow">
    <p class="eyebrow">${existing ? 'Edit entry' : saved ? 'Saved on this phone, not uploaded yet' : 'New entry'}</p>
    <h1>${existing || saved ? 'Edit hunt' : 'Log a hunt'}</h1>
    <form class="form" id="form" novalidate>
      <div class="kindswitch" role="group" aria-label="Kind of hunt">
        ${KINDS.map((k) => html`<button type="button" class="chip" data-kind="${k.key}">${k.label}</button>`)}
      </div>
      <p class="hint" id="kindhint"></p>
      <div class="outcomeswitch" role="group" aria-label="Hunt outcome">
        <button type="button" class="chip" data-nh="harvest">Harvested</button>
        <button type="button" class="chip" data-nh="noharvest">No harvest</button>
      </div>

      <section aria-labelledby="h-photos">
        <h2 id="h-photos">Photos</h2>
        <label class="drop" id="drop">
          ${icon('camera')}
          <strong>Add photos</strong>
          <span class="hint">Up to ${MAX_PHOTOS}. Date, time and location are read from them.</span>
          <input type="file" id="files" accept="image/*" multiple>
        </label>
        <div class="photogrid" id="photos"></div>
        <div id="notice"></div>
      </section>

      <section aria-labelledby="h-when">
        <h2 id="h-when">When and where</h2>
        <div class="field"><label for="f-at" id="atlbl">Date and time of harvest</label>
          <input id="f-at" type="datetime-local" data-f="harvestedAt" required></div>
        <div class="sit-window" id="sitwin" hidden></div>
        <div class="locbox" id="loc"></div>
        <div class="field"><label for="f-stand" id="standlbl">Stand or blind</label>
          <input id="f-stand" data-f="stand" data-sugg="stand" autocomplete="off" enterkeyhint="next"></div>
        <div class="row2">
          <div class="field"><label for="f-area">Area</label><input id="f-area" data-f="area" data-sugg="area" autocomplete="off"></div>
          <div class="field"><label for="f-prop">Property</label><input id="f-prop" data-f="property" data-sugg="property" autocomplete="off"></div>
        </div>
      </section>

      <section aria-labelledby="h-hunters">
        <h2 id="h-hunters">Hunters</h2>
        <div id="hunters" class="form"></div>
        <button type="button" class="btn small" id="addhunter">+ Add hunter</button>
      </section>

      <section aria-labelledby="h-harvest">
        <h2 id="h-harvest">Harvest</h2>
        <div id="harvest" class="form"></div>
      </section>

      <section aria-labelledby="h-weapon">
        <h2 id="h-weapon">Weapon</h2>
        <div class="seg" id="wtypes" role="group" aria-label="Weapon type"></div>
        <div class="field"><label for="f-weapon" id="weaponlbl">Caliber, gauge or model</label>
          <input id="f-weapon" data-f="weapon" data-sugg="weapon" autocomplete="off"></div>
      </section>

      <section aria-labelledby="h-notes">
        <h2 id="h-notes">Notes</h2>
        <div class="field"><label class="sr" for="f-notes">Notes</label><textarea id="f-notes" data-f="notes" data-sugg="notes" rows="3" placeholder="How it happened, tracking, anything worth remembering"></textarea></div>
      </section>

      <p class="error" id="formerr" role="alert"></p>
      <div class="formbar">
        <span class="status" id="status"></span>
        <a class="btn" href="${existing ? `/h/${existing.id}` : '/'}" data-link>Cancel</a>
        <button type="submit" class="btn primary" id="save">Save</button>
      </div>
    </form>
  </div>`.s;

  const form = $('#form', main);

  // --- simple bound fields ------------------------------------------------------
  const acHandles = new Set();
  function syncInputs() {
    $$('[data-f]', form).forEach((el) => {
      const v = st[el.dataset.f];
      if (document.activeElement !== el) el.value = v ?? '';
    });
    for (const h of acHandles) if (h.isConnected()) h.refreshPills();
  }
  form.addEventListener('input', (e) => {
    const el = e.target;
    const f = el.dataset.f;
    if (!f) return;
    markDirty();
    touched.add(f);
    st[f] = el.type === 'number' ? (el.value === '' ? null : +el.value) : el.value;
    if (f === 'stand') { standChanged(); drawOffer(); }
    if (f === 'harvestedAt' && st.noHarvest && st.endedAt) {
      applyEndHHMM(st.endedAt.slice(11, 16), { quiet: true });
      drawSitWindow();
    }
  });

  // --- autocomplete & recent pills across text fields ---------------------------
  function standItems() {
    const map = new Map();
    for (const s of sugg.stands || []) {
      const name = (s.stand || '').trim();
      if (!name) continue;
      const key = name.toLowerCase();
      const d = st.lat != null && s.lat != null && s.lon != null && (s.lat || s.lon)
        ? Math.round(metres(st.lat, st.lon, s.lat, s.lon))
        : null;
      const prev = map.get(key);
      if (!prev || (!prev.waypoint && s.waypoint) || (prev.dist == null && d != null)) {
        const distLabel = d == null ? '' : d < 1000 ? `${d} m` : `${(d / 1000).toFixed(1)} km`;
        const tag = s.icon || (s.landmark ? 'Landmark' : s.waypoint ? 'onX' : 'Stand');
        map.set(key, {
          value: name,
          label: name,
          meta: [tag, distLabel].filter(Boolean).join(' · '),
          searchText: [name, s.icon, s.folder, s.area, s.landmark ? 'landmark' : '', s.waypoint ? 'waypoint onx' : ''].filter(Boolean).join(' '),
          landmark: !!s.landmark,
          waypoint: !!s.waypoint,
          dist: d,
        });
      }
    }
    for (const rawName of sugg.stand || []) {
      const name = (rawName || '').trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (!map.has(key)) {
        map.set(key, { value: name, label: name, meta: 'Stand', searchText: name, landmark: false, waypoint: false, dist: null });
      }
    }
    return [...map.values()].sort((a, b) => {
      if (a.landmark !== b.landmark) return a.landmark ? 1 : -1;
      if (st.lat != null) {
        if (a.dist != null && b.dist != null && a.dist !== b.dist) return a.dist - b.dist;
        if (a.dist != null || b.dist != null) return a.dist != null ? -1 : 1;
      }
      return a.value.localeCompare(b.value, undefined, { sensitivity: 'base' });
    });
  }

  function itemsFor(kind, el) {
    if (kind === 'stand') return standItems();
    if (kind === 'bagspecies') return ((sugg.species || {})[st.kind] || []).filter((x) => st.kind !== 'varmint' || !VARMINTS.includes(x));
    if (kind === 'sightingSpecies') return [...new Set([...(SIGHTING_QUICK[st.kind] || []), ...(sugg.sightingSpecies || [])])];
    if (kind === 'hunters') {
      const idx = +el.dataset.hunter;
      const used = new Set(st.hunters.filter((_, i) => i !== idx).map((h) => (h.name || '').trim().toLowerCase()).filter(Boolean));
      return (sugg.hunters || []).filter((n) => !used.has(n.toLowerCase()));
    }
    return sugg[kind] || [];
  }

  function recentFor(kind, el) {
    const rb = sugg.recentByField || {};
    if (kind === 'bagspecies') {
      const list = (rb.species || {})[st.kind];
      const base = list && list.length ? list : ((sugg.species || {})[st.kind] || []);
      return base.filter((x) => st.kind !== 'varmint' || !VARMINTS.includes(x));
    }
    if (kind === 'sightingSpecies') {
      return rb.sightingSpecies && rb.sightingSpecies.length ? rb.sightingSpecies : (SIGHTING_QUICK[st.kind] || []);
    }
    if (kind === 'hunters') {
      const idx = +el.dataset.hunter;
      const used = new Set(st.hunters.filter((_, i) => i !== idx).map((h) => (h.name || '').trim().toLowerCase()).filter(Boolean));
      const base = rb.hunters && rb.hunters.length ? rb.hunters : (sugg.hunters || []);
      return base.filter((n) => !used.has(n.toLowerCase()));
    }
    if (kind === 'stand') return rb.stand && rb.stand.length ? rb.stand : (sugg.stand || []);
    if (kind === 'trapTypes') return rb.trapTypes && rb.trapTypes.length ? rb.trapTypes : (sugg.trapTypes || []);
    return rb[kind] && rb[kind].length ? rb[kind] : (sugg[kind] || []);
  }

  function fieldLabelFor(el) {
    if (el.id) {
      const lbl = form.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl) return lbl.textContent.replace(/\s*\(optional\)\s*/i, '').trim();
    }
    return el.placeholder || 'Field';
  }

  function acOptionsFor(el) {
    const kind = () => el.dataset.sugg;
    const isStand = el.id === 'f-stand';
    const isNotes = el.tagName === 'TEXTAREA';
    return {
      label: fieldLabelFor(el),
      getItems: () => itemsFor(kind(), el),
      getRecent: () => recentFor(kind(), el),
      browseButton: isStand,
      browseTitle: isStand ? (shown, total, q) => (q ? `${shown} of ${total} stands & waypoints` : `${total} stands & waypoints`) : null,
      emptyText: isStand ? 'No matching stands or waypoints — keep typing to use a new name' : '',
      multiline: isNotes,
      maxPills: isNotes ? 4 : 6,
    };
  }

  function wireAutocompletes(root = form) {
    for (const h of acHandles) {
      if (!h.isConnected()) {
        h.destroy();
        acHandles.delete(h);
      }
    }
    $$('[data-sugg]', root).forEach((el) => {
      if (!el.dataset.sugg) return;
      const h = attachAutocomplete(el, acOptionsFor(el));
      if (h) acHandles.add(h);
    });
  }

  // --- kind & outcome -----------------------------------------------------------
  function applyEndHHMM(hhmm, { quiet } = {}) {
    if (!hhmm || !st.harvestedAt) { st.endedAt = ''; return; }
    const day = st.harvestedAt.slice(0, 10);
    const startHHMM = st.harvestedAt.slice(11, 16);
    if (hhmm <= startHHMM) {
      const next = parseLocal(`${day}T${hhmm}`);
      next.setDate(next.getDate() + 1);
      st.endedAt = toLocalInput(next);
    } else {
      st.endedAt = `${day}T${hhmm}`;
    }
    if (!quiet) markDirty();
  }
  function drawSitWindow() {
    const box = $('#sitwin', form);
    if (!box) return;
    box.hidden = !st.noHarvest;
    if (!st.noHarvest) { box.innerHTML = ''; return; }
    const endVal = st.endedAt ? st.endedAt.slice(11, 16) : '';
    const dur = st.endedAt ? durationMin({ harvestedAt: st.harvestedAt, endedAt: st.endedAt }) : null;
    const nextDay = st.endedAt && st.harvestedAt && st.endedAt.slice(0, 10) > st.harvestedAt.slice(0, 10);
    box.innerHTML = html`
      <div class="sit-end">
        <div class="field"><label for="f-end">End time <span class="hint">(optional)</span></label>
          <input id="f-end" type="time" value="${endVal}"></div>
        <span class="sit-dur" aria-live="polite">${dur ? fmtDuration(dur) + (nextDay ? ' (next day)' : '') : ''}</span>
      </div>
      <div class="sit-presets" role="group" aria-label="Sit window presets">
        <button type="button" class="chip" data-sit="am">Morning (6–10 AM)</button>
        <button type="button" class="chip" data-sit="pm">Evening (3–6:30 PM)</button>
        <button type="button" class="chip" data-sit="now">End now</button>
        ${st.endedAt ? html`<button type="button" class="chip" data-sit="clear">Clear end</button>` : ''}
      </div>`.s;
    $('#f-end', box).onchange = (e) => {
      applyEndHHMM(e.target.value);
      drawSitWindow();
    };
    $$('[data-sit]', box).forEach((b) => (b.onclick = () => {
      const day = (st.harvestedAt || toLocalInput(new Date())).slice(0, 10);
      const act = b.dataset.sit;
      if (act === 'am') { st.harvestedAt = `${day}T06:00`; st.endedAt = `${day}T10:00`; touched.add('harvestedAt'); }
      else if (act === 'pm') { st.harvestedAt = `${day}T15:00`; st.endedAt = `${day}T18:30`; touched.add('harvestedAt'); }
      else if (act === 'now') {
        const now = toLocalInput(new Date());
        if (st.harvestedAt && now <= st.harvestedAt) return toast('End time must be after the start time.');
        st.endedAt = now;
      } else if (act === 'clear') st.endedAt = '';
      markDirty(); syncInputs(); drawSitWindow();
    }));
  }
  function drawKind() {
    $$('[data-kind]', form).forEach((b) => b.setAttribute('aria-pressed', b.dataset.kind === st.kind));
    $$('[data-nh]', form).forEach((b) => b.setAttribute('aria-pressed', String((b.dataset.nh === 'noharvest') === !!st.noHarvest)));
    $('#kindhint', form).textContent = KIND_HINTS[st.kind];
    // A trap entry reuses the same fields under trap names.
    const trap = st.kind === 'trap';
    $('#h-hunters', form).textContent = trap ? 'Checked by' : 'Hunters';
    $('#h-harvest', form).textContent = st.noHarvest ? 'Animals seen (not shot)' : (trap ? 'Catch' : 'Harvest');
    $('#h-weapon', form).textContent = trap ? 'Trap' : 'Weapon';
    $('#standlbl', form).textContent = trap ? 'Trap name' : 'Stand or blind';
    $('#atlbl', form).textContent = st.noHarvest
      ? (trap ? 'Date and time checked' : 'Start date and time')
      : (trap ? 'Date and time caught (or when you found them)' : 'Date and time of harvest');
    $('#weaponlbl', form).textContent = trap ? 'Trap type' : 'Caliber, gauge or model';
    $('#f-weapon', form).dataset.sugg = trap ? 'trapTypes' : 'weapon';
    $('#wtypes', form).hidden = trap;
    $('#addhunter', form).textContent = trap ? '+ Add person' : '+ Add hunter';
    $('#f-notes', form).placeholder = st.noHarvest
      ? 'Movement, wind behavior, stand conditions, anything worth remembering'
      : 'How it happened, tracking, anything worth remembering';
    for (const h of acHandles) if (h.isConnected()) h.refresh();
  }
  $$('[data-nh]', form).forEach((b) => (b.onclick = () => {
    const next = b.dataset.nh === 'noharvest';
    if (!!st.noHarvest === next) return;
    st.noHarvest = next;
    markDirty();
    drawKind(); drawSitWindow(); drawHunters(); drawHarvest(); drawWeapon(); syncInputs();
  }));
  $$('[data-kind]', form).forEach((b) => (b.onclick = () => {
    if (st.kind === b.dataset.kind) return;
    st.kind = b.dataset.kind;
    markDirty();
    touched.delete('weaponType'); touched.delete('weapon');
    if (!touched.has('species')) prefillKind(); else prefillWeapon();
    if (isBird(st.kind) && !st.bag.length) st.bag = [{ species: '', count: 1 }];
    if (!(SEX[st.kind] || []).includes(st.sex)) st.sex = '';
    if (!touched.has('weightKind')) st.weightKind = st.kind === 'hog' ? 'Estimated' : 'Field dressed';
    if (!hasShot(st.kind)) st.notRecovered = false;
    st.setup = st.activity = ''; // their choices differ by kind
    drawKind(); drawSitWindow(); drawHunters(); drawHarvest(); drawWeapon(); syncInputs();
  }));

  // --- photos -------------------------------------------------------------------
  const queue = [];
  let active = 0;
  function pump() {
    while (active < 2 && queue.length) {
      const p = queue.shift();
      if (!st.photos.includes(p)) continue;
      active++;
      p.status = 'uploading'; p.progress = 0; drawPhotos();
      (async () => {
        const ob = self.HLOutbox;
        const weak = p.small ? await ob.weakSignal() : false;   // weak signal: the 1280 px copy first
        const send = weak ? p.small : (p.blob || p.file), t0 = Date.now();
        const r = await uploadPhoto(send, p.takenAt, (x) => { p.progress = x; const bar = $(`[data-key="${p.key}"] .bar`, form); if (bar) bar.style.width = Math.round(x * 100) + '%'; }, p.clientId, (x) => { p.xhr = x; });
        ob.noteRate(send.size, Date.now() - t0);
        if (weak) await ob.queueUpgrade(r.id, p.blob);           // the full size goes later, on good signal
        p.id = r.id; p.status = 'done'; p.blob = p.small = p.file = null;
      })()
        .catch((err) => { p.status = 'error'; p.error = err.message; })
        .finally(() => { p.xhr = null; active--; drawPhotos(); pump(); });
    }
  }

  function drawPhotos() {
    $('#photos', form).innerHTML = st.photos.map((p, i) => html`
      <div class="ph" data-key="${p.key}">
        ${p.url ? html`<img src="${p.url}" alt="Photo ${i + 1}">` : ''}
        <button type="button" class="cover ${i === 0 ? 'on' : ''}" data-cover="${p.key}" aria-label="${i === 0 ? 'Cover photo' : 'Make cover photo'}" title="Cover photo">★</button>
        <button type="button" class="rm" data-rm="${p.key}" aria-label="Remove photo ${i + 1}">×</button>
        ${p.status === 'uploading' ? html`<span class="bar" style="width:${Math.round((p.progress || 0) * 100)}%"></span>` : ''}
        ${p.status === 'reading' ? html`<span class="state">Reading…</span>` : ''}
        ${p.status === 'queued' ? html`<span class="state">Waiting…</span>` : ''}
        ${p.status === 'error' ? html`<button type="button" class="state err" data-retry="${p.key}" title="${p.error}">Failed: tap to retry</button>` : ''}
      </div>`.s).join('');
    $('#drop', form).hidden = st.photos.length >= MAX_PHOTOS;
    $$('[data-rm]', form).forEach((b) => (b.onclick = () => {
      st.photos = st.photos.filter((p) => p.key !== +b.dataset.rm); markDirty(); drawPhotos();
    }));
    $$('[data-cover]', form).forEach((b) => (b.onclick = () => {
      const i = st.photos.findIndex((p) => p.key === +b.dataset.cover);
      if (i > 0) { st.photos.unshift(...st.photos.splice(i, 1)); markDirty(); drawPhotos(); }
    }));
    $$('[data-retry]', form).forEach((b) => (b.onclick = () => {
      const p = st.photos.find((x) => x.key === +b.dataset.retry);
      p.status = 'queued'; queue.push(p); drawPhotos(); pump();
    }));
    drawStatus();
  }

  $('#files', form).onchange = (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    addFiles(files);
  };
  // Photos dropped anywhere on the form page (desktop) are added like picked ones.
  const drop = $('#drop', form);
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  const onDragOver = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = st.photos.length < MAX_PHOTOS ? 'copy' : 'none';
    drop.classList.add('over');
  };
  const onDragLeave = (e) => { if (!e.relatedTarget) drop.classList.remove('over'); };
  const onDrop = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    drop.classList.remove('over');
    addFiles([...e.dataTransfer.files].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|heic|heif|webp)$/i.test(f.name)));
  };
  window.addEventListener('dragover', onDragOver);
  window.addEventListener('dragleave', onDragLeave);
  window.addEventListener('drop', onDrop);

  async function addFiles(all) {
    const files = all.slice(0, MAX_PHOTOS - st.photos.length);
    if (!files.length) return;
    markDirty();
    const added = files.map((file) => ({ key: ++pkey, file, status: 'reading', clientId: self.HLOutbox.uuid() }));
    st.photos.push(...added);
    drawPhotos();
    let exifr = null;
    try { exifr = await loadExifr(); } catch { /* prefill unavailable */ }
    const found = [];
    for (const p of added) {
      if (exifr) {
        try {
          const x = await exifr.parse(p.file, { tiff: true, exif: true, gps: true, xmp: false, icc: false, iptc: false });
          if (x) {
            const d = x.DateTimeOriginal || x.CreateDate || x.ModifyDate;
            p.date = d instanceof Date && !isNaN(d) ? d : null;
            if (typeof x.latitude === 'number' && typeof x.longitude === 'number' && (x.latitude || x.longitude)) p.gps = [x.latitude, x.longitude];
          }
        } catch { /* no EXIF */ }
      }
      p.takenAt = p.date ? toLocalInput(p.date) : '';
      ({ blob: p.blob, small: p.small } = await shrink(p.file));
      p.url = URL.createObjectURL(p.blob || p.file);
      p.status = 'queued';
      queue.push(p);
      found.push(p);
      drawPhotos();
      pump();
    }
    applyPhotoPrefill(found);
  }

  function applyPhotoPrefill(list) {
    const got = [];
    const dates = list.map((p) => p.date).filter(Boolean).sort((a, b) => a - b);
    if (dates.length && !touched.has('harvestedAt')) {
      st.harvestedAt = toLocalInput(dates[0]);
      got.push('date and time');
    }
    const gps = list.find((p) => p.gps);
    if (gps && !touched.has('location')) {
      const s = setLocation(gps.gps[0], gps.gps[1], 'exif', { quiet: true });
      got.push(s ? `location, near ${s.stand} (${Math.round(s.d)} m)` : 'location');
    }
    if (got.length) notice = `From your photos: ${got.join(' and ')}. Change anything that's off.`;
    else if (list.length) notice = 'No date or location found in these photos. Enter them below, or use your phone’s location.';
    $('#notice', form).innerHTML = notice ? html`<p class="notice">${notice}</p>`.s : '';
    syncInputs();
    drawLoc();
  }

  // --- location -------------------------------------------------------------------
  let minimap = null;
  // The nearest known place within `radius`: a stand, blind or feeder if
  // there is one, a landmark (trail junction, cabin…) only if there isn't.
  function nearestPlace(radius) {
    if (st.lat == null) return null;
    let best = null;
    for (const s of sugg.stands || []) {
      const d = metres(st.lat, st.lon, s.lat, s.lon);
      if (d > radius) continue;
      if (!best || (best.landmark && !s.landmark) || (!!best.landmark === !!s.landmark && d < best.d)) best = { ...s, d };
    }
    return best;
  }
  const nearestStand = () => nearestPlace(STAND_RADIUS_M);
  function setLocation(lat, lon, source, { quiet, stand } = {}) {
    st.lat = lat; st.lon = lon; st.locationSource = source;
    markDirty();
    const s = stand || nearestStand();
    let filled = null;
    if (s) {
      if (!touched.has('stand') || stand) { st.stand = s.stand; filled = s; if (stand) touched.add('stand'); }
      if (s.area && (!touched.has('area') || stand)) st.area = s.area; // waypoints carry no area
      if (s.property && (!touched.has('property') || stand)) st.property = s.property;
    }
    syncInputs();
    if (!quiet) drawLoc();
    drawShot();
    return filled;
  }
  // Choosing a known stand places the pin there when there's no better location.
  function standChanged() {
    const s = (sugg.stands || []).find((x) => x.stand.toLowerCase() === (st.stand || '').trim().toLowerCase());
    if (!s) return;
    if (s.area && (!touched.has('area') || !st.area)) st.area = s.area; // waypoints carry no area
    if (!st.property) st.property = s.property;
    if (st.lat == null || st.locationSource === 'stand') {
      st.lat = s.lat; st.lon = s.lon; st.locationSource = 'stand';
      drawLoc();
    }
    syncInputs();
    drawShot();
  }
  const SRC = { exif: 'From the photo', device: 'Your phone’s location', map: 'Pinned on the map', stand: 'At the stand' };
  // With a location but no stand, and nothing within STAND_RADIUS_M to fill
  // in, offer the nearest waypoint or stand: one tap names the entry, and the
  // pin stays where the photo or phone put it.
  function drawOffer() {
    const box = $('#nearoffer', form);
    if (!box) return;
    const best = st.lat != null && !(st.stand || '').trim() && !nearestStand() ? nearestPlace(OFFER_RADIUS_M) : null;
    box.hidden = !best;
    if (!best) { box.innerHTML = ''; return; }
    box.innerHTML = html`<span>Nearest ${best.waypoint ? 'waypoint' : 'stand'}: <b>${best.stand}</b>, ${Math.round(best.d)} m away.</span>
      <button type="button" class="btn small" id="usenear">Use it</button>`.s;
    $('#usenear', box).onclick = () => {
      st.stand = best.stand; touched.add('stand');
      if (best.area && !st.area) st.area = best.area;
      if (best.property && !st.property) st.property = best.property;
      markDirty(); syncInputs(); drawLoc();
    };
  }
  function drawLoc() {
    const el = $('#loc', form);
    const near = nearestStand();
    el.innerHTML = html`
      <span class="lbl">Location</span>
      ${st.lat != null ? html`<div class="minimap" id="minimap" role="region" aria-label="Map preview"></div>
        <p class="hint">${SRC[st.locationSource] || 'Location'} · ${st.lat.toFixed(5)}, ${st.lon.toFixed(5)}${near ? ` · ${Math.round(near.d)} m from ${near.stand}` : ''}</p>`
        : html`<p class="hint">No location yet. It's used for the weather, and for finding hunts near the same stand.</p>`}
      <p class="nearoffer" id="nearoffer" role="status" hidden></p>
      <div class="locbtns">
        <button type="button" class="btn small" id="here">${icon('locate')}Use my location</button>
        <button type="button" class="btn small" id="pick">${icon('map')}${st.lat != null ? 'Move pin' : 'Pick on map'}</button>
        ${st.lat != null ? html`<button type="button" class="btn small" id="clearloc">Clear</button>` : ''}
      </div>`.s;
    $('#here', el).onclick = () => {
      if (!navigator.geolocation) return toast('Location isn’t available on this device.');
      toast('Finding your location…');
      navigator.geolocation.getCurrentPosition(
        (p) => { touched.add('location'); setLocation(+p.coords.latitude.toFixed(6), +p.coords.longitude.toFixed(6), 'device'); },
        (err) => toast(err.code === 1 ? 'Location permission was denied.' : 'Couldn’t get your location.'),
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 60000 });
    };
    $('#pick', el).onclick = async () => {
      const m = await import('./map.js');
      const center = [me.property.lat ?? 39.8283, me.property.lon ?? -98.5795];
      const r = await m.pickLocation({ lat: st.lat, lon: st.lon, center, stands: sugg.stands });
      if (r) { touched.add('location'); setLocation(r.lat, r.lon, r.stand ? 'stand' : 'map', { stand: r.stand }); }
    };
    drawOffer();
    const cl = $('#clearloc', el);
    if (cl) cl.onclick = () => { st.lat = st.lon = null; st.locationSource = ''; touched.add('location'); markDirty(); drawLoc(); };
    if (minimap) { minimap.remove(); minimap = null; }
    if (st.lat != null) {
      import('./map.js').then(async (m) => {
        const box = $('#minimap', form);
        if (!box) return;
        const { L, map } = await m.makeMap(box, st.lat, st.lon, 16, { interactive: false });
        L.marker([st.lat, st.lon], { icon: m.huntIcon(L), interactive: false, keyboard: false }).addTo(map);
        minimap = map;
      }).catch(() => { const b = $('#minimap', form); if (b) b.textContent = 'Map unavailable offline.'; });
    }
    const standEl = $('#f-stand', form);
    if (standEl && standEl._ac) standEl._ac.refresh();
  }

  // --- hunters ------------------------------------------------------------------
  function drawHunters() {
    const showShooter = !st.noHarvest && hasShooter(st.kind) && st.hunters.length > 1;
    $('#hunters', form).innerHTML = st.hunters.map((h, i) => html`
      <div class="hunterrow">
        <div class="field"><label class="sr" for="hn${i}">Hunter ${i + 1}</label>
          <input id="hn${i}" data-hunter="${i}" data-sugg="hunters" value="${h.name}" placeholder="Name" autocomplete="off" autocapitalize="words"></div>
        ${showShooter ? html`<label class="shooter"><input type="radio" name="shooter" data-shooter="${i}" ${raw(h.isShooter ? 'checked' : '')}>Took it</label>` : raw('<span></span>')}
        ${st.hunters.length > 1 ? html`<button type="button" class="iconbtn" data-rmh="${i}" aria-label="Remove ${h.name || 'hunter'}">${icon('close')}</button>` : raw('<span></span>')}
      </div>`.s).join('');
    $$('[data-hunter]', form).forEach((el) => {
      el.oninput = () => { st.hunters[+el.dataset.hunter].name = el.value; touched.add('hunters'); markDirty(); };
      el.onchange = () => { prefillWeapon(); drawWeapon(); syncInputs(); };
    });
    $$('[data-shooter]', form).forEach((el) => (el.onchange = () => {
      st.hunters.forEach((h, j) => (h.isShooter = j === +el.dataset.shooter));
      touched.add('hunters'); markDirty(); prefillWeapon(); drawWeapon(); syncInputs();
    }));
    $$('[data-rmh]', form).forEach((b) => (b.onclick = () => {
      const [gone] = st.hunters.splice(+b.dataset.rmh, 1);
      if (gone.isShooter && st.hunters[0]) st.hunters[0].isShooter = true;
      touched.add('hunters'); markDirty(); drawHunters();
    }));
    wireAutocompletes($('#hunters', form));
  }
  $('#addhunter', form).onclick = () => {
    st.hunters.push({ name: '', isShooter: !st.hunters.length });
    touched.add('hunters'); markDirty(); drawHunters();
    $(`#hn${st.hunters.length - 1}`, form).focus();
  };

  // Small field builders for the harvest section. Inputs bind through
  // data-f like the rest of the form; chips set st[field] (tap again to clear).
  const numIn = (f, label, { step = '0.01', mode = 'decimal', hint = '' } = {}) => html`<div class="field"><label for="f-${f}">${label}</label>
    <input id="f-${f}" type="number" inputmode="${mode}" step="${step}" min="0" data-f="${f}" placeholder="${hint}"></div>`;
  const textIn = (f, label, { sugg = '', hint = '' } = {}) => html`<div class="field"><label for="f-${f}">${label}</label>
    <input id="f-${f}" data-f="${f}" data-sugg="${sugg}" autocomplete="off" placeholder="${hint}"></div>`;
  const chipsIn = (f, label, options, labelOf = (o) => o) => html`<div class="field"><span class="lbl" id="l-${f}">${label}</span>
    <div class="seg" role="group" aria-labelledby="l-${f}">${options.map((o) => html`<button type="button" class="chip" data-pick="${f}" data-v="${String(o)}" aria-pressed="${String(st[f] === o)}">${labelOf(o)}</button>`)}</div></div>`;
  const weightIn = (label) => html`<div class="row2">${numIn('weightLb', label, { step: '0.1' })}
    <div class="field"><label for="f-wk">Weighed</label><select id="f-wk" data-f="weightKind">
      ${['Field dressed', 'Live', 'Estimated'].map((o) => html`<option>${o}</option>`)}</select></div></div>`;
  const shotIn = (placement) => html`${numIn('shotYd', 'Shot distance (yd)', { step: '1', mode: 'numeric' })}
    ${placement ? chipsIn('shotPlacement', 'Shot placement', PLACEMENTS) : ''}`;
  const valLabel = me.validationLabel || 'Harvest validation';
  const valIn = () => (needsValidation(st) && !st.notRecovered ? html`<div class="field"><label for="f-val">${valLabel}</label>
    <input id="f-val" data-f="validation" data-sugg="validation" autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="next" placeholder="Tag or confirmation #"></div>` : '');
  const setupIn = () => chipsIn('setup', KIND[st.kind].setup, SETUPS[st.kind]);
  const activityIn = () => chipsIn('activity', KIND[st.kind].activity, ACTIVITY[st.kind]);
  const scoreText = () => {
    const sc = turkeyScore(st);
    return sc != null ? `NWTF score: ${num(sc, 2)}` : 'NWTF score: enter the weight and beard (and spurs) to see it.';
  };

  const sizeTotal = (size) => SEXES.reduce((a, [sex]) => a + st.catch[size][sex], 0);

  // --- sightings (no-harvest or optional alongside harvest) ---------------------
  let sightOpen = st.sightings.length > 0;
  function renderSightings(box) {
    if (!box) return;
    const quick = SIGHTING_QUICK[st.kind] || SIGHTING_QUICK.deer;
    const total = sightingTotal(st);
    box.innerHTML = html`
      <div class="sight-quick" role="group" aria-label="Quick add animal seen">
        ${quick.map((sp) => html`<button type="button" class="chip" data-sq="${sp}">+ ${sp}</button>`)}
      </div>
      <div class="sight-list">
        ${st.sightings.map((s, i) => {
          const open = !!(s._open || s.seenAt || s.reason || s.notes);
          return html`<div class="sight-card" data-sg="${i}">
            <div class="sight-main">
              <div class="field"><label class="sr" for="sg-sp-${i}">Species ${i + 1}</label>
                <input id="sg-sp-${i}" data-sg-sp="${i}" data-sugg="sightingSpecies" value="${s.species}" placeholder="Species (e.g. Buck, Doe)" autocomplete="off"></div>
              <div class="stepper" role="group" aria-label="Count of ${s.species || 'animal ' + (i + 1)}">
                <button type="button" data-sg-step="${i}" data-d="-1" aria-label="One fewer">−</button>
                <input type="number" inputmode="numeric" min="0" data-sg-ct="${i}" value="${s.count}" aria-label="Count">
                <button type="button" data-sg-step="${i}" data-d="1" aria-label="One more">+</button>
              </div>
              <button type="button" class="sight-detbtn" data-sg-det="${i}" aria-expanded="${String(open)}">${open ? 'Less' : 'Details'}</button>
              <button type="button" class="iconbtn" data-sg-rm="${i}" aria-label="Remove ${s.species || 'sighting'}">${icon('close')}</button>
            </div>
            ${open ? html`<div class="sight-extra">
              <div class="row2">
                <div class="field"><label for="sg-at-${i}">Time seen</label><input id="sg-at-${i}" type="time" data-sg-at="${i}" value="${s.seenAt || ''}"></div>
                <div class="field"><label for="sg-note-${i}">Note</label><input id="sg-note-${i}" data-sg-note="${i}" data-sugg="sightingNotes" value="${s.notes || ''}" placeholder="e.g. 8pt cruising scrape" autocomplete="off"></div>
              </div>
              <div class="field"><span class="lbl">Why not shot</span>
                <div class="seg" role="group" aria-label="Why not shot">
                  ${SIGHTING_REASONS.map((r) => html`<button type="button" class="chip" data-sg-rs="${i}" data-v="${r}" aria-pressed="${String(s.reason === r)}">${r}</button>`)}
                </div>
              </div>
            </div>` : ''}
          </div>`;
        })}
      </div>
      <div><button type="button" class="btn small" id="add-sight">+ Add animal</button>
        <span class="hint" id="sg-total">${total ? `Total seen: ${total}` : 'Leave empty if nothing was seen.'}</span></div>`.s;

    const refreshSummary = () => {
      const n = sightingTotal(st);
      const t = $('#sg-total', box);
      if (t) t.textContent = n ? `Total seen: ${n}` : 'Leave empty if nothing was seen.';
      const sum = $('#harv-sightings > summary .hint', form);
      if (sum) sum.textContent = n ? `(optional · ${n} seen)` : '(optional)';
    };
    $$('[data-sq]', box).forEach((b) => (b.onclick = () => {
      const sp = b.dataset.sq;
      const existingRow = st.sightings.find((s) => s.species.toLowerCase() === sp.toLowerCase() && !s.seenAt && !s.reason && !s.notes);
      if (existingRow) existingRow.count++;
      else st.sightings.push({ species: sp, count: 1, seenAt: '', reason: '', notes: '', _open: false });
      markDirty();
      renderSightings(box);
      refreshSummary();
    }));
    $('#add-sight', box).onclick = () => {
      st.sightings.push({ species: '', count: 1, seenAt: '', reason: '', notes: '', _open: false });
      markDirty();
      renderSightings(box);
      refreshSummary();
      $(`#sg-sp-${st.sightings.length - 1}`, box)?.focus();
    };
    $$('[data-sg-sp]', box).forEach((el) => (el.oninput = () => { st.sightings[+el.dataset.sgSp].species = el.value; markDirty(); }));
    $$('[data-sg-ct]', box).forEach((el) => (el.oninput = () => {
      st.sightings[+el.dataset.sgCt].count = Math.max(0, Math.floor(+el.value || 0));
      markDirty(); refreshSummary();
    }));
    $$('[data-sg-step]', box).forEach((b) => (b.onclick = () => {
      const idx = +b.dataset.sgStep, row = st.sightings[idx];
      row.count = Math.max(0, (+row.count || 0) + +b.dataset.d);
      $(`[data-sg-ct="${idx}"]`, box).value = row.count;
      markDirty(); refreshSummary();
    }));
    $$('[data-sg-det]', box).forEach((b) => (b.onclick = () => {
      const s = st.sightings[+b.dataset.sgDet];
      s._open = !(s._open || s.seenAt || s.reason || s.notes);
      if (!s._open) { s.seenAt = ''; s.reason = ''; s.notes = ''; }
      renderSightings(box);
    }));
    $$('[data-sg-rm]', box).forEach((b) => (b.onclick = () => {
      st.sightings.splice(+b.dataset.sgRm, 1);
      markDirty(); renderSightings(box); refreshSummary();
    }));
    $$('[data-sg-at]', box).forEach((el) => (el.oninput = () => { st.sightings[+el.dataset.sgAt].seenAt = el.value; markDirty(); }));
    $$('[data-sg-note]', box).forEach((el) => (el.oninput = () => { st.sightings[+el.dataset.sgNote].notes = el.value; markDirty(); }));
    $$('[data-sg-rs]', box).forEach((b) => (b.onclick = () => {
      const idx = +b.dataset.sgRs, v = b.dataset.v, s = st.sightings[idx];
      s.reason = s.reason === v ? '' : v;
      markDirty();
      $$(`[data-sg-rs="${idx}"]`, box).forEach((x) => x.setAttribute('aria-pressed', String(s.reason === x.dataset.v)));
    }));
    wireAutocompletes(box);
  }

  // --- harvest ------------------------------------------------------------------
  function drawHarvest() {
    const el = $('#harvest', form);
    const k = st.kind;
    if (st.noHarvest) {
      el.innerHTML = html`
        <div id="sightbox" class="form"></div>
        ${k === 'trap' ? html`
          ${textIn('bait', 'Bait', { sugg: 'trapBait', hint: 'e.g. soured corn' })}
          ${setupIn()}
          ${numIn('escaped', 'Got away or wouldn’t go in', { step: '1', mode: 'numeric' })}` : ''}
        ${k === 'waterfowl' || k === 'dove' ? html`
          ${setupIn()}
          ${activityIn()}
          ${textIn('decoys', 'Decoys', { sugg: 'decoys', hint: k === 'dove' ? 'e.g. 4 spinners on the fence' : 'e.g. 3 dozen mallards, 2 spinners' })}
          ${k === 'waterfowl' ? textIn('calls', 'Calls', { sugg: 'calls' }) : ''}
          ${numIn('shells', 'Shells fired (whole party)', { step: '1', mode: 'numeric' })}` : ''}
        ${k === 'turkey' ? html`
          ${activityIn()}
          ${setupIn()}
          ${textIn('decoys', 'Decoys', { sugg: 'decoys', hint: 'e.g. jake and hen' })}
          ${textIn('calls', 'Calls', { sugg: 'calls', hint: 'e.g. box, slate' })}` : ''}
        ${k === 'hog' ? setupIn() : ''}
        ${k === 'varmint' ? html`${setupIn()}${textIn('calls', 'Calls', { sugg: 'calls', hint: 'e.g. e-caller, rabbit distress' })}` : ''}`.s;
      renderSightings($('#sightbox', el));
      $$('[data-pick]', el).forEach((b) => (b.onclick = () => {
        const f = b.dataset.pick;
        st[f] = st[f] === b.dataset.v ? '' : b.dataset.v;
        touched.add(f); markDirty();
        $$(`[data-pick="${f}"]`, el).forEach((x) => x.setAttribute('aria-pressed', String(st[f] === x.dataset.v)));
      }));
      syncInputs();
      wireAutocompletes(el);
      return;
    }
    if (isCatch(k)) {
      el.innerHTML = html`
        ${SIZES.map(([size, label]) => html`<fieldset class="catchsize">
          <legend>${label} <span class="hint">(<span data-sizetotal="${size}">${sizeTotal(size)}</span>)</span></legend>
          <div class="catchrow">${SEXES.map(([sex, sexLabel]) => html`<div class="counter">
            <span class="lbl" id="c-${size}-${sex}">${sexLabel}</span>
            <div class="stepper" role="group" aria-labelledby="c-${size}-${sex}">
              <button type="button" data-cstep="${size}|${sex}" data-d="-1" aria-label="One fewer ${label.toLowerCase()}, ${sexLabel.toLowerCase()}">−</button>
              <input type="number" inputmode="numeric" min="0" data-ccount="${size}|${sex}" value="${st.catch[size][sex]}" aria-label="${label}, ${sexLabel.toLowerCase()}">
              <button type="button" data-cstep="${size}|${sex}" data-d="1" aria-label="One more ${label.toLowerCase()}, ${sexLabel.toLowerCase()}">+</button>
            </div></div>`)}</div>
        </fieldset>`)}
        <p class="catchtotal" aria-live="polite" id="catchtotal"></p>
        ${k === 'trap' ? html`
          ${numIn('weightLb', 'Estimated total weight (lb, optional)', { step: '1' })}
          ${textIn('bait', 'Bait', { sugg: 'trapBait', hint: 'e.g. soured corn' })}
          ${setupIn()}
          ${numIn('escaped', 'Got away or wouldn’t go in', { step: '1', mode: 'numeric' })}`
        : html`
          ${weightIn('Heaviest hog (lb)')}
          ${numIn('tuskIn', 'Longest tusk (in)')}
          ${setupIn()}
          ${shotIn(true)}
          <div id="shotrec"></div>`}`.s;
      const retotal = () => {
        SIZES.forEach(([size]) => { $(`[data-sizetotal="${size}"]`, el).textContent = sizeTotal(size); });
        const by = SEXES.map(([sex, , one, many]) => { const x = SIZES.reduce((a, [size]) => a + st.catch[size][sex], 0); return [x, x === 1 ? one : many]; }).filter(([n]) => n);
        const n = by.reduce((a, [x]) => a + x, 0);
        $('#catchtotal', el).textContent = n ? `Total: ${n} ${n === 1 ? 'hog' : 'hogs'} (${by.map(([x, l]) => `${x} ${l}`).join(', ')})` : 'Total: none counted yet';
      };
      $$('[data-ccount]', el).forEach((i) => (i.oninput = () => {
        const [size, sex] = i.dataset.ccount.split('|');
        st.catch[size][sex] = Math.max(0, Math.floor(+i.value || 0)); markDirty(); retotal();
      }));
      $$('[data-cstep]', el).forEach((b) => (b.onclick = () => {
        const [size, sex] = b.dataset.cstep.split('|');
        st.catch[size][sex] = Math.max(0, st.catch[size][sex] + +b.dataset.d);
        $(`[data-ccount="${b.dataset.cstep}"]`, el).value = st.catch[size][sex];
        markDirty(); retotal();
      }));
      retotal();
    } else if (k === 'varmint') {
      // A counter for each common varmint, then named rows for anything else.
      const stepper = (key, label, count) => html`<div class="stepper" role="group" aria-label="${label}">
        <button type="button" data-vstep="${key}" data-d="-1" aria-label="One fewer: ${label}">−</button>
        <input type="number" inputmode="numeric" min="0" data-vcount="${key}" value="${count}" aria-label="${label}">
        <button type="button" data-vstep="${key}" data-d="1" aria-label="One more: ${label}">+</button></div>`;
      const named = (sp) => st.bag.find((b) => b.species === sp);
      const others = st.bag.map((b, i) => [b, i]).filter(([b]) => !VARMINTS.includes(b.species));
      el.innerHTML = html`
        ${VARMINTS.map((sp) => html`<div class="bagrow"><span class="lbl">${sp}</span>${stepper(sp, sp, (named(sp) || {}).count || 0)}<span></span></div>`)}
        ${others.map(([b, i]) => html`<div class="bagrow">
          <div class="field"><label class="sr" for="vo${i}">Other varmint</label>
            <input id="vo${i}" data-vother="${i}" data-sugg="bagspecies" value="${b.species}" placeholder="What was it? (e.g. armadillo)" autocomplete="off"></div>
          ${stepper(i, b.species || 'other', b.count)}
          <button type="button" class="iconbtn" data-rmb="${i}" aria-label="Remove ${b.species || 'other'}">${icon('close')}</button>
        </div>`)}
        <div><button type="button" class="btn small" id="addother">+ Other</button> <span class="hint">Total: <strong id="bagtotal">${st.bag.reduce((a, b) => a + (+b.count || 0), 0)}</strong></span></div>
        ${setupIn()}
        ${textIn('calls', 'Calls', { sugg: 'calls', hint: 'e.g. e-caller, rabbit distress' })}
        ${shotIn(false)}
        <div id="shotrec"></div>`.s;
      // key: a VARMINTS name, or the bag index of an "Other" row. A named row
      // at zero stays in the bag (Save drops it), so indexes never shift.
      const setCount = (key, n) => {
        n = Math.max(0, Math.floor(+n || 0));
        if (VARMINTS.includes(key)) {
          const row = named(key);
          if (row) row.count = n;
          else if (n) st.bag.push({ species: key, count: n });
        } else st.bag[+key].count = n;
        touched.add('species'); markDirty();
        $('#bagtotal', el).textContent = st.bag.reduce((a, b) => a + (+b.count || 0), 0);
        return n;
      };
      $$('[data-vcount]', el).forEach((i) => (i.oninput = () => setCount(i.dataset.vcount, i.value)));
      $$('[data-vstep]', el).forEach((b) => (b.onclick = () => {
        const inp = $(`[data-vcount="${b.dataset.vstep}"]`, el);
        inp.value = setCount(b.dataset.vstep, +inp.value + +b.dataset.d);
      }));
      $$('[data-vother]', el).forEach((i) => (i.oninput = () => { st.bag[+i.dataset.vother].species = i.value; touched.add('species'); markDirty(); }));
      $$('[data-rmb]', el).forEach((b) => (b.onclick = () => { st.bag.splice(+b.dataset.rmb, 1); markDirty(); drawHarvest(); }));
      $('#addother', el).onclick = () => { st.bag.push({ species: '', count: 1 }); markDirty(); drawHarvest(); $(`#vo${st.bag.length - 1}`, el).focus(); };
    } else if (isBag(k)) {
      const total = st.bag.reduce((a, b) => a + (+b.count || 0), 0);
      el.innerHTML = html`
        ${st.bag.map((b, i) => html`<div class="bagrow">
          <div class="field"><label class="sr" for="bs${i}">Species ${i + 1}</label>
            <input id="bs${i}" data-bag="${i}" data-sugg="bagspecies" value="${b.species}" placeholder="Species" autocomplete="off"></div>
          <div class="stepper" role="group" aria-label="Count">
            <button type="button" data-step="${i}" data-d="-1" aria-label="One fewer">−</button>
            <input type="number" inputmode="numeric" min="0" data-count="${i}" value="${b.count}" aria-label="Count of ${b.species || 'species ' + (i + 1)}">
            <button type="button" data-step="${i}" data-d="1" aria-label="One more">+</button>
          </div>
          ${st.bag.length > 1 ? html`<button type="button" class="iconbtn" data-rmb="${i}" aria-label="Remove ${b.species || 'species'}">${icon('close')}</button>` : raw('<span></span>')}
        </div>`)}
        <div><button type="button" class="btn small" id="addbag">+ Add species</button> <span class="hint">Total: <strong id="bagtotal">${total}</strong></span></div>
        ${numIn('shells', 'Shells fired (whole party)', { step: '1', mode: 'numeric' })}
        ${setupIn()}
        ${activityIn()}
        ${textIn('decoys', 'Decoys', { sugg: 'decoys', hint: k === 'dove' ? 'e.g. 4 spinners on the fence' : 'e.g. 3 dozen mallards, 2 spinners' })}
        ${k === 'waterfowl' ? textIn('calls', 'Calls', { sugg: 'calls' }) : ''}
        ${textIn('bands', 'Band numbers', { sugg: 'bands', hint: 'Report at reportband.gov' })}`.s;
      const retotal = () => { $('#bagtotal', el).textContent = st.bag.reduce((a, b) => a + (+b.count || 0), 0); };
      $$('[data-bag]', el).forEach((i) => (i.oninput = () => { st.bag[+i.dataset.bag].species = i.value; touched.add('species'); markDirty(); }));
      $$('[data-count]', el).forEach((i) => (i.oninput = () => { st.bag[+i.dataset.count].count = +i.value || 0; markDirty(); retotal(); }));
      $$('[data-step]', el).forEach((b) => (b.onclick = () => {
        const row = st.bag[+b.dataset.step];
        row.count = Math.max(0, (+row.count || 0) + +b.dataset.d);
        $(`[data-count="${b.dataset.step}"]`, el).value = row.count;
        markDirty(); retotal();
      }));
      $$('[data-rmb]', el).forEach((b) => (b.onclick = () => { st.bag.splice(+b.dataset.rmb, 1); markDirty(); drawHarvest(); }));
      $('#addbag', el).onclick = () => { st.bag.push({ species: '', count: 1 }); markDirty(); drawHarvest(); $(`#bs${st.bag.length - 1}`, el).focus(); };
    } else if (k === 'turkey') {
      el.innerHTML = html`
        ${chipsIn('sex', 'Age and sex', SEX.turkey)}
        ${numIn('weightLb', 'Weight (lb)', { step: '0.1' })}
        <div class="row2">${numIn('beardIn', 'Beard (in)', { hint: 'several: add them up' })}${numIn('beards', 'Beards', { step: '1', mode: 'numeric', hint: '1' })}</div>
        <div class="row2">${numIn('spurLIn', 'Left spur (in)')}${numIn('spurRIn', 'Right spur (in)')}</div>
        <p class="hint" id="tscore" aria-live="polite">${scoreText()}</p>
        ${activityIn()}
        ${setupIn()}
        ${textIn('decoys', 'Decoys', { sugg: 'decoys', hint: 'e.g. jake and hen' })}
        ${textIn('calls', 'Calls', { sugg: 'calls', hint: 'e.g. box, slate' })}
        ${shotIn(false)}
        ${valIn()}
        <div id="shotrec"></div>`.s;
    } else {
      const antlers = st.sex !== 'Doe' && st.sex !== 'Button buck';
      el.innerHTML = html`
        ${chipsIn('sex', 'Sex', SEX.deer)}
        ${chipsIn('ageClass', 'Age (years, estimated)', DEER_AGES)}
        ${weightIn('Weight (lb)')}
        ${antlers ? html`<div class="row3">
          ${numIn('points', 'Points', { step: '1', mode: 'numeric' })}${numIn('rackIn', 'Rack, gross (in)', { step: '0.1' })}${numIn('spreadIn', 'Inside spread (in)', { step: '0.1' })}
        </div>
        <div class="row2">${numIn('beamIn', 'Main beam (in)', { step: '0.1' })}${numIn('baseIn', 'Beam circumference (in)', { step: '0.1' })}</div>` : ''}
        ${st.sex === 'Doe' ? chipsIn('lactating', 'Lactating', [true, false], (v) => (v ? 'Yes' : 'No')) : ''}
        ${shotIn(true)}
        ${valIn()}
        <div id="shotrec"></div>`.s;
    }
    el.insertAdjacentHTML('beforeend', html`<details class="sightrec" id="harv-sightings" ${raw(sightOpen ? 'open' : '')}>
      <summary>Animals seen (not shot) <span class="hint">(optional${st.sightings.length ? ` · ${sightingTotal(st)} seen` : ''})</span></summary>
      <div id="sightbox" class="form" style="margin-top:10px"></div>
    </details>`.s);
    const hs = $('#harv-sightings', el);
    hs.ontoggle = (e) => { sightOpen = e.target.open; };
    renderSightings($('#sightbox', el));
    $$('[data-pick]', el).forEach((b) => (b.onclick = () => {
      const f = b.dataset.pick;
      const v = f === 'lactating' ? b.dataset.v === 'true' : b.dataset.v;
      st[f] = st[f] === v ? (f === 'lactating' ? null : '') : v;
      touched.add(f); markDirty();
      if (f === 'sex' && k === 'deer') {
        if (st.sex === 'Doe' || st.sex === 'Button buck') st.points = st.rackIn = st.spreadIn = st.beamIn = st.baseIn = null;
        if (st.sex !== 'Doe') st.lactating = null;
        drawHarvest();
        return;
      }
      $$(`[data-pick="${f}"]`, el).forEach((x) => x.setAttribute('aria-pressed', String(st[f] === (f === 'lactating' ? x.dataset.v === 'true' : x.dataset.v))));
    }));
    drawShot();
    syncInputs();
    wireAutocompletes(el);
  }
  form.addEventListener('input', (e) => {
    if (st.kind === 'turkey' && ['weightLb', 'beardIn', 'spurLIn', 'spurRIn'].includes(e.target.dataset.f)) $('#tscore', form).textContent = scoreText();
  });

  // --- shot and recovery (big game, optional) -----------------------------------
  // Outcome (recovered vs. not recovered) plus optional map pins: shot from,
  // animal when hit, last blood found, and recovery spot. Distances in yards.
  let shotOpen = !!(st.notRecovered || st.shot || st.hit || st.lastBlood || st.recovered);
  const yards = (a, b) => (a && b ? Math.round(metres(a.lat, a.lon, b.lat, b.lon) * 1.09361) : null);
  function drawShot() {
    const box = $('#shotrec', form);
    if (!box) return;
    const stand = (sugg.stands || []).find((x) => x.stand.toLowerCase() === (st.stand || '').trim().toLowerCase());
    const rows = [
      ['shot', 'Shot from', stand ? { label: `Use ${stand.stand}`, pt: { lat: stand.lat, lon: stand.lon } } : null],
      ['hit', 'Animal when hit', null],
      ['lastBlood', 'Last blood (optional)', st.lat != null ? { label: 'Use the entry’s location', pt: { lat: st.lat, lon: st.lon } } : null],
      ...(!st.notRecovered ? [['recovered', 'Recovered', st.lat != null ? { label: 'Use the entry’s location', pt: { lat: st.lat, lon: st.lon } } : null]] : []),
    ];
    const shotYd = yards(st.shot, st.hit);
    const bloodYd = yards(st.hit, st.lastBlood);
    const trackYd = st.notRecovered ? null : yards(st.hit, st.recovered);
    const distParts = [
      shotYd != null && `Shot ${shotYd} yd`,
      bloodYd != null && `last blood ${bloodYd} yd`,
      trackYd != null && `tracked ${trackYd} yd`,
    ].filter(Boolean);
    box.innerHTML = html`<details class="shotrec" ${raw(shotOpen ? 'open' : '')}>
      <summary>Shot and recovery <span class="hint">(optional)</span>${st.notRecovered ? raw(' <span class="unrec">not recovered</span>') : ''}</summary>
      <div class="field sr-outcome"><span class="lbl" id="l-outcome">Outcome</span>
        <div class="seg" role="group" aria-labelledby="l-outcome">
          <button type="button" class="chip" data-outcome="recovered" aria-pressed="${String(!st.notRecovered)}">Recovered</button>
          <button type="button" class="chip" data-outcome="unrecovered" aria-pressed="${String(!!st.notRecovered)}">Not recovered</button>
        </div>
      </div>
      ${rows.map(([k, label, quick]) => html`<div class="sr-row">
        <span class="lbl">${label}</span>
        <span class="hint">${st[k] ? `${st[k].lat.toFixed(5)}, ${st[k].lon.toFixed(5)}` : 'Not set'}</span>
        <span class="sr-btns">
          ${quick && !st[k] ? html`<button type="button" class="btn small" data-quickpt="${k}">${quick.label}</button>` : ''}
          <button type="button" class="btn small" data-pickpt="${k}" aria-label="${st[k] ? 'Move' : 'Pick'}: ${label}">${icon('map')}${st[k] ? 'Move' : 'Pick'}</button>
          ${st[k] ? html`<button type="button" class="btn small" data-clrpt="${k}" aria-label="Clear: ${label}">Clear</button>` : ''}
        </span></div>`)}
      ${distParts.length ? html`<p class="srdist">${distParts.join(' · ')}</p>` : ''}
    </details>`.s;
    $('details', box).ontoggle = (e) => { shotOpen = e.target.open; };
    $$('[data-outcome]', box).forEach((b) => (b.onclick = () => {
      const next = b.dataset.outcome === 'unrecovered';
      if (!!st.notRecovered === next) return;
      st.notRecovered = next;
      if (next) { st.recovered = null; st.validation = ''; }
      shotOpen = true;
      markDirty();
      drawHarvest();
    }));
    const quick = Object.fromEntries(rows.map(([k, , q]) => [k, q]));
    $$('[data-quickpt]', box).forEach((b) => (b.onclick = () => { st[b.dataset.quickpt] = quick[b.dataset.quickpt].pt; markDirty(); drawShot(); }));
    $$('[data-clrpt]', box).forEach((b) => (b.onclick = () => { st[b.dataset.clrpt] = null; markDirty(); drawShot(); }));
    const pickHints = {
      shot: 'Tap the map where the shot was taken, or tap a stand.',
      hit: 'Tap the map where the animal was standing when hit.',
      lastBlood: 'Tap the approximate spot where blood was last found.',
      recovered: 'Tap the map where the animal was recovered.',
    };
    $$('[data-pickpt]', box).forEach((b) => (b.onclick = async () => {
      const k = b.dataset.pickpt;
      const at = st[k] || (k === 'shot' && quick.shot && quick.shot.pt) || (st.lat != null ? { lat: st.lat, lon: st.lon } : null);
      const refPoints = ['shot', 'hit', 'lastBlood', 'recovered']
        .filter((role) => role !== k && st[role])
        .map((role) => ({ role, pt: st[role] }));
      const m = await import('./map.js');
      const r = await m.pickLocation({
        lat: at && at.lat,
        lon: at && at.lon,
        center: [me.property.lat ?? 39.8283, me.property.lon ?? -98.5795],
        stands: sugg.stands,
        title: rows.find(([rk]) => rk === k)?.[1].replace(/\s*\(optional\)$/, '') || 'Drop a pin',
        hint: pickHints[k],
        markerRole: k,
        markerOpts: { weaponType: st.weaponType, kind: st.kind, bag: st.bag },
        refPoints,
      });
      if (r) { st[k] = { lat: r.lat, lon: r.lon }; markDirty(); drawShot(); }
    }));
  }

  // --- weapon -------------------------------------------------------------------
  function drawWeapon() {
    const types = sugg.weaponTypes && sugg.weaponTypes.length ? sugg.weaponTypes : ['Rifle', 'Shotgun', 'Bow', 'Crossbow', 'Muzzleloader', 'Handgun'];
    $('#wtypes', form).innerHTML = types.map((t) => html`<button type="button" class="chip" data-wt="${t}" aria-pressed="${String(st.weaponType === t)}">${t}</button>`.s).join('');
    $$('[data-wt]', form).forEach((b) => (b.onclick = () => {
      st.weaponType = st.weaponType === b.dataset.wt ? '' : b.dataset.wt;
      touched.add('weaponType'); markDirty(); drawWeapon();
    }));
  }

  // --- status and save ------------------------------------------------------------
  // A new entry can be saved while photos are still uploading, or with none
  // uploaded at all: saving puts it in the phone's outbox, which finishes the
  // job when there's signal. Only photos still being read must finish first.
  function drawStatus() {
    if (saving) { $('#save', form).disabled = true; return; } // keep "Saving…" in view until it's done
    const reading = st.photos.filter((p) => p.status === 'reading').length;
    const pending = st.photos.filter((p) => p.status === 'uploading' || p.status === 'queued' || p.status === 'error').length;
    const msg = reading ? `Reading ${reading} photo${reading > 1 ? 's' : ''}…`
      : pending && !existing ? `${pending} photo${pending > 1 ? 's' : ''} still to upload. You can save now; they'll go with the entry.`
      : pending ? `Uploading ${pending} photo${pending > 1 ? 's' : ''}…` : '';
    $('#status', form).textContent = msg;
    $('#save', form).disabled = saving || reading > 0 || (!!existing && pending > 0);
  }

  // The checks the server makes, done here too so an entry saved with no
  // signal doesn't sit in the outbox only to be refused later.
  function problem(body) {
    if (!body.harvestedAt) return 'Enter the date and time.';
    if (body.endedAt) {
      const start = parseLocal(body.harvestedAt), end = parseLocal(body.endedAt);
      if (isNaN(end) || end <= start) return 'End time must be after the start time.';
      if (end - start > 24 * 3600e3) return 'Sit duration can’t be more than 24 hours.';
    }
    if (!body.hunters.length) return st.kind === 'trap' ? 'Add who checked the trap.' : 'Add at least one hunter.';
    if (!body.noHarvest && hasShooter(st.kind) && body.hunters.length > 1 && body.hunters.filter((h) => h.isShooter).length !== 1) return 'Mark which hunter took the animal.';
    if (!body.noHarvest && isBag(st.kind) && !body.bag.length) return st.kind === 'varmint' ? 'Count at least one animal.' : 'Add at least one species and count to the bag.';
    if (!body.noHarvest && isCatch(st.kind) && !body.catch.length) return 'Count at least one hog.';
    if (body.sightings.some((s) => s.count > 500)) return 'A sighting count is too large.';
    return '';
  }

  // New entries: outbox first (so nothing is lost if signal drops mid-save),
  // then upload straight away when possible. On a weak signal that can take
  // minutes, so after SAVE_WAIT_MS the upload carries on in the background
  // and the log opens (the entry shows under "Waiting to upload").
  async function saveNew(body) {
    const ob = self.HLOutbox;
    st.clientId ||= ob.uuid();
    delete body.photoIds;
    const rec = {
      clientId: st.clientId, savedAt: saved ? saved.savedAt : Date.now(), body, state: 'waiting', error: '', tries: 0,
      photos: st.photos.map((p) => ({ clientId: p.clientId || ob.uuid(), serverId: p.id || null, blob: p.id ? null : (p.blob || p.file || null),
        small: p.id ? null : (p.small || null), takenAt: p.takenAt || '' }))
        .filter((p) => p.serverId || p.blob),
    };
    try {
      await ob.put(rec);
    } catch (e) {
      // Phone storage won't take it (busy, full, private tab). With signal,
      // upload straight away instead; without, say so and keep the form.
      if (navigator.onLine) return saveDirect(body);
      throw new Error(`Couldn't save on this phone (${(e && e.message) || 'storage refused'}). If the phone is nearly full, free some space; in Safari, don't use a private tab. Your entry is still here.`);
    }
    // The outbox sends the photos still uploading from the form; stop the form's
    // copies so a weak signal doesn't carry each photo twice.
    queue.length = 0;
    st.photos.forEach((p) => p.xhr && p.xhr.abort());
    dirty = false;
    app.guardLeave(null);
    navigator.storage?.persist?.().catch(() => {});   // ask the browser not to clear saved photos
    const mine = async () => (await ob.all()).find((r) => r.clientId === rec.clientId);
    let result = { uploaded: [], status: 'offline' };
    if (navigator.onLine) {
      const attempt = (async () => {
        let r = await ob.sync();
        // A sync already running when we saved won't have seen this entry; run once more.
        if (r.status === 'ok' && !r.uploaded.some((u) => u.clientId === rec.clientId) && (await mine())?.state === 'waiting') r = await ob.sync();
        return r;
      })();
      result = await Promise.race([attempt, new Promise((r) => setTimeout(() => r(null), SAVE_WAIT_MS))]);
      if (!result) {
        attempt.then((r) => { if (r && r.status === 'offline') app.retryOutbox(); }).catch(() => {});
        ob.requestBackgroundSync();
        app.updateBadge();
        toast('Saved on this phone. Weak signal: it will finish uploading on its own.');
        app.navigate('/', { replace: true });
        return;
      }
    }
    const up = result.uploaded.find((u) => u.clientId === rec.clientId);
    if (up) {
      store.upsert(up.hunt);
      toast('Saved.');
      app.navigate(`/h/${up.hunt.id}`, { replace: true });
      return;
    }
    const left = await mine();
    if (left && left.state === 'error') {
      // The server refused it (say, a field it won't accept): bring it back to the form to fix.
      await ob.remove(rec.clientId);
      dirty = true;
      app.guardLeave(() => dirty && !saving);
      throw new Error(left.error);
    }
    ob.requestBackgroundSync();
    if (navigator.onLine) app.retryOutbox(); // "online" with no bars: no event will come, so retry soon
    app.updateBadge();
    toast('Saved on this phone. It will upload when you have signal.');
    app.navigate('/', { replace: true });
  }

  // Without the outbox: photos still to send, then the entry (same IDs, so a retry can't duplicate).
  async function saveDirect(body) {
    queue.length = 0;
    for (const p of st.photos) {
      if (p.id) continue;
      if (p.xhr) p.xhr.abort();
      const send = p.blob || p.file;
      if (!send) continue;
      p.id = (await uploadPhoto(send, p.takenAt, () => {}, p.clientId)).id;
    }
    const h = await api.post('/api/hunts', { ...body, clientId: st.clientId, photoIds: st.photos.map((p) => p.id).filter(Boolean) });
    dirty = false;
    app.guardLeave(null);
    store.upsert(h);
    toast('Saved.');
    app.navigate(`/h/${h.id}`, { replace: true });
  }

  form.onsubmit = async (e) => {
    e.preventDefault();
    const err = $('#formerr', form);
    err.textContent = '';
    if (existing && st.photos.some((p) => p.status === 'error')) {
      err.textContent = 'Some photos didn’t upload. Retry them or remove them first.';
      return;
    }
    const body = {
      kind: st.kind, noHarvest: !!st.noHarvest, harvestedAt: st.harvestedAt, endedAt: st.noHarvest ? (st.endedAt || '') : '',
      lat: st.lat, lon: st.lon, locationSource: st.locationSource,
      property: st.property, area: st.area, stand: st.stand, weaponType: st.weaponType, weapon: st.weapon,
      species: st.species, sex: st.sex, weightLb: st.weightLb, weightKind: st.weightLb != null ? st.weightKind : '',
      catch: st.noHarvest ? [] : SIZES.flatMap(([size]) => SEXES.map(([sex]) => ({ size, sex, count: st.catch[size][sex] }))).filter((c) => c.count > 0),
      points: st.points, rackIn: st.rackIn, spreadIn: st.spreadIn, notes: st.notes,
      validation: !st.noHarvest && needsValidation(st) && !st.notRecovered ? st.validation : '',
      notRecovered: !st.noHarvest && hasShot(st.kind) ? !!st.notRecovered : false,
      shot: !st.noHarvest && hasShot(st.kind) ? st.shot : null, hit: !st.noHarvest && hasShot(st.kind) ? st.hit : null,
      lastBlood: !st.noHarvest && hasShot(st.kind) ? st.lastBlood : null,
      recovered: !st.noHarvest && hasShot(st.kind) && !st.notRecovered ? st.recovered : null,
      ...kindFields(st), // the server keeps only this kind's
      hunters: st.hunters.filter((h) => h.name.trim()),
      bag: st.noHarvest ? [] : st.bag.map((b) => (st.kind === 'varmint' && !b.species.trim() ? { ...b, species: 'Other' } : b)).filter((b) => b.species.trim() && b.count > 0),
      sightings: st.sightings.map((s) => ({
        species: (s.species || '').trim(),
        count: Math.floor(+s.count || 0),
        seenAt: s.seenAt || '',
        reason: s.reason || '',
        notes: (s.notes || '').trim(),
      })).filter((s) => s.species && s.count > 0),
      photoIds: st.photos.map((p) => p.id),
    };
    const bad = problem(body);
    if (bad) {
      err.textContent = bad;
      err.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    saving = true; drawStatus();
    $('#status', form).textContent = navigator.onLine ? 'Saving and looking up the weather…' : 'Saving on this phone…';
    try {
      if (!existing) {
        await saveNew(body);
        return;
      }
      const h = await api.put(`/api/hunts/${existing.id}`, body);
      store.upsert(h);
      dirty = false;
      app.guardLeave(null);
      toast('Saved.');
      app.navigate(`/h/${h.id}`);
    } catch (ex) {
      err.textContent = existing && ex.status === 0
        ? 'No signal. Changes to an existing entry need a connection; your edits are still here, so save again when you have signal.'
        : (ex && ex.message) || String(ex);
      err.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } finally {
      saving = false;
      if (main.isConnected) drawStatus();
    }
  };

  drawKind(); drawSitWindow(); drawPhotos(); drawLoc(); drawHunters(); drawHarvest(); drawWeapon(); syncInputs(); wireAutocompletes(form);

  return () => {
    acHandles.forEach((h) => h.destroy());
    acHandles.clear();
    window.removeEventListener('dragover', onDragOver);
    window.removeEventListener('dragleave', onDragLeave);
    window.removeEventListener('drop', onDrop);
    if (saved) self.HLOutbox.release(saved.clientId).catch(() => {}); // left without saving: upload it as it was
    st.photos.forEach((p) => p.url && p.url.startsWith('blob:') && URL.revokeObjectURL(p.url));
    if (minimap) minimap.remove();
  };
}

// The catch as a size → sex → count grid (every cell present, zero if none).
function catchGrid(list) {
  const g = {};
  for (const [size] of SIZES) { g[size] = {}; for (const [sex] of SEXES) g[size][sex] = 0; }
  for (const c of list || []) if (g[c.size] && c.sex in g[c.size]) g[c.size][c.sex] += c.count;
  return g;
}
