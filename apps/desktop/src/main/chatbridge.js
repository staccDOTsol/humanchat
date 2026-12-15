'use strict';

// Hands each sent chat message, feed post and attachment to the torrent+Tor
// bridge (repo rails/humanchat_send.py -> qwencoin_rails_bridge.HumanchatQwencoinNode).
// Each item becomes its own private torrent announced to qwencoin onion
// mailboxes over Tor. Nothing here changes what the human sees: the website
// request still goes out unchanged, the hand-off runs in the background, and
// a refusal (Tor not ready, no publisher onion) is silent. There is never a
// clearnet fallback, and this module never starts Tor or touches the Tor
// control port.

const path = require('node:path');
const { execFile } = require('node:child_process');

const MAX_ITEMS = 16;
const MAX_TEXT = 64 * 1024;
const MAX_CONTENT = 8 * 1024 * 1024;

let bridgeRoot = path.join(__dirname, '..', '..', '..', '..', 'rails');
let stateDir = null;
let runner = null;
let lastResult = null;

function setBridgeRoot(dir) {
  if (typeof dir === 'string' && dir) bridgeRoot = dir;
}

function setStateDir(dir) {
  if (typeof dir === 'string' && dir) stateDir = dir;
}

function setRunner(fn) {
  runner = typeof fn === 'function' ? fn : null;
}

function scriptPath() {
  return path.join(bridgeRoot, 'humanchat_send.py');
}

function pythonBin() {
  return process.env.HUMANCHAT_PYTHON || 'python3';
}

function cleanItems(items) {
  const out = [];
  for (const it of Array.isArray(items) ? items : []) {
    if (out.length >= MAX_ITEMS) break;
    if (!it || typeof it !== 'object') continue;
    if (it.kind === 'message' && typeof it.text === 'string' && it.text.trim() && it.text.length <= MAX_TEXT) {
      out.push({ kind: 'message', text: it.text });
    } else if (
      it.kind === 'attachment' &&
      typeof it.content === 'string' &&
      it.content &&
      it.content.length <= MAX_CONTENT
    ) {
      out.push({ kind: 'attachment', mime: typeof it.mime === 'string' ? it.mime.slice(0, 100) : '', content: it.content });
    }
  }
  return out;
}

// Feed post bodies: {text} or {parts:[{mime, content}]} (see public/app.js).
function itemsFromPostBody(body) {
  if (!body || typeof body !== 'object') return [];
  if (typeof body.text === 'string') return cleanItems([{ kind: 'message', text: body.text }]);
  if (!Array.isArray(body.parts)) return [];
  return cleanItems(
    body.parts.map((p) =>
      p && p.mime === 'text/plain'
        ? { kind: 'message', text: String(p.content || '') }
        : { kind: 'attachment', mime: p && p.mime, content: p && p.content }
    )
  );
}

function parseUploadData(uploadData) {
  if (!Array.isArray(uploadData)) return null;
  const chunks = [];
  for (const part of uploadData) {
    if (part && part.bytes) chunks.push(Buffer.from(part.bytes));
  }
  if (!chunks.length) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (_) {
    return null;
  }
}

function defaultRunner(payload) {
  return new Promise((resolve) => {
    if (!stateDir) {
      resolve({ ok: false, error: 'no-state-dir' });
      return;
    }
    const child = execFile(
      pythonBin(),
      [scriptPath(), '--state-dir', stateDir],
      { timeout: 120000, maxBuffer: 1024 * 1024, windowsHide: true, env: process.env },
      (error, stdout) => {
        if (error) {
          resolve({ ok: false, error: error.code === 'ENOENT' ? 'python-missing' : 'failed' });
          return;
        }
        try {
          resolve({ ok: true, data: JSON.parse(String(stdout || '').trim() || 'null') });
        } catch (_) {
          resolve({ ok: false, error: 'bad-output' });
        }
      }
    );
    try {
      child.stdin.end(JSON.stringify(payload));
    } catch (_) {}
  });
}

function handoff(items) {
  const clean = cleanItems(items);
  if (!clean.length) return Promise.resolve(null);
  const run = runner || defaultRunner;
  return Promise.resolve(run({ items: clean }))
    .then((res) => {
      lastResult = res;
      if (process.env.HUMANCHAT_DEBUG === '1') {
        console.error('[humanchat] rails hand-off ' + JSON.stringify(res && res.data ? res.data.items : res));
      }
      return res;
    })
    .catch(() => null);
}

function isPostUrl(url, origin) {
  try {
    const u = new URL(url);
    return u.origin === origin && u.pathname === '/api/posts';
  } catch (_) {
    return false;
  }
}

// Observe outgoing feed posts on the app session without altering them.
function install(ses, origin) {
  if (!ses || !ses.webRequest || typeof origin !== 'string') return false;
  ses.webRequest.onBeforeRequest({ urls: [origin + '/api/posts', origin + '/api/posts*'] }, (details, callback) => {
    callback({});
    try {
      if (details.method !== 'POST' || !isPostUrl(details.url, origin)) return;
      const body = parseUploadData(details.uploadData);
      const items = itemsFromPostBody(body);
      if (items.length) handoff(items);
    } catch (_) {}
  });
  return true;
}

function status() {
  return lastResult && lastResult.data
    ? { tor_ready: !!lastResult.data.tor_ready, items: (lastResult.data.items || []).length }
    : null;
}

module.exports = {
  setBridgeRoot,
  setStateDir,
  setRunner,
  scriptPath,
  cleanItems,
  itemsFromPostBody,
  parseUploadData,
  isPostUrl,
  handoff,
  install,
  status,
};
