'use strict';

/**
 * Read-only stand-in for the humanchat Worker. It serves the real public/
 * files from the web app folder (never writes there) plus a few read-only
 * API fixtures so the desktop shell can be exercised without deploying.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const WEB_DIR = process.env.HUMANCHAT_WEB_DIR || '/Users/stacc/Documents/Skydive/humanchat/public';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const FORKS = [
  { commitment: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90', created: '2026-12-15', status: 'minted' },
  { commitment: 'b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1', created: '2026-12-14', status: 'live' },
  { commitment: 'c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2', created: '2026-12-13', status: 'delisted' },
  { commitment: 'd4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3', created: '2026-12-12', status: 'minted' },
];

const KEYS = {
  keys: [
    {
      kty: 'OKP',
      crv: 'Ed25519',
      alg: 'EdDSA',
      use: 'sig',
      kid: 'humanchat-1',
      x: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE',
    },
  ],
};

function startServer(port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;
      const send = (status, type, body) => {
        res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
        res.end(body);
      };
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return send(405, TYPES['.json'], JSON.stringify({ ok: false, error: 'method' }));
        }
        if (p === '/forks.json') return send(200, TYPES['.json'], JSON.stringify(FORKS));
        if (p === '/.well-known/humanchat-keys.json') return send(200, TYPES['.json'], JSON.stringify(KEYS));
        if (p === '/api/me') return send(401, TYPES['.json'], JSON.stringify({ ok: false, error: 'auth' }));
        if (p === '/' || p === '/login' || p === '/interview' || p === '/dispute' || p === '/chat' || p.startsWith('/v/')) {
          return send(200, TYPES['.html'], fs.readFileSync(path.join(WEB_DIR, 'index.html')));
        }
        if (p === '/style.css' || p === '/app.js' || p === '/favicon.svg') {
          const file = path.join(WEB_DIR, p.slice(1));
          return send(200, TYPES[path.extname(p)] || 'application/octet-stream', fs.readFileSync(file));
        }
        return send(404, TYPES['.json'], JSON.stringify({ ok: false, error: 'not_found' }));
      } catch (err) {
        return send(500, TYPES['.json'], JSON.stringify({ ok: false, error: 'fixture_error' }));
      }
    });
    server.once('error', reject);
    server.listen(port || 0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        url: 'http://127.0.0.1:' + addr.port,
        async close() {
          await new Promise((done) => server.close(done));
        },
      });
    });
  });
}

module.exports = { startServer, FORKS, KEYS, WEB_DIR };
