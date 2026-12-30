// Full-viewport interactive Property Map: waypoints, trails, borders,
// live GPS + walk-to-stand guide, wind scent cone, distance measure, and offline tile cache.
import { api, store } from './api.js';
import { attachAutocomplete } from './autocomplete.js';
import { createTileLayers, TILE_URLS, loadLeaflet, isSlowConnection } from './map.js';
import { waypointIcon, waypointCategory, WAYPOINT_CATEGORIES, sanitizeMapColor } from './map-icons.js';
import { entriesAt, metres } from './stands.js';
import { html, raw, $, $$, toast, icon, num, fmtDate, compass, windArrow } from './util.js';

const RECENT_KEY = 'hl-recent-map';
const OFFLINE_META_KEY = 'hl-offline-map';
const GPS_PREF_KEY = 'hl-map-gps';
const LANDMARK_RE = /junction|point of interest|crossing|location|cabin|camp|parking|gate|trail ?head|road|fishing|barn|house|building|bridge|boat|launch|water|campsite/i;
const MAX_OFFLINE_TILES = 600;

const isApple = () => /iPhone|iPad|iPod|Macintosh/i.test(navigator.userAgent || '');

function readRecent() {
  try {
    const a = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(a) ? a.filter((x) => typeof x === 'string' && x.trim()) : [];
  } catch { return []; }
}

function pushRecent(name) {
  const v = String(name || '').trim();
  if (!v) return;
  const next = [v, ...readRecent().filter((x) => x.toLowerCase() !== v.toLowerCase())].slice(0, 6);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* ignore */ }
}

function readOfflineMeta() {
  try { return JSON.parse(localStorage.getItem(OFFLINE_META_KEY) || 'null'); } catch { return null; }
}

function saveOfflineMeta(meta) {
  try {
    if (meta) localStorage.setItem(OFFLINE_META_KEY, JSON.stringify(meta));
    else localStorage.removeItem(OFFLINE_META_KEY);
  } catch { /* ignore */ }
}

function fmtDistance(m) {
  if (m == null || !Number.isFinite(m)) return '';
  const yd = m * 1.0936133;
  if (yd < 1000) return `${Math.round(yd).toLocaleString()} yd`;
  const mi = m / 1609.344;
  return `${mi.toFixed(mi >= 10 ? 1 : 2)} mi`;
}

function fmtAcres(sqM) {
  if (!sqM || sqM <= 0) return '';
  const acres = sqM / 4046.8564224;
  return `${acres.toFixed(acres >= 100 ? 0 : 1)} acres`;
}

function bearingDeg(aLat, aLon, bLat, bLon) {
  const r = Math.PI / 180;
  const p1 = aLat * r, p2 = bLat * r, dl = (bLon - aLon) * r;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function destPoint(lat, lon, deg, distM) {
  const R = 6371000;
  const r = Math.PI / 180;
  const brng = deg * r;
  const p1 = lat * r, l1 = lon * r, d = distM / R;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(brng));
  const l2 = l1 + Math.atan2(Math.sin(brng) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [p2 / r, l2 / r];
}

// Compute tile x/y bounds for a geographic bounding box at zoom z.
function lon2tile(lon, z) { return Math.floor(((lon + 180) / 360) * (1 << z)); }
function lat2tile(lat, z) {
  const rad = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * (1 << z));
}

function buildOfflineTileUrls(bounds, includeTopo) {
  const sw = bounds.getSouthWest();
  const ne = bounds.getNorthEast();
  // Add ~250 m buffer around the property bounds
  const padLat = 0.0025;
  const padLon = 0.0025 / Math.max(0.2, Math.cos(((sw.lat + ne.lat) / 2) * (Math.PI / 180)));
  const minLat = Math.max(-85, sw.lat - padLat);
  const maxLat = Math.min(85, ne.lat + padLat);
  const minLon = Math.max(-180, sw.lng - padLon);
  const maxLon = Math.min(180, ne.lng + padLon);

  const templates = [TILE_URLS.satellite, TILE_URLS.roads];
  if (includeTopo) templates.push(TILE_URLS.topo.replace('{s}', 'a'));

  const urls = [];
  let maxZ = 13;
  for (let z = 13; z <= 18; z++) {
    const x0 = lon2tile(minLon, z), x1 = lon2tile(maxLon, z);
    const y0 = lat2tile(maxLat, z), y1 = lat2tile(minLat, z);
    const layerCount = includeTopo && z > 17 ? 2 : templates.length;
    const needed = (x1 - x0 + 1) * (y1 - y0 + 1) * layerCount;
    if (urls.length + needed > MAX_OFFLINE_TILES && z > 14) break;
    maxZ = z;
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        urls.push(TILE_URLS.satellite.replace('{z}', z).replace('{y}', y).replace('{x}', x));
        urls.push(TILE_URLS.roads.replace('{z}', z).replace('{y}', y).replace('{x}', x));
        if (includeTopo && z <= 17) {
          const s = ['a', 'b', 'c'][(x + y) % 3];
          urls.push(TILE_URLS.topo.replace('{s}', s).replace('{z}', z).replace('{y}', y).replace('{x}', x));
        }
      }
    }
  }
  return { urls, maxZ, estMB: Math.max(0.5, (urls.length * 22) / 1024) };
}

function dashForStyle(style) {
  if (style === 'dashed') return '10 7';
  if (style === 'dotted') return '3 6';
  return null;
}

const SVG_ICONS = {
  fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  layers: '<path d="M12 3 3 8l9 5 9-5-9-5z"/><path d="M3 13l9 5 9-5M3 18l9 5 9-5"/>',
  ruler: '<path d="M21 7 7 21 3 17 17 3l4 4z"/><path d="M14 6l2 2M10 10l2 2M6 14l2 2"/>',
  offline: '<path d="M12 3v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19h14"/>',
  nav: '<path d="M3 11l19-8-8 19-2-8-9-3z"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
};
const mIcon = (k) => raw(`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${SVG_ICONS[k]}</svg>`);

export async function render(main, { app }) {
  main.innerHTML = '<div class="maps-loading"><p class="loading">Loading property map…</p></div>';

  // Kick off secondary data in the background so slow weather/hunt requests
  // never block drawing the property map, borders, trails, and waypoint pins.
  let hunts = store.hunts || [];
  let sugg = store.suggest || null;
  let wx = store.today?.weather || null;
  const huntsP = store.loadHunts().catch(() => null);
  const suggP = store.loadSuggest().catch(() => null);
  const todayP = store.loadToday().catch(() => null);

  // Only Leaflet + waypoints + map-features block initial render, fetched in parallel.
  let leafletErr = null;
  const [L, wpRes, featRes] = await Promise.all([
    loadLeaflet().catch((err) => { leafletErr = err; return null; }),
    store.loadWaypoints().catch(() => ({ waypoints: [] })),
    store.loadMapFeatures().catch(() => ({ features: [], trails: [], borders: [] })),
  ]);

  if (!main.isConnected) return;

  const waypoints = (wpRes && wpRes.waypoints) || [];
  const allFeatures = (featRes && featRes.features) || [];
  const trails = allFeatures.filter((f) => f.kind === 'trail' && f.visible !== false);
  const borders = allFeatures.filter((f) => f.kind === 'border' && f.visible !== false);
  const hasAnyData = waypoints.length > 0 || trails.length > 0 || borders.length > 0;
  const propName = app.me?.property?.name || 'Property';
  const canWrite = !!app.me?.canWrite;
  const canAdmin = !!app.me?.canAdmin;
  const defaultRoads = !isSlowConnection();

  // Categories actually present on this property.
  const catCounts = new Map();
  for (const w of waypoints) {
    const c = waypointCategory(w);
    catCounts.set(c, (catCounts.get(c) || 0) + 1);
  }
  const activeCats = WAYPOINT_CATEGORIES.filter((c) => catCounts.get(c.key) > 0);
  const showCatChips = activeCats.length > 1;

  main.innerHTML = html`
  <div class="maps-shell" id="maps-shell">
    <h1 class="sr">${propName} Map</h1>
    <div class="maps-canvas" id="maps-canvas" role="region" aria-label="${propName} interactive map"></div>

    <div class="maps-top" id="maps-top">
      <div class="maps-searchbox">
        <label class="sr" for="map-q">Search waypoints, trails, or borders</label>
        <input id="map-q" class="maps-search" type="search" placeholder="Search stands, blinds, trails…" autocomplete="off" enterkeyhint="search">
      </div>
      <div id="map-recent" class="ac-pills maps-pills" role="group" aria-label="Recently viewed waypoints" hidden></div>
      ${showCatChips ? html`
      <div class="maps-cats" id="map-cats" role="group" aria-label="Filter waypoints by type">
        <button type="button" class="chip maps-cat" data-cat="" aria-pressed="true">All (${num(waypoints.length)})</button>
        ${activeCats.map((c) => html`
        <button type="button" class="chip maps-cat" data-cat="${c.key}" aria-pressed="false">
          <span class="cat-dot" style="background:${c.color}" aria-hidden="true"></span>${c.label}
        </button>`)}
      </div>` : ''}
    </div>

    ${!hasAnyData ? html`
    <div class="maps-empty-banner" role="status">
      <span>No waypoints, trails, or borders imported yet.</span>
      ${canAdmin ? html`<a class="btn small primary" href="/settings?tab=map" data-link>Import in Settings</a>` : ''}
    </div>` : ''}

    <div class="maps-offprop" id="maps-offprop" hidden>
      <span id="maps-offprop-txt"></span>
      <button type="button" class="btn small primary" id="maps-offprop-fit">Back to property</button>
    </div>

    <div class="maps-rail" role="toolbar" aria-label="Map tools">
      <button type="button" class="map-fab" id="btn-locate" aria-pressed="false" title="Show my location" aria-label="Show my location">
        ${icon('locate')}
      </button>
      <button type="button" class="map-fab" id="btn-fit" title="Fit full property" aria-label="Fit full property">
        ${mIcon('fit')}
      </button>
      <button type="button" class="map-fab" id="btn-layers" aria-expanded="false" aria-controls="maps-layers" title="Map layers" aria-label="Map layers">
        ${mIcon('layers')}
      </button>
      <button type="button" class="map-fab" id="btn-measure" aria-pressed="false" title="Measure distance" aria-label="Measure distance">
        ${mIcon('ruler')}
      </button>
      <button type="button" class="map-fab" id="btn-offline" title="Save map for offline" aria-label="Save map for offline">
        ${mIcon('offline')}
        <span class="offline-dot" id="offline-dot" hidden aria-hidden="true"></span>
      </button>
    </div>

    <div class="maps-popover" id="maps-layers" role="dialog" aria-label="Map layers" hidden>
      <div class="mp-head">
        <strong>Map layers</strong>
        <button type="button" class="iconbtn" id="layers-close" aria-label="Close layers">${icon('close')}</button>
      </div>
      <div class="mp-sec">
        <span class="mp-lbl">Basemap</span>
        <div class="mp-seg">
          <button type="button" class="chip" data-base="satellite" aria-pressed="true">Satellite</button>
          <button type="button" class="chip" data-base="topo" aria-pressed="false">Topo</button>
        </div>
      </div>
      <div class="mp-sec mp-checks">
        <label><input type="checkbox" id="ly-roads" ${defaultRoads ? 'checked' : ''}> Roads &amp; labels</label>
        <label><input type="checkbox" id="ly-waypoints" checked> Waypoints (${num(waypoints.length)})</label>
        <label><input type="checkbox" id="ly-trails" checked> Trails (${num(trails.length)})</label>
        <label><input type="checkbox" id="ly-borders" checked> Borders (${num(borders.length)})</label>
        <label><input type="checkbox" id="ly-labels" checked> Waypoint names</label>
        <label><input type="checkbox" id="ly-wind" checked> Stand wind cone</label>
      </div>
      <div class="mp-foot">
        <a href="/places" data-link class="mp-link">All stands &amp; scorecards →</a>
        ${canAdmin ? html`<a href="/settings?tab=map" data-link class="mp-link">Manage map data →</a>` : ''}
      </div>
    </div>

    <button type="button" class="maps-wind" id="maps-wind" hidden aria-pressed="true" title="Toggle downwind scent cone on selected stand"></button>

    <div class="maps-measure-bar" id="maps-measure-bar" hidden role="region" aria-label="Distance measurement">
      <div class="mm-val" id="mm-val">Tap the map to measure distance</div>
      <div class="mm-btns">
        <button type="button" class="btn small" id="mm-undo" disabled>Undo</button>
        <button type="button" class="btn small" id="mm-clear" disabled>Clear</button>
        <button type="button" class="btn small primary" id="mm-done">Done</button>
      </div>
    </div>

    <section class="maps-sheet" id="maps-sheet" aria-label="Selected map item" hidden></section>

    <div class="maps-modal-bg" id="offline-modal" role="dialog" aria-modal="true" aria-labelledby="om-title" hidden>
      <div class="maps-modal">
        <div class="mp-head">
          <h2 id="om-title">Offline property map</h2>
          <button type="button" class="iconbtn" id="om-close" aria-label="Close">${icon('close')}</button>
        </div>
        <p class="hint" id="om-desc">Download the map tiles covering ${propName} so you can navigate with zero cell signal.</p>
        <label class="takeout-check">
          <input type="checkbox" id="om-topo">
          <span>Also include Topo tiles</span>
        </label>
        <p class="om-est" id="om-est"></p>
        <div class="om-prog" id="om-prog" hidden>
          <progress id="om-bar" max="100" value="0"></progress>
          <span id="om-stat" class="hint"></span>
        </div>
        <p class="hint" id="om-cached" hidden></p>
        <div class="actions">
          <button type="button" class="btn primary" id="om-save">Save map for offline</button>
          <button type="button" class="btn danger" id="om-clear" hidden>Clear cache</button>
        </div>
      </div>
    </div>
  </div>`.s;

  // --- initialize Leaflet full-viewport map ----------------------------------
  const canvasEl = $('#maps-canvas', main);
  if (!L) {
    canvasEl.innerHTML = html`<div class="empty"><p>${leafletErr ? leafletErr.message : 'The map could not load.'}</p></div>`.s;
    return;
  }

  const fallbackCenter = (app.me?.property?.lat && app.me?.property?.lon)
    ? [app.me.property.lat, app.me.property.lon]
    : [39.8283, -98.5795];

  const map = L.map(canvasEl, {
    zoomControl: false,
    attributionControl: true,
    scrollWheelZoom: true,
    tap: true,
    zoomSnap: 0.5,
  }).setView(fallbackCenter, hasAnyData ? 15 : (app.me?.property?.lat ? 15 : 5));

  const tileLayers = createTileLayers(L);
  tileLayers.satellite.addTo(map);
  if (defaultRoads) tileLayers.roads.addTo(map);

  // Layer groups
  const borderGroup = L.layerGroup().addTo(map);
  const trailGroup = L.layerGroup().addTo(map);
  const waypointGroup = L.layerGroup().addTo(map);
  const windGroup = L.layerGroup().addTo(map);
  const guideGroup = L.layerGroup().addTo(map);
  const gpsGroup = L.layerGroup().addTo(map);
  const measureGroup = L.layerGroup().addTo(map);

  // State
  const state = {
    basemap: 'satellite',
    roads: defaultRoads,
    showWaypoints: true,
    showTrails: true,
    showBorders: true,
    showLabels: true,
    showWindCone: true,
    category: '',
    selected: null, // { type: 'waypoint'|'trail'|'border', item }
    userInteracted: false,
    gpsMode: 'off', // 'off' | 'follow' | 'passive'
    gpsPos: null,   // { lat, lon, acc, heading }
    watchId: null,
    measuring: false,
    measurePts: [],
  };

  map.on('dragstart zoomstart', (e) => {
    if (e.originalEvent || e.hard) state.userInteracted = true;
  });
  map.on('dragstart', () => {
    if (state.gpsMode === 'follow') {
      state.gpsMode = 'passive';
      syncLocateBtn();
    }
  });

  // --- draw borders & trails -------------------------------------------------
  const featureLayers = new Map();

  function drawBorders() {
    borderGroup.clearLayers();
    for (const f of borders) {
      const color = sanitizeMapColor(f.color) || '#F2B84B';
      const weight = f.lineWeight > 0 ? f.lineWeight : 3;
      const fillOpacity = f.fillOpacity > 0 ? Math.min(f.fillOpacity, 0.24) : 0.08;
      const dashArray = dashForStyle(f.lineStyle);
      const layer = L.geoJSON(f.geometry, {
        style: () => ({
          color,
          weight,
          opacity: 0.95,
          dashArray,
          fillColor: color,
          fillOpacity,
        }),
      });
      layer.on('click', (e) => {
        if (state.measuring) return;
        L.DomEvent.stopPropagation(e);
        selectFeature('border', f);
      });
      layer.addTo(borderGroup);
      featureLayers.set(`border:${f.id}`, layer);
    }
  }

  function drawTrails() {
    trailGroup.clearLayers();
    for (const f of trails) {
      const color = sanitizeMapColor(f.color) || '#5AC8FA';
      const weight = f.lineWeight > 0 ? f.lineWeight : 3;
      const dashArray = dashForStyle(f.lineStyle);
      // Dark casing for contrast over fields and timber
      L.geoJSON(f.geometry, {
        interactive: false,
        style: () => ({ color: '#101b14', weight: weight + 3, opacity: 0.65, lineCap: 'round', lineJoin: 'round' }),
      }).addTo(trailGroup);
      const layer = L.geoJSON(f.geometry, {
        style: () => ({ color, weight, opacity: 0.95, dashArray, lineCap: 'round', lineJoin: 'round' }),
      });
      layer.on('click', (e) => {
        if (state.measuring) return;
        L.DomEvent.stopPropagation(e);
        selectFeature('trail', f);
      });
      layer.addTo(trailGroup);
      featureLayers.set(`trail:${f.id}`, layer);
    }
  }

  // --- draw waypoints --------------------------------------------------------
  const wpMarkers = new Map();

  function visibleWaypoints() {
    if (!state.category) return waypoints;
    return waypoints.filter((w) => waypointCategory(w) === state.category);
  }

  function shouldShowPermanentLabels() {
    if (!state.showLabels) return false;
    const vis = visibleWaypoints();
    const narrow = window.innerWidth < 600;
    return map.getZoom() >= (narrow ? 16 : 15) || vis.length <= (narrow ? 6 : 24);
  }

  function drawWaypoints() {
    waypointGroup.clearLayers();
    wpMarkers.clear();
    const list = visibleWaypoints();
    const permLabels = shouldShowPermanentLabels();
    const selId = state.selected?.type === 'waypoint' ? state.selected.item.id : null;

    for (const w of list) {
      const isSelected = w.id === selId;
      const landmark = w.icon ? LANDMARK_RE.test(w.icon) : false;
      const mk = L.marker([w.lat, w.lon], {
        icon: waypointIcon(L, { waypoint: true, landmark, icon: w.icon, color: w.color, selected: isSelected }),
        title: w.name,
        zIndexOffset: isSelected ? 400 : (landmark ? 0 : 100),
        keyboard: true,
      });
      if (permLabels || isSelected) {
        mk.bindTooltip(w.name, {
          permanent: true,
          direction: 'right',
          className: `standlabel${isSelected ? ' is-selected' : ''}`,
          offset: [6, 0],
        });
      }
      mk.on('click', (e) => {
        if (state.measuring) return;
        L.DomEvent.stopPropagation(e);
        selectWaypoint(w, { pan: true });
      });
      mk.addTo(waypointGroup);
      wpMarkers.set(w.id, mk);
    }
  }

  map.on('zoomend', () => {
    if (state.showWaypoints) drawWaypoints();
  });

  drawBorders();
  drawTrails();
  drawWaypoints();

  // --- property bounding box & orientation-aware fit -------------------------
  function computePropertyBounds() {
    const borderBounds = L.latLngBounds([]);
    for (const f of borders) {
      const ly = featureLayers.get(`border:${f.id}`);
      if (ly) borderBounds.extend(ly.getBounds());
    }
    const allBounds = L.latLngBounds([]);
    if (borderBounds.isValid()) allBounds.extend(borderBounds);
    const refCenter = borderBounds.isValid() ? borderBounds.getCenter() : null;
    for (const f of trails) {
      const ly = featureLayers.get(`trail:${f.id}`);
      if (!ly) continue;
      const b = ly.getBounds();
      if (!b.isValid()) continue;
      if (!refCenter || metres(refCenter.lat, refCenter.lng, b.getCenter().lat, b.getCenter().lng) < 15000) {
        allBounds.extend(b);
      }
    }
    for (const w of waypoints) {
      if (!refCenter || metres(refCenter.lat, refCenter.lng, w.lat, w.lon) < 15000) {
        allBounds.extend([w.lat, w.lon]);
      }
    }
    return allBounds.isValid() ? allBounds : null;
  }

  const propertyBounds = computePropertyBounds();
  const propertyCenter = propertyBounds ? propertyBounds.getCenter() : L.latLng(fallbackCenter[0], fallbackCenter[1]);

  function fitPadding() {
    const topEl = $('#maps-top', main);
    const sheetEl = $('#maps-sheet', main);
    const topH = topEl ? topEl.getBoundingClientRect().height + 16 : 80;
    const isWide = window.innerWidth >= 900;
    const sheetH = (!isWide && sheetEl && !sheetEl.hidden) ? sheetEl.getBoundingClientRect().height + 16 : 28;
    const leftPad = (isWide && sheetEl && !sheetEl.hidden) ? 380 : 28;
    return {
      paddingTopLeft: [leftPad, Math.min(topH, window.innerHeight * 0.35)],
      paddingBottomRight: [96, Math.min(sheetH, window.innerHeight * 0.45)],
    };
  }

  function fitProperty(animate = false) {
    if (propertyBounds) {
      const pad = fitPadding();
      map.fitBounds(propertyBounds, { ...pad, maxZoom: 17.5, animate });
    } else {
      map.setView(fallbackCenter, app.me?.property?.lat ? 15 : 5, { animate });
    }
  }

  // Handle viewport & orientation changes cleanly
  let resizeTimer = null;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!main.isConnected) return;
      map.invalidateSize({ pan: false });
      if (!state.userInteracted && !state.selected) fitProperty(false);
    }, 120);
  };
  const ro = new ResizeObserver(onResize);
  ro.observe(canvasEl);
  window.addEventListener('orientationchange', onResize);

  // --- wind badge & downwind scent cone --------------------------------------
  const windBtn = $('#maps-wind', main);
  function syncWindBadge() {
    if (!wx || wx.windMph == null) { windBtn.hidden = true; return; }
    const hideForMobileSheet = window.innerWidth < 900 && !!state.selected;
    windBtn.hidden = state.measuring || hideForMobileSheet;
  }
  function renderWindBadge() {
    if (!wx || wx.windMph == null) { windBtn.hidden = true; return; }
    const calm = wx.windDir == null || wx.windMph < 2;
    windBtn.innerHTML = calm
      ? html`${icon('wind')}<span>Calm (${Math.round(wx.windMph)} mph)</span>`.s
      : html`${windArrow(wx.windDir)}<span>Wind ${compass(wx.windDir)} ${Math.round(wx.windMph)} mph</span>`.s;
    syncWindBadge();
  }
  windBtn.onclick = () => {
    state.showWindCone = !state.showWindCone;
    windBtn.setAttribute('aria-pressed', String(state.showWindCone));
    const cb = $('#ly-wind', main);
    if (cb) cb.checked = state.showWindCone;
    drawWindCone();
    if (!state.selected && state.showWindCone) toast('Select a stand to see its downwind scent cone.');
  };
  renderWindBadge();

  function drawWindCone() {
    windGroup.clearLayers();
    if (!state.showWindCone || !wx || wx.windDir == null || wx.windMph < 2) return;
    if (state.selected?.type !== 'waypoint') return;
    const w = state.selected.item;
    const downwind = (wx.windDir + 180) % 360;
    const halfSpread = 22.5;
    const lenM = 230; // ~250 yards
    const pts = [[w.lat, w.lon]];
    for (let a = -halfSpread; a <= halfSpread; a += 5) {
      pts.push(destPoint(w.lat, w.lon, (downwind + a + 360) % 360, lenM));
    }
    pts.push([w.lat, w.lon]);
    L.polygon(pts, {
      color: '#5AC8FA',
      weight: 1.5,
      dashArray: '4 4',
      opacity: 0.85,
      fillColor: '#5AC8FA',
      fillOpacity: 0.18,
      interactive: false,
    }).addTo(windGroup);
  }

  // --- live GPS & walk-to-stand guide line -----------------------------------
  let gpsDot = null, gpsRing = null;

  function syncLocateBtn() {
    const btn = $('#btn-locate', main);
    if (!btn) return;
    btn.setAttribute('aria-pressed', String(state.gpsMode !== 'off'));
    btn.classList.toggle('is-active', state.gpsMode === 'follow');
    btn.classList.toggle('is-passive', state.gpsMode === 'passive');
    btn.title = state.gpsMode === 'off' ? 'Show my location'
      : state.gpsMode === 'follow' ? 'Following your location (tap to turn off)'
        : 'Re-center on my location';
  }

  function drawGuideLine() {
    guideGroup.clearLayers();
    if (!state.gpsPos || state.selected?.type !== 'waypoint') return;
    const w = state.selected.item;
    const d = metres(state.gpsPos.lat, state.gpsPos.lon, w.lat, w.lon);
    const br = bearingDeg(state.gpsPos.lat, state.gpsPos.lon, w.lat, w.lon);
    const seg = [[state.gpsPos.lat, state.gpsPos.lon], [w.lat, w.lon]];
    L.polyline(seg, { color: '#101b14', weight: 5, opacity: 0.55, dashArray: '6 8', interactive: false }).addTo(guideGroup);
    const line = L.polyline(seg, { color: '#EFE7D4', weight: 2.5, opacity: 0.95, dashArray: '6 8', interactive: false }).addTo(guideGroup);
    const mid = [(state.gpsPos.lat + w.lat) / 2, (state.gpsPos.lon + w.lon) / 2];
    L.marker(mid, {
      interactive: false,
      icon: L.divIcon({
        className: 'guide-pill-wrap',
        html: `<span class="guide-pill">${fmtDistance(d)} · ${compass(br)}</span>`,
        iconSize: [0, 0],
      }),
    }).addTo(guideGroup);
    // Refresh live distance chip inside sheet if open
    const distEl = $('#sheet-gps-dist', main);
    if (distEl) {
      distEl.hidden = false;
      distEl.textContent = `${fmtDistance(d)} · ${compass(br)} from you`;
    }
    return line;
  }

  function updateGpsVisuals() {
    const offEl = $('#maps-offprop', main);
    if (!state.gpsPos) {
      gpsGroup.clearLayers();
      gpsDot = null; gpsRing = null;
      guideGroup.clearLayers();
      if (offEl) offEl.hidden = true;
      return;
    }
    const { lat, lon, acc } = state.gpsPos;
    if (!gpsRing) {
      gpsRing = L.circle([lat, lon], {
        radius: Math.min(acc || 15, 250),
        color: '#2B7DE9',
        weight: 1.5,
        fillColor: '#2B7DE9',
        fillOpacity: 0.16,
        interactive: false,
      }).addTo(gpsGroup);
      gpsDot = L.marker([lat, lon], {
        zIndexOffset: 600,
        interactive: false,
        icon: L.divIcon({
          className: 'gps-dot-wrap',
          html: '<span class="gps-pulse"></span><span class="gps-dot"></span>',
          iconSize: [22, 22],
          iconAnchor: [11, 11],
        }),
      }).addTo(gpsGroup);
    } else {
      gpsRing.setLatLng([lat, lon]).setRadius(Math.min(acc || 15, 250));
      gpsDot.setLatLng([lat, lon]);
    }
    if (state.gpsMode === 'follow') {
      const targetZoom = Math.max(map.getZoom(), 16);
      map.setView([lat, lon], targetZoom, { animate: true });
    }
    const distToProp = metres(lat, lon, propertyCenter.lat, propertyCenter.lng);
    if (offEl && hasAnyData && distToProp > 3200) {
      offEl.hidden = false;
      $('#maps-offprop-txt', main).textContent = `You are ${fmtDistance(distToProp)} from ${propName}`;
    } else if (offEl) {
      offEl.hidden = true;
    }
    drawGuideLine();
  }

  function stopGps({ clearPref = false } = {}) {
    if (state.watchId != null && navigator.geolocation) {
      navigator.geolocation.clearWatch(state.watchId);
    }
    state.watchId = null;
    state.gpsMode = 'off';
    state.gpsPos = null;
    if (clearPref) { try { localStorage.removeItem(GPS_PREF_KEY); } catch { /* ignore */ } }
    syncLocateBtn();
    updateGpsVisuals();
  }

  function startGps({ follow = true, persist = true } = {}) {
    if (!navigator.geolocation) {
      toast('Location isn’t available on this device.');
      return;
    }
    state.gpsMode = follow ? 'follow' : 'passive';
    if (follow) state.userInteracted = true;
    if (persist) { try { localStorage.setItem(GPS_PREF_KEY, '1'); } catch { /* ignore */ } }
    syncLocateBtn();
    if (state.watchId != null) {
      updateGpsVisuals();
      return;
    }
    state.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (!main.isConnected) return;
        state.gpsPos = {
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          acc: pos.coords.accuracy,
          heading: pos.coords.heading,
        };
        updateGpsVisuals();
      },
      (err) => {
        const msg = err.code === 1
          ? 'Location blocked. Allow Location for this site in your browser settings.'
          : 'Couldn’t get your GPS position right now.';
        toast(msg);
        stopGps({ clearPref: err.code === 1 });
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 },
    );
  }

  $('#btn-locate', main).onclick = () => {
    if (state.gpsMode === 'off') startGps({ follow: true, persist: true });
    else if (state.gpsMode === 'passive') { state.gpsMode = 'follow'; syncLocateBtn(); updateGpsVisuals(); }
    else stopGps({ clearPref: true });
  };

  // If the user previously turned on live location AND the browser already has
  // persistent geolocation permission ('granted'), silently show the blue dot
  // in passive mode (never triggers a prompt if 'prompt' or 'denied').
  try {
    if (localStorage.getItem(GPS_PREF_KEY) === '1' && navigator.permissions?.query) {
      navigator.permissions.query({ name: 'geolocation' }).then((status) => {
        if (main.isConnected && status.state === 'granted' && state.gpsMode === 'off') {
          startGps({ follow: false, persist: false });
        }
      }).catch(() => {});
    }
  } catch { /* ignore */ }

  $('#btn-fit', main).onclick = () => {
    if (state.gpsMode === 'follow') { state.gpsMode = 'passive'; syncLocateBtn(); }
    fitProperty(true);
  };
  $('#maps-offprop-fit', main).onclick = () => {
    if (state.gpsMode === 'follow') { state.gpsMode = 'passive'; syncLocateBtn(); }
    fitProperty(true);
  };

  // --- selection & detail sheet ----------------------------------------------
  const sheetEl = $('#maps-sheet', main);

  function closeSheet({ clearQuery = true } = {}) {
    state.selected = null;
    sheetEl.hidden = true;
    sheetEl.innerHTML = '';
    windGroup.clearLayers();
    guideGroup.clearLayers();
    if (clearQuery) app.setQuery('');
    syncWindBadge();
    if (state.showWaypoints) drawWaypoints();
  }

  function waypointStatsText(w) {
    const taken = entriesAt({ stand: w.name, lat: w.lat, lon: w.lon }, hunts);
    const harvests = taken.filter((h) => !h.noHarvest && !h.notRecovered).length;
    const last = taken[0]?.harvestedAt;
    return taken.length
      ? `${num(taken.length)} ${taken.length === 1 ? 'hunt' : 'hunts'} · ${num(harvests)} ${harvests === 1 ? 'harvest' : 'harvests'}${last ? ` · Last ${fmtDate(last)}` : ''}`
      : 'No hunts logged here yet';
  }

  function renderWaypointSheet(w) {
    const statsText = waypointStatsText(w);
    const driveUrl = isApple()
      ? `https://maps.apple.com/?daddr=${w.lat},${w.lon}&q=${encodeURIComponent(w.name)}`
      : `https://www.google.com/maps/dir/?api=1&destination=${w.lat},${w.lon}`;
    const logHref = `/new?stand=${encodeURIComponent(w.name)}&lat=${w.lat}&lon=${w.lon}`;
    const placeHref = `/place?name=${encodeURIComponent(w.name)}`;

    const gpsLine = state.gpsPos
      ? `${fmtDistance(metres(state.gpsPos.lat, state.gpsPos.lon, w.lat, w.lon))} · ${compass(bearingDeg(state.gpsPos.lat, state.gpsPos.lon, w.lat, w.lon))} from you`
      : '';

    sheetEl.hidden = false;
    sheetEl.innerHTML = html`
      <div class="ms-head">
        <div class="ms-title-wrap">
          <div class="ms-badges">
            ${w.icon ? html`<span class="pill">${w.icon}</span>` : ''}
            ${w.folder ? html`<span class="pill pill-muted">${w.folder}</span>` : ''}
            <span class="pill pill-gps" id="sheet-gps-dist" ${gpsLine ? '' : 'hidden'}>${gpsLine}</span>
          </div>
          <h2>${w.name}</h2>
        </div>
        <button type="button" class="iconbtn" id="sheet-close" aria-label="Close details">${icon('close')}</button>
      </div>
      <p class="ms-stats">${statsText}</p>
      ${w.notes ? html`<p class="ms-notes">${w.notes}</p>` : ''}
      <div class="ms-coords">
        <span>${w.lat.toFixed(5)}, ${w.lon.toFixed(5)}</span>
        <button type="button" class="btn small" id="sheet-copy">${mIcon('copy')}Copy</button>
      </div>
      <div class="ms-actions">
        <a class="btn primary" href="${placeHref}" data-link>Stand history &amp; logs</a>
        ${canWrite ? html`<a class="btn" href="${logHref}" data-link>Log a hunt here</a>` : ''}
        <button type="button" class="btn" id="sheet-share">${icon('share')}Share</button>
        <a class="btn" href="${driveUrl}" target="_blank" rel="noopener noreferrer">${mIcon('nav')}Drive</a>
      </div>`.s;

    $('#sheet-close', sheetEl).onclick = () => closeSheet();
    $('#sheet-copy', sheetEl).onclick = async () => {
      try {
        await navigator.clipboard.writeText(`${w.lat.toFixed(6)}, ${w.lon.toFixed(6)}`);
        toast('Coordinates copied.');
      } catch { toast(`${w.lat.toFixed(5)}, ${w.lon.toFixed(5)}`); }
    };
    $('#sheet-share', sheetEl).onclick = async () => {
      const shareUrl = `${location.origin}/map?w=${encodeURIComponent(w.name)}`;
      if (navigator.share) {
        try { await navigator.share({ title: `${w.name} · ${propName}`, url: shareUrl }); return; } catch { /* fall through */ }
      }
      try {
        await navigator.clipboard.writeText(shareUrl);
        toast('Map link copied.');
      } catch { toast(shareUrl); }
    };
  }

  function renderFeatureSheet(type, f) {
    const isBorder = type === 'border';
    const meta = isBorder
      ? [fmtAcres(f.areaSqM), f.lengthM ? `${fmtDistance(f.lengthM)} perimeter` : ''].filter(Boolean).join(' · ')
      : fmtDistance(f.lengthM);
    sheetEl.hidden = false;
    sheetEl.innerHTML = html`
      <div class="ms-head">
        <div class="ms-title-wrap">
          <div class="ms-badges">
            <span class="pill">${isBorder ? 'Property border' : 'Trail'}</span>
            ${f.folder ? html`<span class="pill pill-muted">${f.folder}</span>` : ''}
          </div>
          <h2>${f.name}</h2>
        </div>
        <button type="button" class="iconbtn" id="sheet-close" aria-label="Close details">${icon('close')}</button>
      </div>
      ${meta ? html`<p class="ms-stats">${meta}</p>` : ''}
      ${f.notes ? html`<p class="ms-notes">${f.notes}</p>` : ''}
      <div class="ms-actions">
        <button type="button" class="btn primary" id="sheet-zoom">Zoom to fit</button>
      </div>`.s;

    $('#sheet-close', sheetEl).onclick = () => closeSheet();
    $('#sheet-zoom', sheetEl).onclick = () => {
      const ly = featureLayers.get(`${type}:${f.id}`);
      if (ly) map.fitBounds(ly.getBounds(), { ...fitPadding(), maxZoom: 18, animate: true });
    };
  }

  function selectWaypoint(w, { pan = true, zoom = null } = {}) {
    state.selected = { type: 'waypoint', item: w };
    state.userInteracted = true;
    pushRecent(w.name);
    qAc?.refreshPills();
    app.setQuery('?w=' + encodeURIComponent(w.name));
    if (!state.showWaypoints) {
      state.showWaypoints = true;
      const cb = $('#ly-waypoints', main);
      if (cb) cb.checked = true;
      waypointGroup.addTo(map);
    }
    if (state.category && waypointCategory(w) !== state.category) {
      state.category = '';
      $$('.maps-cat', main).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.cat === '')));
    }
    renderWaypointSheet(w);
    syncWindBadge();
    drawWaypoints();
    drawWindCone();
    drawGuideLine();
    if (pan) {
      if (state.gpsMode === 'follow') { state.gpsMode = 'passive'; syncLocateBtn(); }
      const z = zoom ?? Math.max(map.getZoom(), 16.5);
      map.flyTo([w.lat, w.lon], z, { duration: 0.45 });
    }
  }

  function selectFeature(type, f, { pan = false } = {}) {
    state.selected = { type, item: f };
    state.userInteracted = true;
    windGroup.clearLayers();
    guideGroup.clearLayers();
    app.setQuery('');
    renderFeatureSheet(type, f);
    syncWindBadge();
    if (state.showWaypoints) drawWaypoints();
    if (pan) {
      const ly = featureLayers.get(`${type}:${f.id}`);
      if (ly) map.fitBounds(ly.getBounds(), { ...fitPadding(), maxZoom: 17.5, animate: true });
    }
  }

  map.on('click', (e) => {
    if (state.measuring) {
      addMeasurePoint(e.latlng);
      return;
    }
    if (state.selected) closeSheet();
  });

  // --- search autocomplete + recently used bubbles ---------------------------
  const searchInput = $('#map-q', main);
  const wpByLower = new Map(waypoints.map((w) => [w.name.toLowerCase(), w]));

  function getSearchItems() {
    const items = [];
    for (const w of waypoints) {
      items.push({
        value: w.name,
        label: w.name,
        meta: w.icon || w.folder || 'Waypoint',
        searchText: [w.name, w.folder, w.icon, w.notes].filter(Boolean).join(' '),
        kind: 'waypoint',
        ref: w,
      });
    }
    for (const f of trails) {
      items.push({
        value: f.name,
        label: f.name,
        meta: 'Trail',
        searchText: [f.name, f.folder, f.notes, 'trail'].filter(Boolean).join(' '),
        kind: 'trail',
        ref: f,
      });
    }
    for (const f of borders) {
      items.push({
        value: f.name,
        label: f.name,
        meta: 'Border',
        searchText: [f.name, f.folder, f.notes, 'border boundary'].filter(Boolean).join(' '),
        kind: 'border',
        ref: f,
      });
    }
    return items;
  }

  function getRecentBubbles() {
    const out = [];
    const seen = new Set();
    const push = (name) => {
      const w = wpByLower.get(String(name || '').trim().toLowerCase());
      if (!w || seen.has(w.id)) return;
      seen.add(w.id);
      out.push(w.name);
    };
    for (const r of readRecent()) push(r);
    for (const s of sugg?.recentByField?.stand || []) {
      if (out.length >= 6) break;
      push(s);
    }
    return out.slice(0, 6);
  }

  const qAc = attachAutocomplete(searchInput, {
    label: 'Map locations',
    getItems: getSearchItems,
    getRecent: getRecentBubbles,
    pillsContainer: $('#map-recent', main),
    browseButton: true,
    emptyText: 'No matching waypoint, trail, or border.',
    browseTitle: (shown, total, query) => (query ? `${shown} matches` : `${total} waypoints, trails & borders`),
    onSelect: (item) => {
      if (item.kind === 'waypoint' && item.ref) {
        selectWaypoint(item.ref, { pan: true, zoom: 17 });
      } else if ((item.kind === 'trail' || item.kind === 'border') && item.ref) {
        selectFeature(item.kind, item.ref, { pan: true });
      } else {
        const w = wpByLower.get(String(item.value || '').toLowerCase());
        if (w) selectWaypoint(w, { pan: true, zoom: 17 });
      }
      searchInput.blur();
    },
  });

  // Category filter chips
  $$('.maps-cat', main).forEach((btn) => {
    btn.onclick = () => {
      state.category = btn.dataset.cat || '';
      $$('.maps-cat', main).forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      drawWaypoints();
    };
  });

  // --- layers popover --------------------------------------------------------
  const layersBtn = $('#btn-layers', main);
  const layersPop = $('#maps-layers', main);
  const toggleLayersPop = (open) => {
    const next = open ?? layersPop.hidden;
    layersPop.hidden = !next;
    layersBtn.setAttribute('aria-expanded', String(next));
  };
  layersBtn.onclick = () => toggleLayersPop();
  $('#layers-close', main).onclick = () => toggleLayersPop(false);

  $$('[data-base]', layersPop).forEach((btn) => {
    btn.onclick = () => {
      const next = btn.dataset.base;
      if (next === state.basemap) return;
      state.basemap = next;
      if (next === 'satellite') {
        map.removeLayer(tileLayers.topo);
        tileLayers.satellite.addTo(map);
        if (state.roads) tileLayers.roads.addTo(map);
      } else {
        map.removeLayer(tileLayers.satellite);
        map.removeLayer(tileLayers.roads);
        tileLayers.topo.addTo(map);
      }
      $$('[data-base]', layersPop).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.base === next)));
    };
  });

  $('#ly-roads', layersPop).onchange = (e) => {
    state.roads = e.target.checked;
    if (state.basemap === 'satellite') {
      if (state.roads) tileLayers.roads.addTo(map);
      else map.removeLayer(tileLayers.roads);
    }
  };
  $('#ly-waypoints', layersPop).onchange = (e) => {
    state.showWaypoints = e.target.checked;
    if (state.showWaypoints) waypointGroup.addTo(map); else map.removeLayer(waypointGroup);
  };
  $('#ly-trails', layersPop).onchange = (e) => {
    state.showTrails = e.target.checked;
    if (state.showTrails) trailGroup.addTo(map); else map.removeLayer(trailGroup);
  };
  $('#ly-borders', layersPop).onchange = (e) => {
    state.showBorders = e.target.checked;
    if (state.showBorders) borderGroup.addTo(map); else map.removeLayer(borderGroup);
  };
  $('#ly-labels', layersPop).onchange = (e) => {
    state.showLabels = e.target.checked;
    if (state.showWaypoints) drawWaypoints();
  };
  $('#ly-wind', layersPop).onchange = (e) => {
    state.showWindCone = e.target.checked;
    if (windBtn) windBtn.setAttribute('aria-pressed', String(state.showWindCone));
    drawWindCone();
  };

  // --- tap-to-measure distance tool ------------------------------------------
  const measureBtn = $('#btn-measure', main);
  const measureBar = $('#maps-measure-bar', main);

  function renderMeasure() {
    measureGroup.clearLayers();
    const pts = state.measurePts;
    let totalM = 0;
    for (let i = 1; i < pts.length; i++) {
      totalM += metres(pts[i - 1].lat, pts[i - 1].lng, pts[i].lat, pts[i].lng);
    }
    if (pts.length >= 2) {
      L.polyline(pts, { color: '#101b14', weight: 5, opacity: 0.6, interactive: false }).addTo(measureGroup);
      L.polyline(pts, { color: '#F2B84B', weight: 3, dashArray: '6 6', opacity: 0.95, interactive: false }).addTo(measureGroup);
    }
    pts.forEach((p, idx) => {
      L.circleMarker(p, {
        radius: 6,
        color: '#101b14',
        weight: 2,
        fillColor: '#F2B84B',
        fillOpacity: 1,
        interactive: false,
      }).addTo(measureGroup);
      if (idx > 0) {
        const leg = metres(pts[idx - 1].lat, pts[idx - 1].lng, p.lat, p.lng);
        const mid = [(pts[idx - 1].lat + p.lat) / 2, (pts[idx - 1].lng + p.lng) / 2];
        L.marker(mid, {
          interactive: false,
          icon: L.divIcon({
            className: 'guide-pill-wrap',
            html: `<span class="guide-pill">${fmtDistance(leg)}</span>`,
            iconSize: [0, 0],
          }),
        }).addTo(measureGroup);
      }
    });
    const valEl = $('#mm-val', main);
    if (pts.length === 0) valEl.textContent = 'Tap the map to start measuring';
    else if (pts.length === 1) valEl.textContent = 'Tap a second point to measure';
    else valEl.textContent = `Total: ${fmtDistance(totalM)} (${Math.round(totalM * 1.0936133).toLocaleString()} yd)`;
    $('#mm-undo', main).disabled = pts.length === 0;
    $('#mm-clear', main).disabled = pts.length === 0;
  }

  function addMeasurePoint(latlng) {
    state.measurePts.push(latlng);
    renderMeasure();
  }

  function setMeasuring(active) {
    state.measuring = active;
    measureBtn.setAttribute('aria-pressed', String(active));
    measureBtn.classList.toggle('is-active', active);
    measureBar.hidden = !active;
    canvasEl.classList.toggle('is-measuring', active);
    syncWindBadge();
    if (active) {
      closeSheet({ clearQuery: false });
      renderMeasure();
    } else {
      state.measurePts = [];
      measureGroup.clearLayers();
    }
  }

  measureBtn.onclick = () => setMeasuring(!state.measuring);
  $('#mm-undo', main).onclick = () => { state.measurePts.pop(); renderMeasure(); };
  $('#mm-clear', main).onclick = () => { state.measurePts = []; renderMeasure(); };
  $('#mm-done', main).onclick = () => setMeasuring(false);

  // --- offline property map caching ------------------------------------------
  const offlineModal = $('#offline-modal', main);
  const offlineDot = $('#offline-dot', main);
  const omTopo = $('#om-topo', main);
  const omEst = $('#om-est', main);
  const omProg = $('#om-prog', main);
  const omBar = $('#om-bar', main);
  const omStat = $('#om-stat', main);
  const omCached = $('#om-cached', main);
  const omSave = $('#om-save', main);
  const omClear = $('#om-clear', main);

  function syncOfflineUI() {
    const meta = readOfflineMeta();
    offlineDot.hidden = !meta;
    const b = propertyBounds || map.getBounds();
    const plan = buildOfflineTileUrls(b, omTopo.checked);
    omEst.textContent = `~${num(plan.urls.length)} tiles (zoom 13–${plan.maxZ}, approx. ${plan.estMB.toFixed(1)} MB)`;
    if (meta) {
      omCached.hidden = false;
      const d = new Date(meta.savedAt);
      omCached.textContent = `Saved ${num(meta.count)} tiles on ${Number.isNaN(d.getTime()) ? meta.savedAt : d.toLocaleDateString()}.`;
      omSave.textContent = 'Refresh offline map';
      omClear.hidden = false;
    } else {
      omCached.hidden = true;
      omSave.textContent = 'Save map for offline';
      omClear.hidden = true;
    }
  }

  const onSwMessage = (e) => {
    if (!e.data || !main.isConnected) return;
    if (e.data.type === 'cache-tiles-progress') {
      omProg.hidden = false;
      omBar.max = e.data.total || 1;
      omBar.value = e.data.done || 0;
      omStat.textContent = `Saving ${num(e.data.done)} of ${num(e.data.total)} tiles…`;
    } else if (e.data.type === 'cache-tiles-done') {
      omSave.disabled = false;
      omClear.disabled = false;
      omProg.hidden = true;
      if (e.data.ok > 0) {
        saveOfflineMeta({ savedAt: new Date().toISOString(), count: e.data.ok, topo: omTopo.checked });
        toast(`Saved ${num(e.data.ok)} map tiles for offline use.`);
      } else {
        toast('Could not download tiles right now. Check your connection.');
      }
      syncOfflineUI();
    } else if (e.data.type === 'clear-tiles-done') {
      omSave.disabled = false;
      omClear.disabled = false;
      saveOfflineMeta(null);
      syncOfflineUI();
      toast('Cleared offline map tiles.');
    }
  };
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', onSwMessage);
  }

  $('#btn-offline', main).onclick = () => {
    syncOfflineUI();
    offlineModal.hidden = false;
  };
  $('#om-close', main).onclick = () => { offlineModal.hidden = true; };
  offlineModal.onclick = (e) => { if (e.target === offlineModal) offlineModal.hidden = true; };
  omTopo.onchange = () => syncOfflineUI();

  omSave.onclick = async () => {
    if (!('serviceWorker' in navigator)) {
      toast('Offline caching is not supported in this browser.');
      return;
    }
    const reg = await navigator.serviceWorker.ready.catch(() => null);
    const sw = navigator.serviceWorker.controller || reg?.active;
    if (!sw) {
      toast('Service worker is still starting — try again in a second.');
      return;
    }
    const b = propertyBounds || map.getBounds();
    const plan = buildOfflineTileUrls(b, omTopo.checked);
    omSave.disabled = true;
    omClear.disabled = true;
    omProg.hidden = false;
    omBar.max = plan.urls.length;
    omBar.value = 0;
    omStat.textContent = `Starting download (${num(plan.urls.length)} tiles)…`;
    // Also refresh API data into Cache Storage alongside tiles
    ['/api/waypoints', '/api/map-features', '/api/hunts', '/api/suggest', '/api/today']
      .forEach((p) => fetch(p, { credentials: 'same-origin' }).catch(() => {}));
    sw.postMessage({ type: 'cache-tiles', urls: plan.urls });
  };

  omClear.onclick = async () => {
    const reg = await navigator.serviceWorker.ready.catch(() => null);
    const sw = navigator.serviceWorker.controller || reg?.active;
    omClear.disabled = true;
    if (sw) sw.postMessage({ type: 'clear-tiles' });
    else {
      if ('caches' in window) await caches.delete('hl-tiles').catch(() => {});
      saveOfflineMeta(null);
      syncOfflineUI();
    }
  };

  syncOfflineUI();

  // --- initial framing or deep-link ?w=<Name> --------------------------------
  const deepW = new URLSearchParams(location.search).get('w');
  const targetWp = deepW && wpByLower.get(deepW.trim().toLowerCase());
  if (targetWp) {
    fitProperty(false);
    selectWaypoint(targetWp, { pan: true, zoom: 17 });
  } else {
    fitProperty(false);
  }

  // Hydrate secondary data asynchronously once it arrives (never blocks map render).
  huntsP.then((h) => {
    if (!main.isConnected || !h) return;
    hunts = h;
    if (state.selected?.type === 'waypoint') {
      const el = $('.ms-stats', sheetEl);
      if (el) el.textContent = waypointStatsText(state.selected.item);
    }
  });
  suggP.then((s) => {
    if (!main.isConnected || !s) return;
    sugg = s;
    qAc?.refreshPills();
  });
  todayP.then((t) => {
    if (!main.isConnected || !t?.weather) return;
    wx = t.weather;
    renderWindBadge();
    drawWindCone();
  });

  // In-place refresh when Service Worker updates cached data in the background
  // (avoids tearing down Leaflet or interrupting live GPS tracking).
  const onDataUpdated = (e) => {
    if (!main.isConnected) return;
    const p = e.detail?.path;
    if (p === '/api/today') {
      store.today = null;
      store.loadToday().then((t) => {
        if (!main.isConnected || !t?.weather) return;
        wx = t.weather;
        renderWindBadge();
        drawWindCone();
      }).catch(() => {});
    } else if (p === '/api/hunts') {
      store.loadHunts(true).then((h) => {
        if (!main.isConnected || !h) return;
        hunts = h;
        if (state.selected?.type === 'waypoint') {
          const el = $('.ms-stats', sheetEl);
          if (el) el.textContent = waypointStatsText(state.selected.item);
        }
      }).catch(() => {});
    }
  };
  window.addEventListener('hl-data-updated', onDataUpdated);

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      if (!offlineModal.hidden) offlineModal.hidden = true;
      else if (!layersPop.hidden) toggleLayersPop(false);
      else if (state.measuring) setMeasuring(false);
      else if (state.selected) closeSheet();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  return () => {
    stopGps({ clearPref: false });
    ro.disconnect();
    window.removeEventListener('orientationchange', onResize);
    window.removeEventListener('hl-data-updated', onDataUpdated);
    document.removeEventListener('keydown', onKeyDown);
    if ('serviceWorker' in navigator) navigator.serviceWorker.removeEventListener('message', onSwMessage);
    qAc?.destroy();
    map.remove();
  };
}
