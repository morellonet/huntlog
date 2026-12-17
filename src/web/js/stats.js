// Stats: what was taken, where, by whom, and in what conditions. Respects the
// same URL filters as the log; every bar links to its entries.
import { store } from './api.js';
import { html, $, $$, num, seasonOf, seasonLabel, shooterOf, compass8, parseLocal, SIZES, SEXES, catchTotal, KINDS, isCatch,
  hasShooter, bagTotal, turkeyScore, sightingTotal, durationMin, fmtDuration } from './util.js';
import { readFilters, writeFilters, matches, MOONS, COMPASS, describe, removeFilter } from './filters.js';

const TEMP_BUCKETS = [[-99, 30, 'Below 30°F'], [30, 40, '30–39°F'], [40, 50, '40–49°F'], [50, 60, '50–59°F'],
  [60, 70, '60–69°F'], [70, 80, '70–79°F'], [80, 199, '80°F and up']];

function sunBucket(h) {
  const w = h.weather;
  if (!w.sunrise || !w.sunset) return null;
  const t = parseLocal(h.harvestedAt);
  const m = t.getHours() * 60 + t.getMinutes();
  const [rh, rm] = w.sunrise.split(':').map(Number), [sh, sm] = w.sunset.split(':').map(Number);
  const rise = rh * 60 + rm, set = sh * 60 + sm;
  if (m < rise) return 'Before sunrise';
  if (m < rise + 120) return 'First 2 hours of light';
  if (m < set - 120) return 'Midday';
  if (m <= set) return 'Last 2 hours of light';
  return 'After sunset';
}
const SUN_ORDER = ['Before sunrise', 'First 2 hours of light', 'Midday', 'Last 2 hours of light', 'After sunset'];
const DEER_AGES = ['½', '1½', '2½', '3½', '4½', '5½+'];

// rows: [{label, n, filter}] → bar list. `order` keeps a fixed category order
// (phases, compass) instead of ranking by count.
function bars(title, rows, base, { unit = 'entries', ordered = false, limit = 12, note = '' } = {}) {
  rows = rows.filter((r) => r.n > 0);
  if (!ordered) rows.sort((a, b) => b.n - a.n);
  const extra = rows.length > limit ? rows.length - limit : 0;
  rows = rows.slice(0, limit);
  const max = Math.max(1, ...rows.map((r) => r.n));
  const total = rows.reduce((a, r) => a + r.n, 0);
  return html`<section class="panel">
    <h2>${title}</h2>${note ? html`<p class="hint">${note}</p>` : ''}
    ${rows.length ? html`<ul class="bars">${rows.map((r) => html`
      <li><a class="b" href="/${writeFilters({ ...base, ...r.filter })}" data-link
         title="${r.label}: ${num(r.n)} ${unit} (${Math.round((r.n / total) * 100)}%)">
        <span class="lab">${r.icon || ''}${r.label}</span>
        <span class="track"><span class="fill" style="width:${((r.n / max) * 100).toFixed(1)}%"></span></span>
        <span class="n">${num(r.n)}</span>
      </a></li>`)}</ul>` : html`<p class="muted">No data.</p>`}
    ${extra ? html`<p class="hint">and ${extra} more</p>` : ''}
  </section>`;
}

function count(list, key) {
  const m = new Map();
  for (const h of list) {
    for (const k of [].concat(key(h))) {
      if (k == null || k === '') continue;
      const e = m.get(String(k).toLowerCase()) || { label: k, n: 0 };
      e.n++;
      m.set(String(k).toLowerCase(), e);
    }
  }
  return [...m.values()];
}

export async function render(main, { app }) {
  main.innerHTML = '<p class="loading">Loading…</p>';
  const hunts = await store.loadHunts();
  const anon = app.me.user && app.me.user.anonymous;
  let f = readFilters();

  const draw = () => {
    app.setQuery(writeFilters(f));
    const list = hunts.filter((h) => matches(h, f));
    const allF = { ...f, nh: 'all' };
    delete allF.rec;
    const allMatching = hunts.filter((h) => matches(h, allF));
    const hasEffort = !anon && hunts.some((h) => h.noHarvest || sightingTotal(h) > 0);
    const mode = !anon && (f.nh === 'all' || f.nh === 'only') ? 'sits' : 'harvests';

    const unrec = list.filter((h) => !h.noHarvest && h.notRecovered);
    const statsList = f.rec === 'unrecovered' ? list : list.filter((h) => !h.noHarvest && !h.notRecovered);
    const of = (kind) => statsList.filter((h) => h.kind === kind);
    const deer = of('deer'), turkeys = of('turkey'), hogHunts = statsList.filter((h) => isCatch(h.kind));
    const bucks = deer.filter((h) => /buck/i.test(h.sex) && h.sex !== 'Button buck');
    const birds = (kind) => of(kind).reduce((a, h) => a + bagTotal(h), 0);
    const hogs = (size, sex, kind) => hogHunts.filter((h) => !kind || h.kind === kind).reduce((a, h) => a + catchTotal(h, size, sex), 0);
    // Shots per bird, from the hunts where shells were counted.
    const perBird = (kind) => {
      const counted = of(kind).filter((h) => h.shells != null);
      const n = counted.reduce((a, h) => a + bagTotal(h), 0);
      return n ? counted.reduce((a, h) => a + h.shells, 0) / n : null;
    };
    const best = (arr, get) => arr.reduce((m, h) => (get(h) != null && (!m || get(h) > get(m)) ? h : m), null);
    const bigRack = best(deer, (h) => h.rackIn);
    const heavy = best(deer, (h) => h.weightLb);
    const topTurkey = best(turkeys, turkeyScore);
    const tusk = best(of('hog'), (h) => h.tuskIn);
    const seasons = [...new Set(hunts.map((h) => seasonOf(h.harvestedAt)))].sort((a, b) => b - a);
    const base = { ...f };
    delete base.sort; delete base.dir_;
    const chips = describe(f, []);

    const noHarvAll = allMatching.filter((h) => h.noHarvest).length;
    const seenAll = allMatching.reduce((a, h) => a + sightingTotal(h), 0);
    const minsAll = allMatching.reduce((a, h) => a + (durationMin(h) || 0), 0);

    const sitsList = list;
    const harvSits = sitsList.filter((h) => !h.noHarvest && !h.notRecovered);
    const withSight = sitsList.filter((h) => !h.noHarvest || sightingTotal(h) > 0);
    const seenTotal = sitsList.reduce((a, h) => a + sightingTotal(h), 0);
    const minsTotal = sitsList.reduce((a, h) => a + (durationMin(h) || 0), 0);

    const seenSpecies = () => {
      const m = new Map();
      for (const h of sitsList) for (const s of h.sightings || []) {
        const e = m.get(s.species.toLowerCase()) || { label: s.species, n: 0, filter: { q: s.species, nh: f.nh || 'all' } };
        e.n += s.count;
        m.set(s.species.toLowerCase(), e);
      }
      return [...m.values()];
    };
    const reasonCounts = () => {
      const m = new Map();
      for (const h of sitsList) for (const s of h.sightings || []) {
        if (!s.reason) continue;
        const e = m.get(s.reason.toLowerCase()) || { label: s.reason, n: 0, filter: { q: s.reason, nh: f.nh || 'all' } };
        e.n += s.count;
        m.set(s.reason.toLowerCase(), e);
      }
      return [...m.values()];
    };

    const birdSpecies = (kind) => {
      const m = new Map();
      for (const h of of(kind)) for (const b of h.bag) {
        const e = m.get(b.species.toLowerCase()) || { label: b.species, n: 0, filter: { kind, species: [b.species] } };
        e.n += b.count;
        m.set(b.species.toLowerCase(), e);
      }
      return [...m.values()];
    };
    const kpi = (n, label) => html`<div class="kpi"><b>${n}</b><span>${label}</span></div>`;
    const trophy = (h, value, label, by) => kpi(h ? value : '–', h ? html`${label} · <a href="/h/${h.id}" data-link>${by(h)}</a>` : label);
    const spb = (kind) => (perBird(kind) != null ? ` · ${num(perBird(kind), 1)} shots a bird` : '');

    main.innerHTML = html`
    <div class="wrap">
      ${app.me?.property?.name ? html`<p class="eyebrow">${app.me.property.name}</p>` : ''}
      <h1>Stats</h1>
      <div class="chips" style="margin:12px 0 6px" role="group" aria-label="Season">
        <button type="button" class="chip" data-season="" aria-pressed="${String(!f.season)}">All seasons</button>
        ${seasons.map((y) => html`<button type="button" class="chip" data-season="${y}" aria-pressed="${String(!!f.season && f.season.length === 1 && f.season[0] === String(y))}">${seasonLabel(y)}</button>`)}
      </div>
      <div class="chips" role="group" aria-label="Kind">
        <button type="button" class="chip" data-kind="" aria-pressed="${String(!f.kind)}">Everything</button>
        ${KINDS.map((k) => html`<button type="button" class="chip" data-kind="${k.key}" aria-pressed="${String(f.kind === k.key)}">${k.label}</button>`)}
      </div>
      ${hasEffort ? html`<div class="chips" style="margin-top:6px" role="group" aria-label="Stats mode">
        <button type="button" class="chip" data-mode="harvests" aria-pressed="${String(mode === 'harvests')}">Harvests</button>
        <button type="button" class="chip" data-mode="sits" aria-pressed="${String(mode === 'sits')}">All sits &amp; movement</button>
      </div>` : ''}
      ${chips.filter((c) => c.key !== 'season' && c.key !== 'kind').length ? html`<div class="active-filters" style="margin-top:8px">${chips.filter((c) => c.key !== 'season' && c.key !== 'kind').map((c) => html`<button type="button" class="chip on" data-rm="${chips.indexOf(c)}">${c.label} <span class="x" aria-hidden="true">×</span></button>`)}</div>` : ''}
      <p class="hint"><a href="/${writeFilters(base)}" data-link>Show these ${list.length} entries in the log</a>${mode === 'harvests' && unrec.length && !f.rec ? ` (${statsList.length} harvested · ${unrec.length} not recovered)` : ''}</p>

      ${mode === 'sits' ? html`
      <div class="kpis">
        ${kpi(num(sitsList.length), sitsList.length === 1 ? 'hunt logged' : 'hunts logged')}
        ${kpi(num(harvSits.length), `harvests (${sitsList.length ? Math.round((harvSits.length / sitsList.length) * 100) : 0}%)`)}
        ${kpi(sitsList.length ? `${Math.round((withSight.length / sitsList.length) * 100)}%` : '–', `sighting rate (${withSight.length} of ${sitsList.length})`)}
        ${kpi(num(seenTotal), 'animals seen (not shot)')}
        ${minsTotal ? kpi(fmtDuration(minsTotal), 'sit time logged') : ''}
      </div>
      <div class="statgrid" style="margin-top:16px">
        ${bars('Animals seen by species', seenSpecies(), base, { unit: 'seen', note: 'Animals seen (not shot).' })}
        ${reasonCounts().length ? bars('Why not shot', reasonCounts(), base, { unit: 'seen' }) : ''}
        ${bars('Stand activity', count(withSight, (h) => h.stand).map((r) => ({ ...r, filter: { stand: [r.label] } })), base, { note: 'Hunts with game seen or harvested.' })}
        ${bars('Time of day (movement)', SUN_ORDER.map((l) => ({ label: l, n: withSight.filter((h) => sunBucket(h) === l).length, filter: {} })), base, { ordered: true, note: 'Hunts with game seen or harvested.' })}
        ${bars('Temperature (movement)', TEMP_BUCKETS.map(([lo, hi, l]) => ({ label: l, n: withSight.filter((h) => h.weather.tempF >= lo && h.weather.tempF < hi).length,
          filter: { ...(lo > -99 ? { tmin: lo } : {}), ...(hi < 199 ? { tmax: hi - 0.1 } : {}) } })), base, { ordered: true })}
        ${bars('Wind from (movement)', [...COMPASS.map((d) => ({ label: d, n: withSight.filter((h) => h.weather.windMph >= 3 && compass8(h.weather.windDir) === d).length, filter: { dir: [d], wmin: 3 } })),
          { label: 'Calm (under 3 mph)', n: withSight.filter((h) => h.weather.windMph != null && h.weather.windMph < 3).length, filter: { wmax: 2.9 } }], base, { ordered: true })}
        ${bars('Barometer (movement)', ['rising', 'steady', 'falling'].map((t) => ({ label: t[0].toUpperCase() + t.slice(1), n: withSight.filter((h) => h.weather.pressureTrend === t).length, filter: { trend: [t] } })), base, { ordered: true })}
        ${bars('Moon phase (movement)', MOONS.map((m) => ({ label: m, n: withSight.filter((h) => h.weather.moonName === m).length, filter: { moon: [m] } })), base, { ordered: true })}
      </div>` : html`
      <div class="kpis">
        ${kpi(num(deer.length), `deer · ${num(bucks.length)} ${bucks.length === 1 ? 'buck' : 'bucks'}`)}
        ${kpi(num(birds('waterfowl')), `waterfowl in ${num(of('waterfowl').length)} hunts${spb('waterfowl')}`)}
        ${kpi(num(turkeys.length), 'turkey')}
        ${kpi(num(birds('dove')), `doves in ${num(of('dove').length)} hunts${spb('dove')}`)}
        ${kpi(num(hogs(null, null, 'hog')), 'hogs shot')}
        ${kpi(num(hogs(null, null, 'trap')), `hogs trapped in ${num(of('trap').length)} catches`)}
        ${kpi(num(birds('varmint')), `varmints in ${num(of('varmint').length)} outings`)}
        ${unrec.length && f.rec !== 'recovered' ? kpi(num(unrec.length), html`<a href="/${writeFilters({ ...base, rec: 'unrecovered' })}" data-link>not recovered</a>`) : ''}
        ${noHarvAll ? kpi(num(noHarvAll), html`<a href="/${writeFilters({ ...base, nh: 'only' })}" data-link>no-harvest sits</a>`) : ''}
        ${seenAll ? kpi(num(seenAll), 'animals seen (not shot)') : ''}
        ${minsAll ? kpi(fmtDuration(minsAll), 'sit time logged') : ''}
        ${anon ? '' : html`
        ${trophy(bigRack, bigRack && num(bigRack.rackIn, 1) + '″', 'best rack', shooterOf)}
        ${trophy(heavy, heavy && num(heavy.weightLb) + ' lb', 'heaviest deer', shooterOf)}
        ${trophy(topTurkey, topTurkey && num(turkeyScore(topTurkey), 1), 'top turkey score', shooterOf)}
        ${trophy(tusk, tusk && num(tusk.tuskIn, 2) + '″', 'longest tusk', (h) => h.hunters.map((x) => x.name).join(', '))}`}
      </div>

      <div class="statgrid" style="margin-top:16px">
        ${bars('By season', seasons.map((y) => ({ label: seasonLabel(y), n: statsList.filter((h) => seasonOf(h.harvestedAt) === y).length, filter: { season: [String(y)] } })), base, { ordered: true })}
        ${!f.kind ? bars('By kind', KINDS.map((k) => ({ label: k.label, n: of(k.key).length, filter: { kind: k.key } })), base, { ordered: true }) : ''}
        ${deer.length ? bars('Deer by sex', count(deer, (h) => h.sex).map((r) => ({ ...r, filter: { kind: 'deer' } })), base) : ''}
        ${deer.length ? bars('Deer by age', DEER_AGES.map((a) => ({ label: `${a} years`, n: deer.filter((h) => h.ageClass === a).length, filter: { kind: 'deer' } })), base, { ordered: true, note: 'Estimated by tooth wear.' }) : ''}
        ${of('waterfowl').length ? bars('Waterfowl by species', birdSpecies('waterfowl'), base, { unit: 'birds', note: 'Birds bagged.' }) : ''}
        ${of('waterfowl').length ? bars('Waterfowl by habitat', count(of('waterfowl'), (h) => h.setup).map((r) => ({ ...r, filter: { kind: 'waterfowl' } })), base) : ''}
        ${turkeys.length ? bars('Turkey by age', count(turkeys, (h) => h.sex).map((r) => ({ ...r, filter: { kind: 'turkey' } })), base) : ''}
        ${turkeys.length ? bars('Turkey gobbling', ['None', 'Light', 'Heavy'].map((g) => ({ label: g, n: turkeys.filter((h) => h.activity === g).length, filter: { kind: 'turkey' } })), base, { ordered: true }) : ''}
        ${of('dove').length ? bars('Doves by species', birdSpecies('dove'), base, { unit: 'birds', note: 'Birds bagged.' }) : ''}
        ${of('dove').length ? bars('Doves by field', count(of('dove'), (h) => h.setup).map((r) => ({ ...r, filter: { kind: 'dove' } })), base) : ''}
        ${hogHunts.length ? bars('Hogs by size', SIZES.map(([k, l]) => ({ label: l, n: hogs(k), filter: {} })), base, { unit: 'hogs', ordered: true, note: 'Shot and trapped.' }) : ''}
        ${hogHunts.length ? bars('Hogs by sex', SEXES.map(([k, l]) => ({ label: l, n: hogs(null, k), filter: {} })), base, { unit: 'hogs', ordered: true, note: 'Shot and trapped.' }) : ''}
        ${of('varmint').length ? bars('Varmints by species', birdSpecies('varmint'), base, { unit: 'animals' }) : ''}
        ${of('varmint').length ? bars('Varmints by method', count(of('varmint'), (h) => h.setup).map((r) => ({ ...r, filter: { kind: 'varmint' } })), base) : ''}
        ${of('hog').length ? bars('Hogs shot, by method', count(of('hog'), (h) => h.setup).map((r) => ({ ...r, filter: { kind: 'hog' } })), base) : ''}
        ${bars('Taken by', count(statsList.filter((h) => hasShooter(h.kind)), shooterOf).map((r) => ({ ...r, filter: { shooter: [r.label] } })), base, { note: 'Deer and turkey.' })}
        ${anon ? '' : bars('By stand or blind', count(statsList, (h) => h.stand).map((r) => ({ ...r, filter: { stand: [r.label] } })), base)}
        ${bars('Time of day', SUN_ORDER.map((l) => ({ label: l, n: statsList.filter((h) => sunBucket(h) === l).length, filter: {} })), base, { ordered: true, note: 'Relative to sunrise and sunset on the day.' })}
        ${bars('Temperature', TEMP_BUCKETS.map(([lo, hi, l]) => ({ label: l, n: statsList.filter((h) => h.weather.tempF >= lo && h.weather.tempF < hi).length,
          filter: { ...(lo > -99 ? { tmin: lo } : {}), ...(hi < 199 ? { tmax: hi - 0.1 } : {}) } })), base, { ordered: true })}
        ${bars('Wind from', [...COMPASS.map((d) => ({ label: d, n: statsList.filter((h) => h.weather.windMph >= 3 && compass8(h.weather.windDir) === d).length, filter: { dir: [d], wmin: 3 } })),
          { label: 'Calm (under 3 mph)', n: statsList.filter((h) => h.weather.windMph != null && h.weather.windMph < 3).length, filter: { wmax: 2.9 } }], base, { ordered: true })}
        ${bars('Barometer', ['rising', 'steady', 'falling'].map((t) => ({ label: t[0].toUpperCase() + t.slice(1), n: statsList.filter((h) => h.weather.pressureTrend === t).length, filter: { trend: [t] } })), base, { ordered: true, note: 'Pressure change over the 3 hours before.' })}
        ${bars('Moon phase', MOONS.map((m) => ({ label: m, n: statsList.filter((h) => h.weather.moonName === m).length, filter: { moon: [m] } })), base, { ordered: true })}
        ${anon ? '' : bars('Weapon', count(statsList, (h) => h.weaponType).map((r) => ({ ...r, filter: { wtype: [r.label] } })), base)}
      </div>`}
    </div>`.s;

    $$('[data-season]', main).forEach((b) => (b.onclick = () => {
      f = { ...f };
      if (b.dataset.season) f.season = [b.dataset.season]; else delete f.season;
      draw();
    }));
    $$('[data-kind]', main).forEach((b) => (b.onclick = () => {
      f = { ...f };
      if (b.dataset.kind) f.kind = b.dataset.kind; else delete f.kind;
      draw();
    }));
    $$('[data-mode]', main).forEach((b) => (b.onclick = () => {
      f = { ...f };
      delete f.rec;
      if (b.dataset.mode === 'sits') f.nh = 'all'; else delete f.nh;
      draw();
    }));
    $$('[data-rm]', main).forEach((b) => (b.onclick = () => { f = removeFilter(f, chips[+b.dataset.rm]); draw(); }));
  };
  draw();
}
