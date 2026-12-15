'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  shell,
  session,
  screen,
  clipboard,
  powerMonitor,
  nativeTheme,
} = require('electron');
const lib = require('./lib');
const tor = require('./tor');
const rails = require('./rails');
const chatbridge = require('./chatbridge');

const APP_NAME = 'humanchat';
const ORIGIN = lib.normalizeOrigin(process.env.HUMANCHAT_ORIGIN);
const HOST = lib.hostOf(ORIGIN);
const IS_LOOPBACK = lib.isLoopbackOrigin(ORIGIN);
const REQUIRES_TOR = !IS_LOOPBACK;
const TOR_SOCKS = tor.socksAddress();
const IS_MAC = process.platform === 'darwin';
const TEAM_ID = '38DS45YWYM';
const BUNDLE_ID = 'fyi.humanchat.desktop';
// The app's own default keychain group. It works for a Developer ID signed app
// without a restricted keychain-access-groups entitlement (which would require a
// provisioning profile and makes launchd reject the bundle when absent).
const WEBAUTHN_GROUP = TEAM_ID + '.' + BUNDLE_ID;
const RETRY_MS = lib.clampInt(process.env.HUMANCHAT_RETRY_MS, 3000, 200, 60000);
const PROBE_TIMEOUT_MS = lib.clampInt(process.env.HUMANCHAT_PROBE_TIMEOUT_MS, 4500, 250, 20000);
const OFFLINE_HTML = path.join(__dirname, '..', 'renderer', 'offline.html');
const OFFLINE_URL = pathToFileURL(OFFLINE_HTML).href;
const PRELOAD = path.join(__dirname, '..', 'preload', 'chrome.js');
const CHROME_CSS_PATH = path.join(__dirname, '..', 'assets', 'chrome.css');

if (process.env.HUMANCHAT_USER_DATA) {
  try {
    app.setPath('userData', path.resolve(process.env.HUMANCHAT_USER_DATA));
  } catch (_) {}
}
app.setName(APP_NAME);

const VERSION = app.getVersion();

let win = null;
let chromeCss = '';
let mode = 'starting'; // starting | loading | remote | offline
let netStatus = 'connecting'; // connecting | online | offline | retrying
let attempt = 0;
let lastError = null;
let retryTimer = null;
let retryAt = 0;
let checking = null;
let pendingUrl = ORIGIN + '/';
let currentRemoteUrl = null;
let showingOfflineFile = false;
let stateSaveTimer = null;
let appSession = null;
let torUsable = !REQUIRES_TOR;
let railsStatus = null;
let railsLoading = false;

function transportLabel() {
  if (!REQUIRES_TOR) return 'local';
  if (mode === 'tor-required' || netStatus === 'tor-required') return 'tor-required';
  return 'tor';
}

function snapshot() {
  return {
    status: netStatus,
    host: HOST,
    origin: ORIGIN,
    attempt,
    retryInMs: retryTimer ? Math.max(0, retryAt - Date.now()) : 0,
    error: lastError,
    version: VERSION,
    electron: process.versions.electron,
    platform: process.platform,
    platformLabel: lib.platformLabel(process.platform),
    arch: process.arch,
    packaged: app.isPackaged,
    remote: mode === 'remote' && currentRemoteUrl ? currentRemoteUrl : null,
    transport: transportLabel(),
    torSocks: REQUIRES_TOR ? TOR_SOCKS : null,
    torRequired: REQUIRES_TOR && (mode === 'tor-required' || netStatus === 'tor-required'),
    rails: railsStatus,
  };
}

function trusted(event) {
  return !!(win && !win.isDestroyed() && event && event.sender === win.webContents);
}

function broadcast() {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('hc:status', snapshot());
  } catch (_) {}
}

function clearRetry() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  retryAt = 0;
}

function scheduleRetry() {
  clearRetry();
  if (!win || win.isDestroyed()) return;
  if (mode === 'remote' || mode === 'loading') return;
  retryAt = Date.now() + RETRY_MS;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    retryAt = 0;
    checkNow();
  }, RETRY_MS);
  broadcast();
}

function showOfflineShell() {
  if (!win || win.isDestroyed()) return;
  if (showingOfflineFile) return;
  showingOfflineFile = true;
  win.loadFile(OFFLINE_HTML).catch(() => {});
}

function sessionProxyResolution(url) {
  if (!appSession) return Promise.resolve('');
  return appSession.resolveProxy(url).catch(() => '');
}

function hasDirectFallback(resolved) {
  return /(?:^|[;\s])DIRECT(?:$|[;\s])/i.test(String(resolved || ''));
}

async function forceTorProxy() {
  if (!appSession) appSession = session.fromPartition('persist:humanchat');
  const ses = appSession;
  const proxyRules = tor.socksUrl();
  try {
    await ses.setProxy({
      mode: 'fixed_servers',
      proxyRules,
      proxyBypassRules: '<-loopback>',
    });
  } catch (_) {
    return { ok: false, error: 'proxy-not-applied' };
  }
  const resolved = await sessionProxyResolution(ORIGIN + '/');
  const wanted = 'SOCKS5 ' + TOR_SOCKS;
  const text = String(resolved || '');
  if (text.indexOf(wanted) < 0 || hasDirectFallback(text)) {
    return { ok: false, error: 'proxy-not-applied' };
  }
  return { ok: true };
}

async function prepareTransport() {
  if (!REQUIRES_TOR) {
    torUsable = true;
    if (appSession) {
      try {
        await appSession.setProxy({ mode: 'direct' });
      } catch (_) {}
    }
    return { ok: true, kind: 'local' };
  }
  // Lock the browser session to Tor before any Tor or network check runs.
  const proxy = await forceTorProxy();
  if (!proxy.ok) {
    torUsable = false;
    return { ok: false, kind: 'tor-required', error: proxy.error };
  }
  const torRes = await tor.ensureTor({ userDataDir: app.getPath('userData') });
  if (!torRes.ok) {
    torUsable = false;
    return { ok: false, kind: 'tor-required', error: torRes.error };
  }
  // Re-check the resolved proxy right before dialing.
  const resolved = await sessionProxyResolution(ORIGIN + '/');
  const wanted = 'SOCKS5 ' + TOR_SOCKS;
  if (String(resolved || '').indexOf(wanted) < 0 || hasDirectFallback(resolved)) {
    torUsable = false;
    return { ok: false, kind: 'tor-required', error: 'proxy-not-applied' };
  }
  torUsable = true;
  return { ok: true, kind: 'tor' };
}

async function refreshRailsStatus() {
  if (railsLoading) return railsStatus;
  railsLoading = true;
  try {
    const res = await rails.status(app.getPath('userData'));
    railsStatus = res && res.ok ? res.data : null;
  } catch (_) {
    railsStatus = null;
  } finally {
    railsLoading = false;
  }
  broadcast();
  return railsStatus;
}

async function probe() {
  if (!appSession) return { ok: false, error: { code: 'ERR_FAILED' } };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await appSession.fetch(ORIGIN + '/?hc_probe=' + Date.now(), {
      method: 'GET',
      cache: 'no-store',
      redirect: 'follow',
      signal: controller.signal,
    });
    try {
      if (res && res.body) await res.body.cancel();
    } catch (_) {}
    if (res && typeof res.status === 'number') return { ok: true };
    return { ok: false, error: { code: 'ERR_EMPTY_RESPONSE' } };
  } catch (err) {
    if (controller.signal.aborted) return { ok: false, error: { code: 'ERR_TIMED_OUT' } };
    return { ok: false, error: err || { code: 'ERR_FAILED' } };
  } finally {
    clearTimeout(timer);
  }
}

function loadRemote(url) {
  if (REQUIRES_TOR && !torUsable) {
    refuseTorRequired();
    return;
  }
  const safe = lib.isSameOriginUrl(url, ORIGIN) ? url : ORIGIN + '/';
  pendingUrl = safe;
  if (!win || win.isDestroyed()) return;
  clearRetry();
  mode = 'loading';
  netStatus = 'connecting';
  lastError = null;
  showingOfflineFile = false;
  broadcast();
  win.loadURL(safe).catch(() => {
    // did-fail-load handles the transition to the offline shell.
  });
}

function refuseTorRequired() {
  if (!win || win.isDestroyed()) return;
  torUsable = false;
  currentRemoteUrl = null;
  mode = 'tor-required';
  netStatus = 'tor-required';
  attempt += 1;
  lastError = lib.torRequiredError();
  showOfflineShell();
  scheduleRetry();
  broadcast();
}

function failToOffline(err, failedUrl) {
  if (!win || win.isDestroyed()) return;
  if (failedUrl && lib.isSameOriginUrl(failedUrl, ORIGIN)) {
    pendingUrl = failedUrl;
  }
  currentRemoteUrl = null;
  const wasOffline = mode === 'offline';
  mode = 'offline';
  netStatus = 'offline';
  attempt += 1;
  lastError = lib.humanizeNetError(err, HOST);
  const alreadyOnOffline = showingOfflineFile;
  showOfflineShell();
  if (alreadyOnOffline && wasOffline) {
    // The offline page is already on screen; ask it to refresh from state.
  }
  scheduleRetry();
  broadcast();
}

function checkNow() {
  if (!win || win.isDestroyed()) return Promise.resolve(snapshot());
  if (mode === 'remote') return Promise.resolve(snapshot());
  if (checking) return checking;
  clearRetry();
  retryAt = 0;
  checking = (async () => {
    netStatus = attempt > 0 ? 'retrying' : 'connecting';
    broadcast();
    const transport = await prepareTransport();
    if (!transport.ok) {
      checking = null;
      if (mode === 'remote' || mode === 'loading') return snapshot();
      refuseTorRequired();
      return snapshot();
    }
    const result = await probe();
    checking = null;
    if (result.ok) {
      attempt = 0;
      lastError = null;
      if (!railsStatus && !railsLoading) {
        refreshRailsStatus().catch(() => {});
      }
      loadRemote(pendingUrl);
      return snapshot();
    }
    if (mode === 'remote' || mode === 'loading') return snapshot();
    mode = 'offline';
    netStatus = 'offline';
    attempt += 1;
    lastError = lib.humanizeNetError(result.error, HOST);
    showOfflineShell();
    scheduleRetry();
    broadcast();
    return snapshot();
  })();
  return checking;
}

function openInviteTarget(url) {
  pendingUrl = url;
  if (mode === 'remote' || mode === 'loading') {
    loadRemote(url);
  } else {
    clearRetry();
    checkNow();
  }
  focusWindow();
}

function reloadAction() {
  if (mode === 'remote' && win && !win.isDestroyed()) {
    win.webContents.reload();
  } else {
    clearRetry();
    checkNow();
  }
}

function goHome() {
  pendingUrl = ORIGIN + '/';
  if (mode === 'remote' || mode === 'loading') loadRemote(ORIGIN + '/');
  else {
    clearRetry();
    checkNow();
  }
}

function focusWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ---- window state ----

function windowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  if (process.env.HUMANCHAT_RESET_WINDOW_STATE === '1') return null;
  try {
    const raw = JSON.parse(fs.readFileSync(windowStatePath(), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const width = lib.clampInt(raw.width, 1120, 360, 6000);
    const height = lib.clampInt(raw.height, 780, 620, 4000);
    const maximized = !!raw.maximized;
    if (typeof raw.x === 'number' && typeof raw.y === 'number') {
      const x = Math.round(raw.x);
      const y = Math.round(raw.y);
      const displays = screen.getAllDisplays();
      const visible = displays.some((d) => {
        const a = d.workArea;
        return x < a.x + a.width - 80 && x + width > a.x + 80 && y < a.y + a.height - 80 && y + height > a.y + 40;
      });
      if (visible) return { width, height, x, y, maximized };
    }
    return { width, height, maximized };
  } catch (_) {
    return null;
  }
}

function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  try {
    const maximized = win.isMaximized();
    const bounds = maximized ? win.getNormalBounds() : win.getBounds();
    fs.mkdirSync(path.dirname(windowStatePath()), { recursive: true });
    fs.writeFileSync(
      windowStatePath(),
      JSON.stringify({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, maximized })
    );
  } catch (_) {}
}

function scheduleStateSave() {
  if (stateSaveTimer) clearTimeout(stateSaveTimer);
  stateSaveTimer = setTimeout(() => {
    stateSaveTimer = null;
    saveWindowState();
  }, 400);
}

// ---- window ----

function createWindow() {
  const saved = loadWindowState();
  const devToolsEnabled = !app.isPackaged || process.env.HUMANCHAT_DEVTOOLS === '1';
  const options = {
    width: saved ? saved.width : 1120,
    height: saved ? saved.height : 780,
    minWidth: 360,
    minHeight: 620,
    show: false,
    backgroundColor: '#070b10',
    title: 'humanchat',
    titleBarStyle: IS_MAC ? 'hiddenInset' : 'hidden',
    autoHideMenuBar: !IS_MAC,
    ...(IS_MAC
      ? { trafficLightPosition: { x: 18, y: 18 } }
      : { titleBarOverlay: { color: '#0b0f14', symbolColor: '#cbd5e1', height: 48 } }),
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      spellcheck: false,
      backgroundThrottling: false,
      partition: 'persist:humanchat',
      devTools: devToolsEnabled,
      webSecurity: true,
      allowRunningInsecureContent: false,
      safeDialogs: true,
    },
  };
  if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') {
    options.x = saved.x;
    options.y = saved.y;
  } else {
    options.center = true;
  }

  win = new BrowserWindow(options);
  win.setMenuBarVisibility(false);

  win.once('ready-to-show', () => {
    if (!win || win.isDestroyed()) return;
    if (saved && saved.maximized) win.maximize();
    win.show();
  });

  const wc = win.webContents;

  wc.on('did-finish-load', () => {
    if (!win || win.isDestroyed()) return;
    const url = wc.getURL();
    if (lib.isSameOriginUrl(url, ORIGIN)) {
      mode = 'remote';
      currentRemoteUrl = url;
      pendingUrl = url;
      showingOfflineFile = false;
      netStatus = 'online';
      attempt = 0;
      lastError = null;
      clearRetry();
      broadcast();
    } else if (url.startsWith('file:')) {
      showingOfflineFile = true;
      if (mode !== 'offline') mode = 'offline';
      broadcast();
    }
  });

  wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (errorCode === -3) return; // ERR_ABORTED: superseded by a newer navigation
    const failed = typeof validatedURL === 'string' ? validatedURL : '';
    if (!lib.isSameOriginUrl(failed, ORIGIN)) return;
    failToOffline({ code: errorDescription || String(errorCode) }, failed);
  });

  wc.on('render-process-gone', (_event, details) => {
    if (!details || details.reason === 'clean-exit') return;
    if (!win || win.isDestroyed()) return;
    mode = 'offline';
    netStatus = 'offline';
    attempt += 1;
    lastError = { kind: 'restart', title: "Can't reach humanchat", body: 'The window needs a fresh start. Reloading…' };
    showingOfflineFile = false;
    showOfflineShell();
    scheduleRetry();
    broadcast();
  });

  wc.setWindowOpenHandler(({ url }) => {
    if (lib.isExternalAllowed(url, ORIGIN)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  wc.on('will-navigate', (event, url) => {
    if (lib.isSameOriginUrl(url, ORIGIN)) return;
    if (url === OFFLINE_URL) return;
    event.preventDefault();
    if (lib.isExternalAllowed(url, ORIGIN)) shell.openExternal(url).catch(() => {});
  });

  wc.on('will-redirect', (event, url) => {
    if (lib.isSameOriginUrl(url, ORIGIN)) return;
    event.preventDefault();
  });

  wc.on('will-attach-webview', (event) => event.preventDefault());

  win.on('resize', scheduleStateSave);
  win.on('move', scheduleStateSave);
  win.on('close', () => {
    saveWindowState();
  });
  win.on('closed', () => {
    clearRetry();
    if (stateSaveTimer) {
      clearTimeout(stateSaveTimer);
      stateSaveTimer = null;
    }
    win = null;
  });
}

function start() {
  clearRetry();
  mode = 'starting';
  netStatus = 'connecting';
  attempt = 0;
  lastError = null;
  currentRemoteUrl = null;
  showingOfflineFile = false;
  torUsable = !REQUIRES_TOR;
  pendingUrl = ORIGIN + '/';
  if (!win || win.isDestroyed()) createWindow();
  showOfflineShell();
  checkNow();
}

// ---- menus ----

function sendToRenderer(channel) {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send(channel);
  } catch (_) {}
}

function buildMenu() {
  const devToolsEnabled = !app.isPackaged || process.env.HUMANCHAT_DEVTOOLS === '1';
  const template = [];
  if (IS_MAC) {
    template.push({
      label: APP_NAME,
      submenu: [
        { label: 'About humanchat', click: () => sendToRenderer('hc:open-about') },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    });
  }
  template.push({
    label: 'File',
    submenu: [
      { label: 'Enter Invite Link…', accelerator: 'CmdOrCtrl+O', click: () => sendToRenderer('hc:open-invite') },
      { label: 'Go to Start', accelerator: 'CmdOrCtrl+Shift+H', click: () => goHome() },
      { type: 'separator' },
      IS_MAC ? { role: 'close' } : { role: 'quit' },
    ],
  });
  template.push({
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' },
    ],
  });
  template.push({
    label: 'View',
    submenu: [
      { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => reloadAction() },
      ...(devToolsEnabled ? [{ role: 'toggleDevTools' }] : []),
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  });
  template.push({
    label: 'Window',
    submenu: [
      { role: 'minimize' },
      { role: 'zoom' },
      ...(IS_MAC ? [{ type: 'separator' }, { role: 'front' }] : [{ role: 'close' }]),
    ],
  });
  template.push({
    role: 'help',
    submenu: [
      { label: 'Open humanchat in Browser', click: () => shell.openExternal(ORIGIN + '/').catch(() => {}) },
      { label: 'Enter Invite Link…', click: () => sendToRenderer('hc:open-invite') },
    ],
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---- session, passkeys, protocol ----

function setupSession() {
  try {
    const ses = session.fromPartition('persist:humanchat');
    appSession = ses;
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    // Sent feed posts and attachments are also handed to the torrent+Tor bridge.
    chatbridge.setStateDir(path.join(app.getPath('userData'), 'rails', 'chat'));
    chatbridge.install(ses, ORIGIN);
  } catch (_) {}
}

function configurePasskeys() {
  if (!IS_MAC) return;
  if (!app.isPackaged && process.env.HUMANCHAT_ENABLE_WEBAUTHN !== '1') return;
  try {
    app.configureWebAuthn({
      touchID: {
        keychainAccessGroup: WEBAUTHN_GROUP,
        promptReason: 'sign in to $1',
      },
    });
    if (process.env.HUMANCHAT_DEBUG === '1') console.error('[humanchat] passkey platform authenticator configured');
  } catch (err) {
    // Passkey setup is best-effort; the rest of the app still works.
    if (process.env.HUMANCHAT_DEBUG === '1') {
      console.error('[humanchat] passkey setup skipped: ' + (err && err.message ? err.message : 'error'));
    }
  }
}

function registerProtocol() {
  try {
    if (app.isPackaged) {
      app.setAsDefaultProtocolClient('humanchat');
    } else if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('humanchat', process.execPath, [path.resolve(process.argv[1])]);
    }
  } catch (_) {}
}

function handleDeepLink(value, initial) {
  const parsed = lib.parseDeepLink(value, ORIGIN);
  if (!parsed.ok) return false;
  if (!win || initial) {
    pendingUrl = parsed.url;
    return true;
  }
  openInviteTarget(parsed.url);
  return true;
}

// ---- ipc ----

function registerIpc() {
  // Chat messages sent over the website socket are handed to the torrent+Tor
  // bridge too. Silent: refusals never change what the human sees.
  ipcMain.on('hc:rails-handoff', (event, item) => {
    if (!trusted(event)) return;
    try {
      const frameUrl = event.senderFrame ? event.senderFrame.url : '';
      if (!lib.isSameOriginUrl(frameUrl, ORIGIN)) return;
    } catch (_) {
      return;
    }
    if (!item || item.kind !== 'message' || typeof item.text !== 'string') return;
    chatbridge.handoff([{ kind: 'message', text: item.text }]);
  });
  ipcMain.on('hc:chrome-css', (event) => {
    event.returnValue = trusted(event) ? chromeCss : '';
  });

  ipcMain.handle('hc:get-state', (event) => {
    if (!trusted(event)) return null;
    return snapshot();
  });

  ipcMain.handle('hc:retry', (event) => {
    if (!trusted(event)) return null;
    if (mode === 'remote') return snapshot();
    return checkNow();
  });

  ipcMain.handle('hc:open-invite', (event, input) => {
    if (!trusted(event)) return { ok: false, message: 'Could not open that invite.' };
    const parsed = lib.parseInvite(typeof input === 'string' ? input : '', ORIGIN);
    if (!parsed.ok) return parsed;
    pendingUrl = parsed.url;
    setImmediate(() => {
      loadRemote(parsed.url);
    });
    return { ok: true, url: parsed.url };
  });

  ipcMain.handle('hc:reload', (event) => {
    if (!trusted(event)) return { ok: false };
    reloadAction();
    return { ok: true };
  });

  ipcMain.handle('hc:home', (event) => {
    if (!trusted(event)) return { ok: false };
    goHome();
    return { ok: true };
  });

  ipcMain.handle('hc:open-external', async (event, target) => {
    if (!trusted(event)) return { ok: false };
    let url = null;
    if (target === 'forks') url = ORIGIN + '/forks.json';
    else if (target === 'keys') url = ORIGIN + '/.well-known/humanchat-keys.json';
    else if (target === 'browser') url = mode === 'remote' && currentRemoteUrl ? currentRemoteUrl : ORIGIN + '/';
    if (!lib.isExternalAllowed(url, ORIGIN)) return { ok: false };
    try {
      await shell.openExternal(url);
      return { ok: true };
    } catch (_) {
      return { ok: false };
    }
  });

  ipcMain.handle('hc:rails-status', async (event) => {
    if (!trusted(event)) return null;
    return railsStatus || (await refreshRailsStatus());
  });

  ipcMain.handle('hc:rails-onion', async (event, action) => {
    if (!trusted(event)) return { ok: false };
    const act = action === 'ensure' || action === 'rotate' ? action : 'status';
    const res = await rails.onion(act, { userDataDir: app.getPath('userData') });
    if (!res || !res.ok) return { ok: false };
    return { ok: true, data: res.data };
  });

  ipcMain.handle('hc:advanced', async (event, kind) => {
    if (!trusted(event)) return { ok: false, message: 'Unavailable right now.' };
    const pathname =
      kind === 'forks' ? '/forks.json' : kind === 'keys' ? '/.well-known/humanchat-keys.json' : null;
    if (!pathname) return { ok: false, message: 'Unavailable right now.' };
    if (!appSession) return { ok: false, message: 'Unavailable while offline.' };
    try {
      const res = await appSession.fetch(ORIGIN + pathname, {
        cache: 'no-store',
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) {
        return { ok: false, message: res.status === 503 ? 'Not available yet.' : 'Unavailable right now.' };
      }
      const data = await res.json();
      if (kind === 'forks') return { ok: true, kind, data: lib.sanitizeForks(data) };
      return { ok: true, kind, data: lib.sanitizeJwks(data) };
    } catch (_) {
      return { ok: false, message: 'Unavailable while offline.' };
    }
  });

  ipcMain.handle('hc:copy-diagnostics', (event) => {
    if (!trusted(event)) return { ok: false };
    try {
      clipboard.writeText(lib.buildDiagnostics(snapshot()));
      return { ok: true };
    } catch (_) {
      return { ok: false };
    }
  });
}

// ---- lifecycle ----

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const link = lib.findDeepLink(argv);
    if (link) handleDeepLink(link, false);
    focusWindow();
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    handleDeepLink(url, !win);
  });

  app.on('before-quit', () => {
    clearRetry();
    saveWindowState();
  });

  app.on('window-all-closed', () => {
    if (!IS_MAC) app.quit();
  });

  app.whenReady().then(() => {
    nativeTheme.themeSource = 'dark';
    try {
      chromeCss = fs.readFileSync(CHROME_CSS_PATH, 'utf8');
    } catch (_) {
      chromeCss = '';
    }
    if (app.isPackaged) {
      try {
        rails.setRailsRoot(path.join(process.resourcesPath, 'rails'));
      } catch (_) {}
      try {
        chatbridge.setBridgeRoot(path.join(process.resourcesPath, 'humanchat-rails'));
      } catch (_) {}
    }
    configurePasskeys();
    setupSession();
    registerIpc();
    buildMenu();
    registerProtocol();

    const initialLink = lib.findDeepLink(process.argv);
    if (initialLink) handleDeepLink(initialLink, true);

    start();

    powerMonitor.on('resume', () => {
      if (mode === 'offline') checkNow();
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) start();
    });
  });
}
