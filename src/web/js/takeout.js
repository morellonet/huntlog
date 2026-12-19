// Full archive export ("Takeout" ZIP) dialog for logged-in members.
import { api } from './api.js';
import { html, $, icon, num, toast } from './util.js';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function openTakeoutSheet({ triggerEl } = {}) {
  const back = document.createElement('div');
  back.className = 'sheet-backdrop';
  const sheet = document.createElement('section');
  sheet.className = 'sheet takeoutsheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-labelledby', 'takeout-h');
  sheet.innerHTML = html`
    <div class="sheet-head">
      <h2 id="takeout-h">Export full archive</h2>
      <button type="button" class="iconbtn" id="takeout-close" aria-label="Close">${icon('close')}</button>
    </div>
    <p class="hint">Download everything in this Hunt Log as a portable, self-contained ZIP package of open formats.</p>
    <div id="takeout-body" class="takeout-body" aria-live="polite">
      <p class="hint">Calculating archive size…</p>
    </div>
    <div class="takeout-formats">
      <h3>What's included</h3>
      <ul>
        <li><strong>Hunts by season</strong> — lossless <code>entry.json</code>, human-readable <code>entry.md</code>, hourly weather, and tracking <code>track.geojson</code></li>
        <li><strong>Full-resolution photos</strong> — EXIF-stripped JPEGs paired with <code>photos.json</code> metadata</li>
        <li><strong>Summaries &amp; maps</strong> — Excel-ready CSVs, GPX 1.1, and GeoJSON</li>
        <li><strong>Metadata directory</strong> — property settings, normalized hunters, stands, onX waypoints, and preferred stand winds</li>
        <li><strong>Integrity manifest</strong> — <code>manifest.json</code> with SHA-256 checksums for every file</li>
      </ul>
    </div>
    <div class="sheet-foot">
      <button type="button" class="btn" id="takeout-cancel">Cancel</button>
      <a class="btn primary" id="takeout-dl" href="/api/export/takeout" download>Download archive (.zip)</a>
    </div>`.s;

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    back.remove();
    sheet.remove();
    document.removeEventListener('keydown', onKey);
    if (triggerEl && typeof triggerEl.focus === 'function' && document.contains(triggerEl)) {
      triggerEl.focus();
    }
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  back.onclick = close;
  document.addEventListener('keydown', onKey);
  document.body.append(back, sheet);

  const bodyEl = $('#takeout-body', sheet);
  const dlLink = $('#takeout-dl', sheet);
  const closeBtn = $('#takeout-close', sheet);
  closeBtn.onclick = close;
  $('#takeout-cancel', sheet).onclick = close;

  dlLink.onclick = (e) => {
    if (dlLink.getAttribute('aria-disabled') === 'true') {
      e.preventDefault();
      return;
    }
    toast('Downloading full archive…');
  };

  async function loadSummary(samplesParam = '') {
    dlLink.setAttribute('aria-disabled', 'true');
    const qs = samplesParam !== '' ? `?samples=${samplesParam}` : '';
    try {
      const s = await api.get(`/api/export/takeout/summary${qs}`);
      if (closed) return;
      const sampleFlag = s.includeSamples ? '1' : '0';
      dlLink.href = `/api/export/takeout?samples=${sampleFlag}`;
      dlLink.setAttribute('download', s.filename || 'huntlog-takeout.zip');
      dlLink.removeAttribute('aria-disabled');

      bodyEl.innerHTML = html`
        <div class="takeout-stats">
          <div><b>${num(s.hunts)}</b><span>${s.hunts === 1 ? 'hunt' : 'hunts'}</span></div>
          <div><b>${num(s.photos)}</b><span>${s.photos === 1 ? 'photo' : 'photos'}</span></div>
          <div><b>${num(s.waypoints)}</b><span>${s.waypoints === 1 ? 'waypoint' : 'waypoints'}</span></div>
          <div><b>${formatBytes(s.estimatedBytes)}</b><span>est. size</span></div>
        </div>
        <p class="hint">${num(s.places)} ${s.places === 1 ? 'place' : 'places'} · ${num(s.hunters)} ${s.hunters === 1 ? 'hunter' : 'hunters'}</p>
        ${s.sampleHunts > 0 ? html`
          <label class="takeout-check">
            <input type="checkbox" id="takeout-samples" ${s.includeSamples ? 'checked' : ''}>
            <span>Include sample entries (${num(s.sampleHunts)})</span>
          </label>` : ''}`.s;

      const cb = $('#takeout-samples', bodyEl);
      if (cb) {
        cb.onchange = () => loadSummary(cb.checked ? '1' : '0');
      }
    } catch (err) {
      if (closed) return;
      bodyEl.innerHTML = html`<p class="error">${err.message || 'Could not load archive summary.'}</p>`.s;
    }
  }

  closeBtn.focus();
  loadSummary();
  return close;
}
