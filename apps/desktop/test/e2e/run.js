'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { _electron: electron, chromium } = require('playwright-core');
const { startServer } = require('./mock-server');

const ROOT = path.resolve(__dirname, '..', '..');
const SHOTS = path.join(ROOT, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

const args = process.argv.slice(2);
let packagedExe = null;
let tag = '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--packaged' && args[i + 1]) {
    packagedExe = path.resolve(args[i + 1]);
    i++;
  } else if (args[i] === '--tag' && args[i + 1]) {
    tag = args[i + 1] + '-';
    i++;
  }
}

const BANNED = /\b(chain|chains|coin|coins|wallet|wallets|mining|miner|miners|token|tokens)\b/i;
const BANNED_STRICT = /(chain|coin|wallet|mining|token)/i;
const shot = (name) => path.join(SHOTS, tag + name);
let failures = 0;

function check(cond, label) {
  if (cond) {
    console.log('  ok   ' + label);
  } else {
    console.error('  FAIL ' + label);
    failures++;
  }
}

function assertNoBanned(text, label) {
  const m = text.match(BANNED);
  check(!m, label + ' (no banned words)');
  if (m) console.error('    found "' + m[0] + '" in: ' + text.replace(/\s+/g, ' ').slice(0, 400));
  check(!BANNED_STRICT.test(text), label + ' (no banned substrings)');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function launch(env) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'humanchat-e2e-'));
  const fullEnv = {
    ...process.env,
    HUMANCHAT_RESET_WINDOW_STATE: '1',
    HUMANCHAT_USER_DATA: userData,
    ...env,
  };
  if (packagedExe) {
    // A packaged Electron app cannot be driven through Playwright's _electron helper,
    // so attach over CDP to the running app instead.
    const port = await freePort();
    const child = spawn(packagedExe, ['--remote-debugging-port=' + port], { env: fullEnv, stdio: 'ignore' });
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
      try {
        const res = await fetch('http://127.0.0.1:' + port + '/json/list');
        const list = await res.json();
        if (list.some((t) => t.type === 'page')) break;
      } catch (_) {}
    }
    const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 15000 });
    const ctx = browser.contexts()[0];
    let page = null;
    for (let i = 0; i < 40 && !page; i++) {
      page = ctx.pages()[0];
      if (!page) await new Promise((r) => setTimeout(r, 200));
    }
    if (!page) throw new Error('No page from packaged app');
    return {
      page,
      app: {
        close: async () => {
          try {
            await browser.close();
          } catch (_) {}
          try {
            child.kill('SIGTERM');
          } catch (_) {}
          await new Promise((r) => {
            if (child.exitCode !== null) return r();
            const t = setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch (_) {}
              r();
            }, 2500);
            child.once('exit', () => {
              clearTimeout(t);
              r();
            });
          });
        },
      },
    };
  }
  const app = await electron.launch({
    cwd: ROOT,
    env: fullEnv,
    timeout: 30000,
    args: [ROOT],
  });
  const page = await app.firstWindow({ timeout: 30000 });
  return { app, page };
}

async function testOnline() {
  console.log('— online: real web UI wrapped in the desktop shell');
  const server = await startServer(0);
  const { app, page } = await launch({ HUMANCHAT_ORIGIN: server.url, HUMANCHAT_RETRY_MS: '500' });
  try {
    await page.waitForSelector('[data-testid="screen-landing"]:not([hidden])', { timeout: 20000 });
    await page.waitForFunction(() => !!document.querySelector('#hc-root #hc-titlebar'), null, { timeout: 10000 });
    await page.waitForTimeout(600);

    check(page.url() === server.url + '/', 'remote landing loaded at origin (' + page.url() + ')');
    const landing = await page.evaluate(() => ({
      text: document.body.innerText,
      h1: (document.querySelector('[data-testid="landing-line"]') || {}).textContent || '',
      btn: (document.querySelector('[data-testid="landing-login-btn"]') || {}).textContent || '',
      brand: (document.querySelector('#hc-brand-name') || {}).textContent || '',
      menuBtn: !!document.querySelector('#hc-menu-btn'),
      drawerBuilt: !!document.querySelector('#hc-drawer'),
      advInDom: !!document.querySelector('#hc-adv-inner'),
      oldStyle: !!document.querySelector('link[href="/style.css"]'),
    }));
    check(landing.h1.includes('Every human here was vouched for.'), 'real web UI landing headline present');
    check(landing.btn === 'Sign in with a passkey', 'real web UI primary button present');
    check(landing.oldStyle, 'original web stylesheet still in charge');
    check(landing.brand === 'humanchat' && landing.menuBtn, 'desktop titlebar + hamburger present');
    check(!landing.drawerBuilt && !landing.advInDom, 'drawer + advanced content are not in the first-screen DOM');
    assertNoBanned(landing.text, 'first screen visible text');
    await page.screenshot({ path: shot('01-desktop-landing.png') });

    // hamburger drawer
    await page.click('#hc-menu-btn');
    await page.waitForSelector('#hc-drawer.hc-open');
    await page.waitForTimeout(450);
    const menu = await page.evaluate(() => ({
      text: document.querySelector('#hc-drawer').innerText,
      conn: document.querySelector('#hc-conn-title').textContent,
      adv: !!document.querySelector('#hc-adv-inner'),
    }));
    check(menu.conn === 'Connected', 'menu shows Connected');
    check(/Enter invite link/.test(menu.text) && /Advanced/.test(menu.text) && /About humanchat/.test(menu.text), 'menu actions present');
    check(!menu.adv, 'Advanced stays lazy until expanded');
    await page.screenshot({ path: shot('02-desktop-menu.png') });

    // Advanced
    await page.click('#hc-adv-toggle');
    await page.waitForSelector('#hc-adv-inner');
    await page.waitForFunction(
      () =>
        document.querySelector('#hc-forks-count') &&
        document.querySelector('#hc-forks-count').textContent === '4' &&
        document.querySelector('#hc-keys-count') &&
        document.querySelector('#hc-keys-count').textContent === '1',
      null,
      { timeout: 8000 }
    );
    const adv = await page.evaluate(() => ({
      rows: document.querySelectorAll('#hc-forks-rows .hc-adv-row').length,
      keyRows: document.querySelectorAll('#hc-keys-rows .hc-adv-row').length,
      text: document.querySelector('#hc-adv-inner').innerText,
    }));
    check(adv.rows === 4 && adv.keyRows === 1, 'Advanced shows public fork commitments + verification keys');
    check(/minted/i.test(adv.text) && /delisted/i.test(adv.text) && /humanchat-1/.test(adv.text), 'Advanced row details rendered');
    await page.waitForTimeout(250);
    await page.screenshot({ path: shot('03-desktop-advanced.png') });

    // Invite modal
    await page.click('[data-action="invite"]');
    await page.waitForSelector('#hc-invite-input');
    await page.waitForTimeout(280);
    await page.fill('#hc-invite-input', 'not a link');
    await page.click('#hc-invite-submit');
    await page.waitForFunction(() => ((document.querySelector('#hc-invite-msg') || {}).textContent || '').length > 0, null, {
      timeout: 5000,
    });
    const errMsg = await page.textContent('#hc-invite-msg');
    check(/invite/i.test(errMsg), 'invalid invite is rejected with a clear message');
    check(page.url() === server.url + '/', 'invalid invite does not navigate');
    await page.screenshot({ path: shot('04-desktop-invite.png') });

    await page.fill('#hc-invite-input', server.url + '/v/AbCdEfGhIjKlMnOpQrStUv');
    await page.click('#hc-invite-submit');
    await page.waitForURL(server.url + '/v/AbCdEfGhIjKlMnOpQrStUv', { timeout: 10000 });
    await page.waitForSelector('[data-testid="screen-join"]:not([hidden])', { timeout: 10000 });
    await page.waitForFunction(() => !!document.querySelector('#hc-root #hc-titlebar'));
    await page.waitForTimeout(550);
    const joinText = await page.evaluate(() => document.body.innerText);
    assertNoBanned(joinText, 'join screen visible text');
    check(/You were invited\./.test(joinText), 'invite link opens the real join screen');
    await page.screenshot({ path: shot('05-desktop-join.png') });

    // About + keyboard dismissal
    await page.click('#hc-menu-btn');
    await page.waitForSelector('#hc-drawer.hc-open');
    await page.waitForTimeout(350);
    await page.click('[data-action="about"]');
    await page.waitForSelector('.hc-modal-card .hc-about-grid');
    await page.waitForTimeout(320);
    const about = await page.evaluate(() => document.querySelector('.hc-modal-card').innerText);
    check(/Version\s+v1\.0\.0/.test(about), 'About shows version');
    check(/Server\s+127\.0\.0\.1/.test(about), 'About shows server host');
    check(/passkey proves a device/.test(about), 'About keeps the honest claim');
    await page.screenshot({ path: shot('06-desktop-about.png') });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    check(await page.evaluate(() => !document.querySelector('#hc-modal') || document.querySelector('#hc-modal').hidden), 'Escape closes the modal');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(380);
    check(
      await page.evaluate(() => document.querySelector('#hc-root').dataset.menu === 'closed' && document.querySelector('#hc-drawer').hidden),
      'Escape closes the drawer'
    );
  } finally {
    await app.close().catch(() => {});
    await server.close();
  }
}

async function testOffline() {
  console.log('— offline: first screen, manual retry, auto-recovery');
  const probe = await startServer(0);
  const port = probe.port;
  await probe.close();
  const origin = 'http://127.0.0.1:' + port;
  const { app, page } = await launch({
    HUMANCHAT_ORIGIN: origin,
    HUMANCHAT_RETRY_MS: '1500',
    HUMANCHAT_PROBE_TIMEOUT_MS: '800',
  });
  try {
    await page.waitForFunction(() => location.protocol === 'file:' && !!document.querySelector('#offline'), null, {
      timeout: 15000,
    });
    await page.waitForFunction(
      () => {
        const o = document.querySelector('#offline');
        const note = document.querySelector('#retry-note');
        const btn = document.querySelector('#retry-btn');
        return (
          o &&
          o.dataset.state === 'offline' &&
          btn &&
          !btn.disabled &&
          note &&
          /Trying again in \d+s/.test(note.textContent || '')
        );
      },
      null,
      { timeout: 15000 }
    );
    const off = await page.evaluate(() => ({
      text: document.body.innerText,
      htmlText: document.body.textContent,
      title: document.querySelector('#state-title').textContent,
      body: document.querySelector('#state-body').textContent,
      note: document.querySelector('#retry-note').textContent,
      disabled: document.querySelector('#retry-btn').disabled,
      brand: (document.querySelector('#hc-brand-name') || {}).textContent || '',
      state: document.querySelector('#offline').dataset.state,
    }));
    check(off.title === "Can't reach humanchat", 'offline title');
    check(off.body.indexOf('127.0.0.1:' + port + " didn't answer.") >= 0, 'offline body names the unreachable host');
    check(off.disabled === false && /Trying again in \d+s/.test(off.note), 'retry button enabled + countdown visible');
    check(off.brand === 'humanchat', 'desktop titlebar present on offline screen');
    assertNoBanned(off.text, 'offline visible text');
    check(!BANNED_STRICT.test(off.htmlText), 'offline page textContent has no banned substrings');
    await page.screenshot({ path: shot('07-desktop-offline.png') });

    // manual retry: completes and re-arms
    await page.click('#retry-btn');
    await page.waitForFunction(
      () => {
        const o = document.querySelector('#offline');
        return o && o.dataset.state === 'offline' && !document.querySelector('#retry-btn').disabled;
      },
      null,
      { timeout: 8000 }
    );
    check(true, 'manual retry completes and re-arms the countdown');

    // menu while offline
    await page.click('#hc-menu-btn');
    await page.waitForSelector('#hc-drawer.hc-open');
    await page.waitForTimeout(450);
    const conn = await page.textContent('#hc-conn-title');
    check(conn === "Can't reach humanchat", 'offline menu shows the unreachable state');
    await page.click('#hc-adv-toggle');
    await page.waitForSelector('#hc-adv-inner');
    await page.waitForFunction(
      () =>
        /Unavailable/.test((document.querySelector('#hc-forks-rows') || {}).textContent || '') &&
        /Unavailable/.test((document.querySelector('#hc-keys-rows') || {}).textContent || ''),
      null,
      { timeout: 8000 }
    );
    check(true, 'Advanced degrades gracefully while offline');
    await page.screenshot({ path: shot('08-desktop-offline-menu.png') });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(380);

    // bring the server up on the same port: the app should recover on its own
    const server = await startServer(port);
    try {
      await page.waitForURL(server.url + '/', { timeout: 20000 });
      await page.waitForSelector('[data-testid="screen-landing"]:not([hidden])', { timeout: 15000 });
      await page.waitForTimeout(550);
      check(true, 'auto-reconnects to the real landing page when the server returns');
      const text = await page.evaluate(() => document.body.innerText);
      assertNoBanned(text, 'recovered landing visible text');
      await page.screenshot({ path: shot('09-desktop-recovered.png') });
    } finally {
      await server.close();
    }
  } finally {
    await app.close().catch(() => {});
  }
}

async function testTorRequired() {
  console.log('— tor required: production origin refuses clearnet when Tor is unavailable');
  const { app, page } = await launch({
    HUMANCHAT_ORIGIN: 'https://humanchat.fyi',
    HUMANCHAT_TOR_SOCKS_PORT: '1',
    HUMANCHAT_TOR_BIN: '/nonexistent-tor',
    HUMANCHAT_RETRY_MS: '60000',
  });
  try {
    await page.waitForFunction(
      () =>
        location.protocol === 'file:' &&
        document.querySelector('#offline') &&
        document.querySelector('#offline').dataset.state === 'tor-required',
      null,
      { timeout: 15000 }
    );
    await page.waitForTimeout(300);
    const state = await page.evaluate(() => ({
      text: document.body.innerText,
      title: document.querySelector('#state-title').textContent,
      body: document.querySelector('#state-body').textContent,
      retry: !document.querySelector('#retry-btn').disabled,
    }));
    check(state.title === 'Tor is required', 'Tor-required screen title');
    check(/only connects through Tor\./.test(state.body), 'Tor-required screen explains Tor is mandatory');
    check(state.retry, 'retry is available after starting Tor');
    assertNoBanned(state.text, 'Tor-required screen visible text');
    check(!/ordinal|inscription/i.test(state.text), 'Tor-required screen has no banned UI words');
    await page.screenshot({ path: shot('10-desktop-tor-required.png') });
  } finally {
    await app.close().catch(() => {});
  }
}

async function testMobile() {
  console.log('— mobile width: 375px desktop chrome layout');
  const server = await startServer(0);
  const { app, page } = await launch({ HUMANCHAT_ORIGIN: server.url, HUMANCHAT_RETRY_MS: '500' });
  try {
    await page.waitForSelector('[data-testid="screen-landing"]:not([hidden])', { timeout: 20000 });
    await page.waitForFunction(() => !!document.querySelector('#hc-root #hc-titlebar'), null, { timeout: 10000 });
    await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      w.setSize(375, 760);
    });
    await page.waitForTimeout(500);
    const overflow = () =>
      page.evaluate(() => {
        const vw = window.innerWidth;
        const bad = [];
        for (const el of document.querySelectorAll('body *')) {
          if (el.closest('.ambient') || el.closest('#hc-drawer') || el.closest('#hc-modal')) continue;
          const cs = getComputedStyle(el);
          if (cs.position === 'fixed') continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.right > vw + 1 || r.left < -1) bad.push(el.tagName + '#' + el.id);
        }
        return { vw, scrollWidth: document.documentElement.scrollWidth, bad: bad.slice(0, 5) };
      });
    const width = await page.evaluate(() => window.innerWidth);
    check(width === 375, 'window renders at 375px (' + width + ')');
    const land = await overflow();
    check(land.scrollWidth <= 375 && land.bad.length === 0, 'landing does not overflow horizontally');
    const landText = await page.evaluate(() => document.body.innerText);
    assertNoBanned(landText, 'mobile landing visible text');
    await page.screenshot({ path: shot('11-desktop-mobile-landing.png') });

    await page.click('#hc-menu-btn');
    await page.waitForSelector('#hc-drawer.hc-open');
    await page.waitForTimeout(420);
    const drawer = await page.evaluate(() => {
      const r = document.querySelector('#hc-drawer').getBoundingClientRect();
      const b = document.querySelector('#hc-menu-btn').getBoundingClientRect();
      return { left: r.left, right: r.right, width: r.width, btnRight: b.right, vw: window.innerWidth };
    });
    check(drawer.left >= 0 && drawer.right <= drawer.vw + 1 && drawer.width >= 320, 'drawer fits 375px viewport');
    check(drawer.btnRight <= drawer.vw, 'menu button stays on screen');
    await page.screenshot({ path: shot('12-desktop-mobile-menu.png') });

    await page.click('[data-action="invite"]');
    await page.waitForSelector('#hc-invite-input');
    await page.waitForTimeout(280);
    const modal = await page.evaluate(() => {
      const r = document.querySelector('.hc-modal-card').getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: window.innerWidth, vh: window.innerHeight };
    });
    check(modal.left >= 0 && modal.right <= modal.vw + 1 && modal.bottom <= modal.vh, 'invite modal fits 375px viewport');
    await page.screenshot({ path: shot('13-desktop-mobile-invite.png') });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(240);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(340);
  } finally {
    await app.close().catch(() => {});
    await server.close();
  }
}

(async () => {
  console.log('humanchat desktop E2E' + (packagedExe ? ' [packaged: ' + packagedExe + ']' : ' [dev]'));
  try {
    await testOnline();
    await testOffline();
    await testTorRequired();
    await testMobile();
  } catch (err) {
    failures++;
    console.error('E2E crashed:', err && err.stack ? err.stack : err);
  }
  console.log(failures ? '\nE2E FAILED: ' + failures + ' check(s)' : '\nE2E passed');
  process.exit(failures ? 1 : 0);
})();
