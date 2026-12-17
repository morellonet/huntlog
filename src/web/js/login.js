// Log in with the users file, Google, or Apple, or continue as a guest.
import { api, store } from './api.js';
import { html, $ } from './util.js';

const ERRORS = {
  notallowed: 'That Google account isn’t on the list for this log. Ask the log administrator to add it.',
  expired: 'The login took too long. Try again.',
  cancelled: 'The Google login was cancelled.',
  google: 'The Google login failed. Try again.',
  apple_notallowed: 'That Apple account isn’t on the list for this log. Ask the log administrator to add it.',
  apple_cancelled: 'The Apple login was cancelled.',
  apple: 'The Apple login failed. Try again.',
};

export async function render(main, { app }) {
  const q = new URLSearchParams(location.search);
  const next = q.get('next') && q.get('next').startsWith('/') && !q.get('next').startsWith('//') ? q.get('next') : '/';
  const me = app.me;
  const iconSrc = document.querySelector('.brand img').dataset.large;
  main.innerHTML = html`
  <div class="login">
    <div class="panel">
      <img src="${iconSrc}" alt="" width="88" height="88">
      <div>${me.property?.name ? html`<p class="eyebrow">${me.property.name}</p>` : ''}<h1>Hunt Log</h1></div>
      ${me.user && !me.user.anonymous ? html`<p>Logged in as <strong>${me.user.name}</strong>.</p><p><a class="btn primary" href="/" data-link>Open the log</a></p>` : html`
      ${q.get('error') ? html`<p class="error" role="alert">${ERRORS[q.get('error')] || 'Login failed.'}</p>` : ''}
      ${me.googleEnabled ? html`<a class="btn gbtn" href="/auth/google?next=${encodeURIComponent(next)}">
        <svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.7 13.3l7.9 6.2C12.5 13.6 17.8 9.5 24 9.5z"/><path fill="#4285F4" d="M46.1 24.6c0-1.6-.1-3.1-.4-4.6H24v9h12.4c-.5 2.9-2.2 5.3-4.6 7l7.4 5.7c4.3-4 6.9-9.9 6.9-17.1z"/><path fill="#FBBC05" d="M10.6 28.7c-.5-1.4-.8-3-.8-4.7s.3-3.2.8-4.7l-7.9-6.2C1 16.6 0 20.2 0 24s1 7.4 2.7 10.7l7.9-6z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.4-5.7c-2.1 1.4-4.8 2.2-8.5 2.2-6.2 0-11.5-4.1-13.4-9.8l-7.9 6C6.6 42.6 14.6 48 24 48z"/></svg>
        Continue with Google</a>` : ''}
      ${me.appleEnabled ? html`<a class="btn abtn" href="/auth/apple?next=${encodeURIComponent(next)}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16.37 12.68c-.02-2.16 1.76-3.2 1.84-3.25-1.01-1.47-2.57-1.67-3.12-1.69-1.31-.14-2.58.78-3.25.78-.68 0-1.71-.77-2.82-.74-1.43.02-2.76.84-3.5 2.13-1.51 2.61-.39 6.46 1.06 8.58.72 1.03 1.56 2.19 2.66 2.15 1.08-.04 1.49-.69 2.79-.69 1.3 0 1.67.69 2.8.66 1.16-.02 1.89-1.04 2.58-2.08.83-1.2 1.16-2.38 1.18-2.44-.03-.01-2.2-.84-2.22-3.41zM14.23 6.32c.58-.71.98-1.69.87-2.67-.84.04-1.89.56-2.49 1.26-.53.62-1.01 1.63-.88 2.58.94.07 1.91-.47 2.5-1.17z"/></svg>
        Continue with Apple</a>` : ''}
      ${me.googleEnabled || me.appleEnabled ? html`<div class="or">or</div>` : ''}
      <form id="login" novalidate>
        <div class="field"><label for="l-name">Name</label>
          <input id="l-name" name="name" autocomplete="username" autocapitalize="none" spellcheck="false" required></div>
        <div class="field"><label for="l-pw">Password</label>
          <input id="l-pw" name="password" type="password" autocomplete="current-password" required></div>
        <p class="error" id="l-err" role="alert"></p>
        <button class="btn primary" type="submit">Log in</button>
      </form>
      ${me.anonymousOK ? html`<p><a href="${next}" data-link id="guest">Continue as a guest</a> <span class="hint">(view only)</span></p>` : ''}`}
    </div>
  </div>`.s;

  const form = $('#login', main);
  if (!form) return;
  form.onsubmit = async (e) => {
    e.preventDefault();
    const err = $('#l-err', main);
    err.textContent = '';
    try {
      await api.post('/auth/login', { name: $('#l-name', main).value.trim(), password: $('#l-pw', main).value });
      store.invalidate();
      if ('caches' in window) await caches.delete('hl-data'); // the copies are the previous user's (or anonymous)
      await app.refreshMe();
      app.navigate(next, { replace: true });
      app.warmCache();
    } catch (ex) {
      err.textContent = ex.message;
      $('#l-pw', main).select();
    }
  };
}
