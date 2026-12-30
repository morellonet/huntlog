// Places: every stand and waypoint and what was taken at each.
// /places is the overview, /place?name=… one place.
// Logged-in users only (locations).
import { store } from './api.js';
import { html, raw, $, num, fmtDate, compass8, seasonOf, seasonLabel, titleOf, KIND, sightingTotal, durationMin, fmtDuration } from './util.js';
import { card } from './list.js';
import { places, entriesAt } from './stands.js';

const placeHref = (name) => `/place?name=${encodeURIComponent(name)}`;

async function data() {
  const [sugg, hunts] = await Promise.all([store.loadSuggest(), store.loadHunts()]);
  return { sugg, hunts };
}

async function addMap(el, list, onPick) {
  const m = await import('./map.js');
  const pts = list.filter((p) => p.lat != null);
  if (!pts.length) { el.hidden = true; return null; }
  const { L, map } = await m.makeMap(el, pts[0].lat, pts[0].lon, 15);
  for (const p of pts) {
    const mk = L.marker([p.lat, p.lon], {
      icon: m.waypointIcon(L, { waypoint: !!p.waypoint, landmark: !!p.landmark, hunt: !p.stand && !p.waypoint }),
      title: p.stand || p.title,
    }).addTo(map);
    if (p.stand && !p.landmark && pts.length <= 60) mk.bindTooltip(p.stand, { permanent: true, direction: 'right', className: 'standlabel', offset: [4, 0] });
    if (onPick) mk.on('click', () => onPick(p));
  }
  if (pts.length > 1) map.fitBounds(pts.map((p) => [p.lat, p.lon]), { padding: [30, 30], maxZoom: 17 });
  return map;
}

async function overview(main, app) {
  const { sugg, hunts } = await data();
  const list = places(sugg.stands).map((p) => {
    const taken = entriesAt(p, hunts);
    const harvests = taken.filter((h) => !h.noHarvest && !h.notRecovered).length;
    const sits = taken.filter((h) => h.noHarvest).length;
    const seen = taken.reduce((a, h) => a + sightingTotal(h), 0);
    return { ...p, taken, harvests, sits, seen, last: taken[0] && taken[0].harvestedAt };
  }).sort((a, b) => (a.landmark - b.landmark) || b.taken.length - a.taken.length || a.stand.localeCompare(b.stand));
  main.innerHTML = html`<div class="wrap">
    ${app.me?.property?.name ? html`<p class="eyebrow">${app.me.property.name}</p>` : ''}
    <h1>Stands and places</h1>
    <p class="hint">Every stand and onX waypoint, with harvests, no-harvest sits, and sightings logged there. Entries count at a place when their stand
      has its name, or when they have no stand and are within 100 m of it.</p>
    <section class="panel"><h2>Map</h2><div class="wpmap" id="pmap" role="region" aria-label="Map of the stands and places"></div></section>
    <section class="panel"><h2>${num(list.length)} places</h2>
      <div class="tablewrap placeswrap"><table class="log places"><thead><tr><th scope="col">Place</th><th scope="col">Harvests</th>
        <th scope="col">Sits</th><th scope="col">Seen</th><th scope="col">Last</th></tr></thead><tbody>
        ${list.map((p) => html`<tr><td><a href="${placeHref(p.stand)}" data-link>${p.stand}</a>${p.landmark ? html` <span class="hint">landmark</span>` : ''}</td>
          <td class="num">${num(p.harvests)}</td><td class="num">${num(p.sits)}</td><td class="num">${num(p.seen)}</td><td>${p.last ? fmtDate(p.last) : ''}</td></tr>`)}
      </tbody></table></div></section>
  </div>`.s;
  const map = await addMap($('#pmap', main), list, (p) => app.navigate(placeHref(p.stand))).catch(() => { $('#pmap', main).textContent = 'Map unavailable offline.'; return null; });
  return () => { if (map) map.remove(); };
}

// What was taken at a place: counts by a label.
function tally(entries, labelOf) {
  const m = new Map();
  for (const h of entries) { const l = labelOf(h); if (l) m.set(l, (m.get(l) || 0) + 1); }
  return [...m].sort((a, b) => b[1] - a[1]);
}

async function onePlace(main, app) {
  const name = new URLSearchParams(location.search).get('name') || '';
  const { sugg, hunts } = await data();
  const p = places(sugg.stands).find((x) => x.stand.toLowerCase() === name.toLowerCase());
  if (!p) {
    main.innerHTML = html`<div class="empty"><h1>No place called “${name}”</h1><p><a href="/places" data-link>All stands and places</a></p></div>`.s;
    return null;
  }
  const taken = entriesAt(p, hunts);
  const harvests = taken.filter((h) => !h.noHarvest && !h.notRecovered);
  const withGame = taken.filter((h) => !h.noHarvest || sightingTotal(h) > 0);
  const seenTotal = taken.reduce((a, h) => a + sightingTotal(h), 0);
  const minsTotal = taken.reduce((a, h) => a + (durationMin(h) || 0), 0);
  const seenMap = new Map();
  for (const h of taken) for (const s of h.sightings || []) {
    const k = s.species.toLowerCase();
    const cur = seenMap.get(k) || [s.species, 0];
    cur[1] += s.count;
    seenMap.set(k, cur);
  }
  const seenTally = [...seenMap.values()].sort((a, b) => b[1] - a[1]);
  const windMap = new Map();
  for (const h of taken) {
    const w = h.weather;
    if (!w || w.windMph == null) continue;
    const dir = w.windMph < 3 ? 'Calm' : compass8(w.windDir);
    if (!dir) continue;
    const cur = windMap.get(dir) || { dir, n: 0, active: 0, seen: 0 };
    cur.n++;
    if (!h.noHarvest || sightingTotal(h) > 0) cur.active++;
    cur.seen += sightingTotal(h);
    windMap.set(dir, cur);
  }
  const windRows = [...windMap.values()].sort((a, b) => b.n - a.n);
  const rows = (title, t) => (t.length ? html`<div><h3>${title}</h3><ul class="tally">${t.map(([l, n]) => html`<li><span>${l}</span><b>${num(n)}</b></li>`)}</ul></div>` : '');
  const kpi = (v, lbl) => html`<div class="kpi"><b>${v}</b><span>${lbl}</span></div>`;
  main.innerHTML = html`<div class="wrap">
    <p class="eyebrow">${p.landmark ? 'Landmark' : p.waypoint ? 'Stand (onX waypoint)' : 'Stand'} · <a href="/places" data-link>All places</a> · <a href="/map?w=${encodeURIComponent(p.stand)}" data-link>Show on Map</a></p>
    <h1>${p.stand}</h1>
    <section class="panel"><div class="wpmap" id="pmap" role="region" aria-label="Map of ${p.stand} and the entries logged there"></div>
      <p class="hint">${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}</p></section>
    ${taken.length ? html`<section class="panel"><h2>Stand scorecard</h2>
      <div class="kpis">
        ${kpi(num(taken.length), taken.length === 1 ? 'hunt logged' : 'hunts logged')}
        ${kpi(num(harvests.length), `harvests (${Math.round((harvests.length / taken.length) * 100)}%)`)}
        ${kpi(`${Math.round((withGame.length / taken.length) * 100)}%`, `saw or took (${withGame.length} of ${taken.length})`)}
        ${kpi(num(seenTotal), 'animals seen (not shot)')}
        ${minsTotal ? kpi(fmtDuration(minsTotal), 'sit time logged') : ''}
      </div>
      ${windRows.length ? html`<h3 style="margin-top:14px">Wind effectiveness</h3>
        <table class="windtbl"><thead><tr><th scope="col">Wind</th><th scope="col" class="num">Hunts</th><th scope="col" class="num">Saw / took</th><th scope="col" class="num">Rate</th></tr></thead>
          <tbody>${windRows.map((r) => html`<tr><td>${r.dir}</td><td class="num">${num(r.n)}</td><td class="num">${num(r.active)}</td><td class="num">${Math.round((r.active / r.n) * 100)}%</td></tr>`)}</tbody>
        </table>` : ''}
    </section>` : ''}
    <section class="panel"><h2>${num(taken.length)} ${taken.length === 1 ? 'entry' : 'entries'} here</h2>
      ${taken.length ? html`<div class="tallies">
        ${rows('Kind', tally(taken, (h) => (KIND[h.kind] || {}).label))}
        ${rows('Animals seen', seenTally)}
        ${rows('Season', tally(taken, (h) => seasonLabel(seasonOf(h.harvestedAt))))}
        ${rows('Wind at the time', tally(taken, (h) => h.weather && h.weather.windDir != null && (h.weather.windMph < 3 ? 'Calm' : compass8(h.weather.windDir))))}
        ${rows('Moon', tally(taken, (h) => h.weather && h.weather.moonName))}
        ${rows('Time of day', tally(taken, (h) => (+h.harvestedAt.slice(11, 13) < 12 ? 'Morning' : 'Evening')))}
      </div>
      <ul class="cards">${raw(taken.map((h) => card(h)).join(''))}</ul>` : html`<p class="hint">Nothing logged here yet.</p>`}
    </section>
  </div>`.s;
  const pts = [{ ...p }, ...taken.filter((h) => h.lat != null).map((h) => ({ lat: h.lat, lon: h.lon, title: titleOf(h) }))];
  const map = await addMap($('#pmap', main), pts).catch(() => { $('#pmap', main).textContent = 'Map unavailable offline.'; return null; });
  return () => { if (map) map.remove(); };
}

export async function render(main, { app }) {
  main.innerHTML = '<p class="loading">Loading…</p>';
  return location.pathname === '/place' ? onePlace(main, app) : overview(main, app);
}
