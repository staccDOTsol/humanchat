(function () {
  'use strict';

  var root = document.getElementById('offline');
  var titleEl = document.getElementById('state-title');
  var bodyEl = document.getElementById('state-body');
  var noteEl = document.getElementById('retry-note');
  var btn = document.getElementById('retry-btn');
  var fill = document.getElementById('retry-fill');
  if (!root || !titleEl || !bodyEl || !noteEl || !btn || !fill) return;

  var api = window.humanchatDesktop || null;
  var state = null;
  var everOffline = false;
  var busy = false;
  var errorTitle = '';
  var errorBody = '';
  var retryEndsAt = 0;
  var retryWindow = 3000;
  var lastNote = '';
  var rafId = 0;

  function setNote(text) {
    if (text === lastNote) return;
    lastNote = text;
    noteEl.textContent = text;
  }

  function tick() {
    rafId = 0;
    if (!state || busy) return;
    if (root.dataset.state !== 'offline' && root.dataset.state !== 'tor-required') return;
    if (document.hidden) return;
    var remaining = retryEndsAt - Date.now();
    if (remaining < 0) remaining = 0;
    var ratio = Math.max(0, Math.min(1, remaining / retryWindow));
    fill.style.transform = 'scaleX(' + ratio.toFixed(4) + ')';
    if (remaining <= 80) setNote('Trying again…');
    else setNote('Trying again in ' + Math.max(1, Math.ceil(remaining / 1000)) + 's');
    rafId = requestAnimationFrame(tick);
  }

  function startTick() {
    if (!rafId) rafId = requestAnimationFrame(tick);
  }

  function render(next) {
    if (!next) return;
    state = next;
    var host = next.host || 'humanchat.fyi';

    if (next.status === 'online') {
      everOffline = false;
      root.dataset.state = 'online';
      titleEl.textContent = 'Connected';
      bodyEl.textContent = 'Opening humanchat…';
      setNote("You're back online.");
      btn.disabled = true;
      btn.textContent = 'Opening…';
      fill.style.transform = 'scaleX(1)';
      return;
    }

    if (next.status === 'connecting' && everOffline) {
      // A retry just succeeded: the main process is loading the real UI.
      root.dataset.state = 'checking';
      titleEl.textContent = 'Connected';
      bodyEl.textContent = 'Opening humanchat…';
      setNote("You're back online.");
      btn.disabled = true;
      btn.textContent = 'Try again';
      return;
    }

    if (next.status === 'connecting') {
      root.dataset.state = 'connecting';
      titleEl.textContent = 'Connecting to humanchat';
      bodyEl.textContent = "One moment. We're finding the room.";
      setNote('Checking the connection…');
      btn.disabled = true;
      btn.textContent = 'Try again';
      return;
    }

    if (next.status === 'tor-required') {
      everOffline = true;
      var torErr = next.error || null;
      errorTitle = (torErr && torErr.title) || 'Tor is required';
      errorBody = (torErr && torErr.body) || 'humanchat only connects through Tor. Start Tor on this Mac, then try again.';
      root.dataset.state = 'tor-required';
      titleEl.textContent = errorTitle;
      bodyEl.textContent = errorBody;
      btn.disabled = false;
      btn.textContent = 'Try again';
      retryWindow = Math.max(500, Number(next.retryInMs) || 3000);
      retryEndsAt = Date.now() + retryWindow;
      lastNote = '';
      tick();
      startTick();
      return;
    }

    if (next.status === 'retrying') {
      everOffline = true;
      if (!errorTitle) {
        errorTitle = "Can't reach humanchat";
        errorBody = host + " didn't answer. We'll keep trying.";
      }
      root.dataset.state = 'retrying';
      titleEl.textContent = errorTitle;
      bodyEl.textContent = errorBody;
      setNote('Trying again…');
      btn.disabled = true;
      btn.textContent = 'Try again';
      return;
    }

    // offline
    everOffline = true;
    var err = next.error || null;
    errorTitle = (err && err.title) || "Can't reach humanchat";
    errorBody = (err && err.body) || host + " didn't answer. We'll keep trying.";
    root.dataset.state = 'offline';
    titleEl.textContent = errorTitle;
    bodyEl.textContent = errorBody;
    btn.disabled = false;
    btn.textContent = 'Try again';
    retryWindow = Math.max(500, Number(next.retryInMs) || 3000);
    retryEndsAt = Date.now() + retryWindow;
    lastNote = '';
    // Paint the first frame immediately, then keep the countdown moving.
    tick();
    startTick();
  }

  function refresh(s) {
    if (s) render(s);
  }

  btn.addEventListener('click', function () {
    if (busy) return;
    if (!api) {
      setNote('Reconnecting is available in the desktop app.');
      return;
    }
    busy = true;
    btn.disabled = true;
    root.dataset.state = 'retrying';
    setNote('Trying again…');
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    api
      .retry()
      .then(function (next) {
        busy = false;
        render(next || state);
      })
      .catch(function () {
        busy = false;
        root.dataset.state = 'offline';
        btn.disabled = false;
        lastNote = '';
        retryEndsAt = Date.now() + retryWindow;
        tick();
        startTick();
      });
  });

  window.addEventListener('online', function () {
    if (busy || !api) return;
    if (!state || state.status === 'offline') {
      busy = true;
      root.dataset.state = 'retrying';
      setNote('Trying again…');
      api
        .retry()
        .then(function (next) {
          busy = false;
          render(next || state);
        })
        .catch(function () {
          busy = false;
          render(state || {});
        });
    }
  });

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) startTick();
  });

  if (!api) {
    root.dataset.state = 'offline';
    titleEl.textContent = "Can't reach humanchat";
    bodyEl.textContent = "This screen reconnects from the desktop app.";
    setNote('No connection');
    return;
  }

  api.onStatus(function (next) {
    refresh(next);
  });

  api
    .getState()
    .then(function (initial) {
      refresh(initial);
    })
    .catch(function () {
      root.dataset.state = 'offline';
      titleEl.textContent = "Can't reach humanchat";
      bodyEl.textContent = "Couldn't read the connection state.";
      setNote('Try again in a moment.');
      btn.disabled = false;
    });
})();
