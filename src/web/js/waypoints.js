// Waypoints: import an onX Maps export (GPX, KML or KMZ) and see what's here.
// The waypoints then name locations in the entry form and on the map picker.
import { api, store, ApiError, dropCachedData } from './api.js';
import { html, $, $$, toast, icon, num } from './util.js';

async function upload(file, { keep, preview }) {
  const fd = new FormData();
  fd.append('file', file);
  if (keep) fd.append('keep', '1');
  if (preview) fd.append('preview', '1');
  let res;
  try {
    res = await fetch('/api/waypoints/import', { method: 'POST', body: fd, credentials: 'same-origin', headers: { Accept: 'application/json' } });
  } catch {
    throw new ApiError(0, 'No connection. Importing needs signal.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `Import failed (${res.status}).`);
  return data;
}

const plural = (n, one, many = one + 's') => `${num(n)} ${n === 1 ? one : many}`;

function changeList(title, names, n) {
  if (!n) return '';
  const more = n > names.length ? html`<li class="hint">and ${num(n - names.length)} more</li>` : '';
  return html`<h3>${title} (${num(n)})</h3><ul class="wpchanges">${names.map((x) => html`<li>${x}</li>`)}${more}</ul>`;
}

// What an import did, or (for a preview) will do.
function summary(r) {
  const will = r.preview;
  const changes = r.added + r.updated + r.removed;
  const head = !changes
    ? `Your waypoints already match this ${r.format} file${r.kept ? ` (${plural(r.kept, 'other waypoint')} kept)` : ''}. Nothing to change.`
    : `${will ? 'Importing this' : 'Imported the'} ${r.format} file ${will ? 'will' : 'did'}: `
      + [r.added && `add ${num(r.added)}`, r.updated && `update ${num(r.updated)}`, r.removed && `remove ${num(r.removed)}`].filter(Boolean).join(', ')
      + `${r.unchanged ? `, and leave ${num(r.unchanged)} as they are` : ''}. ${will ? 'That leaves' : 'There are now'} ${plural(r.total, 'waypoint')}.`;
  const notes = [];
  if (r.kept) notes.push(`${plural(r.kept, 'waypoint')} not in this file ${will ? 'will be' : 'were'} kept, as asked.`);
  if (r.invalid) notes.push(`${plural(r.invalid, 'waypoint')} without usable coordinates ${will ? 'will be' : 'were'} skipped.`);
  if (r.skipped) notes.push(`${plural(r.skipped, 'track, route or shape', 'tracks, routes or shapes')} in the file ${will ? 'will be' : 'were'} skipped: only waypoints are imported.`);
  return html`<p class="wpnote">${head}</p>${notes.map((x) => html`<p class="hint">${x}</p>`)}
    ${changeList(will ? 'To add' : 'Added', r.addedNames, r.added)}
    ${changeList(will ? 'To update' : 'Updated', r.updatedNames, r.updated)}
    ${changeList(will ? 'To remove (not in this file)' : 'Removed', r.removedNames, r.removed)}`;
}

export async function render(main, { app }) {
  main.innerHTML = '<p class="loading">Loading…</p>';
  const canWrite = app.me.canWrite;
  let wps = (await api.get('/api/waypoints')).waypoints;
  let map = null;

  const draw = (note = '') => {
    const folders = new Map();
    for (const w of wps) {
      const k = w.folder || '';
      if (!folders.has(k)) folders.set(k, []);
      folders.get(k).push(w);
    }
    main.innerHTML = html`
    <div class="wrap">
      ${app.me?.property?.name ? html`<p class="eyebrow">${app.me.property.name}</p>` : ''}
      <h1>Waypoints</h1>
      <p><a href="/places" data-link>Stands and their history →</a></p>
      <p class="hint">Waypoints from onX Maps name your locations: a new entry takes the name of the nearest waypoint
        within 150 m as its stand, the stand list offers them, and the map picker shows them.</p>
      ${canWrite ? html`<section class="panel wpimport">
        <h2>Import from onX</h2>
        <ol class="steps">
          <li>On a computer, open the onX Web Map (webmap.onxmaps.com) and log in.</li>
          <li>Open <b>My Content</b>, choose <b>Select</b>, then tick the waypoints or folder you want (or <b>Select All</b>).</li>
          <li>Choose <b>Export</b>, then <b>GPX</b>. (On the phone app: My Content, the three dots next to a waypoint or folder, Export.)</li>
          <li>Pick that file here and choose <b>Preview</b>. You'll see what will be added, updated and removed before anything changes.</li>
        </ol>
        <p class="hint">Re-importing keeps the two in step: waypoints are matched by name and position (and onX's own ID), so
          edits, moves and renames update the waypoint here, new ones are added, and ones no longer in the file are removed.
          Nothing is duplicated.</p>
        <form id="wpform" class="wpform">
          <label class="filelbl" for="wpfile">onX export file (GPX, KML or KMZ)
            <input type="file" id="wpfile" accept=".gpx,.kml,.kmz,application/gpx+xml,application/vnd.google-earth.kml+xml,application/vnd.google-earth.kmz" required></label>
          <label class="check"><input type="checkbox" id="wpkeep"> This file has only some of my waypoints: keep the others</label>
          <button type="submit" class="btn primary" id="wpgo">Preview</button>
        </form>
        ${note ? html`<div class="wpresult" role="status">${note}</div>` : ''}
      </section>` : ''}
      ${wps.length ? html`
      <section class="panel">
        <h2>${num(wps.length)} waypoint${wps.length === 1 ? '' : 's'}</h2>
        <div class="wpmap" id="wpmap" role="region" aria-label="Map of the waypoints"></div>
        ${[...folders].map(([folder, list]) => html`
          ${folders.size > 1 || folder ? html`<h3>${folder || 'No folder'}</h3>` : ''}
          <ul class="wplist">${list.map((w) => html`
            <li>
              <span class="wpname">${icon('pin')}<a href="/place?name=${encodeURIComponent(w.name)}" data-link>${w.name}</a></span>
              <span class="hint">${w.lat.toFixed(5)}, ${w.lon.toFixed(5)}${w.notes ? html` · ${w.notes}` : ''}</span>
              ${canWrite ? html`<button type="button" class="btn small danger" data-del="${w.id}" aria-label="Delete ${w.name}">${icon('trash')}</button>` : ''}
            </li>`)}
          </ul>`)}
      </section>` : html`<div class="empty"><p>No waypoints yet.${canWrite ? ' Import an onX export above.' : ' Someone with edit access can import them from onX.'}</p></div>`}
    </div>`.s;

    const form = $('#wpform', main);
    // Step 1 previews the import; step 2 applies exactly that file and choice.
    if (form) form.onsubmit = async (e) => {
      e.preventDefault();
      const file = $('#wpfile', main).files[0];
      const keep = $('#wpkeep', main).checked;
      if (!file) return;
      const btn = $('#wpgo', main);
      btn.disabled = true; btn.textContent = 'Checking…';
      let r;
      try {
        r = await upload(file, { keep, preview: true });
      } catch (err) {
        return draw(html`<p class="wpnote">${err.message}</p>`);
      }
      if (!(r.added + r.updated + r.removed)) return draw(summary(r));
      draw(html`${summary(r)}<p class="wpactions">
        <button type="button" class="btn primary" id="wpapply">Apply these changes</button>
        <button type="button" class="btn" id="wpcancel">Cancel</button></p>`);
      $('#wpcancel', main).onclick = () => draw();
      $('#wpapply', main).onclick = async (ev) => {
        ev.target.disabled = true; ev.target.textContent = 'Importing…';
        try {
          const done = await upload(file, { keep, preview: false });
          dropCachedData();
          wps = (await api.get('/api/waypoints')).waypoints;
          store.suggest = null; // the form's stand list includes waypoints
          draw(summary(done));
        } catch (err) {
          draw(html`<p class="wpnote">${err.message}</p>`);
        }
      };
    };
    $$('[data-del]', main).forEach((b) => (b.onclick = async () => {
      const w = wps.find((x) => String(x.id) === b.dataset.del);
      if (!w || !confirm(`Delete the waypoint “${w.name}”? Entries that use it as their stand keep their stand name.`)) return;
      try {
        await api.del(`/api/waypoints/${w.id}`);
        wps = wps.filter((x) => x !== w);
        store.suggest = null;
        draw();
        toast(`Deleted ${w.name}.`);
      } catch (err) {
        toast(err.message);
      }
    }));

    if (map) { map.remove(); map = null; }
    const box = $('#wpmap', main);
    if (box) import('./map.js').then(async (m) => {
      const { L, map: mm } = await m.makeMap(box, wps[0].lat, wps[0].lon, 15);
      const pts = wps.map((w) => {
        L.marker([w.lat, w.lon], { icon: L.divIcon({ className: 'standpin wpt', iconSize: [28, 28] }), title: w.name })
          .bindTooltip(w.name, { permanent: wps.length <= 40, direction: 'right', className: 'standlabel', offset: [8, 0] })
          .addTo(mm);
        return [w.lat, w.lon];
      });
      if (pts.length > 1) mm.fitBounds(pts, { padding: [30, 30], maxZoom: 17 });
      map = mm;
    }).catch(() => { box.textContent = 'Map unavailable offline.'; });
  };
  draw();
  return () => { if (map) map.remove(); };
}
