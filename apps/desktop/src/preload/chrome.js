'use strict';

const { ipcRenderer, contextBridge } = require('electron');

const IS_LOCAL = location.protocol === 'file:';
const PLATFORM = process.platform;
const IS_MAC = PLATFORM === 'darwin';

const LOGO_20 =
  '<svg width="20" height="20" viewBox="0 0 64 64" fill="none" aria-hidden="true"><circle cx="32" cy="32" r="22" stroke="#4ade80" stroke-width="8"/><circle cx="32" cy="32" r="7" fill="#4ade80"/></svg>';
const LOGO_40 =
  '<svg width="44" height="44" viewBox="0 0 64 64" fill="none" aria-hidden="true"><rect width="64" height="64" rx="17" fill="#0d151f"/><circle cx="32" cy="32" r="20" stroke="#4ade80" stroke-width="7"/><circle cx="32" cy="32" r="6.5" fill="#4ade80"/></svg>';
const CHEVRON_RIGHT =
  '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M5 3l4 4-4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_LINK =
  '<svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M8.5 11.5l3-3M7 13l-1.2 1.2a2.7 2.7 0 01-3.8-3.8L3.8 8.6M13 7l1.2-1.2a2.7 2.7 0 013.8 3.8L16.2 11.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const ICON_RELOAD =
  '<svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M16 10a6 6 0 11-1.8-4.3M16 4.2v3.4h-3.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_EXTERNAL =
  '<svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M8 4.5H4.8A1.3 1.3 0 003.5 5.8v9.4a1.3 1.3 0 001.3 1.3h9.4a1.3 1.3 0 001.3-1.3V12M11.5 3.5h5v5M16.5 3.5l-7 7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_INFO =
  '<svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="6.8" stroke="currentColor" stroke-width="1.6"/><path d="M10 9v4.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="10" cy="6.5" r="1" fill="currentColor"/></svg>';

let latest = null;
let chromeReady = false;
let root = null;
let refs = {};
let drawerBuilt = false;
let advBuilt = false;
let advLoading = false;
let modalKind = null;
let modalReturnFocus = null;
let lastFocus = null;
let toastTimer = null;

// The offline page talks to the main process through this tiny, fixed bridge.
try {
  contextBridge.exposeInMainWorld('humanchatDesktop', {
    getState: () => ipcRenderer.invoke('hc:get-state'),
    retry: () => ipcRenderer.invoke('hc:retry'),
    onStatus: (callback) => {
      if (typeof callback !== 'function') return;
      ipcRenderer.on('hc:status', (_event, state) => {
        try {
          callback(state);
        } catch (_) {}
      });
    },
  });
} catch (_) {}

ipcRenderer.on('hc:status', (_event, state) => {
  latest = state;
  updateChrome();
});
ipcRenderer.on('hc:open-invite', () => openInviteModal());
ipcRenderer.on('hc:open-about', () => openAboutModal());

// ---- root marker + style (runs before the page body is parsed) ----

function stampRoot() {
  const html = document.documentElement;
  if (!html) return false;
  if (!html.classList.contains('hc-platform-' + PLATFORM)) {
    html.classList.add('hc-platform-' + PLATFORM);
    html.classList.add(IS_LOCAL ? 'hc-local' : 'hc-remote');
  }
  if (!document.getElementById('hc-style')) {
    const style = document.createElement('style');
    style.id = 'hc-style';
    let css = '';
    try {
      css = ipcRenderer.sendSync('hc:chrome-css') || '';
    } catch (_) {}
    style.textContent = css;
    (document.head || html).appendChild(style);
  }
  return true;
}

if (!stampRoot()) {
  const observer = new MutationObserver(() => {
    if (stampRoot()) observer.disconnect();
  });
  observer.observe(document, { childList: true, subtree: true });
}

// ---- helpers ----

function setText(node, text) {
  if (node) node.textContent = text == null ? '' : String(text);
}

function abbrev(value, head, tail) {
  const s = String(value || '');
  if (s.length <= head + tail + 1) return s;
  return s.slice(0, head) + '…' + s.slice(s.length - tail);
}

function showToast(text) {
  if (!refs.toast) return;
  setText(refs.toast, text);
  refs.toast.classList.add('hc-show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (refs.toast) refs.toast.classList.remove('hc-show');
  }, 2200);
}

// ---- chrome skeleton ----

function buildChrome() {
  if (chromeReady || !document.body) return;
  chromeReady = true;
  root = document.createElement('div');
  root.id = 'hc-root';
  root.dataset.menu = 'closed';
  root.innerHTML =
    '<header id="hc-titlebar">' +
    '  <div id="hc-brand" aria-hidden="true">' +
    '    <span id="hc-brand-mark">' + LOGO_20 + '</span>' +
    '    <span id="hc-brand-name">humanchat</span>' +
    '  </div>' +
    '  <button id="hc-menu-btn" type="button" aria-label="Open menu" aria-haspopup="dialog" aria-expanded="false" aria-controls="hc-drawer" title="Menu">' +
    '    <svg width="17" height="17" viewBox="0 0 17 17" fill="none" aria-hidden="true"><path d="M2.5 4.5h12M2.5 8.5h12M2.5 12.5h12" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>' +
    '  </button>' +
    '</header>' +
    '<div id="hc-scrim" hidden></div>' +
    '<div id="hc-modal" hidden></div>' +
    '<div id="hc-toast" role="status" aria-live="polite"></div>';
  document.body.appendChild(root);

  refs.menuBtn = root.querySelector('#hc-menu-btn');
  refs.scrim = root.querySelector('#hc-scrim');
  refs.modal = root.querySelector('#hc-modal');
  refs.toast = root.querySelector('#hc-toast');

  refs.menuBtn.addEventListener('click', openDrawer);
  refs.scrim.addEventListener('click', () => closeDrawer());
  document.addEventListener('keydown', onGlobalKeydown, true);

  ipcRenderer
    .invoke('hc:get-state')
    .then((state) => {
      if (state) {
        latest = state;
        updateChrome();
      }
    })
    .catch(() => {});
}

// ---- drawer (built on first open so the first screen stays clean) ----

function actionButton(action, icon, title, sub, trail) {
  return (
    '<button class="hc-action" type="button" data-action="' + action + '">' +
    '<span class="hc-action-icon" aria-hidden="true">' + icon + '</span>' +
    '<span class="hc-action-copy"><span class="hc-action-title">' + title + '</span>' +
    '<span class="hc-action-sub">' + sub + '</span></span>' +
    '<span class="hc-action-trail">' + (trail || CHEVRON_RIGHT) + '</span>' +
    '</button>'
  );
}

function ensureDrawer() {
  if (drawerBuilt || !root) return;
  drawerBuilt = true;
  const drawer = document.createElement('aside');
  drawer.id = 'hc-drawer';
  drawer.setAttribute('role', 'dialog');
  drawer.setAttribute('aria-modal', 'true');
  drawer.setAttribute('aria-label', 'Menu');
  drawer.hidden = true;
  drawer.innerHTML =
    '<div id="hc-drawer-head">' +
    '  <div>' +
    '    <div class="hc-eyebrow">Menu</div>' +
    '    <div class="hc-drawer-title">humanchat</div>' +
    '  </div>' +
    '  <button id="hc-close-btn" type="button" aria-label="Close menu" title="Close">' +
    '    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 3.5l9 9m0-9l-9 9" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>' +
    '  </button>' +
    '</div>' +
    '<div id="hc-drawer-scroll">' +
    '  <div id="hc-conn-card" data-state="connecting" data-testid="hc-conn-card">' +
    '    <span class="hc-conn-dot" aria-hidden="true"></span>' +
    '    <div class="hc-conn-copy">' +
    '      <div id="hc-conn-title">Connecting…</div>' +
    '      <div id="hc-conn-sub">Checking the connection</div>' +
    '    </div>' +
    '  </div>' +
    '  <div id="hc-actions">' +
    actionButton('invite', ICON_LINK, 'Enter invite link', 'Open an invite a friend sent you', '') +
    actionButton('reload', ICON_RELOAD, 'Reload', 'Refresh this window', '<kbd>' + (IS_MAC ? '⌘R' : 'Ctrl R') + '</kbd>') +
    actionButton('browser', ICON_EXTERNAL, 'Open in browser', 'Continue in your default browser', '') +
    actionButton('about', ICON_INFO, 'About humanchat', 'Version, platform, diagnostics', '') +
    '  </div>' +
    '  <div id="hc-advanced">' +
    '    <button id="hc-adv-toggle" type="button" aria-expanded="false" aria-controls="hc-adv-body" data-testid="hc-adv-toggle">' +
    '      <span class="hc-adv-label"><span class="hc-adv-title">Advanced</span><span class="hc-adv-hint">For the curious</span></span>' +
    '      <svg class="hc-chev" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M3 5l4 4 4-4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
    '    </button>' +
    '    <div id="hc-adv-body" hidden></div>' +
    '  </div>' +
    '</div>' +
    '<div id="hc-drawer-foot">' +
    '  <span id="hc-version">humanchat</span>' +
    '  <span class="hc-foot-dot" aria-hidden="true">·</span>' +
    '  <span>Every human here was vouched for.</span>' +
    '</div>';

  root.insertBefore(drawer, refs.modal);

  refs.drawer = drawer;
  refs.closeBtn = drawer.querySelector('#hc-close-btn');
  refs.actions = drawer.querySelector('#hc-actions');
  refs.connCard = drawer.querySelector('#hc-conn-card');
  refs.connTitle = drawer.querySelector('#hc-conn-title');
  refs.connSub = drawer.querySelector('#hc-conn-sub');
  refs.advToggle = drawer.querySelector('#hc-adv-toggle');
  refs.advBody = drawer.querySelector('#hc-adv-body');
  refs.version = drawer.querySelector('#hc-version');

  refs.closeBtn.addEventListener('click', () => closeDrawer());
  refs.actions.addEventListener('click', onActionClick);
  refs.advToggle.addEventListener('click', toggleAdvanced);

  updateChrome();
}

function openDrawer() {
  ensureDrawer();
  if (!root || root.dataset.menu === 'open') return;
  lastFocus = document.activeElement;
  refs.scrim.hidden = false;
  refs.drawer.hidden = false;
  root.dataset.menu = 'open';
  refs.menuBtn.setAttribute('aria-expanded', 'true');
  // Force a frame so the slide-in transition runs.
  void refs.drawer.offsetWidth;
  refs.scrim.classList.add('hc-open');
  refs.drawer.classList.add('hc-open');
  setTimeout(() => {
    if (root && root.dataset.menu === 'open' && modalKind === null && refs.closeBtn) {
      try {
        refs.closeBtn.focus({ preventScroll: true });
      } catch (_) {}
    }
  }, 40);
}

function closeDrawer(restoreFocus) {
  if (!drawerBuilt || !root || root.dataset.menu !== 'open') return;
  closeModal(true);
  root.dataset.menu = 'closed';
  refs.menuBtn.setAttribute('aria-expanded', 'false');
  refs.scrim.classList.remove('hc-open');
  refs.drawer.classList.remove('hc-open');
  setTimeout(() => {
    if (!root || root.dataset.menu !== 'open') {
      if (refs.scrim) refs.scrim.hidden = true;
      if (refs.drawer) refs.drawer.hidden = true;
    }
  }, 260);
  if (restoreFocus !== false) {
    const target = lastFocus && document.contains(lastFocus) ? lastFocus : refs.menuBtn;
    try {
      target.focus({ preventScroll: true });
    } catch (_) {}
  }
}

function onActionClick(ev) {
  const btn = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
  if (!btn) return;
  const action = btn.dataset.action;
  if (action === 'invite') {
    openInviteModal();
  } else if (action === 'about') {
    openAboutModal();
  } else if (action === 'reload') {
    closeDrawer(false);
    ipcRenderer.invoke('hc:reload').catch(() => {});
  } else if (action === 'browser') {
    closeDrawer(false);
    ipcRenderer
      .invoke('hc:open-external', 'browser')
      .then((res) => {
        if (res && res.ok) showToast('Opened in your browser');
      })
      .catch(() => {});
  }
}

// ---- advanced (lazy) ----

function toggleAdvanced() {
  if (!advBuilt) buildAdvanced();
  const body = refs.advBody;
  const willOpen = body.hidden;
  body.hidden = !willOpen;
  refs.advToggle.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  refs.advToggle.classList.toggle('hc-open', willOpen);
  if (willOpen && !advLoading) loadAdvanced();
}

function buildAdvanced() {
  advBuilt = true;
  const inner = document.createElement('div');
  inner.id = 'hc-adv-inner';
  inner.dataset.testid = 'hc-adv-inner';
  inner.innerHTML =
    '<p class="hc-adv-note">Under the hood of humanchat. Nothing here is needed to chat.</p>' +
    '<section class="hc-adv-card">' +
    '  <div class="hc-adv-card-head"><h3>Fork commitments</h3><span class="hc-pill" id="hc-forks-count">…</span></div>' +
    '  <p class="hc-adv-desc">A public, pseudonym-free list. Anyone may fork or verify it.</p>' +
    '  <div class="hc-adv-rows" id="hc-forks-rows"><div class="hc-adv-empty">Loading…</div></div>' +
    '  <button class="hc-linkbtn" type="button" data-ext="forks">Open raw list <span aria-hidden="true">↗</span></button>' +
    '</section>' +
    '<section class="hc-adv-card">' +
    '  <div class="hc-adv-card-head"><h3>Verification keys</h3><span class="hc-pill" id="hc-keys-count">…</span></div>' +
    '  <p class="hc-adv-desc">Public keys for signed passes.</p>' +
    '  <div class="hc-adv-rows" id="hc-keys-rows"><div class="hc-adv-empty">Loading…</div></div>' +
    '  <button class="hc-linkbtn" type="button" data-ext="keys">Open raw keys <span aria-hidden="true">↗</span></button>' +
    '</section>';
  refs.advBody.appendChild(inner);
  refs.forksCount = inner.querySelector('#hc-forks-count');
  refs.forksRows = inner.querySelector('#hc-forks-rows');
  refs.keysCount = inner.querySelector('#hc-keys-count');
  refs.keysRows = inner.querySelector('#hc-keys-rows');
  inner.addEventListener('click', (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest('[data-ext]') : null;
    if (!btn) return;
    ipcRenderer
      .invoke('hc:open-external', btn.dataset.ext)
      .then((res) => {
        if (res && res.ok) showToast('Opened in your browser');
      })
      .catch(() => {});
  });
}

function emptyRow(text) {
  const div = document.createElement('div');
  div.className = 'hc-adv-empty';
  div.textContent = text;
  return div;
}

function loadAdvanced() {
  advLoading = true;
  Promise.all([
    ipcRenderer.invoke('hc:advanced', 'forks').catch(() => ({ ok: false, message: 'Unavailable while offline.' })),
    ipcRenderer.invoke('hc:advanced', 'keys').catch(() => ({ ok: false, message: 'Unavailable while offline.' })),
  ]).then(([forks, keys]) => {
    advLoading = false;
    renderForks(forks);
    renderKeys(keys);
  });
}

function renderForks(res) {
  const rows = refs.forksRows;
  const count = refs.forksCount;
  if (!rows || !count) return;
  rows.textContent = '';
  if (!res || !res.ok) {
    count.textContent = '—';
    rows.appendChild(emptyRow((res && res.message) || 'Unavailable while offline.'));
    return;
  }
  const data = res.data || { total: 0, entries: [] };
  count.textContent = String(data.total);
  if (!data.entries.length) {
    rows.appendChild(emptyRow('No commitments yet.'));
    return;
  }
  for (const item of data.entries) {
    const row = document.createElement('div');
    row.className = 'hc-adv-row';
    const code = document.createElement('code');
    code.textContent = abbrev(item.commitment, 8, 6);
    code.title = item.commitment;
    const date = document.createElement('span');
    date.className = 'hc-adv-date';
    date.textContent = item.created;
    const status = document.createElement('span');
    status.className = 'hc-adv-status hc-status-' + item.status;
    status.textContent = item.status;
    row.append(code, date, status);
    rows.appendChild(row);
  }
  if (data.total > data.entries.length) {
    rows.appendChild(emptyRow('+ ' + (data.total - data.entries.length) + ' more in the raw list'));
  }
}

function renderKeys(res) {
  const rows = refs.keysRows;
  const count = refs.keysCount;
  if (!rows || !count) return;
  rows.textContent = '';
  if (!res || !res.ok) {
    count.textContent = '—';
    rows.appendChild(emptyRow((res && res.message) || 'Unavailable while offline.'));
    return;
  }
  const keys = (res.data && res.data.keys) || [];
  count.textContent = String(keys.length);
  if (!keys.length) {
    rows.appendChild(emptyRow('No keys published yet.'));
    return;
  }
  for (const key of keys) {
    const row = document.createElement('div');
    row.className = 'hc-adv-row';
    const code = document.createElement('code');
    code.textContent = key.kid || 'key';
    code.title = key.kid || '';
    const date = document.createElement('span');
    date.className = 'hc-adv-date';
    date.textContent = [key.alg, key.crv].filter(Boolean).join(' · ') || key.kty || '';
    const status = document.createElement('span');
    status.className = 'hc-adv-status hc-status-key';
    status.textContent = abbrev(key.x, 6, 4);
    status.title = key.x;
    row.append(code, date, status);
    rows.appendChild(row);
  }
}

// ---- status ----

function updateChrome() {
  if (!chromeReady || !latest || !drawerBuilt) return;
  const s = latest;
  let state = 'connecting';
  if (s.status === 'online') state = 'online';
  else if (s.status === 'offline') state = 'offline';
  else if (s.status === 'retrying') state = 'retrying';
  else if (s.status === 'tor-required') state = 'tor-required';
  refs.connCard.dataset.state = state;
  if (state === 'online') {
    setText(refs.connTitle, 'Connected');
    setText(refs.connSub, s.transport === 'tor' ? s.host + ' · Tor' : s.host);
  } else if (state === 'tor-required') {
    setText(refs.connTitle, 'Tor is required');
    setText(refs.connSub, 'Start Tor, then try again');
  } else if (state === 'connecting') {
    setText(refs.connTitle, 'Connecting…');
    setText(refs.connSub, s.host);
  } else if (state === 'retrying') {
    setText(refs.connTitle, 'Reconnecting…');
    setText(refs.connSub, s.host);
  } else {
    setText(refs.connTitle, "Can't reach humanchat");
    setText(refs.connSub, 'Trying again automatically');
  }
  if (refs.version) setText(refs.version, s.version ? 'v' + s.version : 'humanchat');
}

// ---- modals ----

function openModal(kind, build) {
  ensureDrawer();
  closeModal(true);
  modalKind = kind;
  modalReturnFocus = document.activeElement;
  refs.modal.textContent = '';
  const card = document.createElement('div');
  card.className = 'hc-modal-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.tabIndex = -1;
  build(card);
  refs.modal.appendChild(card);
  refs.modal.hidden = false;
  void refs.modal.offsetWidth;
  refs.modal.classList.add('hc-open');
  refs.drawer.setAttribute('inert', '');
  refs.modalCard = card;
  return card;
}

function closeModal(silent) {
  if (modalKind === null || !refs.modal) return;
  modalKind = null;
  refs.modal.classList.remove('hc-open');
  refs.modal.hidden = true;
  if (refs.drawer) refs.drawer.removeAttribute('inert');
  refs.modalCard = null;
  if (silent !== true) {
    const target = modalReturnFocus && document.contains(modalReturnFocus) ? modalReturnFocus : refs.closeBtn;
    try {
      if (target) target.focus({ preventScroll: true });
    } catch (_) {}
  }
  modalReturnFocus = null;
}

function setModalMsg(node, text, bad) {
  if (!node) return;
  node.textContent = text || '';
  node.classList.toggle('hc-bad', !!bad);
}

function openInviteModal() {
  const card = openModal('invite', (el) => {
    el.innerHTML =
      '<div class="hc-modal-head">' +
      '  <div class="hc-eyebrow">Invite</div>' +
      '  <h2 class="hc-modal-title">You were invited.</h2>' +
      '  <p class="hc-modal-desc">Paste the invite link a friend sent you.</p>' +
      '</div>' +
      '<form class="hc-modal-form" id="hc-invite-form" novalidate>' +
      '  <label class="hc-sr" for="hc-invite-input">Invite link or code</label>' +
      '  <input id="hc-invite-input" data-testid="hc-invite-input" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="humanchat.fyi/v/…" aria-describedby="hc-invite-msg">' +
      '  <p id="hc-invite-msg" class="hc-modal-msg" role="status" aria-live="polite"></p>' +
      '  <div class="hc-modal-actions">' +
      '    <button id="hc-invite-submit" class="hc-btn hc-btn-primary" type="submit" data-testid="hc-invite-submit">Open invite</button>' +
      '    <button id="hc-invite-cancel" class="hc-btn hc-btn-ghost" type="button">Cancel</button>' +
      '  </div>' +
      '</form>';
  });
  const input = card.querySelector('#hc-invite-input');
  const msg = card.querySelector('#hc-invite-msg');
  const form = card.querySelector('#hc-invite-form');
  const submit = card.querySelector('#hc-invite-submit');
  card.querySelector('#hc-invite-cancel').addEventListener('click', () => closeModal());
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const value = input.value;
    if (!value.trim()) {
      setModalMsg(msg, 'Paste the invite link a friend sent you.', true);
      try {
        input.focus();
      } catch (_) {}
      return;
    }
    submit.disabled = true;
    const label = submit.textContent;
    submit.textContent = 'Opening…';
    ipcRenderer
      .invoke('hc:open-invite', value)
      .then((res) => {
        if (res && res.ok) {
          setModalMsg(msg, 'Opening your invite…', false);
        } else {
          submit.disabled = false;
          submit.textContent = label;
          setModalMsg(msg, (res && res.message) || 'That invite link did not work.', true);
          try {
            input.focus();
            input.select();
          } catch (_) {}
        }
      })
      .catch(() => {
        submit.disabled = false;
        submit.textContent = label;
        setModalMsg(msg, 'Could not open that invite. Try again.', true);
      });
  });
  setTimeout(() => {
    try {
      input.focus({ preventScroll: true });
    } catch (_) {}
  }, 40);
}

function openAboutModal() {
  const render = (s) => {
    const card = openModal('about', (el) => {
      el.innerHTML =
        '<div class="hc-about-top">' +
        '  <span class="hc-about-mark">' + LOGO_40 + '</span>' +
        '  <div>' +
        '    <div class="hc-eyebrow">About</div>' +
        '    <h2 class="hc-modal-title">humanchat</h2>' +
        '    <p class="hc-modal-desc">Humans chat with humans. Every human here was vouched for.</p>' +
        '  </div>' +
        '</div>' +
        '<dl class="hc-about-grid" id="hc-about-grid"></dl>' +
        '<p class="hc-about-note">A passkey proves a device and its owner\'s check, not that someone is a unique person.</p>' +
        '<div class="hc-modal-actions">' +
        '  <button id="hc-about-copy" class="hc-btn hc-btn-primary" type="button">Copy diagnostics</button>' +
        '  <button id="hc-about-close" class="hc-btn hc-btn-ghost" type="button">Close</button>' +
        '</div>' +
        '<p id="hc-about-msg" class="hc-modal-msg" role="status" aria-live="polite"></p>';
    });
    const grid = card.querySelector('#hc-about-grid');
    let connection = 'Not connected';
    if (s.status === 'online') connection = s.transport === 'tor' ? 'Connected via Tor' : 'Connected';
    else if (s.status === 'tor-required') connection = 'Tor required';
    const rows = [
      ['Version', s.version ? 'v' + s.version : '—'],
      ['Device', [s.platformLabel, s.arch].filter(Boolean).join(' · ') || '—'],
      ['Server', s.host || 'humanchat.fyi'],
      ['Engine', s.electron ? 'Electron ' + s.electron : '—'],
      ['Connection', connection],
    ];
    for (const [label, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      grid.append(dt, dd);
    }
    const msg = card.querySelector('#hc-about-msg');
    const copyBtn = card.querySelector('#hc-about-copy');
    card.querySelector('#hc-about-close').addEventListener('click', () => closeModal());
    copyBtn.addEventListener('click', () => {
      ipcRenderer
        .invoke('hc:copy-diagnostics')
        .then((res) => {
          if (res && res.ok) {
            setModalMsg(msg, 'Diagnostics copied.', false);
            copyBtn.textContent = 'Copied';
            setTimeout(() => {
              copyBtn.textContent = 'Copy diagnostics';
            }, 1600);
          } else {
            setModalMsg(msg, 'Could not copy diagnostics.', true);
          }
        })
        .catch(() => setModalMsg(msg, 'Could not copy diagnostics.', true));
    });
    setTimeout(() => {
      try {
        copyBtn.focus({ preventScroll: true });
      } catch (_) {}
    }, 40);
  };
  if (latest) {
    render(latest);
  } else {
    ipcRenderer
      .invoke('hc:get-state')
      .then((s) => render(s || {}))
      .catch(() => render({}));
  }
}

// ---- keyboard / focus ----

function activeContainer() {
  if (modalKind !== null && refs.modalCard) return refs.modalCard;
  if (drawerBuilt && root && root.dataset.menu === 'open') return refs.drawer;
  return null;
}

function focusables(container) {
  const nodes = container.querySelectorAll(
    'button:not([disabled]):not([hidden]), input:not([disabled]):not([hidden]), a[href], [tabindex]:not([tabindex="-1"])'
  );
  const list = [];
  for (const node of nodes) {
    if (node.hidden) continue;
    if (node.offsetParent !== null || node === document.activeElement) list.push(node);
  }
  return list;
}

function onGlobalKeydown(ev) {
  const container = activeContainer();
  if (!container) return;
  if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    if (modalKind !== null) closeModal();
    else closeDrawer();
    return;
  }
  if (ev.key === 'Tab') {
    const list = focusables(container);
    if (!list.length) {
      ev.preventDefault();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement;
    if (ev.shiftKey) {
      if (active === first || !container.contains(active)) {
        ev.preventDefault();
        last.focus();
      }
    } else if (active === last || !container.contains(active)) {
      ev.preventDefault();
      first.focus();
    }
    ev.stopPropagation();
  }
}

// ---- boot ----

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', buildChrome, { once: true });
} else {
  buildChrome();
}

// ---- chat hand-off to the torrent+Tor bridge (no UI) ----
// Capture phase so the text is read before the page clears the input.
if (!IS_LOCAL) {
  document.addEventListener(
    'submit',
    (event) => {
      try {
        const form = event.target;
        if (!form || form.id !== 'chat-form') return;
        const input = document.getElementById('chat-input');
        const text = input && typeof input.value === 'string' ? input.value : '';
        if (!text.trim() || input.disabled) return;
        ipcRenderer.send('hc:rails-handoff', { kind: 'message', text: text.slice(0, 65536) });
      } catch (_) {}
    },
    true
  );
}
