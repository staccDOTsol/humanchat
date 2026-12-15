'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const DEFAULT_SOCKS_HOST = '127.0.0.1';
const DEFAULT_SOCKS_PORT = 9050;
const DEFAULT_START_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 1500;

function clampPort(value, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1 || n > 65535) return fallback;
  return n;
}

function socksHost() {
  return DEFAULT_SOCKS_HOST;
}

function socksPort() {
  return clampPort(
    process.env.HUMANCHAT_TOR_SOCKS_PORT || process.env.QWEN_TOR_SOCKS_PORT,
    DEFAULT_SOCKS_PORT
  );
}

function socksAddress() {
  return socksHost() + ':' + socksPort();
}

function socksUrl() {
  return 'socks5://' + socksAddress();
}

function probeSocks5(host, port, timeoutMs) {
  const h = host || socksHost();
  const p = port || socksPort();
  const timeout = timeoutMs || PROBE_TIMEOUT_MS;
  return new Promise((resolve) => {
    let done = false;
    const socket = net.createConnection({ host: h, port: p });
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => {
      // Full SOCKS5 greeting proves this is a SOCKS proxy, not just an open port.
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    socket.once('data', (chunk) => {
      finish(chunk && chunk.length >= 2 && chunk[0] === 0x05 && chunk[1] === 0x00);
    });
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
  });
}

function findTorBinary() {
  if (process.env.HUMANCHAT_TOR_BIN) {
    const explicit = process.env.HUMANCHAT_TOR_BIN;
    try {
      if (explPath(explicit)) return explicit;
    } catch (_) {}
    return null;
  }
  const candidates = [
    '/opt/homebrew/bin/tor',
    '/usr/local/bin/tor',
    '/opt/local/bin/tor',
    '/usr/bin/tor',
    '/snap/bin/tor',
  ];
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const localAppData = process.env.LOCALAPPDATA || '';
    candidates.unshift(
      path.join(programFiles, 'Tor Browser', 'Browser', 'TorBrowser', 'Tor', 'tor.exe'),
      path.join(programFiles, 'Tor Expert Bundle', 'tor', 'tor.exe')
    );
    if (localAppData) candidates.push(path.join(localAppData, 'Programs', 'tor', 'tor.exe'));
  }
  for (const candidate of candidates) {
    try {
      if (explPath(candidate)) return candidate;
    } catch (_) {}
  }
  const pathEnv = process.env.PATH || '';
  const names = process.platform === 'win32' ? ['tor.exe', 'tor'] : ['tor'];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (explPath(full)) return full;
      } catch (_) {}
    }
  }
  return null;
}

function explPath(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function startTimeoutMs() {
  const raw = Number.parseInt(process.env.HUMANCHAT_TOR_START_TIMEOUT_MS, 10);
  if (!Number.isFinite(raw)) return DEFAULT_START_TIMEOUT_MS;
  return Math.min(60000, Math.max(500, raw));
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let ensurePromise = null;
let lastResult = { ok: false, ready: false, started: false, host: socksHost(), port: socksPort(), error: null };

function status() {
  return { ...lastResult };
}

async function ensureTor(options) {
  const opts = options || {};
  const host = socksHost();
  const port = socksPort();
  if (await probeSocks5(host, port, 800)) {
    lastResult = { ok: true, ready: true, started: false, host, port, error: null };
    return { ...lastResult };
  }
  if (ensurePromise) return ensurePromise;
  ensurePromise = (async () => {
    const binary = opts.binary || findTorBinary();
    if (!binary) {
      lastResult = { ok: false, ready: false, started: false, host, port, error: 'missing' };
      return { ...lastResult };
    }
    const dataDir = opts.dataDir || path.join(opts.userDataDir || process.cwd(), 'tor');
    let torDir = dataDir;
    try {
      fs.mkdirSync(torDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(torDir, 0o700);
    } catch (_) {
      torDir = path.join(opts.userDataDir || process.cwd(), 'tor');
      try {
        fs.mkdirSync(torDir, { recursive: true, mode: 0o700 });
      } catch (_) {}
    }
    const logFile = path.join(torDir, 'tor.log');
    const args = [
      '--SocksPort',
      host + ':' + port,
      '--DataDirectory',
      torDir,
      '--Log',
      'notice file ' + logFile,
    ];
    let exited = false;
    try {
      const child = spawn(binary, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('error', () => {
        exited = true;
      });
      child.once('exit', () => {
        exited = true;
      });
      child.unref();
    } catch (_) {
      lastResult = { ok: false, ready: false, started: false, host, port, error: 'start-failed' };
      return { ...lastResult };
    }
    const deadline = Date.now() + startTimeoutMs();
    while (Date.now() < deadline) {
      await wait(200);
      if (await probeSocks5(host, port, 700)) {
        lastResult = { ok: true, ready: true, started: true, host, port, error: null };
        return { ...lastResult };
      }
      if (exited) {
        // A second glance still catches a proxy that came up while the child exited.
        if (await probeSocks5(host, port, 700)) {
          lastResult = { ok: true, ready: true, started: true, host, port, error: null };
          return { ...lastResult };
        }
        break;
      }
    }
    lastResult = { ok: false, ready: false, started: true, host, port, error: 'unavailable' };
    return { ...lastResult };
  })();
  try {
    return await ensurePromise;
  } finally {
    ensurePromise = null;
  }
}

module.exports = {
  DEFAULT_SOCKS_HOST,
  DEFAULT_SOCKS_PORT,
  socksHost,
  socksPort,
  socksAddress,
  socksUrl,
  probeSocks5,
  findTorBinary,
  ensureTor,
  status,
};
