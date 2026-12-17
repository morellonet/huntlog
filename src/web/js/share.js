// Share a hunt summary via native mobile share sheet or desktop preview/copy dialog.
import {
  html, $, icon, toast, fmtDate, fmtTime, fmtClock, num, compass, trendArrow,
  titleOf, shooterOf, hasShooter, isBag, isCatch, catchSummary, turkeyScore,
  bagTotal, durationMin, fmtDuration,
} from './util.js';

const KIND_EMOJI = {
  deer: '🦌',
  waterfowl: '🦆',
  turkey: '🦃',
  dove: '🕊️',
  hog: '🐗',
  trap: '🐗',
  varmint: '🐾',
};

const KIND_HUNT_NOUN = {
  deer: 'deer',
  waterfowl: 'waterfowl',
  turkey: 'turkey',
  dove: 'doves',
  hog: 'hogs',
  varmint: 'varmints',
};

const MOON_EMOJIS = ['🌑', '🌒', '🌓', '🌔', '🌕', '🌖', '🌗', '🌘'];

function speciesEmoji(kind, species = '') {
  const s = (species || '').toLowerCase();
  if (s) {
    if (/buck|doe|fawn|deer/.test(s)) return '🦌';
    if (/turkey|gobbler|jake|hen/.test(s)) return '🦃';
    if (/mallard|duck|teal|goose|geese|wigeon|pintail|gadwall|shoveler|scaup|canvasback|merganser|waterfowl/.test(s)) return '🦆';
    if (/dove/.test(s)) return '🕊️';
    if (/hog|pig|boar|sow/.test(s)) return '🐗';
    if (/coyote/.test(s)) return '🐺';
    if (/squirrel/.test(s)) return '🐿️';
    if (/raccoon/.test(s)) return '🦝';
    if (/bobcat|fox/.test(s)) return '🦊';
  }
  return KIND_EMOJI[kind] || '🐾';
}

function weatherEmoji(conditions = '') {
  const c = conditions.toLowerCase();
  if (/thunder|storm/.test(c)) return '⛈️';
  if (/snow|sleet|freezing|ice/.test(c)) return '❄️';
  if (/rain|drizzle|shower/.test(c)) return '🌧️';
  if (/fog|mist/.test(c)) return '🌫️';
  if (/partly|mainly clear|mostly clear/.test(c)) return '⛅';
  if (/overcast|cloudy/.test(c)) return '☁️';
  if (/clear|sun/.test(c)) return '☀️';
  return '🌡️';
}

function moonEmoji(phase, name = '') {
  if (phase != null && Number.isFinite(phase)) {
    const norm = ((phase % 1) + 1) % 1;
    return MOON_EMOJIS[Math.floor(norm * 8 + 0.5) % 8];
  }
  const idx = {
    'New moon': 0, 'Waxing crescent': 1, 'First quarter': 2, 'Waxing gibbous': 3,
    'Full moon': 4, 'Waning gibbous': 5, 'Last quarter': 6, 'Waning crescent': 7,
  }[name];
  return idx != null ? MOON_EMOJIS[idx] : '🌙';
}

function formatList(items) {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} & ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} & ${items[items.length - 1]}`;
}

function formatHunters(h) {
  const raw = (h.hunters || []).map((x) => (x.name || '').trim()).filter(Boolean);
  if (!raw.length) return 'Hunter';
  if (hasShooter(h.kind)) {
    const lead = shooterOf(h).trim();
    if (lead) {
      const rest = raw.filter((n) => n !== lead);
      return formatList([lead, ...rest]);
    }
  }
  return formatList(raw);
}

function headerLine(h) {
  const hunters = formatHunters(h);
  const place = h.stand || h.area || h.property || h.placeLabel || '';
  const atPlace = place ? ` at ${place}` : '';
  const emoji = speciesEmoji(h.kind, h.bag?.[0]?.species);
  if (h.kind === 'trap') {
    return `${emoji} ${hunters} checked the hog trap${atPlace}`;
  }
  let noun = KIND_HUNT_NOUN[h.kind] || 'game';
  if (h.kind === 'varmint' && !h.noHarvest && h.bag?.length === 1 && h.bag[0].species) {
    noun = h.bag[0].species.toLowerCase();
  }
  return `${emoji} ${hunters} hunted ${noun}${atPlace}`;
}

function dateLine(h) {
  const dur = durationMin(h);
  const time = h.endedAt
    ? `${fmtTime(h.harvestedAt)} – ${fmtTime(h.endedAt)}${dur ? ` (${fmtDuration(dur)})` : ''}`
    : fmtTime(h.harvestedAt);
  return `📅 ${fmtDate(h.harvestedAt)} · ${time}`;
}

function harvestLine(h) {
  if (h.noHarvest) return '🚫 No harvest';
  const k = h.kind;
  const parts = [];

  if (k === 'deer') {
    parts.push(titleOf(h));
    if (h.weightLb != null) parts.push(`${num(h.weightLb, 1)} lb${h.weightKind ? ` (${h.weightKind.toLowerCase()})` : ''}`);
    if (h.rackIn != null) parts.push(`${num(h.rackIn, 1)}″ rack`);
    if (h.spreadIn != null) parts.push(`${num(h.spreadIn, 1)}″ spread`);
    if (h.ageClass) parts.push(`${h.ageClass} yrs`);
  } else if (k === 'turkey') {
    parts.push(h.sex || 'Turkey');
    if (h.weightLb != null) parts.push(`${num(h.weightLb, 1)} lb`);
    if (h.beardIn != null) parts.push(`${num(h.beardIn, 2)}″ beard${h.beards > 1 ? ` (${h.beards})` : ''}`);
    if (h.spurLIn != null || h.spurRIn != null) {
      parts.push(`${h.spurLIn != null ? num(h.spurLIn, 2) + '″' : '–'}/${h.spurRIn != null ? num(h.spurRIn, 2) + '″' : '–'} spurs`);
    }
    const sc = turkeyScore(h);
    if (sc != null) parts.push(`NWTF ${num(sc, 2)}`);
  } else if (isBag(k)) {
    const total = bagTotal(h);
    const bagList = (h.bag || []).map((b) => `${b.count} ${b.species}`).join(', ');
    if (k === 'waterfowl' || k === 'dove') {
      const label = k === 'dove' ? (total === 1 ? 'dove' : 'doves') : 'waterfowl';
      parts.push(`${total} ${label}${bagList ? ` (${bagList})` : ''}`);
      if (h.shells != null) parts.push(`${h.shells} shells`);
    } else {
      parts.push(bagList || titleOf(h));
    }
  } else if (isCatch(k)) {
    const sum = catchSummary(h);
    parts.push(sum ? `${titleOf(h)} (${sum})` : titleOf(h));
    if (h.weightLb != null) parts.push(`${k === 'trap' ? 'total' : 'heaviest'} ${num(h.weightLb, 1)} lb`);
  }

  const weapon = k === 'trap' ? h.weapon : [h.weaponType, h.weapon].filter(Boolean).join(' · ');
  if (weapon) parts.push(h.shotYd != null ? `${weapon} (${h.shotYd} yd)` : weapon);
  else if (h.shotYd != null) parts.push(`${h.shotYd} yd`);

  const summary = parts.filter(Boolean).join(' · ');
  if (h.notRecovered) return `⚠️ Shot (not recovered): ${summary}`;
  return `🎯 ${k === 'trap' ? 'Trapped' : 'Harvested'}: ${summary}`;
}

function sightingsLine(h) {
  const list = (h.sightings || []).filter((s) => s.species && s.count > 0);
  if (!list.length) return '';
  const items = list.map((s) => {
    const em = speciesEmoji(h.kind, s.species);
    const meta = [s.seenAt ? fmtClock(s.seenAt) : '', s.reason || ''].filter(Boolean).join(', ');
    const note = s.notes ? ` — ${s.notes}` : '';
    const extra = meta || note ? ` (${meta}${note})` : '';
    return `${em} ${s.count} ${s.species}${extra}`;
  });
  return `👀 Saw: ${items.join(', ')}`;
}

function weatherLine(h) {
  const w = h.weather || {};
  const parts = [];
  if (w.tempF != null) {
    const em = weatherEmoji(w.conditions);
    const feels = w.feelsF != null && Math.round(w.feelsF) !== Math.round(w.tempF) ? ` (feels ${num(w.feelsF)}°F)` : '';
    const cond = w.conditions ? `, ${w.conditions}` : '';
    parts.push(`${em} ${num(w.tempF)}°F${feels}${cond}`);
  }
  if (w.windMph != null) {
    const dir = compass(w.windDir);
    parts.push(`💨 ${dir ? dir + ' ' : ''}${num(w.windMph)} mph`);
  }
  if (w.pressureInHg != null) {
    const arr = trendArrow(w.pressureTrend);
    parts.push(`${num(w.pressureInHg, 2)} inHg${arr ? ' ' + arr : ''}`);
  }
  if (w.moonName) {
    const mEm = moonEmoji(w.moonPhase, w.moonName);
    const illum = w.moonIllum != null ? ` (${Math.round(w.moonIllum)}%)` : '';
    parts.push(`${mEm} ${w.moonName}${illum}`);
  }
  return parts.join(' · ');
}

export function formatHuntShare(h, { origin = '', propertyName = '' } = {}) {
  const base = (origin || (typeof location !== 'undefined' ? location.origin : '')).replace(/\/$/, '');
  const url = `${base}/h/${h.id}`;
  const lines = [
    headerLine(h),
    dateLine(h),
    harvestLine(h),
    sightingsLine(h),
    weatherLine(h),
    `🔗 ${url}`,
  ].filter(Boolean);
  const title = `${titleOf(h)}${propertyName ? ` · ${propertyName}` : ' · Hunt Log'}`;
  return { title, text: lines.join('\n'), url };
}

export function isMobileShareContext() {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return false;
  const coarse = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches);
  const mobileUA = /android|iphone|ipad|ipod/i.test(navigator.userAgent || '');
  return coarse || mobileUA;
}

export async function copyText(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below when Clipboard API rejects (e.g. non-secure context or denied permission).
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.append(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export function openShareSheet(payload, { focusReturn } = {}) {
  const hasNative = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
  const back = document.createElement('div');
  back.className = 'sheet-backdrop';
  const sheet = document.createElement('section');
  sheet.className = 'sheet sharesheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-labelledby', 'share-h');
  sheet.innerHTML = html`
    <div class="sheet-head">
      <h2 id="share-h">Share hunt</h2>
      <button type="button" class="iconbtn" id="share-close" aria-label="Close">${icon('close')}</button>
    </div>
    <p class="hint">Edit or copy the summary below to share via text, email, or chat.</p>
    <textarea id="share-text" class="share-preview" rows="9" aria-label="Hunt share message">${payload.text}</textarea>
    <div class="sheet-foot">
      <button type="button" class="btn primary" id="share-copy">Copy to clipboard</button>
      ${hasNative ? html`<button type="button" class="btn" id="share-native">Share via OS…</button>` : ''}
    </div>`.s;

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    back.remove();
    sheet.remove();
    document.removeEventListener('keydown', onKey);
    if (focusReturn && typeof focusReturn.focus === 'function' && document.contains(focusReturn)) {
      focusReturn.focus();
    }
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  back.onclick = close;
  document.addEventListener('keydown', onKey);
  document.body.append(back, sheet);

  const ta = $('#share-text', sheet);
  const copyBtn = $('#share-copy', sheet);
  const nativeBtn = $('#share-native', sheet);
  $('#share-close', sheet).onclick = close;

  copyBtn.onclick = async () => {
    const ok = await copyText(ta.value);
    if (ok) {
      copyBtn.textContent = 'Copied!';
      toast('Copied hunt summary to clipboard.');
      setTimeout(() => { if (!closed) copyBtn.textContent = 'Copy to clipboard'; }, 1800);
    } else {
      ta.focus();
      ta.select();
      toast('Copy failed — select and copy manually.');
    }
  };

  if (nativeBtn) {
    nativeBtn.onclick = async () => {
      try {
        await navigator.share({ title: payload.title, text: ta.value });
        close();
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        toast('OS share unavailable — use Copy to clipboard.');
      }
    };
  }

  copyBtn.focus();
  return close;
}

export async function shareHunt(h, { origin, propertyName, triggerEl } = {}) {
  const payload = formatHuntShare(h, { origin, propertyName });
  if (isMobileShareContext()) {
    try {
      await navigator.share({ title: payload.title, text: payload.text });
      return null;
    } catch (err) {
      if (err && err.name === 'AbortError') return null;
      // Fall through to the preview/copy sheet if OS sharing fails or is unavailable.
    }
  }
  return openShareSheet(payload, { focusReturn: triggerEl });
}
