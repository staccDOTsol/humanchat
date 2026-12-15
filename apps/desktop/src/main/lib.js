'use strict';

const DEFAULT_ORIGIN = 'https://humanchat.fyi';
const PROD_HOSTS = new Set(['humanchat.fyi', 'www.humanchat.fyi']);

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function isLoopbackHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function normalizeOrigin(raw) {
  if (!raw || typeof raw !== 'string') return DEFAULT_ORIGIN;
  let value = raw.trim();
  if (!value) return DEFAULT_ORIGIN;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'https://' + value;
  let u;
  try {
    u = new URL(value);
  } catch {
    return DEFAULT_ORIGIN;
  }
  if (u.username || u.password) return DEFAULT_ORIGIN;
  if (u.protocol === 'http:') {
    if (!isLoopbackHostname(u.hostname)) return DEFAULT_ORIGIN;
  } else if (u.protocol !== 'https:') {
    return DEFAULT_ORIGIN;
  }
  return u.origin;
}

function isLoopbackOrigin(origin) {
  try {
    return isLoopbackHostname(new URL(normalizeOrigin(origin)).hostname);
  } catch {
    return false;
  }
}

function hostOf(origin) {
  try {
    return new URL(origin).host;
  } catch {
    return 'humanchat.fyi';
  }
}

function torRequiredError() {
  return {
    kind: 'tor',
    title: 'Tor is required',
    body: 'humanchat only connects through Tor. Start Tor on this Mac, then try again.',
  };
}

function isSameOriginUrl(value, origin) {
  if (typeof value !== 'string' || !value) return false;
  try {
    return new URL(value).origin === origin;
  } catch {
    return false;
  }
}

function isExternalAllowed(value, origin) {
  if (typeof value !== 'string' || !value) return false;
  let u;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.protocol === 'https:') {
    if (u.origin === origin) return true;
    if (PROD_HOSTS.has(u.hostname) && PROD_HOSTS.has(hostOf(origin).split(':')[0])) return true;
    return false;
  }
  if (u.protocol === 'http:') {
    return isLoopbackHostname(u.hostname) && isLoopbackHostname(new URL(origin).hostname);
  }
  return false;
}

/**
 * Turn whatever someone pasted into an invite URL on our own origin.
 * Accepts a bare code, a full invite link, or a link without a scheme.
 */
function parseInvite(raw, origin) {
  const safeOrigin = normalizeOrigin(origin);
  if (typeof raw !== 'string') {
    return { ok: false, message: "That doesn't look like an invite link." };
  }
  let value = raw.trim().replace(/\s+/g, '');
  if (!value) {
    return { ok: false, message: 'Paste the invite link a friend sent you.' };
  }
  if (value.length > 2048) {
    return { ok: false, message: "That doesn't look like an invite link." };
  }
  // Bare invite codes are 128-bit random (22 base64url chars); plain words must not slip through.
  if (
    /^[A-Za-z0-9_-]{16,256}$/.test(value) &&
    (/[0-9_-]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value)))
  ) {
    return { ok: true, url: safeOrigin + '/v/' + value };
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'https://' + value;
  let u;
  try {
    u = new URL(value);
  } catch {
    return { ok: false, message: "That doesn't look like an invite link." };
  }
  const target = new URL(safeOrigin);
  const targetIsLoopback = isLoopbackHostname(target.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHostname(u.hostname))) {
    return { ok: false, message: "That doesn't look like an invite link." };
  }
  if (u.username || u.password) {
    return { ok: false, message: "That doesn't look like an invite link." };
  }
  let pathname = u.pathname;
  if (!targetIsLoopback && PROD_HOSTS.has(u.hostname) && PROD_HOSTS.has(target.hostname)) {
    // Invite links produced by the web app are always on the apex origin; accept www too.
    if (u.protocol !== 'https:') {
      return { ok: false, message: "That doesn't look like an invite link." };
    }
  } else if (u.origin !== safeOrigin) {
    if (!u.hostname.includes('.') && !isLoopbackHostname(u.hostname)) {
      return { ok: false, message: "That doesn't look like an invite link." };
    }
    return { ok: false, message: 'That invite is for a different server.' };
  }
  if (!pathname.startsWith('/v/')) {
    return { ok: false, message: "That link isn't an invite." };
  }
  let code;
  try {
    code = decodeURIComponent(pathname.slice(3));
  } catch {
    return { ok: false, message: "That doesn't look like an invite link." };
  }
  if (!/^[A-Za-z0-9_-]{6,256}$/.test(code)) {
    return { ok: false, message: 'That invite link is incomplete.' };
  }
  return { ok: true, url: safeOrigin + '/v/' + code };
}

function parseDeepLink(value, origin) {
  if (typeof value !== 'string') return { ok: false, message: "That doesn't look like an invite link." };
  const trimmed = value.trim();
  if (!/^humanchat:\/\//i.test(trimmed)) return { ok: false, message: "That doesn't look like an invite link." };
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, message: "That doesn't look like an invite link." };
  }
  const host = u.hostname.toLowerCase();
  if (host === 'v' || host === 'invite' || host === 'join') {
    const code = u.pathname.replace(/^\/+/, '').split('/')[0] || '';
    return parseInvite(code, origin);
  }
  if (host === 'open') {
    const target = u.searchParams.get('url') || u.searchParams.get('invite') || '';
    return parseInvite(target, origin);
  }
  return { ok: false, message: "That doesn't look like an invite link." };
}

function netErrorText(input) {
  if (!input) return '';
  if (typeof input === 'string') return input;
  return String(input.code || input.errno || input.message || '');
}

function humanizeNetError(input, host) {
  const code = netErrorText(input);
  const h = host || 'humanchat';
  if (/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_NETWORK_IO_SUSPENDED|ERR_NETWORK_ACCESS_DENIED/i.test(code)) {
    return { kind: 'offline', title: "You're offline", body: "We'll reconnect as soon as you're back." };
  }
  if (/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/i.test(code)) {
    return { kind: 'dns', title: "Can't reach humanchat", body: h + " didn't answer. Check your connection and we'll keep trying." };
  }
  if (/ERR_CONNECTION_REFUSED|ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_FAILED|ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE/i.test(code)) {
    return { kind: 'down', title: "Can't reach humanchat", body: h + " didn't answer. We'll keep trying." };
  }
  return { kind: 'unreachable', title: "Can't reach humanchat", body: "Couldn't connect to " + h + ". We'll keep trying." };
}

function sanitizeForks(input) {
  const list = Array.isArray(input) ? input : [];
  const entries = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const commitment = typeof item.commitment === 'string' ? item.commitment.toLowerCase() : '';
    const created = typeof item.created === 'string' ? item.created : '';
    const status = typeof item.status === 'string' ? item.status : '';
    if (!/^[0-9a-f]{32,128}$/.test(commitment)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(created)) continue;
    if (status !== 'minted' && status !== 'live' && status !== 'delisted') continue;
    entries.push({ commitment, created, status });
    if (entries.length >= 8) break;
  }
  return { total: list.length, entries };
}

function sanitizeJwks(input) {
  const keys = input && Array.isArray(input.keys) ? input.keys : [];
  const out = [];
  for (const item of keys) {
    if (!item || typeof item !== 'object') continue;
    const kid = typeof item.kid === 'string' ? item.kid.slice(0, 64) : '';
    const kty = typeof item.kty === 'string' ? item.kty.slice(0, 16) : '';
    const crv = typeof item.crv === 'string' ? item.crv.slice(0, 24) : '';
    const alg = typeof item.alg === 'string' ? item.alg.slice(0, 24) : '';
    const x = typeof item.x === 'string' ? item.x.slice(0, 128) : '';
    if (!kid && !x) continue;
    out.push({ kid, kty, crv, alg, x });
    if (out.length >= 4) break;
  }
  return { keys: out };
}

function platformLabel(platform) {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'win32') return 'Windows';
  if (platform === 'linux') return 'Linux';
  return String(platform || 'Unknown');
}

function buildDiagnostics(state) {
  const s = state || {};
  const lines = [
    'humanchat desktop ' + (s.version || 'unknown'),
    'platform ' + (s.platform || 'unknown') + ' ' + (s.arch || 'unknown'),
    'engine electron ' + (s.electron || 'unknown'),
    'server ' + (s.host || 'humanchat.fyi'),
    'status ' + (s.status || 'unknown') + ' (attempt ' + (s.attempt || 0) + ')',
  ];
  if (s.transport === 'tor') lines.push('transport tor (' + (s.torSocks || '127.0.0.1:9050') + ')');
  else if (s.transport === 'local') lines.push('transport local');
  else if (s.transport === 'tor-required') lines.push('transport tor required');
  return lines.join('\n');
}

function findDeepLink(argv) {
  if (!Array.isArray(argv)) return null;
  for (const arg of argv) {
    if (typeof arg === 'string' && /^humanchat:\/\//i.test(arg.trim())) return arg.trim();
  }
  return null;
}

module.exports = {
  DEFAULT_ORIGIN,
  clampInt,
  isLoopbackHostname,
  normalizeOrigin,
  isLoopbackOrigin,
  hostOf,
  torRequiredError,
  isSameOriginUrl,
  isExternalAllowed,
  parseInvite,
  parseDeepLink,
  humanizeNetError,
  sanitizeForks,
  sanitizeJwks,
  platformLabel,
  buildDiagnostics,
  findDeepLink,
};
