// One entry: photos, facts, conditions, map.
import { api, store } from './api.js';
import { html, raw, $, $$, icon, fmtDateLong, fmtTime, fmtClock, num, compass, windArrow, moonSvg, titleOf, shooterOf,
  trendArrow, toast, compass8, parseLocal, SIZES, SEXES, catchTotal, upgradeKind, KIND, isBag, isCatch, hasShooter, turkeyScore, bagTotal,
  durationMin, fmtDuration } from './util.js';
import { writeFilters } from './filters.js';
import { markerHtml, markerMeta } from './map-icons.js';
import { shareHunt } from './share.js';

// How wide the gallery shows a photo, for srcset: it fits a box 100vw wide
// and 75vw tall on phones (420 px tall from 960 px), so portrait photos are
// narrower than the screen.
const gallerySizes = (p) => {
  const ar = p.w && p.h ? p.w / p.h : 4 / 3;
  return `(min-width: 960px) ${Math.round(420 * ar)}px, ${Math.min(100, Math.round(75 * ar))}vw`;
};

// Distances along the shot: hunter → animal when hit → where it was found.
const yd = (a, b) => {
  if (!a || !b) return null;
  const r = Math.PI / 180, x = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return Math.round(2 * 6371e3 * Math.asin(Math.sqrt(x)) * 1.09361);
};

export async function render(main, { params, app }) {
  const id = +params[0];
  main.innerHTML = '<p class="loading">Loading…</p>';
  // With no signal, an entry not opened before still shows, from the log's
  // copy on the phone (everything but the hour-by-hour weather).
  const h = upgradeKind(await api.get(`/api/hunts/${id}`).catch(async (err) => {
    if (err.status !== 0) throw err;
    const copy = (await store.loadHunts().catch(() => [])).find((x) => x.id === id);
    if (!copy) throw err;
    return copy;
  }));
  const me = app.me;
  const w = h.weather;
  const shooter = shooterOf(h);
  const others = h.hunters.filter((x) => x.name !== shooter).map((x) => x.name);
  const shotYd = yd(h.shot, h.hit);
  const bloodYd = yd(h.hit, h.lastBlood);
  const trackYd = h.notRecovered ? null : yd(h.hit, h.recovered);
  const markerOpts = { weaponType: h.weaponType, kind: h.kind, bag: h.bag };
  const mapPts = [['shot', h.shot], ['hit', h.hit], ['lastBlood', h.lastBlood], ['recovered', h.recovered]].filter(([, p]) => p);
  const mapCoords = h.lat != null ? { lat: h.lat, lon: h.lon } : mapPts[0]?.[1];

  const fact = (label, value) => (value === '' || value == null ? '' : html`<div><dt>${label}</dt><dd>${value}</dd></div>`);
  const inches = (v, digits = 2) => (v == null ? null : `${num(v, digits)} in`);
  const k = h.kind, kd = KIND[k] || {};
  const total = bagTotal(h);
  const score = k === 'turkey' ? turkeyScore(h) : null;

  // "Conditions like this" opens the log filtered to similar weather and moon.
  const similar = {};
  if (w.tempF != null) { similar.tmin = Math.round(w.tempF) - 5; similar.tmax = Math.round(w.tempF) + 5; }
  if (w.windDir != null && w.windMph >= 3) {
    const C = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    const i = C.indexOf(compass8(w.windDir));
    similar.dir = [C[(i + 7) % 8], C[i], C[(i + 1) % 8]];
  }
  if (w.moonName) similar.moon = [w.moonName];
  if (h.noHarvest) similar.nh = 'all';
  const dur = durationMin(h);
  const timeLabel = h.endedAt ? `${fmtTime(h.harvestedAt)} – ${fmtTime(h.endedAt)}${dur ? ` (${fmtDuration(dur)})` : ''}` : fmtTime(h.harvestedAt);
  const sightings = h.sightings || [];

  main.innerHTML = html`
  ${h.photos.length ? html`<div class="gallery" id="gallery">${h.photos.map((p, i) => html`
      <a href="/photos/${p.id}/full?w=${p.w}" target="_blank" rel="noopener"><img src="/photos/${p.id}/medium?w=${p.w}"
        srcset="/photos/${p.id}/thumb 640w, /photos/${p.id}/screen?w=${p.w} 960w, /photos/${p.id}/medium?w=${p.w} 1280w" sizes="${gallerySizes(p)}"
        alt="Photo ${i + 1} of ${h.photos.length}" width="${p.w}" height="${p.h}" ${raw(i ? 'loading="lazy"' : 'fetchpriority="high"')}></a>`)}</div>
    ${h.photos.length > 1 ? html`<div class="dots" aria-hidden="true">${h.photos.map((_, i) => raw(`<i class="${i ? '' : 'on'}"></i>`))}</div>` : ''}` : ''}
  <div class="wrap">
    <article class="detail">
      <div class="head">
        <p class="eyebrow">${fmtDateLong(h.harvestedAt)} · ${timeLabel}${h.noHarvest ? raw(' <span class="noharv">no harvest</span>') : ''}${h.notRecovered ? raw(' <span class="unrec">not recovered</span>') : ''}${h.isSample ? raw(' <span class="sample">sample</span>') : ''}</p>
        <h1>${titleOf(h)}</h1>
        <p class="muted">${!h.noHarvest && hasShooter(k) ? `${h.notRecovered ? 'Shot by' : 'Taken by'} ${shooter}${others.length ? ` · with ${others.join(', ')}` : ''}` : `${k === 'trap' ? 'Checked by' : h.noHarvest ? 'Hunted by' : 'Hunters:'} ${h.hunters.map((x) => x.name).join(', ')}`}</p>
        ${me.user && !me.user.anonymous ? html`<div class="actions">
          <button class="btn small" type="button" id="share-btn">${icon('share')}Share</button>
          ${me.canWrite ? html`<a class="btn small" href="/h/${h.id}/edit" data-link>${icon('edit')}Edit</a>
          <button class="btn small danger" type="button" id="del">${icon('trash')}Delete</button>` : ''}
        </div>` : ''}
      </div>

      <section class="panel">
        <h2>${h.noHarvest ? 'Hunt & Sightings' : (k === 'trap' ? 'Catch' : 'Harvest')}</h2>
        ${!h.noHarvest && isCatch(k) ? catchTable(h) : ''}
        ${!h.noHarvest && isBag(k) ? html`
          <table class="bagtable"><caption class="sr">Bag</caption><tbody>
            ${h.bag.map((b) => html`<tr><td>${b.species}</td><td>${b.count}</td></tr>`)}
            <tr><td><strong>Total</strong></td><td><strong>${total}</strong></td></tr></tbody></table>` : ''}
        ${h.noHarvest ? (sightings.length ? sightingsTable(sightings) : html`<p class="muted">Nothing seen.</p>`) : ''}
        <dl class="facts">
          ${fact(k === 'turkey' ? 'Age and sex' : 'Sex', h.sex)}
          ${fact('Age (estimated)', h.ageClass && `${h.ageClass} years`)}
          ${h.lactating != null ? fact('Lactating', h.lactating ? 'Yes' : 'No') : ''}
          ${h.weightLb != null ? fact({ trap: 'Total weight', hog: 'Heaviest' }[k] || 'Weight', `${num(h.weightLb, 1)} lb${h.weightKind ? ' (' + h.weightKind.toLowerCase() + ')' : ''}`) : ''}
          ${fact('Points', h.points)}
          ${fact('Rack (gross)', inches(h.rackIn, 1))}
          ${fact('Inside spread', inches(h.spreadIn))}
          ${fact('Main beam', inches(h.beamIn))}
          ${fact('Beam circumference', inches(h.baseIn))}
          ${fact('Beard', h.beardIn != null ? `${inches(h.beardIn)}${h.beards > 1 ? ` (${h.beards} beards)` : ''}` : null)}
          ${fact('Spurs', h.spurLIn != null || h.spurRIn != null ? `left ${inches(h.spurLIn) || '–'} · right ${inches(h.spurRIn) || '–'}` : null)}
          ${fact('NWTF score', score != null ? num(score, 2) : null)}
          ${fact('Longest tusk', inches(h.tuskIn))}
          ${fact('Shells fired', h.shells != null ? `${h.shells}${total ? ` (${num(h.shells / total, 1)} per bird)` : ''}` : null)}
          ${fact('Bands', h.bands)}
          ${fact(kd.setup, h.setup)}
          ${fact(kd.activity, h.activity)}
          ${fact('Decoys', h.decoys)}
          ${fact('Calls', h.calls)}
          ${fact('Bait', h.bait)}
          ${fact('Got away', h.escaped)}
          ${k === 'trap' ? fact('Trap type', h.weapon) : fact('Weapon', [h.weaponType, h.weapon].filter(Boolean).join(' · '))}
          ${fact(k === 'trap' ? 'Trap' : 'Stand or blind', h.stand && app.me.user && !app.me.user.anonymous
            ? html`<a href="/place?name=${encodeURIComponent(h.stand)}" data-link>${h.stand}</a>` : h.stand)}
          ${fact('Area', h.area)}
          ${fact('Property', h.property)}
          ${fact('Place', h.placeLabel)}
          ${fact(me.validationLabel || 'Harvest validation', h.validation)}
          ${h.notRecovered ? fact('Recovery', 'Not recovered') : ''}
          ${fact('Shot distance', h.shotYd != null ? `${h.shotYd} yd` : shotYd != null ? `${shotYd} yd (from the map)` : null)}
          ${fact('Shot placement', h.shotPlacement)}
          ${bloodYd != null ? fact('Tracked to last blood', `${bloodYd} yd`) : ''}
          ${trackYd != null ? fact('Tracked', `${trackYd} yd`) : ''}
        </dl>
        ${!h.noHarvest && sightings.length ? html`<h3>Animals seen (not shot)</h3>${sightingsTable(sightings)}` : ''}
        ${h.notes ? html`<h3>Notes</h3><p class="notes">${h.notes}</p>` : ''}
      </section>

      <section class="panel">
        <h2>Conditions</h2>
        ${w.tempF != null ? html`
        <div class="cond-hero">
          <span class="temp">${num(w.tempF)}°F</span>
          <span>${w.conditions}<br><span class="muted">${w.feelsF != null ? `feels ${num(w.feelsF)}°F` : ''}</span></span>
          ${moonSvg(w.moonPhase, 'moon moonbig')}
        </div>
        <dl class="facts">
          ${fact('Wind', w.windMph != null ? html`${windArrow(w.windDir)} ${compass(w.windDir)} ${num(w.windMph)} mph${w.gustMph ? `, gusts ${num(w.gustMph)}` : ''}` : '')}
          ${fact('Pressure', w.pressureInHg != null ? `${num(w.pressureInHg, 2)} inHg ${trendArrow(w.pressureTrend)} ${w.pressureTrend}` : '')}
          ${fact('Last 24 hours', w.tempChange24h != null ? `${w.tempChange24h > 0 ? '+' : ''}${num(w.tempChange24h)}°F${w.tempChange24h <= -8 ? ' · cold front' : ''}` : '')}
          ${fact('Humidity', w.humidity != null ? w.humidity + '%' : '')}
          ${fact('Cloud cover', w.cloudPct != null ? w.cloudPct + '%' : '')}
          ${fact('Precipitation', w.precipIn ? num(w.precipIn, 2) + ' in/h' : '')}
          ${fact('Moon', w.moonName ? `${w.moonName}, ${w.moonIllum}% lit` : '')}
          ${fact('Sunrise', fmtClock(w.sunrise))}
          ${fact('Sunset', fmtClock(w.sunset))}
        </dl>
        ${hourly(h)}
        <p class="hint">Weather: Open-Meteo ${w.source === 'archive' ? 'historical record' : 'model analysis (refined to the historical record after a week)'}, for the ${h.endedAt ? 'start of the hunt' : (h.noHarvest ? 'hunt' : 'harvest')}.</p>`
        : html`<dl class="facts">
            ${fact('Moon', w.moonName ? `${w.moonName}, ${w.moonIllum}% lit` : '')}
            ${fact('Sunrise', fmtClock(w.sunrise))}${fact('Sunset', fmtClock(w.sunset))}
          </dl><p class="hint">Weather hasn't been fetched yet; it fills in automatically when the weather service answers.</p>`}
        <p><a class="btn small" href="/${writeFilters(similar)}" data-link>Hunts in conditions like this</a></p>
      </section>

      ${mapCoords ? html`<section class="panel">
        <h2>Location</h2>
        <div class="detailmap" id="dmap" role="region" aria-label="Map of the ${h.notRecovered ? 'shot and tracking' : 'harvest'} location${mapPts.length ? ', with ' + mapPts.map(([role]) => markerMeta(role, markerOpts).label.toLowerCase()).join(', ') : ''}"></div>
        ${mapPts.length ? html`<p class="hint maplegend">${mapPts.map(([role]) => html`<span class="mleg-item">${raw(markerHtml(role, markerOpts))}<span>${markerMeta(role, markerOpts).label}</span></span>`)}</p>` : ''}
        <p class="hint">${mapCoords.lat.toFixed(5)}, ${mapCoords.lon.toFixed(5)} ·
          <a href="https://maps.google.com/?q=${mapCoords.lat},${mapCoords.lon}" target="_blank" rel="noopener">Open in Maps</a>
          ${h.lat != null && h.locationSource ? ` · from ${{ exif: 'photo', device: 'phone location', map: 'map pin', stand: 'stand' }[h.locationSource]}` : ''}</p>
      </section>` : ''}
      ${h.createdBy ? html`<p class="hint">Logged by ${h.createdBy} · ${new Date(h.createdAt).toLocaleString()}${h.updatedAt !== h.createdAt ? ` · edited by ${h.updatedBy}` : ''}</p>` : ''}
    </article>
  </div>`.s;

  // Gallery dots follow the scroll position.
  const g = $('#gallery', main);
  if (g && h.photos.length > 1) {
    g.addEventListener('scroll', () => {
      const i = Math.round(g.scrollLeft / g.clientWidth);
      $$('.dots i', main).forEach((d, j) => d.classList.toggle('on', i === j));
    }, { passive: true });
  }

  // Show the harvest hour in the middle of the hourly strip.
  const strip = $('.hourly', main), nowCell = $('.hourly .now', main);
  if (strip && nowCell) strip.scrollLeft = nowCell.offsetLeft - strip.offsetLeft - (strip.clientWidth - nowCell.clientWidth) / 2;

  let closeShareSheet = null;
  const shareBtn = $('#share-btn', main);
  if (shareBtn) shareBtn.onclick = async () => {
    if (closeShareSheet) closeShareSheet();
    closeShareSheet = await shareHunt(h, {
      origin: location.origin,
      propertyName: me.property?.name || '',
      triggerEl: shareBtn,
    });
  };

  const del = $('#del', main);
  if (del) del.onclick = async () => {
    if (!confirm('Delete this entry and its photos? This can’t be undone.')) return;
    try {
      await api.del(`/api/hunts/${h.id}`);
      store.remove(h.id);
      toast('Entry deleted.');
      app.navigate('/', { replace: true });
    } catch (err) { toast(err.message); }
  };

  // The map (Leaflet plus satellite tiles, ~140 KB) loads only when it's scrolled into view.
  let mapObserver;
  const dmap = $('#dmap', main);
  if (dmap) {
    const load = () => import('./map.js').then(async (m) => {
      const s = (store.suggest && store.suggest.stands) || [];
      await m.staticMap(dmap, h.lat, h.lon, s, { shot: h.shot, hit: h.hit, lastBlood: h.lastBlood, recovered: h.recovered, ...markerOpts });
    }).catch((err) => { dmap.textContent = err.message; });
    if ('IntersectionObserver' in window) {
      mapObserver = new IntersectionObserver((es) => {
        if (es.some((e) => e.isIntersecting)) { mapObserver.disconnect(); load(); }
      }, { rootMargin: '200px' });
      mapObserver.observe(dmap);
    } else load();
  }
  return () => {
    if (mapObserver) mapObserver.disconnect();
    if (closeShareSheet) closeShareSheet();
  };
}

function hourly(h) {
  if (!h.hourly || !h.hourly.length) return '';
  const at = parseLocal(h.harvestedAt);
  at.setMinutes(at.getMinutes() + 30); at.setMinutes(0);
  const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${String(d.getHours()).padStart(2, '0')}`;
  const hk = key(at);
  let endK = '';
  if (h.endedAt) {
    const endAt = parseLocal(h.endedAt);
    endAt.setMinutes(endAt.getMinutes() + 30); endAt.setMinutes(0);
    endK = key(endAt);
  }
  return html`<h3>Hour by hour</h3><div class="hourly" role="list" tabindex="0" aria-label="Weather hour by hour (scrolls sideways)">${h.hourly.map((p) => {
    const pk = p.time.slice(0, 13);
    const inSit = endK && pk >= hk && pk <= endK;
    const cls = [pk === hk ? 'now' : '', inSit ? 'in-sit' : ''].filter(Boolean).join(' ');
    return html`
    <div role="listitem" class="${cls}">
      <span class="muted">${fmtTime(p.time)}</span>
      <strong>${p.temp != null ? num(p.temp) + '°' : '–'}</strong>
      <span>${windArrow(p.dir)}${num(p.wind)}</span>
    </div>`;
  })}</div>`;
}

function sightingsTable(list) {
  const hasDetails = list.some((s) => s.seenAt || s.reason || s.notes);
  return html`<table class="sight-tbl">
    <caption class="sr">Animals seen</caption>
    <thead><tr><th scope="col">Animal</th><th scope="col" class="num">Count</th>${hasDetails ? html`<th scope="col">Details</th>` : ''}</tr></thead>
    <tbody>${list.map((s) => {
      const det = [s.seenAt && fmtClock(s.seenAt), s.reason, s.notes].filter(Boolean).join(' · ');
      return html`<tr><td>${s.species}</td><td class="num">${s.count}</td>${hasDetails ? html`<td class="muted">${det || '—'}</td>` : ''}</tr>`;
    })}</tbody>
  </table>`;
}

// Hogs by size (rows) and sex (columns), with totals.
function catchTable(h) {
  return html`<table class="catchtable">
    <caption class="sr">Hogs by size and sex</caption>
    <thead><tr><th scope="col"><span class="sr">Size</span></th>${SEXES.map(([, l]) => html`<th scope="col">${l}</th>`)}<th scope="col">Total</th></tr></thead>
    <tbody>${SIZES.map(([k, label]) => html`<tr><th scope="row">${label}</th>
      ${SEXES.map(([x]) => html`<td>${catchTotal(h, k, x) || ''}</td>`)}<td><strong>${catchTotal(h, k) || ''}</strong></td></tr>`)}</tbody>
    <tfoot><tr><th scope="row">Total</th>${SEXES.map(([x]) => html`<td><strong>${catchTotal(h, null, x) || ''}</strong></td>`)}<td><strong>${catchTotal(h)}</strong></td></tr></tfoot>
  </table>`;
}
