'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const lib = require('../src/main/lib');
const tor = require('../src/main/tor');
const rails = require('../src/main/rails');

const ROOT = path.resolve(__dirname, '..');
const ORIGIN = 'https://humanchat.fyi';
const LOCAL = 'http://127.0.0.1:8787';

test('normalizeOrigin accepts https and loopback http only', () => {
  assert.equal(lib.normalizeOrigin('https://humanchat.fyi/'), 'https://humanchat.fyi');
  assert.equal(lib.normalizeOrigin('humanchat.fyi'), 'https://humanchat.fyi');
  assert.equal(lib.normalizeOrigin('http://localhost:8787/path'), 'http://localhost:8787');
  assert.equal(lib.normalizeOrigin('http://127.0.0.1:9000'), 'http://127.0.0.1:9000');
  assert.equal(lib.normalizeOrigin('http://humanchat.fyi'), 'https://humanchat.fyi');
  assert.equal(lib.normalizeOrigin('javascript:alert(1)'), 'https://humanchat.fyi');
  assert.equal(lib.normalizeOrigin('https://user:pass@humanchat.fyi'), 'https://humanchat.fyi');
  assert.equal(lib.normalizeOrigin(''), 'https://humanchat.fyi');
  assert.equal(lib.normalizeOrigin(undefined), 'https://humanchat.fyi');
});

test('parseInvite turns codes and links into invite URLs on our origin', () => {
  assert.deepEqual(lib.parseInvite('AbCdEfGhIjKlMnOpQrStUv', ORIGIN), {
    ok: true,
    url: ORIGIN + '/v/AbCdEfGhIjKlMnOpQrStUv',
  });
  assert.deepEqual(lib.parseInvite('  https://humanchat.fyi/v/AbCdEfGhIjKlMnOpQrStUv  ', ORIGIN), {
    ok: true,
    url: ORIGIN + '/v/AbCdEfGhIjKlMnOpQrStUv',
  });
  assert.deepEqual(lib.parseInvite('https://www.humanchat.fyi/v/AbCdEfGhIjKlMnOpQrStUv', ORIGIN), {
    ok: true,
    url: ORIGIN + '/v/AbCdEfGhIjKlMnOpQrStUv',
  });
  assert.deepEqual(lib.parseInvite('humanchat.fyi/v/AbCdEfGhIjKlMnOpQrStUv', ORIGIN), {
    ok: true,
    url: ORIGIN + '/v/AbCdEfGhIjKlMnOpQrStUv',
  });
  assert.equal(lib.parseInvite('https://evil.example/v/AbCdEfGhIjKlMnOpQrStUv', ORIGIN).ok, false);
  assert.equal(lib.parseInvite('https://humanchat.fyi/chat', ORIGIN).ok, false);
  assert.equal(lib.parseInvite('https://humanchat.fyi/v/', ORIGIN).ok, false);
  assert.equal(lib.parseInvite('http://humanchat.fyi/v/AbCdEfGhIjKlMnOpQrStUv', ORIGIN).ok, false);
  assert.equal(lib.parseInvite('not a link at all', ORIGIN).ok, false);
  assert.equal(lib.parseInvite('short', ORIGIN).ok, false);
  assert.equal(lib.parseInvite('', ORIGIN).ok, false);
  assert.equal(lib.parseInvite(null, ORIGIN).ok, false);
  assert.equal(lib.parseInvite('https://humanchat.fyi/v/abc"><script>', ORIGIN).ok, false);
});

test('parseInvite accepts the loopback origin in local development', () => {
  assert.deepEqual(lib.parseInvite(LOCAL + '/v/AbCdEfGhIjKlMnOpQrStUv', LOCAL), {
    ok: true,
    url: LOCAL + '/v/AbCdEfGhIjKlMnOpQrStUv',
  });
  assert.equal(lib.parseInvite('https://humanchat.fyi/v/AbCdEfGhIjKlMnOpQrStUv', LOCAL).ok, false);
});

test('parseDeepLink maps humanchat:// links to invites', () => {
  assert.deepEqual(lib.parseDeepLink('humanchat://v/AbCdEfGhIjKlMnOpQrStUv', ORIGIN), {
    ok: true,
    url: ORIGIN + '/v/AbCdEfGhIjKlMnOpQrStUv',
  });
  assert.deepEqual(lib.parseDeepLink('humanchat://invite/AbCdEfGhIjKlMnOpQrStUv', ORIGIN), {
    ok: true,
    url: ORIGIN + '/v/AbCdEfGhIjKlMnOpQrStUv',
  });
  assert.deepEqual(
    lib.parseDeepLink('humanchat://open?url=' + encodeURIComponent(ORIGIN + '/v/AbCdEfGhIjKlMnOpQrStUv'), ORIGIN),
    { ok: true, url: ORIGIN + '/v/AbCdEfGhIjKlMnOpQrStUv' }
  );
  assert.equal(lib.parseDeepLink('humanchat://what/ever', ORIGIN).ok, false);
  assert.equal(lib.parseDeepLink('https://humanchat.fyi/v/AbCdEfGhIjKlMnOpQrStUv', ORIGIN).ok, false);
});

test('humanizeNetError never leaks raw error codes and stays plain', () => {
  const dns = lib.humanizeNetError({ code: 'ERR_NAME_NOT_RESOLVED' }, 'humanchat.fyi');
  assert.equal(dns.title, "Can't reach humanchat");
  assert.match(dns.body, /humanchat\.fyi didn't answer\./);
  assert.ok(!/ERR_/.test(dns.body + dns.title));
  const off = lib.humanizeNetError('ERR_INTERNET_DISCONNECTED', 'humanchat.fyi');
  assert.equal(off.title, "You're offline");
  const refused = lib.humanizeNetError({ code: 'ERR_CONNECTION_REFUSED' }, '127.0.0.1:9');
  assert.match(refused.body, /127\.0\.0\.1:9 didn't answer\./);
  const other = lib.humanizeNetError({ code: 'ERR_FAILED' }, 'humanchat.fyi');
  assert.equal(other.title, "Can't reach humanchat");
});

test('sanitizeForks keeps only well-formed public rows', () => {
  const good = 'a'.repeat(64);
  const res = lib.sanitizeForks([
    { commitment: good, created: '2026-12-15', status: 'minted' },
    { commitment: 'b'.repeat(64), created: '2026-12-14', status: 'delisted', secret: 'x' },
    { commitment: 'short', created: '2026-12-14', status: 'minted' },
    { commitment: 'c'.repeat(64), created: 'yesterday', status: 'minted' },
    { commitment: 'd'.repeat(64), created: '2026-12-14', status: '<script>' },
    'junk',
    null,
  ]);
  assert.equal(res.total, 7);
  assert.deepEqual(res.entries, [
    { commitment: good, created: '2026-12-15', status: 'minted' },
    { commitment: 'b'.repeat(64), created: '2026-12-14', status: 'delisted' },
  ]);
  assert.deepEqual(lib.sanitizeForks({ nope: true }), { total: 0, entries: [] });
});

test('sanitizeJwks keeps public fields and drops junk', () => {
  const res = lib.sanitizeJwks({
    keys: [
      { kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', kid: 'humanchat-1', x: 'A'.repeat(43), d: 'private' },
      null,
      { kid: 42 },
    ],
  });
  assert.equal(res.keys.length, 1);
  assert.equal(res.keys[0].kid, 'humanchat-1');
  assert.equal(res.keys[0].x.length, 43);
  assert.ok(!('d' in res.keys[0]));
  assert.equal(res.keys[0].use, undefined);
});

test('buildDiagnostics contains only harmless state', () => {
  const text = lib.buildDiagnostics({
    version: '1.0.0',
    platform: 'darwin',
    arch: 'arm64',
    electron: '45.7.0',
    host: 'humanchat.fyi',
    status: 'offline',
    attempt: 2,
    origin: 'https://humanchat.fyi',
  });
  assert.match(text, /humanchat desktop 1\.0\.0/);
  assert.match(text, /platform darwin arm64/);
  assert.match(text, /status offline \(attempt 2\)/);
  assert.ok(!/cookie|session|token|secret/i.test(text));
});

test('isExternalAllowed restricts external opens', () => {
  assert.equal(lib.isExternalAllowed('https://humanchat.fyi/forks.json', ORIGIN), true);
  assert.equal(lib.isExternalAllowed('https://www.humanchat.fyi/', ORIGIN), true);
  assert.equal(lib.isExternalAllowed('https://evil.example/', ORIGIN), false);
  assert.equal(lib.isExternalAllowed('http://humanchat.fyi/', ORIGIN), false);
  assert.equal(lib.isExternalAllowed('file:///etc/passwd', ORIGIN), false);
  assert.equal(lib.isExternalAllowed('javascript:alert(1)', ORIGIN), false);
  assert.equal(lib.isExternalAllowed(LOCAL + '/x', LOCAL), true);
  assert.equal(lib.isExternalAllowed('http://127.0.0.1:1/', LOCAL), true);
  assert.equal(lib.isExternalAllowed('http://example.com/', LOCAL), false);
});

test('loopback origins are local while production origins require Tor', () => {
  assert.equal(lib.isLoopbackOrigin('http://127.0.0.1:8787'), true);
  assert.equal(lib.isLoopbackOrigin('http://localhost:3000'), true);
  assert.equal(lib.isLoopbackOrigin('https://humanchat.fyi'), false);
  assert.equal(lib.isLoopbackOrigin('https://www.humanchat.fyi'), false);
  const err = lib.torRequiredError();
  assert.equal(err.title, 'Tor is required');
  assert.match(err.body, /Tor/);
});

test('transport policy stays on Tor and refuses a missing local Tor', () => {
  assert.throws(
    () => rails.chooseTransport({ platform: 'darwin', torReady: false }),
    (err) => err && err.code === 'TOR_REQUIRED'
  );
  const ok = rails.chooseTransport({ platform: 'darwin', torReady: true });
  assert.equal(ok.transport, 'tor');
  assert.equal(ok.fallback, false);
  assert.equal(ok.socks, 'socks5h://127.0.0.1:9050');
  const ios = rails.chooseTransport({ platform: 'ios', torReady: false });
  assert.equal(ios.transport, 'proxy');
  assert.equal(ios.fallback, false);
});

test('tor socks probe requires a real SOCKS5 greeting', async () => {
  const server = net.createServer((socket) => {
    socket.once('data', (buf) => {
      if (buf[0] === 0x05 && buf[1] === 0x01) socket.write(Buffer.from([0x05, 0x00]));
      else socket.destroy();
    });
    socket.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    assert.equal(await tor.probeSocks5('127.0.0.1', port, 800), true);
  } finally {
    server.close();
  }
  assert.equal(await tor.probeSocks5('127.0.0.1', port, 300), false);
});

test('no first-screen vocabulary from the banned list appears in app source', () => {
  const banned = /\b(chain|chains|coin|coins|wallet|wallets|mining|miner|miners|token|tokens)\b/i;
  const bannedUi = /\b(ordinals?|inscriptions?)\b/i;
  const files = [
    'src/renderer/offline.html',
    'src/renderer/offline.css',
    'src/renderer/offline.js',
    'src/preload/chrome.js',
    'src/assets/chrome.css',
    'src/main/index.js',
    'src/main/lib.js',
    'src/main/tor.js',
    'src/main/rails.js',
  ];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const m = text.match(banned);
    assert.equal(m, null, rel + ' contains banned vocabulary: ' + (m && m[0]));
    const m2 = text.match(bannedUi);
    assert.equal(m2, null, rel + ' contains banned UI vocabulary: ' + (m2 && m2[0]));
  }
});

test('tor-required screen state is present in the local shell', () => {
  const js = fs.readFileSync(path.join(ROOT, 'src/renderer/offline.js'), 'utf8');
  assert.match(js, /tor-required/);
  assert.match(js, /Tor is required/);
});

test('offline first screen is self-contained and honest', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src/renderer/offline.html'), 'utf8');
  const visible = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  assert.match(visible, /Humans chat with humans\./);
  assert.match(visible, /Every human here was vouched for\./);
  assert.match(visible, /Try again/);
  assert.doesNotMatch(visible, /\b(chain|coin|wallet|mining|token)\b/i);
  assert.doesNotMatch(visible, /perfect uniqueness|100% unique/i);
  const csp = html.match(/Content-Security-Policy" content="([^"]+)"/);
  assert.ok(csp, 'offline page has a CSP');
  assert.match(csp[1], /default-src 'none'/);
  assert.match(csp[1], /script-src 'self'/);
});

// ---- chat bridge hand-off (torrent+Tor) ----
const chatbridge = require('../src/main/chatbridge');

test('chatbridge maps feed post bodies to bridge items', () => {
  assert.deepEqual(chatbridge.itemsFromPostBody({ text: 'hi' }), [{ kind: 'message', text: 'hi' }]);
  const items = chatbridge.itemsFromPostBody({
    parts: [
      { mime: 'text/plain', content: 'caption' },
      { mime: 'image/png', content: 'data:image/png;base64,aGk=' },
    ],
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, 'message');
  assert.equal(items[1].kind, 'attachment');
  assert.deepEqual(chatbridge.itemsFromPostBody({ text: '   ' }), []);
  assert.deepEqual(chatbridge.itemsFromPostBody(null), []);
});

test('chatbridge only watches same-origin POST /api/posts and never blocks it', async () => {
  let listener = null;
  const ses = { webRequest: { onBeforeRequest: (_f, fn) => { listener = fn; } } };
  const seen = [];
  chatbridge.setRunner((payload) => { seen.push(payload); return { ok: true, data: { tor_ready: false, items: [] } }; });
  assert.equal(chatbridge.install(ses, ORIGIN), true);
  const body = Buffer.from(JSON.stringify({ text: 'hello' }));
  let cbArg = 'unset';
  listener({ method: 'POST', url: ORIGIN + '/api/posts', uploadData: [{ bytes: body }] }, (a) => { cbArg = a; });
  assert.deepEqual(cbArg, {});
  listener({ method: 'GET', url: ORIGIN + '/api/posts' }, () => {});
  listener({ method: 'POST', url: 'https://evil.example/api/posts', uploadData: [{ bytes: body }] }, () => {});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { items: [{ kind: 'message', text: 'hello' }] });
  chatbridge.setRunner(null);
});

test('chatbridge points at the repo rails bridge script', () => {
  assert.ok(fs.existsSync(chatbridge.scriptPath()), chatbridge.scriptPath());
});

test('chatbridge hand-off refuses without Tor and never falls back (real python)', async () => {
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-bridge-'));
  chatbridge.setStateDir(dir);
  const prev = process.env.HUMANCHAT_TOR_SOCKS_PORT;
  const res = await chatbridge.handoff([{ kind: 'message', text: 'probe' }]);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(res && res.ok, JSON.stringify(res));
  assert.equal(res.data.clearnet_fallback, false);
  assert.equal(res.data.items.length, 1);
  if (!res.data.tor_ready) assert.equal(res.data.items[0].refused, 'tor_unavailable');
  else assert.equal(res.data.items[0].ok === true || !!res.data.items[0].error || !!res.data.items[0].refused, true);
  if (prev !== undefined) process.env.HUMANCHAT_TOR_SOCKS_PORT = prev;
});
