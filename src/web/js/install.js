// "Install app": a button in the top bar, with a hint on hover or focus (no
// banner to dismiss). Where the browser offers an install prompt (Android
// Chrome, desktop Chrome/Edge) it's one tap; elsewhere a sheet shows the
// steps for this phone and browser.
import { html, raw, $, icon } from './util.js';

const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let deferred = null; // the browser's install prompt, when it offers one

function platform() {
  const ua = navigator.userAgent;
  const ios = /iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios) {
    if (/crios/i.test(ua)) return 'ios-chrome';
    if (/fxios|edgios|opios/i.test(ua)) return 'ios-other';
    return 'ios-safari';
  }
  if (/android/i.test(ua)) {
    if (/samsungbrowser/i.test(ua)) return 'android-samsung';
    if (/firefox/i.test(ua)) return 'android-firefox';
    return 'android-chrome';
  }
  if (/edg\//i.test(ua) || /chrome/i.test(ua)) return 'desktop-chrome';
  if (/safari/i.test(ua) && !/chrome/i.test(ua)) return 'mac-safari';
  return 'desktop-other';
}

const SHARE = raw('<svg class="share-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M8 7l4-4 4 4M5 11v9h14v-9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>');
const DOTS = raw('<b aria-label="menu">⋮</b>');

function steps(p) {
  switch (p) {
    case 'ios-safari': return [
      html`Tap the <strong>Share</strong> button ${SHARE} in Safari's toolbar (at the bottom of the screen, or at the top on iPad).`,
      html`Scroll down and tap <strong>Add to Home Screen</strong>.`,
      html`Tap <strong>Add</strong>. The deer icon appears on your home screen.`];
    case 'ios-chrome': return [
      html`Tap the <strong>Share</strong> button ${SHARE} at the right end of the address bar.`,
      html`Tap <strong>Add to Home Screen</strong> (scroll down if you don't see it).`,
      html`Tap <strong>Add</strong>.`,
      html`Don't see it? Open <strong>${location.host}</strong> in Safari and follow the Safari steps.`];
    case 'ios-other': return [
      html`Tap the <strong>Share</strong> button ${SHARE}, then <strong>Add to Home Screen</strong>.`,
      html`If that isn't offered, open <strong>${location.host}</strong> in Safari and use Share → <strong>Add to Home Screen</strong>.`];
    case 'android-chrome': return [
      html`Tap the menu ${DOTS} at the top right of Chrome.`,
      html`Tap <strong>Add to Home screen</strong> or <strong>Install app</strong>.`,
      html`Tap <strong>Install</strong>.`];
    case 'android-samsung': return [
      html`Tap the menu <b>☰</b> at the bottom right.`,
      html`Tap <strong>Add page to</strong>, then <strong>Home screen</strong>.`];
    case 'android-firefox': return [
      html`Tap the menu ${DOTS}.`,
      html`Tap <strong>Install</strong> (or <strong>Add to Home screen</strong>).`];
    case 'desktop-chrome': return [
      html`Click the install icon at the right end of the address bar,`,
      html`or open the menu ${DOTS} → <strong>Cast, save and share</strong> → <strong>Install page as app</strong>.`];
    case 'mac-safari': return [
      html`In the menu bar, choose <strong>File</strong> → <strong>Add to Dock</strong>.`];
    default: return [
      html`This browser can't install web apps. Bookmark the page instead, or open <strong>${location.host}</strong> on your phone.`];
  }
}

// Opens the native prompt where available, otherwise the steps sheet.
export async function install() {
  if (deferred) {
    const e = deferred;
    deferred = null;
    e.prompt();
    const r = await e.userChoice.catch(() => null);
    if (r && r.outcome === 'accepted') hideAll();
    return;
  }
  showSteps();
}

function showSteps() {
  const p = platform();
  const ios = p.startsWith('ios');
  const back = document.createElement('div');
  back.className = 'sheet-backdrop';
  const sheet = document.createElement('section');
  sheet.className = 'sheet installsheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-labelledby', 'inst-h');
  const iconSrc = document.querySelector('.brand img').getAttribute('src');
  sheet.innerHTML = html`
    <header><h2 id="inst-h">Install the Hunt Log</h2><button type="button" class="iconbtn" id="inst-close" aria-label="Close">${icon('close')}</button></header>
    <div class="inst-app"><img src="${iconSrc}" alt="" width="56" height="56"><p>Opens full screen from your home screen, like any other app, and loads fast with a weak signal.</p></div>
    <ol class="inst-steps">${steps(p).map((s) => html`<li>${s}</li>`)}</ol>
    ${ios ? html`<p class="hint">The installed app keeps its own login, so log in once more the first time you open it.</p>` : ''}
    <footer><button type="button" class="btn primary" id="inst-ok">Got it</button></footer>`.s;
  const close = () => { back.remove(); sheet.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => e.key === 'Escape' && close();
  back.onclick = close;
  document.addEventListener('keydown', onKey);
  document.body.append(back, sheet);
  $('#inst-close', sheet).onclick = close;
  $('#inst-ok', sheet).onclick = close;
  $('#inst-ok', sheet).focus();
}

function hideAll() {
  const b = document.getElementById('installbtn');
  if (b) b.hidden = true;
}

export function setupInstall() {
  const btn = document.getElementById('installbtn');
  if (standalone()) { hideAll(); return; }
  btn.hidden = false;
  btn.onclick = install;

  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; });
  window.addEventListener('appinstalled', () => { deferred = null; hideAll(); });
}
