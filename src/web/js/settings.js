// Admin Settings: manage users (backed by users.txt), map data (waypoints, trails, borders), and audit log.
import { api } from './api.js';
import { createMapSettingsController } from './settings-map.js';
import { html, $, $$, toast, icon, num } from './util.js';

const ROLES = [
  { key: 'admin', label: 'Admin', desc: 'Full read/write access plus user management, map data (waypoints, trails, borders), and audit logs.' },
  { key: 'writer', label: 'Writer', desc: 'Read and write hunts and photos. No user or map data management.' },
  { key: 'reader', label: 'Reader', desc: 'Read-only access to logs, maps, stats, places, and exports.' },
];

const ROLE_LABELS = { admin: 'Admin', writer: 'Writer', reader: 'Reader' };

const AUDIT_CATEGORIES = [
  { key: '', label: 'All categories' },
  { key: 'user', label: 'Users' },
  { key: 'auth', label: 'Authentication' },
  { key: 'hunt', label: 'Hunts' },
  { key: 'photo', label: 'Photos' },
  { key: 'waypoint', label: 'Map & waypoints' },
  { key: 'audit', label: 'Audit' },
];

const AUDIT_OUTCOMES = [
  { key: '', label: 'All outcomes' },
  { key: 'success', label: 'Success' },
  { key: 'denied', label: 'Denied' },
  { key: 'failure', label: 'Failure' },
];

const tsFmt = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric',
  hour: 'numeric', minute: '2-digit', second: '2-digit',
});

function fmtBytes(n) {
  if (!n || n < 1024) return `${n || 0} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtAuditTs(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : tsFmt.format(d);
}

function genPassword(len = 16) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@$%^&*-_+=';
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[buf[i] % alphabet.length];
  return out;
}

function authLabel(u) {
  if (u.authType === 'oauth') {
    const p = [];
    if (u.google) p.push('Google');
    if (u.apple) p.push('Apple');
    return p.join(' + ') || 'OAuth';
  }
  return 'Local password';
}

function hasUnconfiguredProvider(u, providers) {
  if (u.authType !== 'oauth') return false;
  const gMiss = u.google && !providers.google?.available;
  const aMiss = u.apple && !providers.apple?.available;
  return gMiss || aMiss;
}

function providerBadge(p) {
  return html`<span class="prov-item">
    <span class="pill ${p.available ? 'pill-ok' : 'pill-warn'}">${p.label}: ${p.available ? 'Available' : 'Not configured'}</span>
    ${!p.available && p.docsUrl ? html`<a class="docs-link" href="${p.docsUrl}" target="_blank" rel="noopener noreferrer">Enable in docs ↗</a>` : ''}
  </span>`;
}

export async function render(main, { app }) {
  main.innerHTML = '<p class="loading">Loading settings…</p>';

  const q = new URLSearchParams(location.search);
  const rawTab = q.get('tab');
  let tab = rawTab === 'audit' ? 'audit' : rawTab === 'map' ? 'map' : 'users';
  let usersData = null;
  let editing = null; // null = closed, 'new' = add user, or user object = editing existing
  let formErr = '';
  let saving = false;

  let auditFilters = { category: '', outcome: '', actor: '', q: '', from: '', to: '' };
  let auditData = null;
  let auditLoading = false;
  let auditErr = '';
  let auditOffset = 0;
  const auditLimit = 100;

  const mapCtrl = createMapSettingsController({
    app,
    onChange: () => { auditData = null; draw(); },
    getHost: () => main,
  });

  async function loadUsers() {
    usersData = await api.get('/api/admin/users');
  }

  async function loadAudit(append = false) {
    auditLoading = true;
    auditErr = '';
    if (!append) auditOffset = 0;
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(auditFilters)) {
      if (v) qs.set(k, v);
    }
    qs.set('limit', String(auditLimit));
    qs.set('offset', String(auditOffset));
    try {
      const res = await api.get('/api/admin/audit?' + qs.toString());
      if (append && auditData) {
        auditData = { ...res, entries: [...auditData.entries, ...res.entries] };
      } else {
        auditData = res;
      }
      auditOffset = auditData.entries.length;
    } catch (err) {
      auditErr = err.message || 'Could not load audit log.';
    } finally {
      auditLoading = false;
    }
  }

  await loadUsers();
  if (tab === 'audit') await loadAudit(false);
  if (tab === 'map') await mapCtrl.load();

  function setTab(next) {
    tab = next;
    const qs = tab === 'users' ? '' : `?tab=${tab}`;
    app.setQuery(qs);
    if (tab === 'audit' && !auditData && !auditLoading) {
      draw();
      loadAudit(false).then(draw);
    } else if (tab === 'map' && !mapCtrl.loaded && !mapCtrl.loading) {
      draw();
      mapCtrl.load().then(draw);
    } else {
      draw();
    }
  }

  function renderUserForm() {
    if (!editing) return '';
    const isNew = editing === 'new';
    const providers = usersData.authProviders || {};
    const googleAvail = !!providers.google?.available;
    const appleAvail = !!providers.apple?.available;
    const oauthAnyAvail = googleAvail || appleAvail;
    const cur = isNew
      ? { name: '', role: 'reader', authType: 'local', google: false, apple: false, disabled: false }
      : editing;
    const ro = !usersData.writable;

    return html`
    <section class="panel set-form-panel" id="user-form-panel" aria-labelledby="uf-title">
      <div class="set-head">
        <h2 id="uf-title">${isNew ? 'Add user' : `Edit ${cur.name}`}</h2>
        <button type="button" class="btn small" id="uf-cancel">Cancel</button>
      </div>
      <div class="prov-box" aria-label="Authentication provider availability">
        <p class="eyebrow">Available auth providers</p>
        <div class="prov-list">
          ${providerBadge(providers.local || { available: true, label: 'Local password' })}
          ${providerBadge(providers.google || { available: false, label: 'Google Sign-In' })}
          ${providerBadge(providers.apple || { available: false, label: 'Sign in with Apple' })}
        </div>
      </div>
      <form id="user-form" class="set-form" novalidate>
        <div class="field">
          <label for="uf-name">Username or email</label>
          <input id="uf-name" name="name" value="${cur.name}" ${isNew ? '' : 'readonly'} autocomplete="off" autocapitalize="none" spellcheck="false" required placeholder="alice or hunter@example.com">
          <p class="hint" id="uf-name-hint">${cur.authType === 'oauth' ? 'Must match the user’s Google or Apple email address.' : 'No spaces or slashes. For Google/Apple login, use their email address.'}</p>
        </div>

        <fieldset class="set-fieldset">
          <legend>Role</legend>
          <div class="role-grid">
            ${ROLES.map((r) => html`
            <label class="role-opt">
              <input type="radio" name="role" value="${r.key}" ${cur.role === r.key ? 'checked' : ''} ${ro ? 'disabled' : ''}>
              <span>
                <strong>${r.label}</strong>
                <span class="hint">${r.desc}</span>
              </span>
            </label>`)}
          </div>
        </fieldset>

        <fieldset class="set-fieldset">
          <legend>Sign-in method</legend>
          <div class="seg">
            <label class="chip-radio">
              <input type="radio" name="authType" value="local" ${cur.authType === 'local' ? 'checked' : ''} ${ro ? 'disabled' : ''}>
              <span>Local password</span>
            </label>
            <label class="chip-radio">
              <input type="radio" name="authType" value="oauth" ${cur.authType === 'oauth' ? 'checked' : ''} ${ro || (isNew && !oauthAnyAvail) ? 'disabled' : ''}>
              <span>Google / Apple OAuth</span>
            </label>
          </div>
          ${isNew && !oauthAnyAvail ? html`<p class="hint">Google and Apple OAuth are not enabled on this server yet. Follow the setup links above to enable them in <code>.env</code>.</p>` : ''}

          <div id="uf-local-box" class="set-auth-box" ${cur.authType === 'oauth' ? 'hidden' : ''}>
            <div class="field">
              <label for="uf-pw">${isNew ? 'Password' : 'New password (optional)'}</label>
              <div class="pw-row">
                <input id="uf-pw" name="password" type="password" autocomplete="new-password" spellcheck="false" ${ro ? 'disabled' : ''} placeholder="${isNew ? 'Enter a password' : 'Leave blank to keep existing password'}">
                <button type="button" class="btn small" id="uf-pw-toggle" aria-pressed="false">Show</button>
                <button type="button" class="btn small" id="uf-pw-gen" ${ro ? 'disabled' : ''}>Generate</button>
              </div>
              <p class="hint">${isNew ? 'Stored in config/users.txt (mode 600). No spaces; cannot start with #.' : 'Setting a new password immediately signs out this user’s other sessions.'}</p>
            </div>
          </div>

          <div id="uf-oauth-box" class="set-auth-box" ${cur.authType === 'local' ? 'hidden' : ''}>
            <div class="oauth-checks">
              <label class="takeout-check">
                <input type="checkbox" id="uf-google" name="google" ${cur.google ? 'checked' : ''} ${ro || (!googleAvail && !cur.google) ? 'disabled' : ''}>
                <span>Google Sign-In</span>
                <span class="pill ${googleAvail ? 'pill-ok' : 'pill-warn'}">${googleAvail ? 'Available' : 'Not configured'}</span>
                ${!googleAvail && providers.google?.docsUrl ? html`<a class="docs-link" href="${providers.google.docsUrl}" target="_blank" rel="noopener noreferrer">Docs ↗</a>` : ''}
              </label>
              <label class="takeout-check">
                <input type="checkbox" id="uf-apple" name="apple" ${cur.apple ? 'checked' : ''} ${ro || (!appleAvail && !cur.apple) ? 'disabled' : ''}>
                <span>Sign in with Apple</span>
                <span class="pill ${appleAvail ? 'pill-ok' : 'pill-warn'}">${appleAvail ? 'Available' : 'Not configured'}</span>
                ${!appleAvail && providers.apple?.docsUrl ? html`<a class="docs-link" href="${providers.apple.docsUrl}" target="_blank" rel="noopener noreferrer">Docs ↗</a>` : ''}
              </label>
            </div>
          </div>
        </fieldset>

        <label class="takeout-check">
          <input type="checkbox" id="uf-disabled" name="disabled" ${cur.disabled ? 'checked' : ''} ${ro ? 'disabled' : ''}>
          <span>Account disabled (cannot log in; active sessions terminate immediately)</span>
        </label>

        ${formErr ? html`<p class="error" role="alert">${formErr}</p>` : ''}
        <div class="actions">
          <button type="submit" class="btn primary" id="uf-save" ${ro || saving ? 'disabled' : ''}>${saving ? 'Saving…' : isNew ? 'Create user' : 'Save changes'}</button>
          <button type="button" class="btn" id="uf-cancel-2">Cancel</button>
        </div>
      </form>
    </section>`;
  }

  function renderUsersTab() {
    const users = usersData.users || [];
    const providers = usersData.authProviders || {};
    const anon = usersData.anonymous || { enabled: false };
    const ro = !usersData.writable;
    const activeAdmins = users.filter((u) => !u.disabled && u.role === 'admin').length;

    return html`
    <div id="panel-users" role="tabpanel" aria-labelledby="tab-users" class="set-stack">
      ${ro ? html`<div class="panel set-alert" role="alert">
        <h2>Users file is read-only</h2>
        <p>${usersData.readOnlyReason}</p>
      </div>` : ''}

      <section class="panel">
        <div class="set-head">
          <div>
            <h2>Users (${num(users.length)})</h2>
            <p class="hint">Stored in <code>${usersData.usersFile || 'users.txt'}</code>. Changes take effect immediately and stay in sync with manual file edits.</p>
          </div>
          <div class="actions">
            <button type="button" class="btn small" id="u-reload">${icon('refresh')}<span>Reload file</span></button>
            <button type="button" class="btn primary small" id="u-add" ${ro ? 'disabled' : ''}>Add user</button>
          </div>
        </div>

        <div class="prov-bar" aria-label="Configured sign-in providers">
          <span class="prov-lbl">Auth providers:</span>
          ${providerBadge(providers.local || { available: true, label: 'Local password' })}
          ${providerBadge(providers.google || { available: false, label: 'Google Sign-In' })}
          ${providerBadge(providers.apple || { available: false, label: 'Sign in with Apple' })}
        </div>

        ${users.length ? html`
        <ul class="user-list">
          ${users.map((u) => {
            const isLastAdmin = !u.disabled && u.role === 'admin' && activeAdmins <= 1;
            const provWarn = hasUnconfiguredProvider(u, providers);
            return html`
            <li class="user-row ${u.disabled ? 'is-disabled' : ''}" data-user="${u.name}">
              <div class="user-info">
                <div class="user-top">
                  <strong class="user-name">${u.name}</strong>
                  ${u.isSelf ? html`<span class="pill pill-self">You</span>` : ''}
                  <span class="pill pill-role pill-role-${u.role}">${ROLE_LABELS[u.role] || u.role}</span>
                  <span class="pill ${u.disabled ? 'pill-off' : 'pill-ok'}">${u.disabled ? 'Disabled' : 'Active'}</span>
                </div>
                <div class="user-meta">
                  <span>${authLabel(u)}</span>
                  ${provWarn ? html`<span class="pill pill-warn">Provider not configured</span>` : ''}
                  ${u.comment ? html`<span class="hint">${u.comment}</span>` : ''}
                </div>
              </div>
              <div class="user-actions">
                <button type="button" class="btn small" data-edit="${u.name}" ${ro ? 'disabled' : ''}>Edit</button>
                <button type="button" class="btn small" data-toggle="${u.name}" ${ro || isLastAdmin ? 'disabled' : ''} title="${isLastAdmin ? 'Cannot disable the last active admin' : ''}">${u.disabled ? 'Enable' : 'Disable'}</button>
                <button type="button" class="btn small danger" data-del="${u.name}" ${ro || isLastAdmin ? 'disabled' : ''} aria-label="Delete ${u.name}" title="${isLastAdmin ? 'Cannot delete the last active admin' : ''}">${icon('trash')}</button>
              </div>
            </li>`;
          })}
        </ul>` : html`<p class="empty">No users found in ${usersData.usersFile || 'users.txt'}.</p>`}
      </section>

      ${renderUserForm()}

      <section class="panel set-anon">
        <div class="set-head">
          <div>
            <h2>Guest (anonymous) access</h2>
            <p class="hint">When enabled, visitors who are not logged in can browse a redacted read-only view (no photos, exact locations, maps, stands, measurements, authors, or no-harvest sits). Writes <code>anonymous - reader</code> in <code>${usersData.usersFile || 'users.txt'}</code>.</p>
          </div>
          <div class="anon-ctrl">
            <span class="pill ${anon.enabled ? 'pill-ok' : 'pill-off'}">${anon.enabled ? 'Enabled' : 'Disabled'}</span>
            <button type="button" class="btn small" id="anon-toggle" ${ro ? 'disabled' : ''}>${anon.enabled ? 'Disable guest access' : 'Enable guest access'}</button>
          </div>
        </div>
      </section>
    </div>`;
  }

  function buildAuditDownloadURL(format, all = false) {
    const qs = new URLSearchParams({ format });
    if (all) qs.set('all', '1');
    if (format === 'csv') {
      for (const [k, v] of Object.entries(auditFilters)) {
        if (v) qs.set(k, v);
      }
    }
    return '/api/admin/audit/download?' + qs.toString();
  }

  function renderAuditTab() {
    const entries = auditData ? auditData.entries : [];
    return html`
    <div id="panel-audit" role="tabpanel" aria-labelledby="tab-audit" class="set-stack">
      <section class="panel">
        <div class="set-head">
          <div>
            <h2>Audit log</h2>
            <p class="hint">Admin-only record of user management, authentication events, and hunt/photo/waypoint changes.${auditData ? ` Showing ${num(entries.length)} of ${num(auditData.total)} matching event${auditData.total === 1 ? '' : 's'} · ${auditData.logFile || 'audit.log'} (${fmtBytes(auditData.logSizeBytes)}${auditData.rotatedFiles ? `, +${num(auditData.rotatedFiles)} archive${auditData.rotatedFiles === 1 ? '' : 's'}` : ''}).` : ''}</p>
          </div>
          <div class="actions">
            <button type="button" class="btn small" id="al-refresh" ${auditLoading ? 'disabled' : ''}>${icon('refresh')}<span>Refresh</span></button>
            <a class="btn small" href="${buildAuditDownloadURL('jsonl', true)}" download>${icon('download')}<span>JSONL</span></a>
            <a class="btn small" href="${buildAuditDownloadURL('csv', false)}" download>${icon('download')}<span>CSV</span></a>
          </div>
        </div>

        <form id="al-filters" class="al-filters">
          <div class="field">
            <label for="al-cat">Category</label>
            <select id="al-cat" name="category">
              ${AUDIT_CATEGORIES.map((c) => html`<option value="${c.key}" ${auditFilters.category === c.key ? 'selected' : ''}>${c.label}</option>`)}
            </select>
          </div>
          <div class="field">
            <label for="al-out">Outcome</label>
            <select id="al-out" name="outcome">
              ${AUDIT_OUTCOMES.map((o) => html`<option value="${o.key}" ${auditFilters.outcome === o.key ? 'selected' : ''}>${o.label}</option>`)}
            </select>
          </div>
          <div class="field">
            <label for="al-actor">Actor</label>
            <input id="al-actor" name="actor" type="search" value="${auditFilters.actor}" placeholder="Username">
          </div>
          <div class="field">
            <label for="al-q">Search</label>
            <input id="al-q" name="q" type="search" value="${auditFilters.q}" placeholder="Summary, IP, target…">
          </div>
          <div class="field">
            <label for="al-from">From</label>
            <input id="al-from" name="from" type="date" value="${auditFilters.from}">
          </div>
          <div class="field">
            <label for="al-to">To</label>
            <input id="al-to" name="to" type="date" value="${auditFilters.to}">
          </div>
          <div class="al-factions">
            <button type="submit" class="btn primary small">Filter</button>
            <button type="button" class="btn small" id="al-clear">Clear</button>
          </div>
        </form>

        ${auditErr ? html`<p class="error" role="alert">${auditErr}</p>` : ''}
        ${auditLoading && !entries.length ? html`<p class="loading">Loading audit log…</p>` : ''}

        ${entries.length ? html`
        <ul class="al-list">
          ${entries.map((ev) => html`
          <li class="al-item">
            <div class="al-top">
              <span class="al-ts" title="${ev.ts}">${fmtAuditTs(ev.ts)}</span>
              <span class="pill pill-cat">${ev.action}</span>
              <span class="pill ${ev.outcome === 'success' ? 'pill-ok' : ev.outcome === 'denied' ? 'pill-warn' : 'pill-err'}">${ev.outcome}</span>
            </div>
            <p class="al-summary">${ev.summary}</p>
            <div class="al-meta">
              <span><strong>${ev.actor?.name || 'system'}</strong>${ev.actor?.role ? ` (${ev.actor.role})` : ''}${ev.actor?.via ? ` · ${ev.actor.via}` : ''}</span>
              ${ev.ip ? html`<span>IP ${ev.ip}</span>` : ''}
              ${ev.target ? html`<span>${ev.target.type}${ev.target.id ? ` #${ev.target.id}` : ''}${ev.target.label && ev.target.label !== ev.target.id ? `: ${ev.target.label}` : ''}</span>` : ''}
            </div>
            ${(ev.details || ev.method || ev.userAgent) ? html`
            <details class="al-details">
              <summary>Details</summary>
              <div class="al-det-body">
                ${ev.method ? html`<p class="hint"><code>${ev.method} ${ev.path || ''}</code>${ev.userAgent ? ` · ${ev.userAgent}` : ''}</p>` : ''}
                ${ev.details ? html`<pre class="al-json">${JSON.stringify(ev.details, null, 2)}</pre>` : ''}
              </div>
            </details>` : ''}
          </li>`)}
        </ul>
        ${auditData && auditData.hasMore ? html`<div class="more"><button type="button" class="btn" id="al-more" ${auditLoading ? 'disabled' : ''}>${auditLoading ? 'Loading…' : 'Load more'}</button></div>` : ''}` : (!auditLoading ? html`<p class="empty">No matching audit events yet.</p>` : '')}
      </section>
    </div>`;
  }

  function draw() {
    main.innerHTML = html`
    <div class="wrap narrow-wide">
      ${app.me?.property?.name ? html`<p class="eyebrow">${app.me.property.name}</p>` : ''}
      <h1>Settings</h1>
      <div class="set-tabs" role="tablist" aria-label="Settings sections">
        <button type="button" class="chip" id="tab-users" role="tab" aria-selected="${tab === 'users' ? 'true' : 'false'}" aria-controls="panel-users">Users</button>
        <button type="button" class="chip" id="tab-map" role="tab" aria-selected="${tab === 'map' ? 'true' : 'false'}" aria-controls="panel-map">Map Data</button>
        <button type="button" class="chip" id="tab-audit" role="tab" aria-selected="${tab === 'audit' ? 'true' : 'false'}" aria-controls="panel-audit">Audit log</button>
      </div>
      ${tab === 'users' ? renderUsersTab() : html`<div id="panel-users" role="tabpanel" aria-labelledby="tab-users" hidden></div>`}
      ${tab === 'map' ? mapCtrl.render() : html`<div id="panel-map" role="tabpanel" aria-labelledby="tab-map" hidden></div>`}
      ${tab === 'audit' ? renderAuditTab() : html`<div id="panel-audit" role="tabpanel" aria-labelledby="tab-audit" hidden></div>`}
    </div>`.s;

    $('#tab-users', main).onclick = () => setTab('users');
    $('#tab-map', main).onclick = () => setTab('map');
    $('#tab-audit', main).onclick = () => setTab('audit');

    if (tab === 'users') bindUsersEvents();
    else if (tab === 'map') mapCtrl.bindEvents();
    else bindAuditEvents();
  }

  function bindUsersEvents() {
    const reloadBtn = $('#u-reload', main);
    if (reloadBtn) reloadBtn.onclick = async () => {
      reloadBtn.disabled = true;
      try {
        await loadUsers();
        toast('Reloaded users.txt.');
        draw();
      } catch (err) {
        toast(err.message);
        reloadBtn.disabled = false;
      }
    };

    const addBtn = $('#u-add', main);
    if (addBtn) addBtn.onclick = () => {
      editing = 'new';
      formErr = '';
      draw();
      const panel = $('#user-form-panel', main);
      if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      const inp = $('#uf-name', main);
      if (inp) inp.focus();
    };

    $$('[data-edit]', main).forEach((btn) => {
      btn.onclick = () => {
        const u = (usersData.users || []).find((x) => x.name === btn.dataset.edit);
        if (!u) return;
        editing = { ...u };
        formErr = '';
        draw();
        const panel = $('#user-form-panel', main);
        if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      };
    });

    $$('[data-toggle]', main).forEach((btn) => {
      btn.onclick = async () => {
        const u = (usersData.users || []).find((x) => x.name === btn.dataset.toggle);
        if (!u) return;
        const nextDisabled = !u.disabled;
        const verb = nextDisabled ? 'Disable' : 'Enable';
        if (nextDisabled && !confirm(`${verb} ${u.name}? Any active sessions for ${u.name} will end immediately.`)) return;
        btn.disabled = true;
        try {
          await api.put('/api/admin/users/' + encodeURIComponent(u.name), {
            role: u.role,
            authType: u.authType,
            google: u.google,
            apple: u.apple,
            disabled: nextDisabled,
          });
          if (editing && editing !== 'new' && editing.name === u.name) editing = null;
          await loadUsers();
          auditData = null;
          toast(`${u.name} ${nextDisabled ? 'disabled' : 'enabled'}.`);
          draw();
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      };
    });

    $$('[data-del]', main).forEach((btn) => {
      btn.onclick = async () => {
        const name = btn.dataset.del;
        if (!confirm(`Delete user "${name}" from users.txt? Any active sessions will end immediately.`)) return;
        btn.disabled = true;
        try {
          await api.del('/api/admin/users/' + encodeURIComponent(name));
          if (editing && editing !== 'new' && editing.name === name) editing = null;
          await loadUsers();
          auditData = null;
          toast(`Deleted ${name}.`);
          draw();
        } catch (err) {
          toast(err.message);
          btn.disabled = false;
        }
      };
    });

    const anonBtn = $('#anon-toggle', main);
    if (anonBtn) anonBtn.onclick = async () => {
      const next = !(usersData.anonymous && usersData.anonymous.enabled);
      anonBtn.disabled = true;
      try {
        await api.put('/api/admin/anonymous', { enabled: next });
        await loadUsers();
        await app.refreshMe();
        auditData = null;
        toast(`Guest access ${next ? 'enabled' : 'disabled'}.`);
        draw();
      } catch (err) {
        toast(err.message);
        anonBtn.disabled = false;
      }
    };

    const form = $('#user-form', main);
    if (!form) return;

    const closeForm = () => { editing = null; formErr = ''; draw(); };
    $('#uf-cancel', main).onclick = closeForm;
    $('#uf-cancel-2', main).onclick = closeForm;

    const localBox = $('#uf-local-box', main);
    const oauthBox = $('#uf-oauth-box', main);
    const nameHint = $('#uf-name-hint', main);
    $$('input[name="authType"]', form).forEach((radio) => {
      radio.onchange = () => {
        const isOAuth = radio.value === 'oauth';
        localBox.hidden = isOAuth;
        oauthBox.hidden = !isOAuth;
        nameHint.textContent = isOAuth
          ? 'Must match the user’s Google or Apple email address.'
          : 'No spaces or slashes. For Google/Apple login, use their email address.';
      };
    });

    const pwInput = $('#uf-pw', main);
    const pwToggle = $('#uf-pw-toggle', main);
    if (pwToggle && pwInput) {
      pwToggle.onclick = () => {
        const show = pwInput.type === 'password';
        pwInput.type = show ? 'text' : 'password';
        pwToggle.textContent = show ? 'Hide' : 'Show';
        pwToggle.setAttribute('aria-pressed', String(show));
      };
    }
    const pwGen = $('#uf-pw-gen', main);
    if (pwGen && pwInput) {
      pwGen.onclick = () => {
        pwInput.value = genPassword(16);
        pwInput.type = 'text';
        if (pwToggle) { pwToggle.textContent = 'Hide'; pwToggle.setAttribute('aria-pressed', 'true'); }
        pwInput.focus();
        pwInput.select();
      };
    }

    form.onsubmit = async (e) => {
      e.preventDefault();
      if (saving) return;
      const isNew = editing === 'new';
      const fd = new FormData(form);
      const name = String(fd.get('name') || '').trim();
      const role = String(fd.get('role') || 'reader');
      const authType = String(fd.get('authType') || 'local');
      const password = String(fd.get('password') || '');
      const google = $('#uf-google', form).checked;
      const apple = $('#uf-apple', form).checked;
      const disabled = $('#uf-disabled', form).checked;

      saving = true;
      formErr = '';
      const saveBtn = $('#uf-save', form);
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }
      try {
        if (isNew) {
          await api.post('/api/admin/users', { name, role, authType, password, google, apple, disabled });
          toast(`Created ${name}.`);
        } else {
          await api.put('/api/admin/users/' + encodeURIComponent(editing.name), { role, authType, password, google, apple, disabled });
          toast(`Updated ${editing.name}.`);
        }
        editing = null;
        await loadUsers();
        await app.refreshMe();
        auditData = null;
        draw();
      } catch (err) {
        formErr = err.message || 'Could not save user.';
        // Keep form input values when showing the error.
        if (isNew) {
          editing = 'new';
        } else {
          editing = { ...editing, role, authType, google, apple, disabled };
        }
        draw();
        if (isNew) {
          const ni = $('#uf-name', main);
          if (ni) ni.value = name;
          const ar = $(`input[name="authType"][value="${authType}"]`, main);
          if (ar) { ar.checked = true; ar.dispatchEvent(new Event('change')); }
          const rr = $(`input[name="role"][value="${role}"]`, main);
          if (rr) rr.checked = true;
          const gi = $('#uf-google', main); if (gi) gi.checked = google;
          const ai = $('#uf-apple', main); if (ai) ai.checked = apple;
          const di = $('#uf-disabled', main); if (di) di.checked = disabled;
        }
      } finally {
        saving = false;
      }
    };
  }

  function bindAuditEvents() {
    const refreshBtn = $('#al-refresh', main);
    if (refreshBtn) refreshBtn.onclick = () => loadAudit(false).then(draw);

    const form = $('#al-filters', main);
    if (form) {
      form.onsubmit = (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        auditFilters = {
          category: String(fd.get('category') || ''),
          outcome: String(fd.get('outcome') || ''),
          actor: String(fd.get('actor') || '').trim(),
          q: String(fd.get('q') || '').trim(),
          from: String(fd.get('from') || ''),
          to: String(fd.get('to') || ''),
        };
        loadAudit(false).then(draw);
      };
    }

    const clearBtn = $('#al-clear', main);
    if (clearBtn) clearBtn.onclick = () => {
      auditFilters = { category: '', outcome: '', actor: '', q: '', from: '', to: '' };
      loadAudit(false).then(draw);
    };

    const moreBtn = $('#al-more', main);
    if (moreBtn) moreBtn.onclick = () => loadAudit(true).then(draw);
  }

  draw();
}
