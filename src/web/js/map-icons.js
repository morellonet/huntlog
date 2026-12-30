// Cohesive Range and Roost SVG map markers for shot, hit, last blood and recovery.
import { html, raw } from './util.js';

const WEAPON_SVGS = {
  rifle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 18.5 5.5 16l2 1.2 1.2-2.2 4.5-3L22 5.5"/><path d="M2 18.5l1.5 2 3-2.5"/><path d="M9.5 11.2 15.5 7"/><path d="M10.8 10.4l.8 1.3M14.2 8l.8 1.3"/></svg>',
  shotgun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 18.5 6 16l1.5 1.1 1.5-2.1 5-3.3L22 6"/><path d="M2 18.5l1.4 1.9L6.5 18"/><path d="M10.8 13.8l4-2.6" stroke-width="2.8"/><path d="M21.2 5.4v.9"/></svg>',
  bow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3c4 2.5 5 5.5 5 9s-1 6.5-5 9"/><path d="M9 3 6.5 12 9 21"/><path d="M4.5 12h16.5"/><path d="m18 9.5 3 2.5-3 2.5"/></svg>',
  crossbow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 3.5c3 2.5 4 5.5 4 8.5s-1 6-4 8.5"/><path d="M14.5 3.5 9.5 12l5 8.5"/><path d="M3 12h18"/><path d="m18.5 9.8 2.5 2.2-2.5 2.2"/><path d="M3 12v2.5h3"/></svg>',
  muzzleloader: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 18.5 5.5 16l2 1 1.2-2 13.3-9.5"/><path d="M2 18.5l1.4 2 3.1-2.5"/><path d="M11 14.3 20.5 7.5" stroke-width="1.3"/><path d="M9 12.6c-.2-1.2.4-2 1.3-2.2"/></svg>',
  handgun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h16v3.5H12l-1.5 2.5H8l-2 5H3.5l2-7.5H4z"/><path d="M10 12.5v2a1.5 1.5 0 0 0 1.5 1.5h1"/></svg>',
  default: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="6"/><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/></svg>',
};

const HIT_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="6.5"/><path d="M12 2.5v3.5M12 18v3.5M2.5 12H6M18 12h3.5"/><path d="m9.5 9.5 5 5M14.5 9.5l-5 5"/></svg>';

const BLOOD_SVG = '<svg viewBox="0 0 24 24"><path d="M12 3.2S6 10.2 6 14.5a6 6 0 0 0 12 0C18 10.2 12 3.2 12 3.2z" fill="currentColor"/><path d="M9.5 14.8a2.5 2.5 0 0 0 2 2.4" fill="none" stroke="#EFE7D4" stroke-width="1.6" stroke-linecap="round"/></svg>';

// Dead animal on its back outlines (legs up, back along the bottom).
const RECOVERY_SVGS = {
  deer: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 13c0 2.5 2.5 3.5 6 3.5s5-1 5-3-2-2-5-2-6 .3-6 1.5z"/><path d="M5.5 13.5 3 12M7.5 12 6 5.5M9.8 11.6 9 5M13.2 11.6 14 5M15.2 12 17 5.5"/><path d="m16.2 14.5 3.3 1.7 2.3-1M18.8 16l-.8 2M18.5 16.5c1 2 2.3 3 3.5 2.5M20 18.2l.5 2"/></svg>',
  turkey: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 13.5c0 2.5 2.5 3.8 5.5 3.8s5-1.3 5-3.5-2-3.3-5-3.3-5.5 1-5.5 3z"/><path d="M10.5 10.6 9.5 5M8.2 5h1.3l1-1.3M13.5 10.6 14.5 5M13.5 3.7l1 1.3h1.3"/><path d="M6.5 13.5 2.8 11.5M6.5 14.2H2.5M6.8 15 3.5 17"/><path d="M17 14.5c1.5.8 2.5 2 3.8 1.8.7-.1 1-.8.6-1.4"/></svg>',
  hog: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13.5c0 2.6 2.5 3.8 6.5 3.8 3.5 0 5.5-1 6-2.8l3 .8.8-1.8-2.8-1.2c-.8-1-2.5-1.5-6-1.5-5 0-7.5.7-7.5 2.7z"/><path d="M7.5 11.4 6.5 6.8M10 11 9.5 6.5M13.5 11 14 6.5M15.8 11.4 17 6.8"/><path d="M5 13.5c-1.2 0-1.8-1-1.2-1.8"/><path d="M18.8 12.3c.6-.8.6-1.6.1-2.1"/></svg>',
  coyote: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M6 13.5c0 2.2 2.5 3.2 5.5 3.2s5-1 5.5-2.6c0-1.5-2-2.4-5.5-2.4S6 12 6 13.5z"/><path d="M7.8 12 6.5 6M10 11.8 9.2 5.5M13.5 11.8 14.3 5.5M15.6 12 17 6"/><path d="M6 13.8c-1.5.5-2.8 1.5-3.5 2.8"/><path d="m17 14.2 4.2 1.3M18.5 15l-.6 2.2"/></svg>',
  squirrel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M8 14c0 2 2 3 4.5 3s4-1 4-2.5-1.8-2.3-4-2.3-4.5.4-4.5 1.8z"/><path d="M9.5 12.4 8.5 8M11.5 12.2 11 7.8M13.8 12.2 14.3 7.8M15.5 12.5 16.5 8.2"/><path d="M8 14.5C5.5 15.5 3 13 3.8 10c.5-1.8 2.3-2 3-.8"/><path d="M16.5 14.5c1.3.5 2.5.3 3-.5"/></svg>',
  raccoon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M7 13.8c0 2.3 2.2 3.4 5 3.4s4.8-1 4.8-2.8-2-2.6-4.8-2.6-5 .4-5 2z"/><path d="M8.8 12 7.8 7M11 11.8 10.4 6.5M13.6 11.8 14.2 6.5M15.5 12.2 16.6 7.2"/><path d="M7 14.2 2.5 15.8"/><path d="m16.8 14.4 3.7.8M18.3 14.8l.4 2"/></svg>',
  varmint: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 13.8c0 2.2 2.4 3.2 5.5 3.2s5-1 5-2.8-2-2.4-5-2.4-5.5.5-5.5 2z"/><path d="M8.5 12 7.5 6.8M10.8 11.8 10.2 6.5M13.5 11.8 14.1 6.5M15.5 12.2 16.5 7"/><path d="M6.5 14 3.2 15.2M17 14.4l2.8.8"/></svg>',
};

function weaponKey(weaponType) {
  const w = (weaponType || '').trim().toLowerCase();
  if (w in WEAPON_SVGS) return w;
  if (w.includes('crossbow')) return 'crossbow';
  if (w.includes('bow')) return 'bow';
  if (w.includes('muzzle')) return 'muzzleloader';
  if (w.includes('shotgun')) return 'shotgun';
  if (w.includes('rifle')) return 'rifle';
  if (w.includes('handgun') || w.includes('pistol') || w.includes('revolver')) return 'handgun';
  return 'default';
}

function recoveryKey(kind, bag) {
  if (kind === 'turkey' || kind === 'hog' || kind === 'deer') return kind;
  if (kind === 'varmint') {
    const sp = ((bag || []).slice().sort((a, b) => (b.count || 0) - (a.count || 0))[0] || {}).species || '';
    if (/coyote|fox|bobcat/i.test(sp)) return 'coyote';
    if (/squirrel/i.test(sp)) return 'squirrel';
    if (/raccoon/i.test(sp)) return 'raccoon';
    return 'varmint';
  }
  return 'deer';
}

export function markerMeta(role, { weaponType = '', kind = 'deer', bag = [] } = {}) {
  switch (role) {
    case 'shot':
      return { role, cls: 'shot', label: weaponType ? `Shot from (${weaponType})` : 'Shot from', svg: WEAPON_SVGS[weaponKey(weaponType)] };
    case 'hit':
      return { role, cls: 'hit', label: 'Animal when hit', svg: HIT_SVG };
    case 'lastBlood':
      return { role, cls: 'lastBlood', label: 'Last blood', svg: BLOOD_SVG };
    case 'recovered':
      return { role, cls: 'recovered', label: 'Recovered', svg: RECOVERY_SVGS[recoveryKey(kind, bag)] };
    default:
      return { role, cls: 'shot', label: role, svg: WEAPON_SVGS.default };
  }
}

export function markerHtml(role, opts) {
  const m = markerMeta(role, opts);
  return html`<span class="mk mk-svg ${m.cls}" data-mk="${role}" aria-hidden="true">${raw(m.svg)}</span>`.s;
}

export function leafletMarkerIcon(L, role, opts) {
  return L.divIcon({ className: 'mkwrap', html: markerHtml(role, opts), iconSize: [32, 32], iconAnchor: [16, 16] });
}

// Default onX-style teardrop map pin SVG for waypoints, historical stands, landmarks, and hunt pins.
const PIN_SVG = '<svg viewBox="0 0 28 36" aria-hidden="true"><path class="wpt-body" d="M14 34.5C14 34.5 25 22.4 25 13.5C25 7.425 20.075 2.5 14 2.5C7.925 2.5 3 7.425 3 13.5C3 22.4 14 34.5 14 34.5Z"/><circle class="wpt-dot" cx="14" cy="13.5" r="4.2"/></svg>';

export function waypointIcon(L, { waypoint = false, landmark = false, hunt = false } = {}) {
  const kind = hunt ? 'hunt' : landmark ? 'lm' : waypoint ? 'wpt' : 'stand';
  const size = landmark ? [24, 30] : [28, 36];
  const anchor = landmark ? [12, 29] : [14, 35];
  const tip = landmark ? [10, -18] : [12, -22];
  return L.divIcon({
    className: `wptwrap wpt-${kind}`,
    html: `<span class="wpt-pin wpt-${kind}" aria-hidden="true">${PIN_SVG}</span>`,
    iconSize: size,
    iconAnchor: anchor,
    tooltipAnchor: tip,
  });
}
