'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');

// Local copy of the transport rails shipped with the desktop app:
//   rails/blob_transport.py  Tor SOCKS5h, v3 onion services, BitTorrent
//   rails/transport.py       humanchat policy: stay on Tor, never fall back
let railsRoot = path.join(__dirname, '..', '..', 'rails');

function setRailsRoot(dir) {
  if (typeof dir === 'string' && dir) railsRoot = dir;
}

function blobTransportPath() {
  return path.join(railsRoot, 'blob_transport.py');
}

function pythonBin() {
  return process.env.HUMANCHAT_PYTHON || 'python3';
}

function runRails(args, options) {
  const opts = options || {};
  const timeout = opts.timeout || 20000;
  return new Promise((resolve) => {
    execFile(
      pythonBin(),
      [blobTransportPath(), ...args],
      {
        timeout,
        maxBuffer: 1024 * 1024 * 4,
        windowsHide: true,
        env: process.env,
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            error: error.killed ? 'timeout' : error.code === 'ENOENT' ? 'python-missing' : 'failed',
            message: String(stderr || error.message || '').slice(0, 400),
          });
          return;
        }
        const text = String(stdout || '').trim();
        try {
          resolve({ ok: true, data: text ? JSON.parse(text) : null });
        } catch (_) {
          resolve({ ok: true, data: null, raw: text.slice(0, 2000) });
        }
      }
    );
  });
}

function chooseTransport(options) {
  const opts = options || {};
  const platform = String(opts.platform || process.platform || '').trim().toLowerCase();
  if (platform === 'ios') {
    return {
      platform: 'ios',
      tor: false,
      transport: 'proxy',
      fallback: false,
      warning: 'This website is a proxy, not ideal, convenience only. If you care, download the app.',
    };
  }
  const ready = opts.torReady === undefined ? false : !!opts.torReady;
  if (!ready) {
    const err = new Error('Tor is required');
    err.code = 'TOR_REQUIRED';
    throw err;
  }
  return {
    platform: platform || 'native',
    tor: true,
    transport: 'tor',
    fallback: false,
    socks: 'socks5h://127.0.0.1:9050',
  };
}

function blobsDirFor(userDataDir) {
  return path.join(userDataDir || process.cwd(), 'rails', 'blobs');
}

async function status(userDataDir) {
  const res = await runRails(['status', '--blobs-dir', blobsDirFor(userDataDir)], { timeout: 12000 });
  if (!res.ok) return res;
  const raw = res.data && typeof res.data === 'object' ? res.data : {};
  const active = raw.active_onion && typeof raw.active_onion === 'object' ? raw.active_onion : {};
  const data = {
    schema: typeof raw.schema === 'string' ? raw.schema : 'qwencoin-transport/1',
    tor_socks5_ready: !!raw.tor_socks5_ready,
    tor_control_ready: !!raw.tor_control_ready,
    live_onions: Array.isArray(raw.live_onions) ? raw.live_onions.slice(0, 8) : [],
    onion: typeof active.onion === 'string' ? active.onion : null,
    bep3_bt_peer_seeder_ready: !!raw.bep3_bt_peer_seeder_ready,
    bep19_hf_webseed_ready: !!raw.bep19_hf_webseed_ready,
    hosted_blob_count: Array.isArray(raw.hosted_blobs) ? raw.hosted_blobs.length : 0,
  };
  return { ok: true, data };
}

function onion(action, options) {
  const opts = options || {};
  const act = action === 'ensure' || action === 'rotate' ? action : 'status';
  const args = ['onion', act, '--state-dir', blobsDirFor(opts.userDataDir)];
  if (act !== 'status') {
    if (Number.isInteger(opts.port) && opts.port > 0) args.push('--port', String(opts.port));
    if (Number.isInteger(opts.virtualPort) && opts.virtualPort > 0) {
      args.push('--virtual-port', String(opts.virtualPort));
    }
    if (typeof opts.reason === 'string' && opts.reason) args.push('--reason', opts.reason.slice(0, 120));
  }
  return runRails(args, { timeout: 15000 });
}

function host(target, options) {
  const opts = options || {};
  if (typeof target !== 'string' || !target.trim()) {
    return Promise.resolve({ ok: false, error: 'missing-target' });
  }
  const out = opts.outDir || blobsDirFor(opts.userDataDir);
  const args = ['host', target.trim(), '--out-dir', out];
  if (opts.webseedBase) args.push('--webseed-base', String(opts.webseedBase));
  if (Array.isArray(opts.onionPeers)) {
    for (const peer of opts.onionPeers.slice(0, 16)) {
      if (typeof peer === 'string' && peer) args.push('--tor-peer', peer);
    }
  }
  return runRails(args, { timeout: 30000 });
}

function fetchBlob(source, destPath, options) {
  const opts = options || {};
  if (typeof source !== 'string' || !source.trim() || typeof destPath !== 'string' || !destPath) {
    return Promise.resolve({ ok: false, error: 'missing-args' });
  }
  // Always --tor: the rails policy never falls back to a direct connection.
  const args = ['fetch', source.trim(), '--out', destPath, '--tor'];
  if (opts.decryptSec) args.push('--decrypt-sec', String(opts.decryptSec));
  return runRails(args, { timeout: opts.timeout || 120000 });
}

function parseDirective(text) {
  if (typeof text !== 'string' || !text.trim()) return Promise.resolve({ ok: false, error: 'missing-text' });
  return runRails(['parse', text], { timeout: 30000 });
}

module.exports = {
  setRailsRoot,
  blobTransportPath,
  chooseTransport,
  blobsDirFor,
  status,
  onion,
  host,
  fetchBlob,
  parseDirective,
};
