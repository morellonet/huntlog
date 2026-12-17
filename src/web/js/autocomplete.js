// Reusable accessible autocomplete combobox + recent-entry pills.
import { esc, html, raw } from './util.js';

let seq = 0;

function normalize(rawItem) {
  if (typeof rawItem === 'string') {
    const value = rawItem.trim();
    return value ? { value, label: value, meta: '', searchText: value } : null;
  }
  if (!rawItem || !rawItem.value) return null;
  const value = String(rawItem.value).trim();
  if (!value) return null;
  return {
    ...rawItem,
    value,
    label: rawItem.label ? String(rawItem.label) : value,
    meta: rawItem.meta ? String(rawItem.meta) : '',
    searchText: rawItem.searchText ? String(rawItem.searchText) : value,
  };
}

// Word-boundary check against common separators (space, hyphen, slash, quote, parens).
function isBoundary(str, idx) {
  return idx === 0 || /[\s\-_/'(]/.test(str[idx - 1]);
}

function rankMatch(item, q, tokens) {
  const lv = item.value.toLowerCase();
  if (lv === q) return 0;
  if (lv.startsWith(q)) return 1;
  let allAtBoundary = true;
  let inValue = true;
  for (const tok of tokens) {
    const idx = lv.indexOf(tok);
    if (idx < 0) {
      inValue = false;
      allAtBoundary = false;
      break;
    }
    if (!isBoundary(lv, idx)) allAtBoundary = false;
  }
  if (allAtBoundary) return 2;
  if (inValue) return 3;
  return 4;
}

// Case-insensitive multi-token substring match across the entire candidate string.
export function matchItems(items, query) {
  const list = [];
  const seen = new Set();
  for (const r of items || []) {
    const it = normalize(r);
    if (!it) continue;
    const k = it.value.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    list.push(it);
  }
  const q = String(query || '').trim().toLowerCase();
  if (!q) return list;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (!tokens.length) return list;

  const hits = [];
  list.forEach((it, idx) => {
    const hay = it.searchText.toLowerCase();
    if (tokens.every((tok) => hay.includes(tok))) {
      hits.push({ it, rank: rankMatch(it, q, tokens), idx });
    }
  });
  hits.sort((a, b) => a.rank - b.rank || a.idx - b.idx);
  return hits.map((h) => h.it);
}

// Safely highlight every case-insensitive token match inside text.
export function highlightMatch(text, query) {
  const s = String(text ?? '');
  const tokens = [...new Set(String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean))];
  if (!tokens.length || !s) return esc(s);

  const lower = s.toLowerCase();
  const ranges = [];
  for (const tok of tokens) {
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(tok, from);
      if (idx < 0) break;
      ranges.push([idx, idx + tok.length]);
      from = idx + tok.length;
    }
  }
  if (!ranges.length) return esc(s);
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1];
    if (ranges[i][0] <= prev[1]) prev[1] = Math.max(prev[1], ranges[i][1]);
    else merged.push(ranges[i]);
  }
  let out = '';
  let pos = 0;
  for (const [start, end] of merged) {
    if (start > pos) out += esc(s.slice(pos, start));
    out += `<mark>${esc(s.slice(start, end))}</mark>`;
    pos = end;
  }
  if (pos < s.length) out += esc(s.slice(pos));
  return out;
}

export function attachAutocomplete(input, opts = {}) {
  if (!input) return null;
  if (input._ac) {
    input._ac.updateOptions(opts);
    return input._ac;
  }

  let cfg = { maxPills: 6, ...opts };
  const ac = new AbortController();
  const sig = ac.signal;
  const uid = ++seq;
  const listId = `ac-list-${uid}`;

  // Wrap input in .ac-wrap while preserving its place inside .field or .searchrow.
  const wrap = document.createElement('div');
  wrap.className = 'ac-wrap' + (cfg.browseButton ? ' has-toggle' : '');
  input.parentNode.insertBefore(wrap, input);
  wrap.appendChild(input);

  const isTextarea = input.tagName === 'TEXTAREA';
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', listId);
  if (!isTextarea) {
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', 'false');
  }

  let toggleBtn = null;
  const syncToggleBtn = () => {
    wrap.classList.toggle('has-toggle', !!cfg.browseButton);
    if (cfg.browseButton && !toggleBtn) {
      toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'ac-toggle';
      toggleBtn.tabIndex = -1;
      toggleBtn.setAttribute('aria-label', `Browse all ${cfg.label || 'options'}`);
      toggleBtn.setAttribute('aria-expanded', 'false');
      toggleBtn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
      toggleBtn.addEventListener('mousedown', (e) => e.preventDefault(), { signal: sig });
      toggleBtn.addEventListener('click', () => {
        if (isOpen && browsingAll) {
          close();
          return;
        }
        browsingAll = true;
        input.focus();
        open({ forceAll: true });
      }, { signal: sig });
      wrap.appendChild(toggleBtn);
    } else if (!cfg.browseButton && toggleBtn) {
      toggleBtn.remove();
      toggleBtn = null;
    } else if (toggleBtn) {
      toggleBtn.setAttribute('aria-label', `Browse all ${cfg.label || 'options'}`);
    }
  };
  syncToggleBtn();

  const pop = document.createElement('div');
  pop.className = 'ac-pop';
  pop.hidden = true;
  const head = document.createElement('div');
  head.className = 'ac-head';
  head.hidden = true;
  const list = document.createElement('ul');
  list.id = listId;
  list.className = 'ac-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', `${cfg.label || 'Field'} suggestions`);
  const empty = document.createElement('div');
  empty.className = 'ac-empty';
  empty.hidden = true;
  pop.append(head, list, empty);
  wrap.appendChild(pop);

  let ownsPills = false;
  let pillsEl = cfg.pillsContainer || null;
  const ensurePillsEl = () => {
    const target = cfg.pillsContainer || pillsEl;
    if (target && target !== pillsEl) {
      if (ownsPills && pillsEl) pillsEl.remove();
      pillsEl = target;
      ownsPills = false;
    }
    if (!pillsEl) {
      pillsEl = document.createElement('div');
      pillsEl.className = 'ac-pills';
      pillsEl.setAttribute('role', 'group');
      pillsEl.setAttribute('aria-label', `Recent ${cfg.label || 'entries'}`);
      pillsEl.hidden = true;
      wrap.after(pillsEl);
      ownsPills = true;
    }
    return pillsEl;
  };
  ensurePillsEl();

  let isOpen = false;
  let browsingAll = false;
  let selecting = false;
  let activeIdx = -1;
  let rendered = [];
  let pointerInPop = false;

  // Prevent desktop blur before option click fires; allow touch scroll cleanly.
  pop.addEventListener('mousedown', (e) => e.preventDefault(), { signal: sig });
  pop.addEventListener('pointerdown', () => { pointerInPop = true; }, { signal: sig });

  function updateExpanded(openNow) {
    isOpen = openNow;
    pop.hidden = !openNow;
    if (!isTextarea) input.setAttribute('aria-expanded', String(openNow));
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(openNow));
    if (!openNow) {
      browsingAll = false;
      activeIdx = -1;
      input.removeAttribute('aria-activedescendant');
    }
  }

  function positionPop() {
    const rect = input.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    pop.classList.toggle('ac-up', spaceBelow < 220 && spaceAbove > 240);
  }

  function renderPills() {
    const el = ensurePillsEl();
    const rawRecent = typeof cfg.getRecent === 'function' ? (cfg.getRecent(input) || []) : [];
    const seen = new Set();
    const items = [];
    for (const r of rawRecent) {
      const it = normalize(r);
      if (!it) continue;
      const k = it.value.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      items.push(it);
      if (items.length >= (cfg.maxPills ?? 6)) break;
    }
    if (!items.length) {
      el.innerHTML = '';
      el.hidden = true;
      return;
    }
    const cur = input.value.trim().toLowerCase();
    el.hidden = false;
    el.innerHTML = items.map((it, i) => {
      const pressed = cur !== '' && cur === it.value.toLowerCase();
      return html`<button type="button" class="ac-pill" data-ac-pill="${i}" aria-pressed="${String(pressed)}" title="${it.value}">${it.label}</button>`.s;
    }).join('');
    el.querySelectorAll('[data-ac-pill]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chosen = items[+btn.dataset.acPill];
        if (chosen) selectItem(chosen);
      });
    });
  }

  function selectItem(item) {
    selecting = true;
    input.value = item.value;
    close();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    selecting = false;
    cfg.onSelect?.(item);
    renderPills();
  }

  function setActive(idx) {
    const optsEls = list.children;
    if (!optsEls.length) {
      activeIdx = -1;
      input.removeAttribute('aria-activedescendant');
      return;
    }
    if (activeIdx >= 0 && optsEls[activeIdx]) optsEls[activeIdx].setAttribute('aria-selected', 'false');
    activeIdx = idx;
    if (activeIdx < 0 || activeIdx >= optsEls.length) {
      activeIdx = -1;
      input.removeAttribute('aria-activedescendant');
      return;
    }
    const el = optsEls[activeIdx];
    el.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', el.id);
    el.scrollIntoView({ block: 'nearest' });
  }

  function renderList({ forceAll = false } = {}) {
    const rawAll = typeof cfg.getItems === 'function' ? (cfg.getItems(input) || []) : [];
    const allNormalized = [];
    const seen = new Set();
    for (const r of rawAll) {
      const it = normalize(r);
      if (!it) continue;
      const k = it.value.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      allNormalized.push(it);
    }

    const query = (forceAll || browsingAll) ? '' : input.value;
    rendered = matchItems(allNormalized, query);
    const trimmedQ = query.trim();

    if (!rendered.length) {
      list.innerHTML = '';
      list.hidden = true;
      activeIdx = -1;
      input.removeAttribute('aria-activedescendant');
      if (trimmedQ && cfg.emptyText) {
        head.hidden = true;
        empty.textContent = cfg.emptyText;
        empty.hidden = false;
        positionPop();
        updateExpanded(true);
      } else {
        empty.hidden = true;
        head.hidden = true;
        updateExpanded(false);
      }
      return;
    }

    empty.hidden = true;
    if (typeof cfg.browseTitle === 'function') {
      const title = cfg.browseTitle(rendered.length, allNormalized.length, trimmedQ);
      head.textContent = title || '';
      head.hidden = !title;
    } else if (cfg.browseTitle) {
      head.textContent = cfg.browseTitle;
      head.hidden = false;
    } else {
      head.hidden = true;
    }

    list.hidden = false;
    list.innerHTML = rendered.map((it, i) => html`
      <li id="${listId}-opt-${i}" class="ac-opt" role="option" aria-selected="false" data-ac-idx="${i}">
        <span class="ac-label">${raw(highlightMatch(it.label, query))}</span>
        ${it.meta ? html`<span class="ac-meta">${it.meta}</span>` : ''}
      </li>`.s).join('');
    activeIdx = -1;
    input.removeAttribute('aria-activedescendant');
    list.querySelectorAll('[data-ac-idx]').forEach((li) => {
      li.addEventListener('click', () => {
        const item = rendered[+li.dataset.acIdx];
        if (item) selectItem(item);
      });
    });

    positionPop();
    updateExpanded(true);
  }

  function open(optsOpen) {
    renderList(optsOpen);
  }

  function close() {
    if (!isOpen) return;
    updateExpanded(false);
  }

  input.addEventListener('focus', () => {
    renderPills();
    open();
  }, { signal: sig });

  input.addEventListener('click', () => {
    if (!isOpen) open();
  }, { signal: sig });

  input.addEventListener('input', () => {
    if (selecting) return;
    browsingAll = false;
    renderPills();
    open();
  }, { signal: sig });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) { open(); setActive(0); }
      else setActive((activeIdx + 1) % Math.max(1, rendered.length));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) { open(); setActive(Math.max(0, rendered.length - 1)); }
      else setActive(activeIdx <= 0 ? rendered.length - 1 : activeIdx - 1);
      return;
    }
    if (e.key === 'Enter') {
      if (isOpen && activeIdx >= 0 && rendered[activeIdx]) {
        e.preventDefault();
        selectItem(rendered[activeIdx]);
      } else if (isOpen && !cfg.multiline) {
        close();
      }
      return;
    }
    if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        close();
      }
      return;
    }
    if (e.key === 'Tab') {
      close();
    }
  }, { signal: sig });

  input.addEventListener('focusout', (e) => {
    if (e.relatedTarget && wrap.contains(e.relatedTarget)) return;
    setTimeout(() => {
      if (pointerInPop) { pointerInPop = false; return; }
      if (!wrap.contains(document.activeElement)) close();
    }, 120);
  }, { signal: sig });

  document.addEventListener('pointerdown', (e) => {
    if (!wrap.contains(e.target)) {
      pointerInPop = false;
      close();
    }
  }, { signal: sig });

  const handle = {
    refresh() {
      list.setAttribute('aria-label', `${cfg.label || 'Field'} suggestions`);
      if (ownsPills && pillsEl) pillsEl.setAttribute('aria-label', `Recent ${cfg.label || 'entries'}`);
      renderPills();
      if (isOpen) renderList();
    },
    refreshPills() {
      renderPills();
    },
    updateOptions(nextOpts) {
      cfg = { maxPills: 6, ...nextOpts };
      syncToggleBtn();
      ensurePillsEl();
      this.refresh();
    },
    close,
    isConnected() {
      return input.isConnected;
    },
    destroy() {
      ac.abort();
      close();
      if (ownsPills && pillsEl) pillsEl.remove();
      pop.remove();
      if (toggleBtn) toggleBtn.remove();
      if (wrap.parentNode) {
        wrap.parentNode.insertBefore(input, wrap);
        wrap.remove();
      }
      input.removeAttribute('role');
      input.removeAttribute('aria-autocomplete');
      input.removeAttribute('aria-expanded');
      input.removeAttribute('aria-controls');
      input.removeAttribute('aria-activedescendant');
      delete input._ac;
    },
  };

  input._ac = handle;
  renderPills();
  return handle;
}
