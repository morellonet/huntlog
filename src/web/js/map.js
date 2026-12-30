// Leaflet maps, loaded only when a map is shown (saves ~45 KB elsewhere).
import { html, $, icon, toast } from './util.js';
import { leafletMarkerIcon, markerMeta, waypointIcon } from './map-icons.js';

export { waypointIcon };

let loading;
export function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  loading ||= new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = new URL('../vendor/leaflet/leaflet.css', import.meta.url).href;
    document.head.append(css);
    const s = document.createElement('script');
    s.src = new URL('../vendor/leaflet/leaflet.js', import.meta.url).href;
    s.onload = () => resolve(window.L);
    s.onerror = () => { loading = null; reject(new Error('The map could not load (no connection?).')); };
    document.head.append(s);
  });
  return loading;
}

export const TILE_URLS = {
  satellite: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  roads: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
  topo: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
};

export function isSlowConnection() {
  const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (!c) return false;
  return !!c.saveData || c.effectiveType === 'slow-2g' || c.effectiveType === '2g';
}

export function createTileLayers(L) {
  const shared = { keepBuffer: 1, updateWhenIdle: true };
  const satellite = L.tileLayer(TILE_URLS.satellite, {
    ...shared, maxZoom: 19, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
  });
  const roads = L.tileLayer(TILE_URLS.roads, {
    ...shared, maxZoom: 19, attribution: 'Roads © Esri',
  });
  const topo = L.tileLayer(TILE_URLS.topo, {
    ...shared, maxZoom: 17, subdomains: 'abc', attribution: '© OpenStreetMap contributors, SRTM | © OpenTopoMap (CC-BY-SA)',
  });
  return { satellite, roads, topo };
}

export function huntIcon(L) {
  return waypointIcon(L, { hunt: true });
}

export async function makeMap(el, lat, lon, zoom = 16, { interactive = true, scrollWheelZoom = false, layersControl = interactive, zoomControl = interactive } = {}) {
  const L = await loadLeaflet();
  const map = L.map(el, {
    zoomControl,
    attributionControl: true,
    dragging: interactive,
    scrollWheelZoom,
    tap: interactive,
  }).setView([lat, lon], zoom);
  const ly = createTileLayers(L);
  ly.satellite.addTo(map);
  ly.roads.addTo(map);
  if (layersControl) L.control.layers({ Satellite: ly.satellite, Topo: ly.topo }, { Roads: ly.roads }, { collapsed: true }).addTo(map);
  return { L, map, layers: ly };
}

function addStands(L, map, stands, onPick) {
  for (const s of stands || []) {
    const m = L.marker([s.lat, s.lon], { icon: waypointIcon(L, { waypoint: !!s.waypoint, landmark: !!s.landmark }), keyboard: true, title: s.stand })
      .addTo(map);
    if (stands.length <= 40) m.bindTooltip(s.stand, { permanent: true, direction: 'right', className: 'standlabel', offset: [4, 0] });
    if (onPick) m.on('click', () => onPick(s));
  }
}

function metresBetween(aLat, aLon, bLat, bLon) {
  const R = 6371e3, r = Math.PI / 180;
  const dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// Full-screen pin picker. Resolves to {lat, lon, stand?} or null.
export function pickLocation({ lat, lon, center, stands, title, hint, markerRole, markerOpts, refPoints } = {}) {
  return new Promise(async (resolve) => {
    const modal = document.createElement('div');
    modal.className = 'mapmodal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', title || 'Choose the location');
    modal.innerHTML = html`
      <header><h2>${title || 'Drop a pin'}</h2><button type="button" class="iconbtn" id="mclose" aria-label="Cancel">${icon('close')}</button></header>
      <div class="map" id="mpick"></div>
      <footer>
        <span class="hint" id="mcoords">${hint || 'Tap the map where the animal was taken, or tap a stand.'}</span>
        <button type="button" class="btn small" id="mlocate">${icon('locate')}Here</button>
        <button type="button" class="btn primary" id="mok" disabled>Use this spot</button>
      </footer>`.s;
    document.body.append(modal);
    const done = (v) => { modal.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => e.key === 'Escape' && done(null);
    document.addEventListener('keydown', onKey);
    $('#mclose', modal).onclick = () => done(null);

    let L, map;
    try {
      const refs = (refPoints || []).filter((rp) => rp && rp.pt);
      const start = lat != null ? [lat, lon] : refs.length ? [refs[0].pt.lat, refs[0].pt.lon] : center;
      ({ L, map } = await makeMap($('#mpick', modal), start[0], start[1], lat != null || refs.length ? 17 : 15));
      if (refs.length) {
        for (const rp of refs) {
          L.marker([rp.pt.lat, rp.pt.lon], {
            icon: leafletMarkerIcon(L, rp.role, markerOpts),
            opacity: 0.85,
            interactive: false,
            keyboard: false,
            title: markerMeta(rp.role, markerOpts).label,
          }).addTo(map);
        }
        if (refs.length > 1) {
          L.polyline(refs.map((rp) => [rp.pt.lat, rp.pt.lon]), { color: '#EFE7D4', weight: 2, dashArray: '6 6', opacity: 0.75 }).addTo(map);
        }
        if (lat == null && refs.length > 1) {
          map.fitBounds(refs.map((rp) => [rp.pt.lat, rp.pt.lon]), { padding: [40, 40], maxZoom: 18 });
        }
      }
    } catch (err) {
      $('#mcoords', modal).textContent = err.message;
      return;
    }
    let pin = null, chosenStand = null;
    const pinIcon = () => (markerRole ? leafletMarkerIcon(L, markerRole, markerOpts) : huntIcon(L));
    const set = (la, lo, stand = null) => {
      chosenStand = stand;
      if (!pin) {
        pin = L.marker([la, lo], { icon: pinIcon(), draggable: true, zIndexOffset: 300, title: 'Pin: drag to move it' }).addTo(map);
        pin.on('dragend', () => { const p = pin.getLatLng(); set(p.lat, p.lng); });
      } else pin.setLatLng([la, lo]);
      $('#mcoords', modal).textContent = (stand ? stand.stand + ' · ' : '') + `${la.toFixed(5)}, ${lo.toFixed(5)}`;
      $('#mok', modal).disabled = false;
    };
    if (lat != null) set(lat, lon);
    addStands(L, map, stands, (s) => set(s.lat, s.lon, s));
    map.on('click', (e) => set(e.latlng.lat, e.latlng.lng));
    $('#mlocate', modal).onclick = () => {
      if (!navigator.geolocation) return toast('Location isn’t available on this device.');
      navigator.geolocation.getCurrentPosition(
        (p) => { set(p.coords.latitude, p.coords.longitude); map.setView([p.coords.latitude, p.coords.longitude], 17); },
        () => toast('Couldn’t get your location.'), { enableHighAccuracy: true, timeout: 15000 });
    };
    $('#mok', modal).onclick = () => {
      const p = pin.getLatLng();
      done({ lat: +p.lat.toFixed(6), lon: +p.lng.toFixed(6), stand: chosenStand });
    };
  });
}

// The entry's map. shot/hit/lastBlood/recovered (optional) are drawn with
// cohesive Range & Roost SVG medallions joined by dashed track lines.
export async function staticMap(el, lat, lon, stands, { shot, hit, lastBlood, recovered, weaponType, kind, bag } = {}) {
  const opts = { weaponType, kind, bag };
  const pts = [['shot', shot], ['hit', hit], ['lastBlood', lastBlood], ['recovered', recovered]].filter(([, p]) => p);
  const cLat = lat != null ? lat : pts[0]?.[1].lat;
  const cLon = lon != null ? lon : pts[0]?.[1].lon;
  if (cLat == null || cLon == null) return null;
  const { L, map } = await makeMap(el, cLat, cLon, 16);
  addStands(L, map, stands);
  const overlapsSpecial = lat != null && pts.some(([, p]) => metresBetween(lat, lon, p.lat, p.lon) < 5);
  if (lat != null && !overlapsSpecial) {
    L.marker([lat, lon], { icon: huntIcon(L), interactive: false, keyboard: false }).addTo(map);
  }
  for (let i = 0; i < pts.length - 1; i++) {
    const [rA, pA] = pts[i], [rB, pB] = pts[i + 1];
    const seg = [[pA.lat, pA.lon], [pB.lat, pB.lon]];
    if (rA === 'hit' && rB === 'lastBlood') {
      L.polyline(seg, { color: '#EFE7D4', weight: 5, dashArray: '5 6', opacity: 0.45 }).addTo(map);
      L.polyline(seg, { color: '#C94A4A', weight: 3, dashArray: '5 6', opacity: 0.95 }).addTo(map);
    } else {
      L.polyline(seg, { color: '#EFE7D4', weight: 2.5, dashArray: '6 6', opacity: 0.9 }).addTo(map);
    }
  }
  for (const [role, p] of pts) {
    L.marker([p.lat, p.lon], {
      icon: leafletMarkerIcon(L, role, opts),
      title: markerMeta(role, opts).label,
      zIndexOffset: 200,
      interactive: false,
      keyboard: false,
    }).addTo(map);
  }
  const boundsPts = [...(lat != null ? [[lat, lon]] : []), ...pts.map(([, p]) => [p.lat, p.lon])];
  if (boundsPts.length > 1) map.fitBounds(boundsPts, { padding: [34, 34], maxZoom: 18 });
  return map;
}
