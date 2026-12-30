// Admin Settings → Map Data tab: import onX GPX/KML/KMZ (waypoints, trails, borders)
// and manually add, edit, reclassify, toggle, or delete map items.
import { api, store, ApiError, dropCachedData } from './api.js';
import { WAYPOINT_ICON_PRESETS, sanitizeMapColor } from './map-icons.js';
import { html, $, $$, toast, icon, num } from './util.js';

const plural = (n, one, many = one + 's') => `${num(n)} ${n === 1 ? one : many}`;

function fmtLen(m) {
  if (!m || m <= 0) return '';
  const yd = m * 1.0936133;
  return yd < 1000 ? `${Math.round(yd).toLocaleString()} yd` : `${(m / 1609.344).toFixed(2)} mi`;
}

function fmtAcres(sqM) {
  if (!sqM || sqM <= 0) return '';
  const ac = sqM / 4046.8564224;
  return `${ac.toFixed(ac >= 100 ? 0 : 1)} acres`;
}

async function uploadMapFile(file, { scope, keep, preview, gpxBorders }) {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('scope', scope || 'all');
  if (keep) fd.append('keep', '1');
  if (preview) fd.append('preview', '1');
  if (gpxBorders) fd.append('gpxBorders', '1');
  let res;
  try {
    res = await fetch('/api/map/import', {
      method: 'POST',
      body: fd,
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
  } catch {
    throw new ApiError(0, 'No connection. Importing requires signal.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `Import failed (${res.status}).`);
  return data;
}

function changeList(title, names, n) {
  if (!n) return '';
  const list = names || [];
  const more = n > list.length ? html`<li class="hint">and ${num(n - list.length)} more</li>` : '';
  return html`<h4>${title} (${num(n)})</h4><ul class="wpchanges">${list.map((x) => html`<li>${x}</li>`)}${more}</ul>`;
}

function layerSummary(label, one, many, r, will) {
  if (!r) return '';
  const changes = (r.added || 0) + (r.updated || 0) + (r.removed || 0);
  const line = !changes
    ? `${label}: already matches (${plural(r.total, one, many)} total${r.kept ? `, ${num(r.kept)} kept` : ''}).`
    : `${label}: ${[
      r.added && `${will ? 'add' : 'added'} ${num(r.added)}`,
      r.updated && `${will ? 'update' : 'updated'} ${num(r.updated)}`,
      r.removed && `${will ? 'remove' : 'removed'} ${num(r.removed)}`,
    ].filter(Boolean).join(', ')}${r.unchanged ? `, ${num(r.unchanged)} unchanged` : ''} → ${plural(r.total, one, many)} total.`;
  return html`<div class="mp-res-layer">
    <p class="wpnote">${line}</p>
    ${r.kept ? html`<p class="hint">${plural(r.kept, one, many)} not in this file ${will ? 'will be' : 'were'} kept.</p>` : ''}
    ${changeList(will ? 'To add' : 'Added', r.addedNames, r.added)}
    ${changeList(will ? 'To update' : 'Updated', r.updatedNames, r.updated)}
    ${changeList(will ? 'To remove' : 'Removed', r.removedNames, r.removed)}
  </div>`;
}

function totalChanges(r) {
  const sum = (x) => (x ? (x.added || 0) + (x.updated || 0) + (x.removed || 0) : 0);
  return sum(r.waypoints) + sum(r.trails) + sum(r.borders);
}

function importSummary(r) {
  const will = !!r.preview;
  return html`
    <p class="eyebrow">${will ? `Preview (${r.format})` : `Imported (${r.format})`}</p>
    ${layerSummary('Waypoints', 'waypoint', 'waypoints', r.waypoints, will)}
    ${layerSummary('Trails', 'trail', 'trails', r.trails, will)}
    ${layerSummary('Borders', 'border', 'borders', r.borders, will)}
    ${r.invalid ? html`<p class="hint">${plural(r.invalid, 'item')} with unusable coordinates ${will ? 'will be' : 'were'} skipped.</p>` : ''}`;
}

export function createMapSettingsController({ app, onChange, getHost }) {
  let loaded = false;
  let loading = false;
  let loadErr = '';
  let waypoints = [];
  let features = [];

  let wpFilter = '';
  let editingWp = null; // null | 'new' | Waypoint
  let wpErr = '';
  let wpSaving = false;

  let editingFeat = null; // null | MapFeature
  let featErr = '';
  let featSaving = false;

  let importNote = '';
  let pendingImport = null; // { file, opts, previewResult }

  async function load() {
    loading = true;
    loadErr = '';
    try {
      const [wr, fr] = await Promise.all([
        api.get('/api/waypoints'),
        api.get('/api/map-features'),
      ]);
      waypoints = wr.waypoints || [];
      features = fr.features || [];
      loaded = true;
    } catch (err) {
      loadErr = err.message || 'Could not load map data.';
    } finally {
      loading = false;
    }
  }

  function renderWpForm() {
    if (!editingWp) return '';
    const isNew = editingWp === 'new';
    const cur = isNew
      ? { name: '', lat: '', lon: '', icon: 'Tree Stand', color: '#D95D2E', folder: '', notes: '' }
      : editingWp;
    const curColor = sanitizeMapColor(cur.color) || '#D95D2E';
    const hexColor = curColor.startsWith('#') && curColor.length === 7 ? curColor : '#D95D2E';

    return html`
    <div class="set-form-panel map-inline-form" id="wp-form-panel">
      <div class="set-head">
        <h3>${isNew ? 'Add waypoint' : `Edit ${cur.name}`}</h3>
        <button type="button" class="btn small" id="wpf-cancel">Cancel</button>
      </div>
      <form id="wp-edit-form" class="set-form" novalidate>
        <div class="map-form-grid">
          <div class="field">
            <label for="wpf-name">Name</label>
            <input id="wpf-name" name="name" value="${cur.name}" required placeholder="e.g., Creek Bottom Box">
          </div>
          <div class="field">
            <label for="wpf-folder">Folder / group (optional)</label>
            <input id="wpf-folder" name="folder" value="${cur.folder || ''}" placeholder="e.g., North Timber">
          </div>
          <div class="field">
            <label for="wpf-icon">Icon / type</label>
            <input id="wpf-icon" name="icon" list="wpf-icon-list" value="${cur.icon || ''}" placeholder="Tree Stand, Blind, Gate…">
            <datalist id="wpf-icon-list">
              ${WAYPOINT_ICON_PRESETS.map((p) => html`<option value="${p.icon}">${p.label}</option>`)}
            </datalist>
          </div>
          <div class="field">
            <label for="wpf-color">Pin color</label>
            <div class="color-row">
              <input id="wpf-color-pick" type="color" value="${hexColor}" aria-label="Choose pin color">
              <input id="wpf-color" name="color" value="${cur.color || ''}" placeholder="#D95D2E">
            </div>
          </div>
          <div class="field">
            <label for="wpf-lat">Latitude</label>
            <input id="wpf-lat" name="lat" type="number" step="any" value="${cur.lat ?? ''}" required placeholder="39.82850">
          </div>
          <div class="field">
            <label for="wpf-lon">Longitude</label>
            <input id="wpf-lon" name="lon" type="number" step="any" value="${cur.lon ?? ''}" required placeholder="-98.57950">
          </div>
        </div>
        <div class="actions">
          <button type="button" class="btn small" id="wpf-pick">${icon('map')}Pick on map</button>
          <button type="button" class="btn small" id="wpf-gps">${icon('locate')}Use my GPS</button>
        </div>
        <div class="field">
          <label for="wpf-notes">Notes (optional)</label>
          <textarea id="wpf-notes" name="notes" rows="2" placeholder="Access notes, shooting lanes, ideal wind…">${cur.notes || ''}</textarea>
        </div>
        ${wpErr ? html`<p class="error" role="alert">${wpErr}</p>` : ''}
        <div class="actions">
          <button type="submit" class="btn primary" id="wpf-save" ${wpSaving ? 'disabled' : ''}>${wpSaving ? 'Saving…' : isNew ? 'Add waypoint' : 'Save waypoint'}</button>
          <button type="button" class="btn" id="wpf-cancel-2">Cancel</button>
        </div>
      </form>
    </div>`;
  }

  function renderFeatForm() {
    if (!editingFeat) return '';
    const cur = editingFeat;
    const curColor = sanitizeMapColor(cur.color) || (cur.kind === 'border' ? '#F2B84B' : '#5AC8FA');
    const hexColor = curColor.startsWith('#') && curColor.length === 7 ? curColor : (cur.kind === 'border' ? '#F2B84B' : '#5AC8FA');

    return html`
    <div class="set-form-panel map-inline-form" id="feat-form-panel">
      <div class="set-head">
        <h3>Edit ${cur.kind === 'border' ? 'border' : 'trail'}: ${cur.name}</h3>
        <button type="button" class="btn small" id="ff-cancel">Cancel</button>
      </div>
      <form id="feat-edit-form" class="set-form" novalidate>
        <div class="map-form-grid">
          <div class="field">
            <label for="ff-name">Name</label>
            <input id="ff-name" name="name" value="${cur.name}" required>
          </div>
          <div class="field">
            <label for="ff-kind">Layer type</label>
            <select id="ff-kind" name="kind">
              <option value="trail" ${cur.kind === 'trail' ? 'selected' : ''}>Trail / Road / Track</option>
              <option value="border" ${cur.kind === 'border' ? 'selected' : ''}>Property Border / Area</option>
            </select>
          </div>
          <div class="field">
            <label for="ff-color">Color</label>
            <div class="color-row">
              <input id="ff-color-pick" type="color" value="${hexColor}" aria-label="Choose line color">
              <input id="ff-color" name="color" value="${cur.color || ''}" placeholder="${hexColor}">
            </div>
          </div>
          <div class="field">
            <label for="ff-style">Line style</label>
            <select id="ff-style" name="lineStyle">
              <option value="" ${!cur.lineStyle ? 'selected' : ''}>Solid (default)</option>
              <option value="solid" ${cur.lineStyle === 'solid' ? 'selected' : ''}>Solid</option>
              <option value="dashed" ${cur.lineStyle === 'dashed' ? 'selected' : ''}>Dashed</option>
              <option value="dotted" ${cur.lineStyle === 'dotted' ? 'selected' : ''}>Dotted</option>
            </select>
          </div>
          <div class="field">
            <label for="ff-folder">Folder / group</label>
            <input id="ff-folder" name="folder" value="${cur.folder || ''}">
          </div>
          <div class="field">
            <label class="takeout-check" style="margin-top:26px">
              <input type="checkbox" id="ff-vis" name="visible" ${cur.visible !== false ? 'checked' : ''}>
              <span>Show on map</span>
            </label>
          </div>
        </div>
        <div class="field">
          <label for="ff-notes">Notes (optional)</label>
          <textarea id="ff-notes" name="notes" rows="2">${cur.notes || ''}</textarea>
        </div>
        ${featErr ? html`<p class="error" role="alert">${featErr}</p>` : ''}
        <div class="actions">
          <button type="submit" class="btn primary" id="ff-save" ${featSaving ? 'disabled' : ''}>${featSaving ? 'Saving…' : 'Save changes'}</button>
          <button type="button" class="btn" id="ff-cancel-2">Cancel</button>
        </div>
      </form>
    </div>`;
  }

  function render() {
    if (loading && !loaded) {
      return html`<div id="panel-map" role="tabpanel" aria-labelledby="tab-map" class="set-stack"><p class="loading">Loading map data…</p></div>`;
    }
    const borders = features.filter((f) => f.kind === 'border');
    const trails = features.filter((f) => f.kind === 'trail');
    const q = wpFilter.trim().toLowerCase();
    const shownWps = q
      ? waypoints.filter((w) => `${w.name} ${w.folder} ${w.icon} ${w.notes}`.toLowerCase().includes(q))
      : waypoints;

    return html`
    <div id="panel-map" role="tabpanel" aria-labelledby="tab-map" class="set-stack">
      ${loadErr ? html`<p class="error" role="alert">${loadErr}</p>` : ''}

      <section class="panel wpimport">
        <div class="set-head">
          <div>
            <h2>Import from onX Maps</h2>
            <p class="hint">Import a combined KML/KMZ export (waypoints, trails, and property borders with colors &amp; icons) or separate GPX/KML files per layer.</p>
          </div>
          <a class="btn small" href="/map" data-link>${icon('map')}Open Map</a>
        </div>
        <ol class="steps">
          <li>Open the onX Web Map (<code>webmap.onxmaps.com</code>) or app and go to <b>My Content</b>.</li>
          <li>Select the waypoints, lines/tracks, and property shapes you want (or <b>Select All</b>).</li>
          <li>Choose <b>Export → KML</b> (best: preserves property borders, trails, colors &amp; icons) or <b>GPX</b>.</li>
          <li>Choose what to import below and click <b>Preview</b> to review changes before applying.</li>
        </ol>
        <form id="map-import-form" class="set-form">
          <div class="map-form-grid mi-import-grid">
            <label class="filelbl" for="mi-file">onX export file (KML, KMZ, or GPX)
              <input type="file" id="mi-file" accept=".kml,.kmz,.gpx,application/gpx+xml,application/vnd.google-earth.kml+xml,application/vnd.google-earth.kmz" required>
            </label>
            <div class="field">
              <label for="mi-scope">What to import from this file</label>
              <select id="mi-scope" name="scope">
                <option value="all">All layers (waypoints, trails &amp; borders)</option>
                <option value="waypoints">Waypoints only</option>
                <option value="trails">Trails &amp; tracks only</option>
                <option value="borders">Property borders only</option>
              </select>
            </div>
          </div>
          <div class="mi-checks">
            <label class="takeout-check"><input type="checkbox" id="mi-keep"> Keep existing items not in this file (partial export)</label>
            <label class="takeout-check"><input type="checkbox" id="mi-gpx-borders" checked> Treat closed GPX tracks as property borders</label>
          </div>
          <div class="actions">
            <button type="submit" class="btn primary" id="mi-go">Preview import</button>
          </div>
        </form>
        ${importNote ? html`<div class="wpresult" role="status">${importNote}</div>` : ''}
      </section>

      <section class="panel">
        <div class="set-head">
          <div>
            <h2>Waypoints (${num(waypoints.length)})</h2>
            <p class="hint">Stands, blinds, feeders, food plots, gates, and landmarks shown on the Map and used for stand auto-matching.</p>
          </div>
          <div class="actions">
            <button type="button" class="btn primary small" id="wp-add-btn">Add waypoint</button>
          </div>
        </div>
        ${renderWpForm()}
        ${waypoints.length > 8 ? html`
        <div class="field" style="margin-bottom:10px">
          <label class="sr" for="wp-filter">Filter waypoints</label>
          <input id="wp-filter" type="search" value="${wpFilter}" placeholder="Filter ${num(waypoints.length)} waypoints…">
        </div>` : ''}
        ${shownWps.length ? html`
        <ul class="wplist map-mgmt-list">
          ${shownWps.map((w) => {
            const swatch = sanitizeMapColor(w.color) || '#B5562F';
            return html`
            <li>
              <div class="mm-main">
                <span class="wpname">
                  <span class="swatch" style="background:${swatch}" aria-hidden="true"></span>
                  <a href="/map?w=${encodeURIComponent(w.name)}" data-link>${w.name}</a>
                  ${w.icon ? html`<span class="pill">${w.icon}</span>` : ''}
                  ${w.folder ? html`<span class="pill pill-muted">${w.folder}</span>` : ''}
                </span>
                <span class="hint">${w.lat.toFixed(5)}, ${w.lon.toFixed(5)}${w.notes ? html` · ${w.notes}` : ''}</span>
              </div>
              <div class="mm-acts">
                <button type="button" class="btn small" data-wp-edit="${w.id}">Edit</button>
                <button type="button" class="btn small danger" data-wp-del="${w.id}" aria-label="Delete ${w.name}">${icon('trash')}</button>
              </div>
            </li>`;
          })}
        </ul>` : html`<p class="hint">${waypoints.length ? 'No waypoints match that filter.' : 'No waypoints yet. Import from onX above or add one manually.'}</p>`}
      </section>

      <section class="panel">
        <div class="set-head">
          <div>
            <h2>Trails &amp; Property Borders (${num(trails.length)} ${trails.length === 1 ? 'trail' : 'trails'}, ${num(borders.length)} ${borders.length === 1 ? 'border' : 'borders'})</h2>
            <p class="hint">Manage imported property lines, ATV trails, roads, and access routes. Reclassify any item between Trail and Border at any time.</p>
          </div>
        </div>
        ${renderFeatForm()}
        ${borders.length ? html`
        <h3 class="mm-subhead">Property Borders (${num(borders.length)})</h3>
        <ul class="wplist map-mgmt-list">
          ${borders.map((f) => {
            const swatch = sanitizeMapColor(f.color) || '#F2B84B';
            const meta = [fmtAcres(f.areaSqM), f.lengthM ? `${fmtLen(f.lengthM)} perimeter` : '', f.notes].filter(Boolean).join(' · ');
            return html`
            <li class="${f.visible === false ? 'is-hidden-feat' : ''}">
              <div class="mm-main">
                <span class="wpname">
                  <span class="swatch" style="background:${swatch}" aria-hidden="true"></span>
                  <strong>${f.name}</strong>
                  ${f.visible === false ? html`<span class="pill pill-off">Hidden</span>` : ''}
                  ${f.folder ? html`<span class="pill pill-muted">${f.folder}</span>` : ''}
                </span>
                ${meta ? html`<span class="hint">${meta}</span>` : ''}
              </div>
              <div class="mm-acts">
                <button type="button" class="btn small" data-feat-vis="${f.id}">${f.visible === false ? 'Show' : 'Hide'}</button>
                <button type="button" class="btn small" data-feat-edit="${f.id}">Edit</button>
                <button type="button" class="btn small danger" data-feat-del="${f.id}" aria-label="Delete ${f.name}">${icon('trash')}</button>
              </div>
            </li>`;
          })}
        </ul>` : ''}
        ${trails.length ? html`
        <h3 class="mm-subhead">Trails &amp; Roads (${num(trails.length)})</h3>
        <ul class="wplist map-mgmt-list">
          ${trails.map((f) => {
            const swatch = sanitizeMapColor(f.color) || '#5AC8FA';
            const meta = [fmtLen(f.lengthM), f.lineStyle, f.notes].filter(Boolean).join(' · ');
            return html`
            <li class="${f.visible === false ? 'is-hidden-feat' : ''}">
              <div class="mm-main">
                <span class="wpname">
                  <span class="swatch" style="background:${swatch}" aria-hidden="true"></span>
                  <strong>${f.name}</strong>
                  ${f.visible === false ? html`<span class="pill pill-off">Hidden</span>` : ''}
                  ${f.folder ? html`<span class="pill pill-muted">${f.folder}</span>` : ''}
                </span>
                ${meta ? html`<span class="hint">${meta}</span>` : ''}
              </div>
              <div class="mm-acts">
                <button type="button" class="btn small" data-feat-vis="${f.id}">${f.visible === false ? 'Show' : 'Hide'}</button>
                <button type="button" class="btn small" data-feat-edit="${f.id}">Edit</button>
                <button type="button" class="btn small danger" data-feat-del="${f.id}" aria-label="Delete ${f.name}">${icon('trash')}</button>
              </div>
            </li>`;
          })}
        </ul>` : ''}
        ${!borders.length && !trails.length ? html`<p class="hint">No trails or property borders imported yet. Export a KML or GPX from onX and import it above.</p>` : ''}
      </section>
    </div>`;
  }

  function bindEvents() {
    const root = getHost();
    if (!root) return;

    const impForm = $('#map-import-form', root);
    if (impForm) {
      impForm.onsubmit = async (e) => {
        e.preventDefault();
        const file = $('#mi-file', root).files[0];
        if (!file) return;
        const opts = {
          scope: $('#mi-scope', root).value,
          keep: $('#mi-keep', root).checked,
          gpxBorders: $('#mi-gpx-borders', root).checked,
        };
        const btn = $('#mi-go', root);
        btn.disabled = true;
        btn.textContent = 'Checking…';
        try {
          const r = await uploadMapFile(file, { ...opts, preview: true });
          if (totalChanges(r) === 0) {
            pendingImport = null;
            importNote = importSummary(r);
          } else {
            pendingImport = { file, opts };
            importNote = html`${importSummary(r)}<p class="wpactions">
              <button type="button" class="btn primary" id="mi-apply">Apply these changes</button>
              <button type="button" class="btn" id="mi-cancel">Cancel</button></p>`;
          }
          onChange();
        } catch (err) {
          pendingImport = null;
          importNote = html`<p class="error" role="alert">${err.message}</p>`;
          onChange();
        }
      };
    }

    const cancelImp = $('#mi-cancel', root);
    if (cancelImp) cancelImp.onclick = () => { pendingImport = null; importNote = ''; onChange(); };

    const applyImp = $('#mi-apply', root);
    if (applyImp && pendingImport) {
      applyImp.onclick = async () => {
        applyImp.disabled = true;
        applyImp.textContent = 'Importing…';
        try {
          const done = await uploadMapFile(pendingImport.file, { ...pendingImport.opts, preview: false });
          pendingImport = null;
          dropCachedData();
          store.suggest = null;
          await load();
          importNote = importSummary(done);
          toast('Map data imported.');
          onChange();
        } catch (err) {
          importNote = html`<p class="error" role="alert">${err.message}</p>`;
          onChange();
        }
      };
    }

    const filterInp = $('#wp-filter', root);
    if (filterInp) {
      filterInp.oninput = () => {
        wpFilter = filterInp.value;
        const pos = filterInp.selectionStart;
        onChange();
        const next = $('#wp-filter', getHost());
        if (next) { next.focus(); try { next.setSelectionRange(pos, pos); } catch { /* ignore */ } }
      };
    }

    const addWpBtn = $('#wp-add-btn', root);
    if (addWpBtn) {
      addWpBtn.onclick = () => {
        editingWp = 'new';
        wpErr = '';
        onChange();
        $('#wpf-name', getHost())?.focus();
      };
    }

    $$('[data-wp-edit]', root).forEach((b) => {
      b.onclick = () => {
        const w = waypoints.find((x) => String(x.id) === b.dataset.wpEdit);
        if (!w) return;
        editingWp = { ...w };
        wpErr = '';
        onChange();
        $('#wp-form-panel', getHost())?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      };
    });

    $$('[data-wp-del]', root).forEach((b) => {
      b.onclick = async () => {
        const w = waypoints.find((x) => String(x.id) === b.dataset.wpDel);
        if (!w || !confirm(`Delete waypoint "${w.name}"? Past hunt entries keep their stand name.`)) return;
        b.disabled = true;
        try {
          await api.del(`/api/waypoints/${w.id}`);
          waypoints = waypoints.filter((x) => x.id !== w.id);
          if (editingWp && editingWp !== 'new' && editingWp.id === w.id) editingWp = null;
          store.suggest = null;
          toast(`Deleted ${w.name}.`);
          onChange();
        } catch (err) {
          toast(err.message);
          b.disabled = false;
        }
      };
    });

    // Bind Waypoint add/edit form
    const wpForm = $('#wp-edit-form', root);
    if (wpForm) {
      const closeWp = () => { editingWp = null; wpErr = ''; onChange(); };
      $('#wpf-cancel', root).onclick = closeWp;
      $('#wpf-cancel-2', root).onclick = closeWp;

      const colorPick = $('#wpf-color-pick', root);
      const colorInp = $('#wpf-color', root);
      if (colorPick && colorInp) {
        colorPick.oninput = () => { colorInp.value = colorPick.value; };
      }

      $('#wpf-pick', root).onclick = async () => {
        const latV = parseFloat($('#wpf-lat', root).value);
        const lonV = parseFloat($('#wpf-lon', root).value);
        const center = Number.isFinite(latV) && Number.isFinite(lonV)
          ? [latV, lonV]
          : (waypoints[0] ? [waypoints[0].lat, waypoints[0].lon] : [app.me?.property?.lat || 39.8283, app.me?.property?.lon || -98.5795]);
        const m = await import('./map.js');
        const picked = await m.pickLocation({
          lat: Number.isFinite(latV) ? latV : null,
          lon: Number.isFinite(lonV) ? lonV : null,
          center,
          stands: waypoints.map((w) => ({ stand: w.name, lat: w.lat, lon: w.lon, waypoint: true })),
          title: 'Choose waypoint spot',
          hint: 'Tap anywhere on the map to place this waypoint.',
        });
        if (picked) {
          $('#wpf-lat', root).value = picked.lat.toFixed(6);
          $('#wpf-lon', root).value = picked.lon.toFixed(6);
        }
      };

      $('#wpf-gps', root).onclick = () => {
        if (!navigator.geolocation) return toast('Location isn’t available on this device.');
        navigator.geolocation.getCurrentPosition(
          (p) => {
            $('#wpf-lat', root).value = p.coords.latitude.toFixed(6);
            $('#wpf-lon', root).value = p.coords.longitude.toFixed(6);
            toast('Filled current GPS coordinates.');
          },
          () => toast('Couldn’t get your location.'),
          { enableHighAccuracy: true, timeout: 15000 },
        );
      };

      wpForm.onsubmit = async (e) => {
        e.preventDefault();
        if (wpSaving) return;
        const fd = new FormData(wpForm);
        const body = {
          name: String(fd.get('name') || '').trim(),
          lat: parseFloat(String(fd.get('lat') || '')),
          lon: parseFloat(String(fd.get('lon') || '')),
          folder: String(fd.get('folder') || '').trim(),
          icon: String(fd.get('icon') || '').trim(),
          color: String(fd.get('color') || '').trim(),
          notes: String(fd.get('notes') || '').trim(),
        };
        if (!Number.isFinite(body.lat) || !Number.isFinite(body.lon)) {
          wpErr = 'Enter valid latitude and longitude (or use Pick on map / GPS).';
          onChange();
          return;
        }
        wpSaving = true;
        wpErr = '';
        onChange();
        try {
          if (editingWp === 'new') {
            await api.post('/api/waypoints', body);
            toast(`Added waypoint ${body.name}.`);
          } else {
            await api.put(`/api/waypoints/${editingWp.id}`, body);
            toast(`Updated waypoint ${body.name}.`);
          }
          editingWp = null;
          store.suggest = null;
          await load();
        } catch (err) {
          wpErr = err.message || 'Could not save waypoint.';
        } finally {
          wpSaving = false;
          onChange();
        }
      };
    }

    // Bind Trail / Border actions
    $$('[data-feat-vis]', root).forEach((b) => {
      b.onclick = async () => {
        const f = features.find((x) => String(x.id) === b.dataset.featVis);
        if (!f) return;
        b.disabled = true;
        try {
          const updated = await api.put(`/api/map-features/${f.id}`, { visible: !(f.visible !== false) });
          features = features.map((x) => (x.id === f.id ? updated : x));
          toast(`${f.name} ${updated.visible ? 'shown' : 'hidden'} on map.`);
          onChange();
        } catch (err) {
          toast(err.message);
          b.disabled = false;
        }
      };
    });

    $$('[data-feat-edit]', root).forEach((b) => {
      b.onclick = () => {
        const f = features.find((x) => String(x.id) === b.dataset.featEdit);
        if (!f) return;
        editingFeat = { ...f };
        featErr = '';
        onChange();
        $('#feat-form-panel', getHost())?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      };
    });

    $$('[data-feat-del]', root).forEach((b) => {
      b.onclick = async () => {
        const f = features.find((x) => String(x.id) === b.dataset.featDel);
        if (!f || !confirm(`Delete ${f.kind} "${f.name}"?`)) return;
        b.disabled = true;
        try {
          await api.del(`/api/map-features/${f.id}`);
          features = features.filter((x) => x.id !== f.id);
          if (editingFeat && editingFeat.id === f.id) editingFeat = null;
          toast(`Deleted ${f.name}.`);
          onChange();
        } catch (err) {
          toast(err.message);
          b.disabled = false;
        }
      };
    });

    const featForm = $('#feat-edit-form', root);
    if (featForm) {
      const closeFeat = () => { editingFeat = null; featErr = ''; onChange(); };
      $('#ff-cancel', root).onclick = closeFeat;
      $('#ff-cancel-2', root).onclick = closeFeat;

      const cp = $('#ff-color-pick', root);
      const ci = $('#ff-color', root);
      if (cp && ci) cp.oninput = () => { ci.value = cp.value; };

      featForm.onsubmit = async (e) => {
        e.preventDefault();
        if (featSaving) return;
        const fd = new FormData(featForm);
        const body = {
          name: String(fd.get('name') || '').trim(),
          kind: String(fd.get('kind') || editingFeat.kind),
          color: String(fd.get('color') || '').trim(),
          lineStyle: String(fd.get('lineStyle') || '').trim(),
          folder: String(fd.get('folder') || '').trim(),
          notes: String(fd.get('notes') || '').trim(),
          visible: $('#ff-vis', root).checked,
        };
        featSaving = true;
        featErr = '';
        onChange();
        try {
          const updated = await api.put(`/api/map-features/${editingFeat.id}`, body);
          features = features.map((x) => (x.id === updated.id ? updated : x));
          editingFeat = null;
          toast(`Updated ${updated.name}.`);
        } catch (err) {
          featErr = err.message || 'Could not save changes.';
        } finally {
          featSaving = false;
          onChange();
        }
      };
    }
  }

  return {
    get loaded() { return loaded; },
    get loading() { return loading; },
    load,
    render,
    bindEvents,
  };
}
