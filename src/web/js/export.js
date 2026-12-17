// Export what the log shows: a spreadsheet (CSV) or waypoints for onX (GPX).
// Made in the browser from the entries already loaded, so it works offline.
import { titleOf, shooterOf, catchSummary, parseLocal, KIND, isCatch, hasShooter, turkeyScore, durationMin } from './util.js';

function save(name, type, text) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const stamp = () => new Date().toISOString().slice(0, 10);

// RFC 4180: quote every field, double any quotes. CRLF line ends and a BOM so
// Excel opens it as UTF-8.
function csvRow(cells) {
  return cells.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',');
}

function formatSightings(h) {
  return (h.sightings || []).map((s) => {
    const extra = [s.seenAt, s.reason, s.notes].filter(Boolean).join(', ');
    return `${s.count} ${s.species}${extra ? ` (${extra})` : ''}`;
  }).join('; ');
}

export function exportCSV(hunts, validationLabel = 'Harvest validation') {
  const head = ['Date', 'Time', 'End time', 'Duration (min)', 'Kind', 'Outcome', 'Title', 'Species', 'Sex', 'Shooter', 'Hunters', 'Property', 'Area', 'Stand',
    'Latitude', 'Longitude', 'Place', 'Weapon type', 'Weapon', 'Weight (lb)', 'Weight kind', 'Points', 'Rack (in)', 'Spread (in)',
    'Main beam (in)', 'Beam circumference (in)', 'Age (years)', 'Lactating', 'Beard (in)', 'Beards', 'Left spur (in)', 'Right spur (in)',
    'NWTF score', 'Longest tusk (in)', 'Recovered', 'Last blood lat', 'Last blood lon', 'Shot distance (yd)', 'Shot placement', 'Setup, habitat, field, method or trigger',
    'Gobbling or flight', 'Decoys', 'Calls', 'Shells fired', 'Bands', 'Bait', 'Got away',
    'Bird bag', 'Hogs', 'Animals seen', validationLabel, 'Temp (°F)', 'Wind (mph)', 'Wind from (°)', 'Pressure (inHg)', 'Pressure trend',
    'Conditions', 'Moon', 'Moon illumination (%)', 'Sunrise', 'Sunset', 'Notes', 'Entry'];
  const rows = hunts.map((h) => {
    const w = h.weather || {};
    const outcome = h.noHarvest ? 'No harvest' : h.notRecovered ? 'Not recovered' : 'Harvested';
    return csvRow([h.harvestedAt.slice(0, 10), h.harvestedAt.slice(11, 16), h.endedAt ? h.endedAt.slice(11, 16) : '', durationMin(h) ?? '',
      (KIND[h.kind] || {}).label || h.kind, outcome, titleOf(h), h.species, h.sex,
      !h.noHarvest && hasShooter(h.kind) ? shooterOf(h) : '', (h.hunters || []).map((x) => x.name).join('; '), h.property, h.area, h.stand,
      h.lat != null ? h.lat.toFixed(6) : '', h.lon != null ? h.lon.toFixed(6) : '', h.placeLabel, h.weaponType, h.weapon,
      h.weightLb, h.weightKind, h.points, h.rackIn, h.spreadIn,
      h.beamIn, h.baseIn, h.ageClass, h.lactating == null ? '' : h.lactating ? 'Yes' : 'No', h.beardIn, h.beards, h.spurLIn, h.spurRIn,
      h.kind === 'turkey' ? turkeyScore(h) : '', h.tuskIn, h.noHarvest ? '' : (h.notRecovered ? 'No' : 'Yes'),
      h.lastBlood ? h.lastBlood.lat.toFixed(6) : '', h.lastBlood ? h.lastBlood.lon.toFixed(6) : '', h.shotYd, h.shotPlacement, h.setup,
      h.activity, h.decoys, h.calls, h.shells, h.bands, h.bait, h.escaped,
      (h.bag || []).map((b) => `${b.count} ${b.species}`).join('; '), isCatch(h.kind) ? catchSummary(h) : '', formatSightings(h), h.validation,
      w.tempF, w.windMph, w.windDir, w.pressureInHg, w.pressureTrend, w.conditions, w.moonName,
      w.moonIllum != null ? Math.round(w.moonIllum) : '', w.sunrise, w.sunset, h.notes, `${location.origin}/h/${h.id}`]);
  });
  save(`hunt-log-${stamp()}.csv`, 'text/csv;charset=utf-8', '﻿' + [csvRow(head), ...rows].join('\r\n') + '\r\n');
  return rows.length;
}

const xml = (s) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

// One waypoint per entry with a location, named so it reads well in onX's
// list: "2026-10-18 8 pt buck · North Ridge Blind".
export function exportGPX(hunts) {
  const located = hunts.filter((h) => h.lat != null && h.lon != null);
  const pts = located.map((h) => {
    const name = `${h.harvestedAt.slice(0, 10)} ${titleOf(h)}${h.stand ? ' · ' + h.stand : ''}`;
    const desc = [h.noHarvest ? 'No harvest' : '', h.notRecovered ? 'Not recovered' : '', !h.noHarvest && hasShooter(h.kind) && shooterOf(h) ? `${h.notRecovered ? 'Shot' : 'Taken'} by ${shooterOf(h)}` : '',
      h.weapon && `${h.weaponType} ${h.weapon}`.trim(), h.weightLb && `${h.weightLb} lb ${h.weightKind || ''}`.trim(),
      formatSightings(h) ? `Saw ${formatSightings(h)}` : '', h.notes, `${location.origin}/h/${h.id}`].filter(Boolean).join('. ');
    return `  <wpt lat="${h.lat.toFixed(6)}" lon="${h.lon.toFixed(6)}">
    <time>${parseLocal(h.harvestedAt).toISOString()}</time>
    <name>${xml(name)}</name>
    <desc>${xml(desc)}</desc>
    <sym>${{ waterfowl: 'Ducks', dove: 'Ducks', turkey: 'Turkey', trap: 'Trap', varmint: 'Coyote' }[h.kind] || 'Deer'}</sym>
  </wpt>`;
  });
  save(`hunt-log-${stamp()}.gpx`, 'application/gpx+xml', `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Hunt Log (${location.host})" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>Hunt Log harvests</name><time>${new Date().toISOString()}</time></metadata>
${pts.join('\n')}
</gpx>
`);
  return { written: located.length, skipped: hunts.length - located.length };
}
