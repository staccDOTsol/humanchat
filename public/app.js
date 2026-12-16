(function () {
  "use strict";

  var views = ["loading", "landing", "join", "login", "interview", "dispute", "chat", "feed", "doors", "gone"];
  var me = null;
  var joinCode = "";
  var chatWs = null;
  var chatLeaving = false;
  var chatRoom = "lounge";
  var chatPrev = "";
  var chatAwaiting = false;
  var interviewWs = null;
  var interviewPrev = "";
  var interviewDeadlineLocal = 0;
  var interviewTimerId = null;
  var interviewQuestionIndex = 0;
  var interviewQuestionNonce = "";
  var interviewSeq = 0;
  var interviewFinished = false;
  var interviewReconnects = 0;
  var interviewRetryBusy = false;
  var FEED_PRESET_KEY = "humanchat.feedPreset";
  var FEED_PRESETS = [
    { value: "default", label: "Default" },
    { value: "newest", label: "Newest" },
    { value: "closest", label: "Closest" },
    { value: "standing", label: "Standing" },
    { value: "any", label: "Any distance" },
    { value: "all", label: "All posts" },
    { value: "hot", label: "Hot" },
    { value: "new", label: "New" }
  ];
  var FEED_MAX_PART_BYTES = 64 * 1024;
  var FEED_MAX_POST_BYTES = 128 * 1024;
  var feedAttachments = [];
  var feedPreset = readStoredFeedPreset();
  var feedRefreshTimer = null;
  var chatRefreshTimer = null;

  function el(id) { return document.getElementById(id); }

  function show(name) {
    for (var i = 0; i < views.length; i++) {
      var node = el("view-" + views[i]);
      if (!node) continue;
      if (views[i] === name) node.removeAttribute("hidden");
      else node.setAttribute("hidden", "");
    }
    var first = document.querySelector("#view-" + name + " .primary");
    if (first && !first.disabled && !first.hidden) {
      try { first.focus({ preventScroll: true }); } catch (e) {}
    }
  }

  function setMsg(id, text, bad) {
    var node = el(id);
    if (!node) return;
    node.textContent = text || "";
    if (bad) node.classList.add("bad");
    else node.classList.remove("bad");
  }

  function setBusy(btn, busy, normal) {
    if (!btn) return;
    btn.disabled = !!busy;
    if (normal) btn.textContent = busy ? "One moment" : normal;
  }

  function api(path, body) {
    var opts = { method: body === undefined ? "GET" : "POST", credentials: "same-origin", headers: {} };
    if (body !== undefined) {
      opts.headers["content-type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    return fetch(path, opts).then(function (res) {
      var p = res.json().catch(function () { return null; });
      return p.then(function (data) {
        if (!res.ok || (data && data.ok === false)) {
          var err = new Error((data && data.error) || "error");
          err.status = res.status;
          err.code = (data && data.error) || "error";
          throw err;
        }
        return data;
      });
    });
  }

  function b64uToBuf(value) {
    var s = String(value).replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    var raw = atob(s);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out.buffer;
  }

  function bufToB64u(buf) {
    var bytes = new Uint8Array(buf);
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    var out = btoa(s).replace(/\+/g, "-").replace(/\//g, "_");
    while (out.charAt(out.length - 1) === "=") out = out.slice(0, -1);
    return out;
  }

  function prepCreate(options) {
    var out = {};
    for (var k in options) out[k] = options[k];
    out.challenge = b64uToBuf(options.challenge);
    if (options.user) {
      out.user = {};
      for (var u in options.user) out.user[u] = options.user[u];
      out.user.id = b64uToBuf(options.user.id);
    }
    if (Array.isArray(options.excludeCredentials)) {
      out.excludeCredentials = options.excludeCredentials.map(function (c) {
        var copy = {};
        for (var key in c) copy[key] = c[key];
        copy.id = b64uToBuf(c.id);
        return copy;
      });
    }
    return out;
  }

  function prepGet(options) {
    var out = {};
    for (var k in options) out[k] = options[k];
    out.challenge = b64uToBuf(options.challenge);
    if (Array.isArray(options.allowCredentials)) {
      out.allowCredentials = options.allowCredentials.map(function (c) {
        var copy = {};
        for (var key in c) copy[key] = c[key];
        copy.id = b64uToBuf(c.id);
        return copy;
      });
    }
    return out;
  }

  function serializeCredential(cred, mode) {
    var r = cred.response;
    var out = {
      id: cred.id,
      rawId: cred.id,
      type: cred.type,
      clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
    };
    if (cred.authenticatorAttachment) out.authenticatorAttachment = cred.authenticatorAttachment;
    if (mode === "create") {
      out.response = {
        clientDataJSON: bufToB64u(r.clientDataJSON),
        attestationObject: bufToB64u(r.attestationObject),
        transports: r.getTransports ? r.getTransports() : [],
      };
    } else {
      out.response = {
        clientDataJSON: bufToB64u(r.clientDataJSON),
        authenticatorData: bufToB64u(r.authenticatorData),
        signature: bufToB64u(r.signature),
      };
      if (r.userHandle && r.userHandle.byteLength) out.response.userHandle = bufToB64u(r.userHandle);
    }
    return out;
  }

  function msgFor(code) {
    if (code === "invalid_code" || code === "code_used" || code === "founder_used" || code === "challenge_used") return "This link is used or expired.";
    if (code === "rate_code" || code === "rate_ip") return "Too many tries. Wait a little.";
    if (code === "fresh_required") return "Verify your passkey to keep sending.";
    if (code === "paste") return "Paste is off. Type it.";
    if (code === "typing") return "Type it yourself, a little slower.";
    if (code === "rate") return "Slow down a little.";
    if (code === "length") return "Keep it under 500.";
    if (code === "room_full") return "That room is full.";
    if (code === "room") return "Use lowercase letters, numbers, or hyphens.";
    if (code === "once") return "Name can change once.";
    if (code === "invalid_name") return "Use two words and three digits.";
    if (code === "frozen") return "Invites are paused.";
    if (code === "standing") return "Not enough standing for that many uses (25 per use).";
    if (code === "uses") return "Enter how many uses, from 1 up.";
    if (code === "live_code") return "You already have a live invite.";
    if (code === "bad_post") return "That post is gone.";
    if (code === "full") return "No spots left.";
    if (code === "auth") return "Sign in again.";
    if (code === "proven_only") return "This unlocks when proven.";
    if (code === "not_allowed" || code === "self" || code === "limit" || code === "open_dispute") return "Cannot flag right now.";
    return "Something went wrong. Try again.";
  }

  function routeByStatus(status) {
    if (status === "removed") { show("gone"); return; }
    if (status === "applicant") { location.href = "/interview"; return; }
    if (status === "disputed") { location.href = "/dispute"; return; }
    if (status === "probation" || status === "proven") { location.href = "/chat"; return; }
    show("landing");
  }

  function loadMe() {
    return api("/api/me").then(function (data) {
      me = data.human;
      return me;
    }).catch(function () {
      me = null;
      return null;
    });
  }

  // ---- passkey actions ----
  function doRegister(code) {
    var btn = el("join-btn");
    setBusy(btn, true, "Create passkey");
    setMsg("join-msg", "Opening your passkey...");
    api("/api/join/options", { code: code }).then(function (data) {
      return navigator.credentials.create({ publicKey: prepCreate(data.options) });
    }).then(function (cred) {
      if (!cred) throw new Error("cancelled");
      setMsg("join-msg", "Creating your account...");
      return api("/api/register", { response: serializeCredential(cred, "create") });
    }).then(function () {
      location.href = "/interview";
    }).catch(function (err) {
      setBusy(btn, false, "Create passkey");
      if (err && err.code) setMsg("join-msg", msgFor(err.code), true);
      else setMsg("join-msg", "Passkey was cancelled.", true);
    });
  }

  function doLogin() {
    var btn = el("login-btn");
    setBusy(btn, true, "Continue with passkey");
    setMsg("login-msg", "Opening your passkey...");
    api("/api/login/options", {}).then(function (data) {
      return navigator.credentials.get({ publicKey: prepGet(data.options) });
    }).then(function (cred) {
      if (!cred) throw new Error("cancelled");
      setMsg("login-msg", "Signing in...");
      return api("/api/login/verify", { response: serializeCredential(cred, "get") });
    }).then(function (data) {
      me = data.human;
      routeByStatus(data.human.status);
    }).catch(function (err) {
      setBusy(btn, false, "Continue with passkey");
      if (err && err.code === "challenge_used") setMsg("login-msg", "That sign-in expired. Try again.", true);
      else if (err && err.code) setMsg("login-msg", msgFor(err.code), true);
      else setMsg("login-msg", "Passkey was cancelled.", true);
    });
  }

  function doReauth() {
    return api("/api/reauth/options", {}).then(function (data) {
      return navigator.credentials.get({ publicKey: prepGet(data.options) });
    }).then(function (cred) {
      if (!cred) throw new Error("cancelled");
      return api("/api/reauth/verify", { response: serializeCredential(cred, "get") });
    });
  }

  // ---- interview ----
  function stopInterviewTimer() {
    if (interviewTimerId) { clearInterval(interviewTimerId); interviewTimerId = null; }
  }

  function setRing(remainingMs) {
    var total = 45000;
    var rem = Math.max(0, Math.min(total, remainingMs));
    var seconds = Math.ceil(rem / 1000);
    el("interview-timer").textContent = String(seconds);
    var circle = el("interview-ring");
    var length = 169.65;
    circle.style.strokeDashoffset = String(length * (1 - rem / total));
  }

  function updateInterviewCount() {
    var input = el("interview-answer");
    var count = el("interview-count");
    if (input && count) count.textContent = String(input.value.length) + " / 280";
  }

  function updateInterviewProgress(index) {
    var bars = document.querySelectorAll(".progress-dots span");
    for (var i = 0; i < bars.length; i++) {
      if (i <= index) bars[i].classList.add("is-done");
      else bars[i].classList.remove("is-done");
    }
  }

  function autoGrow(node, maxHeight) {
    if (!node) return;
    node.style.height = "auto";
    if (node.scrollHeight > 0) {
      node.style.height = Math.min(node.scrollHeight, maxHeight) + "px";
    }
  }

  function startInterviewTimer() {
    stopInterviewTimer();
    interviewDeadlineLocal = Date.now() + 45000;
    setRing(45000);
    interviewTimerId = setInterval(function () {
      var rem = interviewDeadlineLocal - Date.now();
      setRing(rem);
      if (rem <= 0) {
        stopInterviewTimer();
        el("interview-answer").disabled = true;
        el("interview-send").disabled = true;
        setMsg("interview-status", "Time ran out.");
      }
    }, 100);
  }


  var scoringProgressId = null;
  var scoringStartedAt = 0;
  var scoringDone = 0;
  var SCORING_ESTIMATE_MS = 12000;

  function scoringEtaText(seconds) {
    if (seconds <= 0) return "Probably takes another few seconds.";
    if (seconds === 1) return "Probably takes another 1 second.";
    return "Probably takes another " + seconds + " seconds.";
  }

  function renderScoringProgress() {
    var box = el("scoring-progress");
    var fill = el("scoring-fill");
    var eta = el("scoring-eta");
    if (!box || !fill || !eta) return;
    var elapsed = Date.now() - scoringStartedAt;
    var byTime = elapsed / SCORING_ESTIMATE_MS;
    var byChecks = scoringDone / 3;
    var portion = Math.max(byTime, byChecks);
    if (portion > 0.95) portion = 0.95;
    fill.style.width = Math.round(portion * 100) + "%";
    var leftMs = SCORING_ESTIMATE_MS - elapsed;
    var leftChecks = Math.max(0, 3 - scoringDone) * 4000;
    var remain = Math.max(leftMs, scoringDone > 0 ? leftChecks : leftMs);
    if (scoringDone >= 3) remain = 0;
    eta.textContent = scoringEtaText(Math.ceil(remain / 1000));
  }

  function startScoringProgress() {
    stopScoringProgress(false);
    scoringStartedAt = Date.now();
    scoringDone = 0;
    var box = el("scoring-progress");
    if (box) box.hidden = false;
    renderScoringProgress();
    scoringProgressId = setInterval(renderScoringProgress, 250);
  }

  function stopScoringProgress(hide) {
    if (scoringProgressId) {
      clearInterval(scoringProgressId);
      scoringProgressId = null;
    }
    if (hide !== false) {
      var box = el("scoring-progress");
      if (box) box.hidden = true;
    }
  }

  function noteScoringCheck() {
    scoringDone += 1;
    if (scoringDone > 3) scoringDone = 3;
    renderScoringProgress();
  }

  function setDots(state) {
    for (var i = 0; i < 3; i++) {
      var dot = document.querySelector('[data-testid="prover-dot-' + i + '"]');
      if (!dot) continue;
      dot.classList.remove("green", "red");
      if (state === "pending") dot.classList.add("pending");
      if (state === "green") dot.classList.add("green");
      if (state === "red") dot.classList.add("red");
    }
  }

  function resetInterviewEditor() {
    interviewPrev = "";
    var input = el("interview-answer");
    input.value = "";
    input.disabled = false;
    input.style.height = "";
    updateInterviewCount();
    el("interview-send").hidden = false;
    el("interview-send").disabled = false;
    el("interview-send").textContent = interviewQuestionIndex === 2 ? "Finish" : "Send answer";
  }

  function connectInterview() {
    if (interviewWs) { try { interviewWs.onclose = null; interviewWs.close(); } catch (e) {} interviewWs = null; }
    stopInterviewTimer();
    setDots("pending");
    var proto = location.protocol === "https:" ? "wss://" : "ws://";
    var ws = new WebSocket(proto + location.host + "/ws?mode=interview");
    interviewWs = ws;
    ws.onmessage = function (ev) {
      var data;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
      if (data.type === "question") {
        stopScoringProgress(true);
        interviewFinished = false;
        interviewReconnects = 0;
        var keepAnswer = interviewQuestionIndex === data.index ? el("interview-answer").value : "";
        interviewQuestionIndex = data.index;
        interviewQuestionNonce = data.nonce || "";
        interviewSeq = Number.isInteger(data.seq) ? data.seq : 0;
        var step = el("interview-step") || document.querySelector('[data-testid="interview-step"]');
        if (step) step.textContent = String(data.index + 1) + " / 3";
        updateInterviewProgress(data.index);
        el("interview-question").textContent = data.question;
        setMsg("interview-status", "Type your answer.");
        el("interview-retry").hidden = true;
        resetInterviewEditor();
        if (keepAnswer) {
          el("interview-answer").value = keepAnswer;
          interviewPrev = keepAnswer;
          updateInterviewCount();
        }
        startInterviewTimer();
        try { el("interview-answer").focus({ preventScroll: true }); } catch (e) {}
      } else if (data.type === "scoring") {
        stopInterviewTimer();
        el("interview-answer").disabled = true;
        el("interview-send").disabled = true;
        setMsg("interview-status", "Checking your answers.");
        setDots("pending");
        startScoringProgress();
      } else if (data.type === "prover") {
        noteScoringCheck();
        var dot = document.querySelector('[data-testid="prover-dot-' + data.index + '"]');
        if (dot) {
          dot.classList.remove("green", "red", "pending");
          dot.classList.add(data.state);
        }
      } else if (data.type === "done") {
        interviewFinished = true;
        stopInterviewTimer();
        stopScoringProgress(true);
        if (data.admitted) {
          setMsg("interview-status", "You are in.");
          if (data.cleared) location.href = "/chat";
          else if (data.status === "disputed") location.href = "/dispute";
          else location.href = "/chat";
          return;
        }
        el("interview-answer").disabled = true;
        el("interview-send").disabled = true;
        el("interview-send").hidden = true;
        if (data.reason === "busy") setMsg("interview-status", "Provers are busy, try again", true);
        else if (data.reason === "typing") setMsg("interview-status", "Type your answer in your own words.", true);
        else if (data.reason === "timeout") setMsg("interview-status", "Time ran out.", true);
        else setMsg("interview-status", "We could not confirm this time.", true);
        el("interview-retry").hidden = false;
      } else if (data.type === "error") {
        if (data.code === "paste") setMsg("interview-status", "Paste is off. Type it.", true);
        else if (data.code === "fresh_required") setMsg("interview-status", msgFor("fresh_required"), true);
        else if (data.code === "typing") setMsg("interview-status", msgFor("typing"), true);
        else if (data.code === "length") setMsg("interview-status", "That answer is too long.", true);
        else if (data.code === "edit" || data.code === "replay") setMsg("interview-status", "One moment, try typing again.", true);
      }
    };
    ws.onclose = function () {
      if (interviewWs !== ws) return;
      interviewWs = null;
      var q = el("interview-question");
      if (q && q.textContent === "Get ready.") {
        setMsg("interview-status", "Could not start. Try again.", true);
        var retry = el("interview-retry");
        if (retry) retry.hidden = false;
        return;
      }
      if (interviewFinished) return;
      if (q && q.textContent && q.textContent !== "Get ready.") {
        interviewReconnects += 1;
        if (interviewReconnects > 2) {
          setMsg("interview-status", "Connection lost. Try again.", true);
          var retryLost = el("interview-retry");
          if (retryLost) retryLost.hidden = false;
          return;
        }
        setMsg("interview-status", "Connection lost. Reconnecting...", true);
        connectInterview();
      }
    };
    ws.onerror = function () {};
  }

  function startInterview() {
    show("interview");
    updateInterviewProgress(0);
    updateInterviewCount();
    el("interview-question").textContent = "Get ready.";
    interviewFinished = false;
    interviewReconnects = 0;
    el("interview-answer").value = "";
    interviewPrev = "";
    interviewQuestionIndex = -1;
    interviewQuestionNonce = "";
    interviewSeq = 0;
    el("interview-answer").disabled = true;
    el("interview-send").disabled = true;
    el("interview-retry").hidden = true;
    setMsg("interview-status", "Starting...");
    setDots("pending");
    loadMe().then(function (human) {
      if (!human) { setMsg("interview-status", "Sign in to take the interview."); return; }
      if (human.status === "removed") { show("gone"); return; }
      if (human.status === "disputed" && !human.fresh) { location.href = "/dispute"; return; }
      if (human.status === "probation" || human.status === "proven") { location.href = "/chat"; return; }
      var ready = human.activeInterviewId ? Promise.resolve() : api("/api/interview/retry", {});
      return ready.then(function () { connectInterview(); });
    }).catch(function (err) {
      setMsg("interview-status", err && err.code === "rate_code" ? "Too many tries. Wait a little." : "Could not start. Try again.", true);
      el("interview-retry").hidden = false;
    });
  }

  function sendInterviewEdit(at, del, ins) {
    if (!interviewWs || interviewWs.readyState !== 1) return;
    interviewSeq += 1;
    interviewWs.send(JSON.stringify({
      type: "edit",
      index: interviewQuestionIndex,
      nonce: interviewQuestionNonce,
      seq: interviewSeq,
      at: at,
      del: del,
      ins: ins,
    }));
  }

  function diffOf(oldText, newText) {
    var start = 0;
    var oldLen = oldText.length;
    var newLen = newText.length;
    while (start < oldLen && start < newLen && oldText.charCodeAt(start) === newText.charCodeAt(start)) start++;
    var oldEnd = oldLen;
    var newEnd = newLen;
    while (oldEnd > start && newEnd > start && oldText.charCodeAt(oldEnd - 1) === newText.charCodeAt(newEnd - 1)) {
      oldEnd--;
      newEnd--;
    }
    return { at: start, del: oldEnd - start, ins: newText.slice(start, newEnd) };
  }

  function wireEditor(input, getPrev, setPrev, sendEdit, extraGuard) {
    input.addEventListener("paste", function (ev) {
      ev.preventDefault();
      if (extraGuard) extraGuard("paste");
    });
    input.addEventListener("drop", function (ev) {
      ev.preventDefault();
      if (extraGuard) extraGuard("paste");
    });
    input.addEventListener("beforeinput", function (ev) {
      if (ev.inputType && ev.inputType.indexOf("Paste") >= 0) {
        ev.preventDefault();
        if (extraGuard) extraGuard("paste");
      }
    });
    input.addEventListener("input", function () {
      var prev = getPrev();
      var next = input.value;
      if (next === prev) return;
      var d = diffOf(prev, next);
      setPrev(next);
      sendEdit(d.at, d.del, d.ins);
    });
  }

  // ---- dispute ----
  function startDispute() {
    var btn = el("dispute-start");
    setBusy(btn, true, "Start check");
    setMsg("dispute-msg", "Confirm your passkey...");
    doReauth().then(function () {
      setMsg("dispute-msg", "Opening the questions...");
      return api("/api/dispute/start", {});
    }).then(function () {
      location.href = "/interview";
    }).catch(function (err) {
      setBusy(btn, false, "Start check");
      if (err && err.code) setMsg("dispute-msg", msgFor(err.code), true);
      else setMsg("dispute-msg", "Passkey was cancelled.", true);
    });
  }

  function showDispute() {
    show("dispute");
    setBusy(el("dispute-start"), false, "Start check");
    setMsg("dispute-msg", "");
    loadMe().then(function (human) {
      if (!human) { setMsg("dispute-msg", "Sign in to continue."); return; }
      if (human.status === "removed") show("gone");
      else if (human.status !== "disputed") routeByStatus(human.status);
    });
  }

  // ---- chat ----
  function closeChat() {
    chatLeaving = true;
    if (chatWs) { try { chatWs.close(); } catch (e) {} chatWs = null; }
  }

  function shortTime(at) {
    if (!at) return "";
    try {
      return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch (e) {
      return "";
    }
  }

  function setEmptyState(empty) {
    var node = el("chat-empty");
    if (node) node.hidden = !empty;
  }

  function appendMessage(msg) {
    var list = el("chat-messages");
    setEmptyState(false);
    var own = !!(me && msg.author === me.id);
    var li = document.createElement("li");
    li.className = own ? "msg own" : "msg";
    li.setAttribute("data-testid", "chat-message");
    li.setAttribute("data-message-id", String(msg.id));
    li.id = "message-" + String(msg.id);
    var top = document.createElement("div");
    top.className = "msg-top";
    var avatar = document.createElement("span");
    avatar.className = "msg-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = String(msg.name || "?").trim().charAt(0) || "?";
    top.appendChild(avatar);
    var name = document.createElement("span");
    name.className = "msg-name";
    name.setAttribute("data-testid", "chat-message-name");
    name.textContent = msg.name;
    top.appendChild(name);
    var timeText = shortTime(msg.at);
    if (timeText) {
      var time = document.createElement("span");
      time.className = "msg-time";
      time.textContent = timeText;
      top.appendChild(time);
    }
    if (me && me.status === "proven" && msg.author !== me.id) {
      var flag = document.createElement("button");
      flag.type = "button";
      flag.className = "flag";
      flag.setAttribute("data-testid", "chat-flag-btn-" + msg.id);
      flag.textContent = "Flag";
      flag.addEventListener("click", function () {
        flag.disabled = true;
        api("/api/flag", { targetId: msg.author }).then(function () {
          flag.textContent = "Flagged";
        }).catch(function (err) {
          flag.disabled = false;
          setMsg("chat-msg", msgFor(err && err.code), true);
        });
      });
      top.appendChild(flag);
    }
    var msgLink = document.createElement("a");
    msgLink.className = "msg-link";
    msgLink.href = "/chat/" + encodeURIComponent(msg.room || chatRoom || "lounge") + "/m/" + String(msg.id);
    msgLink.textContent = "Link";
    msgLink.setAttribute("data-testid", "chat-message-link");
    top.appendChild(msgLink);
    li.appendChild(top);
    if (typeof msg.standing === "number" || typeof msg.power === "number" || msg.rank != null) {
      var meta = document.createElement("div");
      meta.className = "msg-meta";
      meta.setAttribute("data-testid", "chat-message-meta");
      var rankBit = document.createElement("span");
      rankBit.setAttribute("data-testid", "chat-message-rank");
      rankBit.textContent = msg.rank != null ? "rank " + String(msg.rank) : "unranked";
      meta.appendChild(rankBit);
      var standingBit = document.createElement("span");
      standingBit.setAttribute("data-testid", "chat-message-standing");
      standingBit.textContent = "standing " + String(typeof msg.standing === "number" ? msg.standing : 0);
      meta.appendChild(standingBit);
      var powerBit = document.createElement("span");
      powerBit.setAttribute("data-testid", "chat-message-power");
      powerBit.textContent = "power " + String(typeof msg.power === "number" ? msg.power : 0);
      meta.appendChild(powerBit);
      li.appendChild(meta);
    }
    if (Array.isArray(msg.parts) && msg.parts.length) {
      /* parts render below */
    } else if (msg.text === "https://fullstacc.fun/stream") {
      var radio = document.createElement("audio");
      radio.className = "msg-radio";
      radio.setAttribute("data-testid", "first-radio-player");
      radio.controls = true;
      radio.preload = "none";
      radio.src = "https://fullstacc.fun/stream";
      li.appendChild(radio);
    } else {
      var text = document.createElement("span");
      text.className = "msg-text";
      text.setAttribute("data-testid", "chat-message-text");
      text.textContent = msg.text;
      li.appendChild(text);
    }
    if (Array.isArray(msg.parts) && msg.parts.length) {
      appendFeedContent(li, msg.parts, msg.text, false);
    }
    function appendEngagementNotes(items, label, testid) {
      if (!Array.isArray(items) || !items.length) return;
      var box = document.createElement("div");
      box.className = "msg-engagement-notes";
      box.setAttribute("data-testid", testid);
      for (var n = 0; n < items.length; n++) {
        var note = document.createElement("div");
        note.className = "msg-engagement-note";
        var who = document.createElement("span");
        who.className = "msg-name";
        who.textContent = (items[n].name || "Someone") + " " + label;
        var body = document.createElement("span");
        body.className = "msg-text";
        body.textContent = items[n].text || "";
        note.appendChild(who);
        note.appendChild(body);
        box.appendChild(note);
      }
      li.appendChild(box);
    }
    appendEngagementNotes(msg.replyItems, "replied", "chat-message-replies");
    appendEngagementNotes(msg.quoteItems, "quoted", "chat-message-quotes");
    var actions = document.createElement("div");
    actions.className = "feed-post-actions msg-actions";
    actions.setAttribute("data-testid", "chat-message-engagements");
    function vouchCount(n) { return n ? " " + String(n) : ""; }
    var replyBtn = document.createElement("button");
    replyBtn.type = "button";
    replyBtn.className = "secondary";
    replyBtn.setAttribute("data-testid", "chat-message-reply");
    replyBtn.textContent = "Reply" + vouchCount(msg.replies);
    var likeBtn = document.createElement("button");
    likeBtn.type = "button";
    likeBtn.className = msg.liked ? "secondary liked" : "secondary";
    likeBtn.setAttribute("data-testid", "chat-message-like");
    likeBtn.textContent = (msg.liked ? "Liked" : "Like") + vouchCount(msg.likes);
    var repostBtn = document.createElement("button");
    repostBtn.type = "button";
    repostBtn.className = "secondary";
    repostBtn.setAttribute("data-testid", "chat-message-repost");
    repostBtn.textContent = (msg.reposted ? "Reposted" : "Repost") + vouchCount(msg.reposts);
    var quoteBtn = document.createElement("button");
    quoteBtn.type = "button";
    quoteBtn.className = "secondary";
    quoteBtn.setAttribute("data-testid", "chat-message-quote");
    quoteBtn.textContent = (msg.quoted ? "Quoted" : "Quote post") + vouchCount(msg.quotes);
    var vouchBit = document.createElement("span");
    vouchBit.className = "msg-vouch-count";
    vouchBit.setAttribute("data-testid", "chat-message-vouches");
    var vouchTotal = typeof msg.vouches === "number" ? msg.vouches : 0;
    vouchBit.textContent = String(vouchTotal) + (vouchTotal === 1 ? " vouch" : " vouches");
    actions.appendChild(replyBtn);
    actions.appendChild(likeBtn);
    actions.appendChild(repostBtn);
    actions.appendChild(quoteBtn);
    actions.appendChild(vouchBit);
    li.appendChild(actions);

    var replyForm = document.createElement("form");
    replyForm.className = "composer";
    replyForm.hidden = true;
    var replyInput = document.createElement("input");
    replyInput.type = "text";
    replyInput.maxLength = 500;
    replyInput.placeholder = "Reply";
    replyInput.setAttribute("aria-label", "Reply");
    var replySend = document.createElement("button");
    replySend.type = "submit";
    replySend.className = "secondary";
    replySend.textContent = "Reply";
    replyForm.appendChild(replyInput);
    replyForm.appendChild(replySend);
    li.appendChild(replyForm);

    var quoteForm = document.createElement("form");
    quoteForm.className = "composer";
    quoteForm.hidden = true;
    var quoteInput = document.createElement("input");
    quoteInput.type = "text";
    quoteInput.maxLength = 500;
    quoteInput.placeholder = "Quote post";
    quoteInput.setAttribute("aria-label", "Quote post");
    var quoteSend = document.createElement("button");
    quoteSend.type = "submit";
    quoteSend.className = "secondary";
    quoteSend.textContent = "Quote post";
    quoteForm.appendChild(quoteInput);
    quoteForm.appendChild(quoteSend);
    li.appendChild(quoteForm);

    function applyEngagement(data) {
      likeBtn.className = data.liked ? "secondary liked" : "secondary";
      likeBtn.textContent = (data.liked ? "Liked" : "Like") + vouchCount(data.likes);
      replyBtn.textContent = "Reply" + vouchCount(data.replies);
      repostBtn.textContent = (data.reposted ? "Reposted" : "Repost") + vouchCount(data.reposts);
      quoteBtn.textContent = (data.quoted ? "Quoted" : "Quote post") + vouchCount(data.quotes);
      var total = typeof data.vouches === "number" ? data.vouches : 0;
      vouchBit.textContent = String(total) + (total === 1 ? " vouch" : " vouches");
      msg.vouches = total;
      msg.noVouch = false;
    }
    function sendEngagement(kind, text) {
      return api("/api/messages/" + String(msg.id) + "/" + kind, text === undefined ? {} : { text: text }).then(function (data) {
        applyEngagement(data);
        if (kind === "reply" || kind === "quote") {
          api("/api/chat?room=" + encodeURIComponent(msg.room || chatRoom || "lounge")).then(function (room) {
            renderMessages(room.messages || []);
          }).catch(function () {});
        }
        if (typeof refreshMe === "function") refreshMe();
      }).catch(function (err) {
        setMsg("chat-msg", err && err.code === "auth" ? "Sign in to vouch." : "Could not save that vouch.", true);
      });
    }
    likeBtn.addEventListener("click", function () { sendEngagement("like"); });
    repostBtn.addEventListener("click", function () { sendEngagement("repost"); });
    replyBtn.addEventListener("click", function () {
      replyForm.hidden = !replyForm.hidden;
      if (!replyForm.hidden) replyInput.focus();
    });
    quoteBtn.addEventListener("click", function () {
      quoteForm.hidden = !quoteForm.hidden;
      if (!quoteForm.hidden) quoteInput.focus();
    });
    replyForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var text = replyInput.value.trim();
      if (!text) return;
      sendEngagement("reply", text).then(function () { replyInput.value = ""; replyForm.hidden = true; });
    });
    quoteForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var text = quoteInput.value.trim();
      if (!text) return;
      sendEngagement("quote", text).then(function () { quoteInput.value = ""; quoteForm.hidden = true; });
    });

    list.appendChild(li);
    while (list.children.length > 200) {
      var drop = list.firstChild;
      if (drop && drop.querySelector && drop.querySelector('[data-testid="first-radio-player"]') && list.children.length > 1) drop = list.children[1];
      list.removeChild(drop);
    }
    list.scrollTop = list.scrollHeight;
  }

  function renderMessages(list) {
    var container = el("chat-messages");
    while (container.firstChild) container.removeChild(container.firstChild);
    var visible = [];
    for (var v = 0; v < (list || []).length; v++) {
      var item = list[v];
      var own = !!(me && item.author === me.id);
      if (item.noVouch && !own) continue;
      visible.push(item);
    }
    setEmptyState(visible.length === 0);
    for (var i = 0; i < visible.length; i++) appendMessage(visible[i]);
    var msgMatch = location.pathname.match(/^\/chat\/[a-z0-9-]{1,32}\/m\/(\d+)/);
    var hashMatch = location.hash.match(/^#message-(\d+)/);
    var mid = msgMatch ? msgMatch[1] : (hashMatch ? hashMatch[1] : "");
    if (mid) {
      var target = document.getElementById("message-" + mid);
      if (target && target.scrollIntoView) target.scrollIntoView();
    }
  }

  function setText(id, text) {
    var node = el(id);
    if (node) node.textContent = String(text);
  }

  function powerFor(human) {
    if (!human) return 0;
    if (typeof human.power === "number") return human.power;
    var stake = Number(human.vouchStake) || 25;
    return Math.max(0, Math.floor(Number(human.standing || 0) / stake));
  }

  function powerAffordText(power) {
    return "You can invite " + String(power) + (power === 1 ? " person." : " people.");
  }

  function applyProfile(human) {
    if (!human) return;
    me = human;
    var power = powerFor(human);
    var rank = human.rank != null ? human.rank : human.standingRank;
    setText("chat-name", human.name);
    setText("chat-standing", human.standing);
    setText("chat-power", power);
    setText("chat-power-inline", power);
    setText("chat-power-people", powerAffordText(power));
    setText("chat-invite-power", power);
    setText("chat-invite-people", power === 1 ? "person" : "people");
    setText("chat-rank", rank != null ? "rank " + String(rank) : "unranked");
    if (el("feed-name")) setText("feed-name", human.name);
    if (el("feed-standing")) setText("feed-standing", human.standing);
    if (el("feed-power")) setText("feed-power", power);
    if (el("feed-rank")) setText("feed-rank", rank != null ? "rank " + String(rank) : "unranked");
    if (el("chat-presale-state")) el("chat-presale-state").textContent = human.presaleHeld ? "1 spot held" : "No spot held";
    if (el("chat-presale")) el("chat-presale").textContent = human.presaleHeld ? "Release spot" : "Hold my spot";
    setDoorsNav(human.status === "proven");
    var vouchBtn = el("chat-vouch");
    if (vouchBtn) {
      if (human.status !== "proven" && human.status !== "probation") {
        vouchBtn.disabled = true;
        vouchBtn.title = "Unlocks when admitted";
      } else if (human.frozen) {
        vouchBtn.disabled = true;
        vouchBtn.title = "Invites are paused";
      } else {
        vouchBtn.disabled = false;
        vouchBtn.title = "";
      }
    }
    var presaleBtn = el("chat-presale");
    if (presaleBtn) {
      if (human.status !== "proven") {
        presaleBtn.disabled = true;
        presaleBtn.title = "Unlocks when proven";
      } else {
        presaleBtn.disabled = false;
        presaleBtn.title = "";
      }
    }
    var editBtn = el("chat-name-edit");
    if (editBtn) {
      editBtn.disabled = !!human.nameEdited;
      if (human.nameEdited) editBtn.textContent = "Name set";
    }
  }

  function refreshMe() {
    return api("/api/me").then(function (data) {
      applyProfile(data.human);
      return data.human;
    }).catch(function () { return null; });
  }

  function setDoorsNav(proven) {
    var actions = el("chat-actions");
    if (!actions) return;
    var existing = actions.querySelector('[data-testid="nav-doors"]');
    if (proven) {
      if (existing) return;
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "secondary nav-doors";
      btn.setAttribute("data-testid", "nav-doors");
      btn.textContent = "Doors";
      btn.addEventListener("click", function () { location.href = "/doors"; });
      actions.insertBefore(btn, actions.firstChild);
    } else if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing);
    }
  }

  function cloneTemplate(id) {
    var tpl = el(id);
    if (!tpl || !tpl.content) return null;
    return tpl.content.cloneNode(true);
  }

  function setDoorPresaleState(held) {
    var status = el("doors-presale-status");
    if (status) status.textContent = held ? "1 spot held" : "No spot held";
  }

  function requestTicket(audience, btn) {
    if (btn) btn.disabled = true;
    setMsg("doors-error", "");
    api("/api/ticket", { audience: audience }).then(function (data) {
      if (btn) btn.disabled = false;
      var out = el("doors-ticket-output");
      if (!out) return;
      out.textContent = data && data.ticket ? String(data.ticket) : "";
      out.hidden = !out.textContent;
    }).catch(function (err) {
      if (btn) btn.disabled = false;
      setMsg("doors-error", msgFor(err && err.code), true);
    });
  }

  function reserveDoorSpot() {
    var btn = el("doors-presale-reserve");
    if (btn) btn.disabled = true;
    setMsg("doors-error", "");
    api("/api/presale/reserve", {}).then(function (data) {
      if (btn) btn.disabled = false;
      if (me) me.presaleHeld = !!data.held;
      setDoorPresaleState(!!data.held);
    }).catch(function (err) {
      if (btn) btn.disabled = false;
      setMsg("doors-error", msgFor(err && err.code), true);
    });
  }

  function cancelDoorSpot() {
    var btn = el("doors-presale-cancel");
    if (btn) btn.disabled = true;
    setMsg("doors-error", "");
    api("/api/presale/cancel", {}).then(function (data) {
      if (btn) btn.disabled = false;
      if (me) me.presaleHeld = !!data.held;
      setDoorPresaleState(!!data.held);
    }).catch(function (err) {
      if (btn) btn.disabled = false;
      setMsg("doors-error", msgFor(err && err.code), true);
    });
  }

  function showDoors(human) {
    var body = el("doors-body");
    if (!body) return;
    while (body.firstChild) body.removeChild(body.firstChild);
    var frag = cloneTemplate("tpl-doors");
    if (!frag) return;
    body.appendChild(frag);
    setDoorPresaleState(!!(human && human.presaleHeld));
    var buttons = body.querySelectorAll("[data-audience]");
    for (var i = 0; i < buttons.length; i++) {
      (function (btn) {
        btn.addEventListener("click", function () {
          requestTicket(btn.getAttribute("data-audience"), btn);
        });
      })(buttons[i]);
    }
    var reserve = el("doors-presale-reserve");
    if (reserve) reserve.addEventListener("click", reserveDoorSpot);
    var cancel = el("doors-presale-cancel");
    if (cancel) cancel.addEventListener("click", cancelDoorSpot);
    show("doors");
  }

  function showDoorsDenied() {
    var body = el("doors-body");
    if (!body) return;
    while (body.firstChild) body.removeChild(body.firstChild);
    var frag = cloneTemplate("tpl-doors-denied");
    if (!frag) return;
    body.appendChild(frag);
    show("doors");
  }

  function startDoors() {
    show("loading");
    loadMe().then(function (human) {
      if (!human) { showDoorsDenied(); return; }
      if (human.status === "removed") { show("gone"); return; }
      if (human.status === "proven") { showDoors(human); return; }
      showDoorsDenied();
    }).catch(function () { showDoorsDenied(); });
  }


  function joinRoom(room) {
    room = String(room || "").trim().toLowerCase();
    if (!/^[a-z0-9-]{1,32}$/.test(room)) {
      setMsg("chat-msg", "Use lowercase letters, numbers, or hyphens.", true);
      return;
    }
    if (!chatWs || chatWs.readyState !== 1) {
      var roomPath = "/chat/" + encodeURIComponent(room);
      if (location.pathname.indexOf(roomPath) !== 0) history.pushState({}, "", roomPath);
      showPublicChat(room);
      return;
    }
    chatWs.send(JSON.stringify({ type: "join", room: room }));
  }

  function connectChat() {
    closeChat();
    chatLeaving = false;
    var proto = location.protocol === "https:" ? "wss://" : "ws://";
    var ws = new WebSocket(proto + location.host + "/ws?mode=chat");
    chatWs = ws;
    ws.onmessage = function (ev) {
      var data;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
      if (data.type === "ready") {
        chatRoom = data.room || "lounge";
        el("chat-room").textContent = chatRoom;
        var wanted = roomFromPath();
        if (wanted && wanted !== chatRoom) joinRoom(wanted);
        el("chat-name").textContent = data.you.name;
        el("chat-standing").textContent = String(data.you.standing);
        if (typeof data.you.power === "number") el("chat-power").textContent = String(data.you.power);
        var readyRank = data.you.rank != null ? data.you.rank : data.you.standingRank;
        el("chat-rank").textContent = readyRank != null ? "rank " + String(readyRank) : "unranked";
        el("chat-input").disabled = false;
        el("chat-send").disabled = false;
        if (!data.you.fresh) el("chat-reauth").hidden = false;
        else el("chat-reauth").hidden = true;
        renderMessages(data.messages || []);
        setMsg("chat-msg", "");
        refreshMe();
      } else if (data.type === "joined") {
        chatRoom = data.room;
        el("chat-room").textContent = chatRoom;
        var roomPath = "/chat/" + encodeURIComponent(chatRoom);
        if (location.pathname !== roomPath) history.pushState({}, "", roomPath);
        renderMessages(data.messages || []);
      } else if (data.type === "history") {
        renderMessages(data.messages || []);
      } else if (data.type === "message") {
        if (!(data.message && data.message.noVouch && !(me && data.message.author === me.id))) appendMessage(data.message);
        if (me && data.message.author === me.id && chatAwaiting) {
          chatAwaiting = false;
          chatPrev = "";
          el("chat-input").value = "";
          el("chat-input").style.height = "";
          el("chat-send").disabled = false;
        }
        refreshMe();
      } else if (data.type === "slash") {
        var slashYou = data.you || {};
        if (me) {
          if (typeof slashYou.standing === "number") me.standing = slashYou.standing;
          if (typeof slashYou.frozen === "boolean") me.frozen = slashYou.frozen;
          if (typeof slashYou.status === "string") me.status = slashYou.status;
          applyProfile(me);
        }
        if (typeof slashYou.standing === "number") {
          el("chat-standing").textContent = String(slashYou.standing);
          var slashStake = Number(me && me.vouchStake) || 25;
          el("chat-power").textContent = String(Math.max(0, Math.floor(slashYou.standing / slashStake)));
        }
        if (slashYou.reprove || slashYou.status === "disputed") {
          chatLeaving = true;
          location.href = "/dispute";
          return;
        }
        refreshMe();
        setMsg("chat-msg", slashYou.frozen ? "A connected person was removed. Invites are paused." : "A connected person was removed.", false);
      } else if (data.type === "error") {
        if (data.code === "fresh_required") {
          el("chat-reauth").hidden = false;
          setMsg("chat-msg", msgFor("fresh_required"), true);
        } else if (data.code === "replaced") {
          chatLeaving = true;
        } else if (data.code === "closed" || data.code === "auth") {
          chatLeaving = true;
          loadMe().then(function (human) { if (human) routeByStatus(human.status); else show("landing"); });
        } else {
          chatAwaiting = false;
          el("chat-send").disabled = false;
          setMsg("chat-msg", msgFor(data.code), true);
        }
      } else if (data.type === "pong") {
        // keepalive
      }
    };
    ws.onclose = function (ev) {
      if (chatWs !== ws) return;
      chatWs = null;
      if (chatLeaving) return;
      if (ev && ev.code === 4000) return;
      loadMe().then(function (human) {
        if (!human) { show("landing"); return; }
        if (human.status !== "probation" && human.status !== "proven") { routeByStatus(human.status); return; }
        el("chat-input").disabled = true;
        el("chat-send").disabled = true;
        setMsg("chat-msg", "Reconnecting...", true);
        setTimeout(function () { if (!chatLeaving && me && (me.status === "probation" || me.status === "proven")) connectChat(); }, 1500);
      });
    };
    ws.onerror = function () {};
  }

  function roomFromPath() {
    var path = location.pathname;
    if (path.indexOf("/chat/") === 0) {
      var room = decodeURIComponent(path.slice(6)).split("/")[0].trim().toLowerCase();
      if (/^[a-z0-9-]{1,32}$/.test(room)) return room;
    }
    return "lounge";
  }

  function showPublicChat(room) {
    el("chat-name").textContent = "Guest";
    el("chat-input").disabled = true;
    el("chat-send").disabled = true;
    api("/api/chat?room=" + encodeURIComponent(room)).then(function (data) {
      chatRoom = data.room || room;
      el("chat-room").textContent = chatRoom;
      renderMessages(data.messages || []);
    }).catch(function () {
      setMsg("chat-msg", "Could not load this room.", true);
    });
  }

  function startChat() {
    show("chat");
    el("chat-input").disabled = true;
    el("chat-send").disabled = true;
    setMsg("chat-msg", "");
    if (chatRefreshTimer) { clearInterval(chatRefreshTimer); chatRefreshTimer = null; }
    var room = roomFromPath();
    loadMe().then(function (human) {
      if (!human) { showPublicChat(room); return; }
      if (human.status === "removed") { show("gone"); return; }
      if (human.status !== "probation" && human.status !== "proven") { showPublicChat(room); return; }
      applyProfile(human);
      connectChat();
      chatRefreshTimer = setInterval(function () {
        if (location.pathname.indexOf("/chat") !== 0) return;
        refreshMe();
        var panel = el("chat-advanced-panel");
        if (panel && !panel.hidden) loadAdvanced(true);
      }, 5000);
    }).catch(function () { showPublicChat(room); });
  }

  function doReauthInChat() {
    var btn = el("chat-reauth");
    btn.disabled = true;
    setMsg("chat-msg", "Confirm your passkey...");
    doReauth().then(function (data) {
      btn.disabled = false;
      btn.hidden = true;
      if (me) me.fresh = true;
      setMsg("chat-msg", "Verified.");
      refreshMe();
    }).catch(function (err) {
      btn.disabled = false;
      if (err && err.code) setMsg("chat-msg", msgFor(err.code), true);
      else setMsg("chat-msg", "Passkey was cancelled.", true);
    });
  }

  function reserveOrCancelSpot() {
    var held = me && me.presaleHeld;
    var btn = el("chat-presale");
    btn.disabled = true;
    api(held ? "/api/presale/cancel" : "/api/presale/reserve", {}).then(function (data) {
      btn.disabled = false;
      if (me) me.presaleHeld = !!data.held;
      applyProfile(me);
      setMsg("chat-msg", data.held ? "1 spot held" : "Spot released");
    }).catch(function (err) {
      btn.disabled = false;
      setMsg("chat-msg", msgFor(err && err.code), true);
    });
  }

  function readInviteUses() {
    var node = el("chat-vouch-panel-uses");
    var raw = node ? String(node.value || "").trim() : "";
    if (!/^\d+$/.test(raw)) return null;
    var uses = Number(raw);
    if (!Number.isInteger(uses) || uses < 1 || uses > 1000000) return null;
    return uses;
  }

  function toggleInvitePanel() {
    var panel = el("chat-vouch-row");
    if (!panel) return;
    var open = panel.hidden;
    panel.hidden = !open;
    if (!open) return;
    var input = el("chat-vouch-panel-uses");
    if (input && !input.value) input.value = "1";
    if (me) applyProfile(me);
    try { if (input) { input.focus(); input.select(); } } catch (e) {}
  }

  function makeInvite() {
    var uses = readInviteUses();
    if (uses === null) {
      setMsg("chat-msg", "Enter a whole number of people from 1 to 1000000.", true);
      return;
    }
    if (me && me.status !== "proven" && me.status !== "probation") {
      setMsg("chat-msg", msgFor("proven_only"), true);
      return;
    }
    var stake = Number(me && me.vouchStake) || 25;
    if (me && uses * stake > Number(me.standing || 0)) {
      setMsg("chat-msg", "Not enough standing for " + uses + " uses (" + String(uses * stake) + " needed).", true);
      return;
    }
    var btn = el("chat-vouch-make");
    if (btn) btn.disabled = true;
    api("/api/vouch", { uses: uses }).then(function (data) {
      if (btn) btn.disabled = false;
      var link = location.origin + data.path;
      el("chat-vouch-link").value = link;
      el("chat-vouch-row").hidden = false;
      var used = Number(data.uses) || uses;
      var summary = el("chat-vouch-summary");
      if (summary) {
        summary.textContent = String(used) + (used === 1 ? " use" : " uses") + " · locks " + String(used * stake) +
          " standing · power left " + String(data.power);
      }
      try { el("chat-vouch-link").focus(); el("chat-vouch-link").select(); } catch (e) {}
      setMsg("chat-msg", "Invite ready for " + String(used) + (used === 1 ? " use." : " uses."));
      if (me && typeof data.power === "number") me.power = data.power;
      refreshMe();
    }).catch(function (err) {
      if (btn) btn.disabled = false;
      setMsg("chat-msg", msgFor(err && err.code), true);
      if (err && (err.code === "frozen" || err.code === "standing")) refreshMe();
    });
  }

  function saveName() {
    var name = el("chat-new-name").value.trim();
    api("/api/name", { name: name }).then(function (data) {
      if (me) { me.name = data.name; me.nameEdited = true; }
      applyProfile(me);
      el("chat-name-row").hidden = true;
      setMsg("chat-msg", "Name saved.");
    }).catch(function (err) {
      setMsg("chat-msg", msgFor(err && err.code), true);
    });
  }

  function sendChatEdit(at, del, ins) {
    if (!chatWs || chatWs.readyState !== 1) return;
    chatWs.send(JSON.stringify({ type: "edit", at: at, del: del, ins: ins }));
  }

  // ---- public feed ----
  function normalizeFeedPreset(value) {
    for (var i = 0; i < FEED_PRESETS.length; i++) {
      if (FEED_PRESETS[i].value === value) return value;
    }
    return "default";
  }

  function readStoredFeedPreset() {
    try {
      var stored = window.localStorage.getItem(FEED_PRESET_KEY);
      return stored ? normalizeFeedPreset(stored) : "default";
    } catch (e) {
      return "default";
    }
  }

  function storeFeedPreset(value) {
    try { window.localStorage.setItem(FEED_PRESET_KEY, value); } catch (e) {}
  }

  function syncFeedPresetControls() {
    var ids = ["feed-preset", "chat-advanced-feed-preset"];
    for (var i = 0; i < ids.length; i++) {
      var node = el(ids[i]);
      if (node) node.value = feedPreset;
    }
  }

  function setFeedPreset(value, reloadFeed) {
    feedPreset = normalizeFeedPreset(value);
    storeFeedPreset(feedPreset);
    syncFeedPresetControls();
    if (reloadFeed && location.pathname === "/feed") loadFeed();
  }

  function buildPresetSelect(id, testid, labelText) {
    var select = document.createElement("select");
    select.id = id;
    select.className = "preset-select";
    select.setAttribute("data-testid", testid);
    select.setAttribute("aria-label", labelText);
    for (var i = 0; i < FEED_PRESETS.length; i++) {
      var option = document.createElement("option");
      option.value = FEED_PRESETS[i].value;
      option.textContent = FEED_PRESETS[i].label;
      select.appendChild(option);
    }
    select.value = feedPreset;
    select.addEventListener("change", function () {
      setFeedPreset(select.value, false);
    });
    return select;
  }

  function appendFeedPresetControl(panel) {
    var row = document.createElement("div");
    row.className = "advanced-row advanced-preset-row";
    var label = document.createElement("label");
    label.className = "advanced-label";
    label.setAttribute("for", "chat-advanced-feed-preset");
    label.textContent = "Feed order";
    row.appendChild(label);
    row.appendChild(buildPresetSelect("chat-advanced-feed-preset", "chat-advanced-feed-preset", "Feed order"));
    panel.appendChild(row);
  }

  function postMsgFor(code) {
    if (code === "length") return "Keep it under 280.";
    if (code === "bad_parent") return "That post is gone.";
    if (code === "bad_repost") return "That post cannot be reposted.";
    if (code === "bad_quote") return "That post cannot be quoted.";
    if (code === "bad_mime") return "That file type is not supported.";
    if (code === "part_size") return "Each part must be under 64 KB.";
    if (code === "post_size") return "Parts together must be under 128 KB.";
    if (code === "parts") return "Too many parts.";
    return msgFor(code);
  }

  function baseMime(mime) {
    return String(mime || "").toLowerCase().split(";")[0].trim();
  }

  function utf8Bytes(text) {
    try { return new TextEncoder().encode(text).length; } catch (e) { return text.length; }
  }

  function bytesToBase64(bytes) {
    var chunks = [];
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
    }
    return btoa(chunks.join(""));
  }

  function feedMimeForFile(file) {
    var mime = String(file.type || "").trim();
    if (mime) return mime;
    return "application/octet-stream";
  }

  function isTextualMime(mime) {
    var m = baseMime(mime);
    return m.indexOf("text/") === 0 || m === "application/json" || m === "application/xml" ||
      m.indexOf("+json") > 0 || m.indexOf("+xml") > 0;
  }

  function partDataUrl(mime, content) {
    return partDownloadUrl(mime, content);
  }

  function partDownloadUrl(mime, content) {
    var raw = String(content || "");
    var compact = raw.replace(/\s+/g, "");
    var looksBase64 = compact.length > 0 && compact.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(compact);
    if (looksBase64) return "data:" + baseMime(mime) + ";base64," + compact;
    var bytes = new TextEncoder().encode(raw);
    return "data:" + baseMime(mime) + ";base64," + bytesToBase64(bytes);
  }

  function downloadNameForMime(mime) {
    var m = baseMime(mime) || "application/octet-stream";
    var sub = m.split("/")[1] || "file";
    sub = sub.replace(/[^a-z0-9.+-]/g, "");
    return "attachment." + (sub.indexOf(".") >= 0 ? sub : sub + ".bin");
  }

  function readFeedFile(file) {
    return new Promise(function (resolve, reject) {
      var mime = feedMimeForFile(file);
      if (!mime) mime = "application/octet-stream";
      if (file.size > FEED_MAX_PART_BYTES) { reject({ code: "part_size" }); return; }
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error("read")); };
      if (isTextualMime(mime)) {
        reader.onload = function () {
          var content = String(reader.result || "");
          if (!content) { reject({ code: "length" }); return; }
          resolve({ mime: mime, content: content, name: String(file.name || mime) });
        };
        reader.readAsText(file);
      } else {
        reader.onload = function () {
          var bytes = new Uint8Array(reader.result);
          resolve({ mime: mime, content: bytesToBase64(bytes), name: String(file.name || mime) });
        };
        reader.readAsArrayBuffer(file);
      }
    });
  }

  function feedAttachmentBytes() {
    var total = 0;
    for (var i = 0; i < feedAttachments.length; i++) total += utf8Bytes(feedAttachments[i].content);
    return total;
  }

  function renderFeedAttachments() {
    var box = el("feed-attachments");
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    box.hidden = feedAttachments.length === 0;
    for (var i = 0; i < feedAttachments.length; i++) {
      (function (attachment, index) {
        var row = document.createElement("div");
        row.className = "feed-attachment";
        row.setAttribute("data-testid", "feed-attachment");
        if (attachment.mime.indexOf("image/") === 0) {
          var img = document.createElement("img");
          img.className = "feed-attachment-thumb";
          img.alt = "";
          img.src = partDataUrl(attachment.mime, attachment.content);
          row.appendChild(img);
        } else if (attachment.mime.indexOf("audio/") === 0) {
          var audio = document.createElement("audio");
          audio.className = "feed-attachment-audio";
          audio.controls = true;
          audio.preload = "metadata";
          audio.src = partDataUrl(attachment.mime, attachment.content);
          row.appendChild(audio);
        } else if (attachment.mime.indexOf("video/") === 0) {
          var video = document.createElement("video");
          video.className = "feed-attachment-video";
          video.controls = true;
          video.preload = "metadata";
          video.src = partDataUrl(attachment.mime, attachment.content);
          row.appendChild(video);
        } else {
          var mimeTag = document.createElement("span");
          mimeTag.className = "feed-attachment-mime";
          mimeTag.textContent = attachment.mime;
          row.appendChild(mimeTag);
        }
        var label = document.createElement("span");
        label.className = "feed-attachment-name";
        label.textContent = attachment.name;
        row.appendChild(label);
        var remove = document.createElement("button");
        remove.type = "button";
        remove.className = "secondary feed-attachment-remove";
        remove.setAttribute("data-testid", "feed-attachment-remove");
        remove.textContent = "Remove";
        remove.addEventListener("click", function () {
          feedAttachments.splice(index, 1);
          renderFeedAttachments();
        });
        row.appendChild(remove);
        box.appendChild(row);
      })(feedAttachments[i], i);
    }
  }

  function addFeedFiles(fileList) {
    var files = [];
    for (var i = 0; i < fileList.length; i++) files.push(fileList[i]);
    if (!files.length) return;
    Promise.all(files.map(readFeedFile)).then(function (items) {
      for (var j = 0; j < items.length; j++) {
        var content = items[j].content;
        if (feedAttachmentBytes() + utf8Bytes(content) > FEED_MAX_POST_BYTES) {
          setMsg("feed-msg", postMsgFor("post_size"), true);
          renderFeedAttachments();
          return;
        }
        feedAttachments.push(items[j]);
      }
      renderFeedAttachments();
      setMsg("feed-msg", "");
    }).catch(function (err) {
      setMsg("feed-msg", postMsgFor(err && err.code ? err.code : "error"), true);
    });
  }

  function sniffMime(mime, content) {
    var m = baseMime(mime);
    if (m && m !== "application/octet-stream" && m !== "binary/octet-stream") return m;
    var raw = String(content || "");
    var head = raw.slice(0, 16);
    if (head.indexOf("%PDF") === 0 || head.indexOf("JVBER") === 0) return "application/pdf";
    if (head.indexOf("\x89PNG") === 0 || raw.indexOf("iVBORw0KGgo") === 0) return "image/png";
    if (head.indexOf("\xff\xd8\xff") === 0 || raw.indexOf("/9j/") === 0) return "image/jpeg";
    if (head.indexOf("GIF8") === 0 || raw.indexOf("R0lGOD") === 0) return "image/gif";
    if (raw.indexOf("UklGR") === 0) return "image/webp";
    if (head.indexOf("ID3") === 0 || raw.indexOf("SUQz") === 0) return "audio/mpeg";
    if (head.indexOf("OggS") === 0 || raw.indexOf("T2dnUw") === 0) return "audio/ogg";
    if (head.indexOf("RIFF") === 0) return "audio/wav";
    if (raw.indexOf("AAAAFGZ0eX") === 0 || raw.indexOf("AAAAGGZ0eX") === 0) return "video/mp4";
    var trimmed = raw.trim();
    if (trimmed.charAt(0) === "{" || trimmed.charAt(0) === "[") return "application/json";
    if (trimmed.indexOf("<svg") === 0) return "image/svg+xml";
    return m || "application/octet-stream";
  }

  function clipboardFiles(ev) {
    var out = [];
    var data = ev.clipboardData;
    if (!data) return out;
    if (data.files && data.files.length) {
      for (var i = 0; i < data.files.length; i++) out.push(data.files[i]);
    }
    if (!out.length && data.items) {
      for (var j = 0; j < data.items.length; j++) {
        if (data.items[j].kind === "file") {
          var file = data.items[j].getAsFile();
          if (file) out.push(file);
        }
      }
    }
    return out;
  }

  var chatAttachments = [];

  function renderChatAttachments() {
    var box = el("chat-attachments");
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    box.hidden = chatAttachments.length === 0;
    for (var i = 0; i < chatAttachments.length; i++) {
      (function (attachment, index) {
        var row = document.createElement("div");
        row.className = "feed-attachment";
        row.setAttribute("data-testid", "chat-attachment");
        var mimeTag = document.createElement("span");
        mimeTag.className = "feed-attachment-mime";
        mimeTag.textContent = attachment.mime;
        row.appendChild(mimeTag);
        var label = document.createElement("span");
        label.className = "feed-attachment-name";
        label.textContent = attachment.name || attachment.mime;
        row.appendChild(label);
        var remove = document.createElement("button");
        remove.type = "button";
        remove.className = "secondary feed-attachment-remove";
        remove.textContent = "Remove";
        remove.addEventListener("click", function () {
          chatAttachments.splice(index, 1);
          renderChatAttachments();
        });
        row.appendChild(remove);
        box.appendChild(row);
      })(chatAttachments[i], i);
    }
  }

  function addChatFiles(fileList) {
    var files = [];
    for (var i = 0; i < fileList.length; i++) files.push(fileList[i]);
    if (!files.length) return;
    Promise.all(files.map(readFeedFile)).then(function (items) {
      for (var j = 0; j < items.length; j++) chatAttachments.push(items[j]);
      renderChatAttachments();
      setMsg("chat-msg", "");
    }).catch(function (err) {
      setMsg("chat-msg", postMsgFor(err && err.code ? err.code : "error"), true);
    });
  }

  function appendFeedContent(parent, parts, fallbackText, isReply) {
    var list = Array.isArray(parts) ? parts : [];
    var textClass = isReply ? "feed-reply-text" : "feed-post-text";
    var textTestId = isReply ? "feed-reply-text" : "feed-post-text";
    if (!list.length) {
      if (fallbackText === "https://fullstacc.fun/stream") {
        var radioFallback = document.createElement("audio");
        radioFallback.className = "feed-part-audio";
        radioFallback.setAttribute("data-testid", "first-radio-player");
        radioFallback.controls = true;
        radioFallback.preload = "none";
        radioFallback.src = "https://fullstacc.fun/stream";
        parent.appendChild(radioFallback);
      } else if (fallbackText) {
        var plain = document.createElement("span");
        plain.className = textClass;
        plain.setAttribute("data-testid", textTestId);
        plain.textContent = fallbackText;
        parent.appendChild(plain);
      }
      return;
    }
    var wrap = document.createElement("div");
    wrap.className = "feed-parts";
    wrap.setAttribute("data-testid", isReply ? "feed-reply-parts" : "feed-post-parts");
    for (var i = 0; i < list.length; i++) {
      var part = list[i] || {};
      var mime = sniffMime(part.mime || part.mimeType || "", typeof part.content === "string" ? part.content : "");
      var content = typeof part.content === "string" ? part.content : "";
      if (mime === "text/plain" && content === "https://fullstacc.fun/stream") {
        var radioPost = document.createElement("audio");
        radioPost.className = "feed-part-audio";
        radioPost.setAttribute("data-testid", "first-radio-player");
        radioPost.controls = true;
        radioPost.preload = "none";
        radioPost.src = "https://fullstacc.fun/stream";
        wrap.appendChild(radioPost);
      } else if (mime === "text/plain") {
        var text = document.createElement("span");
        text.className = textClass;
        text.setAttribute("data-testid", textTestId);
        text.textContent = content;
        wrap.appendChild(text);
      } else if (mime === "application/json" || mime.indexOf("+json") > 0) {
        var pre = document.createElement("pre");
        pre.className = "feed-part-json";
        pre.setAttribute("data-testid", "feed-part-json");
        var pretty = content;
        try { pretty = JSON.stringify(JSON.parse(content), null, 2); } catch (e) {}
        pre.textContent = pretty;
        wrap.appendChild(pre);
      } else if (mime.indexOf("image/") === 0) {
        var img = document.createElement("img");
        img.className = "feed-part-image";
        img.setAttribute("data-testid", "feed-part-image");
        img.alt = "Shared image";
        img.loading = "lazy";
        img.src = partDataUrl(mime, content);
        wrap.appendChild(img);
      } else if (mime.indexOf("audio/") === 0) {
        var audio = document.createElement("audio");
        audio.className = "feed-part-audio";
        audio.setAttribute("data-testid", "feed-part-audio");
        audio.controls = true;
        audio.preload = "metadata";
        audio.src = partDataUrl(mime, content);
        wrap.appendChild(audio);
      } else if (mime.indexOf("video/") === 0) {
        var video = document.createElement("video");
        video.className = "feed-part-video";
        video.setAttribute("data-testid", "feed-part-video");
        video.controls = true;
        video.preload = "metadata";
        video.src = partDataUrl(mime, content);
        wrap.appendChild(video);
      } else if (mime === "application/pdf") {
        var pdfName = typeof part.name === "string" && part.name.trim() ? part.name.trim() : "";
        var pdf = document.createElement("iframe");
        pdf.className = "feed-part-pdf";
        pdf.setAttribute("data-testid", "feed-part-pdf");
        pdf.title = pdfName ? "Shared PDF " + pdfName : "Shared PDF";
        pdf.src = partDataUrl(mime, content);
        wrap.appendChild(pdf);
        var pdfLink = document.createElement("a");
        pdfLink.className = "feed-part-file";
        pdfLink.setAttribute("data-testid", "feed-part-download");
        pdfLink.href = partDownloadUrl(mime, content);
        pdfLink.download = pdfName || downloadNameForMime(mime);
        pdfLink.textContent = pdfName ? pdfName + " · PDF · Download" : "Download PDF";
        wrap.appendChild(pdfLink);
      } else if (mime.indexOf("text/") === 0 || isTextualMime(mime)) {
        var otherText = document.createElement("pre");
        otherText.className = "feed-part-json";
        otherText.setAttribute("data-testid", "feed-part-text");
        otherText.textContent = content;
        wrap.appendChild(otherText);
      } else {
        var partName = typeof part.name === "string" && part.name.trim()
          ? part.name.trim()
          : (typeof part.filename === "string" && part.filename.trim() ? part.filename.trim() : "");
        var partMime = mime || "application/octet-stream";
        var linkPart = document.createElement("a");
        linkPart.className = "feed-part-file";
        linkPart.setAttribute("data-testid", "feed-part-file");
        linkPart.href = partDownloadUrl(partMime, content);
        linkPart.download = partName || downloadNameForMime(partMime);
        if (partName) {
          var nameSpan = document.createElement("span");
          nameSpan.setAttribute("data-testid", "feed-part-filename");
          nameSpan.textContent = partName;
          linkPart.appendChild(nameSpan);
          linkPart.appendChild(document.createTextNode(" · "));
        }
        var mimeSpan = document.createElement("span");
        mimeSpan.setAttribute("data-testid", "feed-part-mime");
        mimeSpan.textContent = partMime;
        linkPart.appendChild(mimeSpan);
        linkPart.appendChild(document.createTextNode(" · Download"));
        wrap.appendChild(linkPart);
      }
    }
    parent.appendChild(wrap);
  }

  function appendFeedReply(list, reply) {
    var li = document.createElement("li");
    li.className = "feed-reply";
    li.setAttribute("data-testid", "feed-reply");
    li.setAttribute("data-reply-id", String(reply.id));
    var top = document.createElement("div");
    top.className = "feed-reply-top";
    var name = document.createElement("span");
    name.className = "feed-reply-name";
    name.setAttribute("data-testid", "feed-reply-name");
    name.textContent = reply.name;
    top.appendChild(name);
    var timeText = shortTime(reply.at);
    if (timeText) {
      var time = document.createElement("span");
      time.className = "feed-post-time";
      time.textContent = timeText;
      top.appendChild(time);
    }
    if (typeof reply.standing === "number") {
      var replyMeta = document.createElement("span");
      replyMeta.className = "feed-post-standing";
      replyMeta.setAttribute("data-testid", "feed-reply-standing");
      var replyRank = reply.rank != null ? reply.rank : reply.standingRank;
      replyMeta.textContent = "standing " + String(reply.standing) +
        " · " + (replyRank != null ? "rank " + String(replyRank) : "unranked") +
        " · power " + String(typeof reply.power === "number" ? reply.power : Math.max(0, Math.floor(reply.standing / 25)));
      top.appendChild(replyMeta);
    }
    li.appendChild(top);
    appendFeedContent(li, reply.parts, reply.text, true);
    list.appendChild(li);
  }

  function appendPostRankMeta(top, post) {
    var tie = post.tieBreaks || {};
    var standing = typeof post.standing === "number" ? post.standing : (typeof post.authorStanding === "number" ? post.authorStanding : tie.standing);
    var meta = document.createElement("div");
    meta.className = "feed-post-meta";
    meta.setAttribute("data-testid", "feed-post-meta");
    var rank = document.createElement("span");
    rank.className = "pill rank-pill";
    rank.setAttribute("data-testid", "feed-post-rank");
    var shownRank = post.rank != null ? post.rank : post.standingRank;
    rank.textContent = shownRank != null ? "rank " + String(shownRank) : "unranked";
    meta.appendChild(rank);
    var standingEl = document.createElement("span");
    standingEl.className = "feed-post-standing";
    standingEl.setAttribute("data-testid", "feed-post-standing");
    standingEl.textContent = "standing " + String(typeof standing === "number" ? standing : 0);
    meta.appendChild(standingEl);
    var powerEl = document.createElement("span");
    powerEl.className = "feed-post-standing";
    powerEl.setAttribute("data-testid", "feed-post-power");
    var postPower = typeof post.power === "number" ? post.power : Math.max(0, Math.floor(Number(typeof standing === "number" ? standing : 0) / 25));
    powerEl.textContent = "power " + String(postPower);
    meta.appendChild(powerEl);
    var vouchEl = document.createElement("span");
    vouchEl.className = "feed-post-tiebreak";
    vouchEl.setAttribute("data-testid", "feed-post-tiebreak");
    var vouches = typeof tie.vouchesReceived === "number" ? tie.vouchesReceived : (typeof post.vouchesReceived === "number" ? post.vouchesReceived : 0);
    var provenAt = tie.provenAt || post.provenAt;
    var provenText = provenAt ? advDate(provenAt) : "—";
    vouchEl.textContent = "vouches from proven " + String(vouches) + " · proven " + provenText + " · id " + String(tie.id || post.author || "");
    meta.appendChild(vouchEl);
    top.appendChild(meta);
  }

  function needSignIn() {
    if (me && (me.status === "probation" || me.status === "proven")) return false;
    setMsg("feed-msg", "Sign in to engage.", true);
    return true;
  }

  function appendFeedPost(post) {
    var list = el("feed-list");
    var li = document.createElement("li");
    var own = !!(me && post.author === me.id);
    li.className = own ? "feed-post own" : "feed-post";
    li.setAttribute("data-testid", "feed-post");
    li.setAttribute("data-post-id", String(post.id));
    li.id = "post-" + String(post.id);

    var top = document.createElement("div");
    top.className = "feed-post-top";
    var avatar = document.createElement("span");
    avatar.className = "msg-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = String(post.name || "?").trim().charAt(0) || "?";
    top.appendChild(avatar);
    var name = document.createElement("span");
    name.className = "feed-post-name";
    name.setAttribute("data-testid", "feed-post-name");
    name.textContent = post.name;
    top.appendChild(name);
    var timeText = shortTime(post.at);
    if (timeText) {
      var time = document.createElement("span");
      time.className = "feed-post-time";
      time.textContent = timeText;
      top.appendChild(time);
    }
    li.appendChild(top);
    appendPostRankMeta(top, post);

    if (post.repostOf) {
      var repostNote = document.createElement("p");
      repostNote.className = "feed-repost-note";
      repostNote.setAttribute("data-testid", "feed-repost-note");
      repostNote.textContent = "Reposted";
      li.appendChild(repostNote);
    }
    if (post.quoteOf) {
      var quoteNote = document.createElement("p");
      quoteNote.className = "feed-quote-note";
      quoteNote.setAttribute("data-testid", "feed-quote-note");
      quoteNote.textContent = "Quoted";
      li.appendChild(quoteNote);
    }
    appendFeedContent(li, post.parts, post.text, false);
    var referenced = post.source || post.repost || post.quote;
    if (referenced) {
      var sourceBox = document.createElement("blockquote");
      sourceBox.className = "feed-source";
      sourceBox.setAttribute("data-testid", post.quoteOf ? "feed-quote-of" : "feed-repost-of");
      var sourceName = document.createElement("span");
      sourceName.textContent = String(referenced.name || "");
      sourceBox.appendChild(sourceName);
      appendFeedContent(sourceBox, referenced.parts, referenced.text, false);
      li.appendChild(sourceBox);
    }

    var actions = document.createElement("div");
    actions.className = "feed-post-actions";
    var replyBtn = document.createElement("button");
    replyBtn.type = "button";
    replyBtn.className = "secondary";
    replyBtn.setAttribute("data-testid", "feed-reply-btn");
    replyBtn.setAttribute("aria-expanded", "false");
    var replyCount = (post.replies || []).length;
    replyBtn.textContent = "Reply" + (replyCount ? " " + String(replyCount) : "");
    actions.appendChild(replyBtn);
    var likeBtn = document.createElement("button");
    likeBtn.type = "button";
    likeBtn.className = post.liked ? "secondary liked" : "secondary";
    likeBtn.setAttribute("data-testid", "feed-like-btn");
    var likeCount = typeof post.likes === "number" ? post.likes : (typeof post.likeCount === "number" ? post.likeCount : 0);
    likeBtn.textContent = (post.liked ? "Liked " : "Like ") + String(likeCount);
    likeBtn.setAttribute("aria-pressed", post.liked ? "true" : "false");
    actions.appendChild(likeBtn);
    var repostBtn = document.createElement("button");
    repostBtn.type = "button";
    repostBtn.className = "secondary";
    repostBtn.setAttribute("data-testid", "feed-repost-btn");
    var repostCount = typeof post.reposts === "number" ? post.reposts : (typeof post.repostCount === "number" ? post.repostCount : 0);
    repostBtn.textContent = "Repost";
    actions.appendChild(repostBtn);
    var quoteBtn = document.createElement("button");
    quoteBtn.type = "button";
    quoteBtn.className = "secondary";
    quoteBtn.setAttribute("data-testid", "feed-quote-btn");
    var quoteCount = typeof post.quotes === "number" ? post.quotes : 0;
    quoteBtn.textContent = "Quote post";
    actions.appendChild(quoteBtn);
    var link = document.createElement("a");
    link.className = "feed-post-link";
    link.href = "/feed/" + String(post.id);
    link.textContent = "Link";
    link.setAttribute("data-testid", "feed-post-link");
    actions.appendChild(link);
    li.appendChild(actions);

    var replies = post.replies || [];
    if (replies.length) {
      var replyList = document.createElement("ul");
      replyList.className = "feed-replies";
      replyList.setAttribute("data-testid", "feed-replies");
      for (var i = 0; i < replies.length; i++) appendFeedReply(replyList, replies[i]);
      li.appendChild(replyList);
    }

    var form = document.createElement("form");
    form.className = "composer feed-reply-form";
    form.hidden = true;
    form.setAttribute("autocomplete", "off");
    var inputId = "feed-reply-input-" + String(post.id);
    var label = document.createElement("label");
    label.className = "sr-only";
    label.setAttribute("for", inputId);
    label.textContent = "Reply to " + String(post.name || "post");
    var replyInput = document.createElement("textarea");
    replyInput.id = inputId;
    replyInput.setAttribute("data-testid", "feed-reply-input");
    replyInput.rows = 1;
    replyInput.maxLength = 280;
    replyInput.placeholder = "Write a reply";
    replyInput.spellcheck = false;
    replyInput.setAttribute("aria-label", "Reply to " + String(post.name || "post"));
    var replySend = document.createElement("button");
    replySend.type = "submit";
    replySend.className = "secondary";
    replySend.setAttribute("data-testid", "feed-reply-send-btn");
    replySend.textContent = "Send reply";
    form.appendChild(label);
    form.appendChild(replyInput);
    form.appendChild(replySend);
    li.appendChild(form);

    likeBtn.addEventListener("click", function () {
      if (needSignIn()) return;
      likeBtn.disabled = true;
      api("/api/like", { postId: post.id }).then(function (data) {
        likeBtn.disabled = false;
        likeBtn.textContent = (data.liked ? "Liked " : "Like ") + String(data.likes);
        likeBtn.setAttribute("aria-pressed", data.liked ? "true" : "false");
        if (data.liked) likeBtn.classList.add("liked");
        else likeBtn.classList.remove("liked");
      }).catch(function (err) {
        likeBtn.disabled = false;
        setMsg("feed-msg", postMsgFor(err && err.code), true);
      });
    });
    repostBtn.addEventListener("click", function () {
      if (needSignIn()) return;
      repostBtn.disabled = true;
      api("/api/posts", { repostOf: post.id }).then(function () {
        return loadFeed();
      }).then(function () {
        setMsg("feed-msg", "Reposted.");
      }).catch(function (err) {
        repostBtn.disabled = false;
        setMsg("feed-msg", postMsgFor(err && err.code), true);
      });
    });
    var quoteForm = document.createElement("form");
    quoteForm.className = "composer feed-reply-form";
    quoteForm.hidden = true;
    quoteForm.setAttribute("autocomplete", "off");
    var quoteInput = document.createElement("textarea");
    quoteInput.setAttribute("data-testid", "feed-quote-input");
    quoteInput.rows = 1;
    quoteInput.maxLength = 280;
    quoteInput.placeholder = "Add a quote";
    var quoteAttachBtn = document.createElement("button");
    quoteAttachBtn.type = "button";
    quoteAttachBtn.className = "secondary attach-btn";
    quoteAttachBtn.setAttribute("data-testid", "feed-quote-attach-btn");
    quoteAttachBtn.textContent = "Attach";
    var quoteFiles = document.createElement("input");
    quoteFiles.type = "file";
    quoteFiles.multiple = true;
    quoteFiles.className = "sr-only";
    quoteFiles.setAttribute("data-testid", "feed-quote-files");
    quoteFiles.tabIndex = -1;
    var quoteAttachments = [];
    var quoteSend = document.createElement("button");
    quoteSend.type = "submit";
    quoteSend.className = "secondary";
    quoteSend.setAttribute("data-testid", "feed-quote-send-btn");
    quoteSend.textContent = "Quote post";
    quoteForm.appendChild(quoteInput);
    quoteForm.appendChild(quoteAttachBtn);
    quoteForm.appendChild(quoteFiles);
    quoteForm.appendChild(quoteSend);
    li.appendChild(quoteForm);
    quoteAttachBtn.addEventListener("click", function () { quoteFiles.click(); });
    quoteFiles.addEventListener("change", function () {
      var files = [];
      for (var fi = 0; fi < (quoteFiles.files || []).length; fi++) files.push(quoteFiles.files[fi]);
      quoteFiles.value = "";
      if (!files.length) return;
      Promise.all(files.map(readFeedFile)).then(function (items) {
        for (var j = 0; j < items.length; j++) {
          var total = 0;
          for (var k = 0; k < quoteAttachments.length; k++) total += utf8Bytes(quoteAttachments[k].content);
          if (total + utf8Bytes(items[j].content) > FEED_MAX_POST_BYTES) {
            setMsg("feed-msg", postMsgFor("post_size"), true);
            return;
          }
          quoteAttachments.push(items[j]);
        }
        setMsg("feed-msg", items.length + " attached for quote.");
      }).catch(function (err) {
        setMsg("feed-msg", postMsgFor(err && err.code ? err.code : "error"), true);
      });
    });
    quoteBtn.addEventListener("click", function () {
      if (needSignIn()) return;
      quoteForm.hidden = !quoteForm.hidden;
      if (!quoteForm.hidden) {
        try { quoteInput.focus(); } catch (e) {}
      }
    });
    quoteForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (needSignIn()) return;
      var quoteText = quoteInput.value;
      if (!quoteText.trim() && quoteAttachments.length === 0) {
        setMsg("feed-msg", "Write a quote first.", true);
        return;
      }
      var payload;
      if (quoteAttachments.length === 0) {
        payload = { text: quoteText, quoteOf: post.id };
      } else {
        var parts = [];
        if (quoteText.trim()) parts.push({ mime: "text/plain", content: quoteText.trim() });
        for (var qi = 0; qi < quoteAttachments.length; qi++) {
          var qa = quoteAttachments[qi];
          var qPart = { mime: qa.mime, content: qa.content };
          if (qa.name) qPart.name = qa.name;
          parts.push(qPart);
        }
        payload = { parts: parts, quoteOf: post.id };
      }
      quoteSend.disabled = true;
      api("/api/posts", payload).then(function () {
        return loadFeed();
      }).then(function () {
        setMsg("feed-msg", "Quoted.");
      }).catch(function (err) {
        quoteSend.disabled = false;
        setMsg("feed-msg", postMsgFor(err && err.code), true);
      });
    });

    replyBtn.addEventListener("click", function () {
      if (needSignIn()) return;
      form.hidden = !form.hidden;
      replyBtn.setAttribute("aria-expanded", form.hidden ? "false" : "true");
      if (!form.hidden) {
        try { replyInput.focus(); } catch (e) {}
      }
    });
    replyInput.addEventListener("input", function () {
      autoGrow(replyInput, 96);
    });
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (needSignIn()) return;
      var replyText = replyInput.value;
      if (!replyText.trim()) {
        setMsg("feed-msg", "Write a reply first.", true);
        return;
      }
      replySend.disabled = true;
      setMsg("feed-msg", "");
      api("/api/posts", { text: replyText, parentId: post.id }).then(function () {
        return loadFeed();
      }).then(function () {
        setMsg("feed-msg", "Reply sent.");
      }).catch(function (err) {
        replySend.disabled = false;
        setMsg("feed-msg", postMsgFor(err && err.code), true);
      });
    });

    list.appendChild(li);
  }

  function canEngageNow() {
    return !!(me && (me.status === "probation" || me.status === "proven"));
  }

  function renderFeed(posts, preserveScroll) {
    var list = el("feed-list");
    var previousScroll = preserveScroll ? list.scrollTop : 0;
    while (list.firstChild) list.removeChild(list.firstChild);
    var empty = el("feed-empty");
    if (empty) empty.hidden = !!(posts && posts.length);
    if (!posts) return;
    for (var i = 0; i < posts.length; i++) appendFeedPost(posts[i]);
    list.scrollTop = preserveScroll ? previousScroll : 0;
    var postMatch = location.pathname.match(/^\/feed\/(\d+)/);
    if (postMatch && !preserveScroll) {
      var target = document.getElementById("post-" + postMatch[1]);
      if (target && target.scrollIntoView) target.scrollIntoView();
    }
  }

  function loadFeed(preserveScroll) {
    var feedUrl = "/api/feed";
    return api(feedUrl + "?preset=" + encodeURIComponent(feedPreset)).then(function (data) {
      renderFeed(data.posts || [], !!preserveScroll);
      var canPost = canEngageNow();
      el("feed-input").disabled = !canPost;
      el("feed-post-btn").disabled = !canPost;
      return data;
    }).catch(function (err) {
      el("feed-input").disabled = true;
      el("feed-post-btn").disabled = true;
      if (err && err.status === 401) { setMsg("feed-msg", "Could not load the feed.", true); return; }
      if (err && err.code === "not_allowed") {
        loadMe().then(function (human) { if (human) routeByStatus(human.status); });
        return;
      }
      setMsg("feed-msg", postMsgFor(err && err.code), true);
    });
  }

  function startFeed() {
    show("feed");
    syncFeedPresetControls();
    el("feed-input").disabled = true;
    el("feed-post-btn").disabled = true;
    setMsg("feed-msg", "");
    if (feedRefreshTimer) { clearInterval(feedRefreshTimer); feedRefreshTimer = null; }
    loadMe().then(function (human) {
      if (human && human.status === "removed") { show("gone"); return; }
      if (human) {
        applyProfile(human);
      } else {
        el("feed-name").textContent = "Guest";
        el("feed-standing").textContent = "0";
        el("feed-power").textContent = "0";
        el("feed-rank").textContent = "unranked";
      }
      var canPost = !!(human && (human.status === "probation" || human.status === "proven"));
      el("feed-input").disabled = !canPost;
      el("feed-post-btn").disabled = !canPost;
      renderFeed([]);
      loadFeed();
      feedRefreshTimer = setInterval(function () {
        if (location.pathname.indexOf("/feed") !== 0) return;
        loadFeed(true);
        loadMe().then(function (fresh) { if (fresh) applyProfile(fresh); }).catch(function () {});
      }, 5000);
    }).catch(function () {
      el("feed-name").textContent = "Guest";
      renderFeed([]);
      loadFeed();
    });
  }

  // ---- advanced panel (chat screen only) ----
  function advRow(panel, label, value, mono) {
    var row = document.createElement("div");
    row.className = "advanced-row";
    var l = document.createElement("span");
    l.className = "advanced-label";
    l.textContent = label;
    var v = document.createElement("span");
    v.className = mono ? "advanced-value mono" : "advanced-value";
    if (typeof value === "string") v.textContent = value;
    else v.appendChild(value);
    row.appendChild(l);
    row.appendChild(v);
    panel.appendChild(row);
  }

  function advDate(ms) {
    if (!ms) return "";
    try { return new Date(ms).toLocaleDateString(); } catch (e) { return ""; }
  }

  function renderTournamentTable(panel, table, youId) {
    var list = Array.isArray(table) ? table : [];
    var box = document.createElement("div");
    box.className = "advanced-tournament";
    box.setAttribute("data-testid", "advanced-tournament");
    var heading = document.createElement("p");
    heading.className = "advanced-label";
    heading.textContent = "Tournament table";
    box.appendChild(heading);
    var head = document.createElement("div");
    head.className = "tournament-row tournament-head";
    head.textContent = "Rank · Human · Standing · Power · Vouches received · Admitted/proven · ID";
    box.appendChild(head);
    for (var i = 0; i < list.length; i++) {
      var p = list[i] || {};
      var row = document.createElement("div");
      row.className = "tournament-row" + (p.id === youId ? " own" : "");
      row.setAttribute("data-testid", "tournament-row");
      var tie = p.tieBreaks || {};
      var proven = tie.provenAt || p.provenAt ? advDate(tie.provenAt || p.provenAt) : "—";
      var rowPower = typeof p.power === "number" ? p.power : Math.max(0, Math.floor(Number(p.standing || 0) / 25));
      row.textContent = "#" + String(p.rank) + " · " + String(p.name || p.id) + " · standing " + String(p.standing) +
        " · power " + String(rowPower) +
        " · vouches " + String(tie.vouchesReceived == null ? (p.vouchesReceived || 0) : tie.vouchesReceived) +
        " · admitted/proven " + proven + " · id " + String(tie.id || p.id);
      box.appendChild(row);
    }
    panel.appendChild(box);
  }

  function renderAdvanced(data) {
    var panel = el("chat-advanced-panel");
    while (panel.firstChild) panel.removeChild(panel.firstChild);

    var fork = data.fork;
    if (fork) advRow(panel, "Fork", String(fork.status || "") + " " + String(fork.commitment || ""), true);
    else advRow(panel, "Fork", "Minting");

    var stake = Number(data.vouchStake) || 25;
    var standing = Number(data.standing == null ? (data.balance || 0) : data.standing);
    advRow(panel, "Standing", String(standing));
    var power = data.power == null ? Math.max(0, Math.floor(standing / stake)) : Number(data.power);
    var powerText = String(power) + (power === 1 ? " vouch" : " vouches");
    if (data.powerBtc != null && isFinite(Number(data.powerBtc))) {
      powerText += " · " + Number(data.powerBtc).toFixed(8) + " BTC";
    }
    advRow(panel, "Power", powerText);
    var powerNote = document.createElement("p");
    powerNote.className = "advanced-note";
    powerNote.textContent = "Power is how many vouches you can afford.";
    panel.appendChild(powerNote);
    var standingRank = data.rank != null ? data.rank : data.standingRank;
    if (standingRank != null) {
      advRow(panel, "Rank", "rank " + String(standingRank) + (data.players ? " of " + String(data.players) : ""));
    } else {
      advRow(panel, "Rank", "unranked");
    }
    if (data.rank) {
      var tie = data.tieBreaks || {};
      advRow(panel, "Tournament rank", "#" + String(data.rank) + " of " + String(data.players || data.rank));
      advRow(panel, "Tie-breaks",
        "standing " + String(standing) +
        " · vouches received " + String(tie.vouchesReceived == null ? (data.vouchesReceived || 0) : tie.vouchesReceived) +
        " · admitted/proven " + (tie.provenAt || data.provenAt ? advDate(tie.provenAt || data.provenAt) : "—") +
        " · id " + String(tie.id || (me && me.id) || ""));
    }

    var v = data.vouches || {};
    advRow(panel, "Vouches",
      String(v.created || 0) + " created · " + String(v.used || 0) + " used · " +
      String(v.unused || 0) + " unused · " + String(v.expired || 0) + " expired");

    var s = data.slashes || { count: 0, rows: [] };
    var slashBox = document.createElement("span");
    slashBox.className = "advanced-slashes";
    var countLine = document.createElement("span");
    countLine.textContent = String(s.count || 0) + (s.count === 1 ? " slash" : " slashes");
    slashBox.appendChild(countLine);
    var rows = s.rows || [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var delta = Number(r.delta);
      var line = document.createElement("span");
      line.textContent = String(r.kind) + " " + (delta > 0 ? "+" : "") + String(delta) + " · " + advDate(r.created_at);
      slashBox.appendChild(line);
    }
    advRow(panel, "Slashes", slashBox);

    advRow(panel, "Swaps", data.swaps && data.swaps.available ? "Available" : "Not available");

    var mining = data.mining;
    if (mining && mining.available) {
      var days = Number(mining.meatShareDays) || 0;
      advRow(panel, "Mining (meat share days)", String(days));
    } else {
      advRow(panel, "Mining", "Not available");
    }

    advRow(panel, "Shared balance", data.sharedBalance && data.sharedBalance.available ? "Available" : "Not available");

    if (Array.isArray(data.tournament)) renderTournamentTable(panel, data.tournament, me && me.id);
    else {
      api("/api/tournament").then(function (res) {
        if (res && Array.isArray(res.tournament)) renderTournamentTable(panel, res.tournament, me && me.id);
      }).catch(function () {});
    }

    appendFeedPresetControl(panel);
  }

  function loadAdvanced(silent) {
    var panel = el("chat-advanced-panel");
    if (!silent) {
      while (panel.firstChild) panel.removeChild(panel.firstChild);
      var note = document.createElement("p");
      note.className = "advanced-note";
      note.textContent = "Loading...";
      panel.appendChild(note);
    }
    api("/api/advanced").then(function (data) {
      renderAdvanced(data);
    }).catch(function () {
      while (panel.firstChild) panel.removeChild(panel.firstChild);
      var err = document.createElement("p");
      err.className = "advanced-note";
      err.textContent = "Not available right now.";
      panel.appendChild(err);
      appendFeedPresetControl(panel);
    });
  }

  function wireEvents() {
    el("landing-login").addEventListener("click", function () { location.href = "/login"; });
    el("join-btn").addEventListener("click", function () { if (joinCode) doRegister(joinCode); });
    el("login-btn").addEventListener("click", doLogin);
    el("dispute-start").addEventListener("click", startDispute);

    wireEditor(
      el("interview-answer"),
      function () { return interviewPrev; },
      function (v) { interviewPrev = v; },
      sendInterviewEdit,
      function (code) {
        if (code === "paste") setMsg("interview-status", "Paste is off. Type it.", true);
      }
    );
    el("interview-answer").addEventListener("input", function () {
      updateInterviewCount();
      autoGrow(el("interview-answer"), 190);
    });
    el("interview-answer").addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
        ev.preventDefault();
        el("interview-send").click();
      }
    });
    el("interview-send").addEventListener("click", function () {
      if (!interviewWs || interviewWs.readyState !== 1) {
        setMsg("interview-status", "Connection lost. Reconnecting...", true);
        connectInterview();
        return;
      }
      var text = el("interview-answer").value;
      if (!text.trim()) {
        setMsg("interview-status", "Type an answer first.", true);
        return;
      }
      el("interview-send").disabled = true;
      el("interview-answer").disabled = true;
      stopInterviewTimer();
      setMsg("interview-status", "Sending...");
      interviewSeq += 1;
      interviewWs.send(JSON.stringify({
        type: "final",
        index: interviewQuestionIndex,
        nonce: interviewQuestionNonce,
        seq: interviewSeq,
        text: text,
      }));
    });
    el("interview-retry").addEventListener("click", function () {
      if (interviewRetryBusy) return;
      interviewRetryBusy = true;
      el("interview-retry").hidden = true;
      loadMe().then(function (human) {
        interviewRetryBusy = false;
        if (!human) { show("gone"); return; }
        if (human.status === "removed") { show("gone"); return; }
        if (human.status === "disputed") { location.href = "/dispute"; return; }
        if (human.status === "probation" || human.status === "proven") { location.href = "/chat"; return; }
        var ready = human.activeInterviewId ? Promise.resolve() : api("/api/interview/retry", {});
        ready.then(function () { connectInterview(); }).catch(function (err) {
          setMsg("interview-status", err && err.code === "rate_code" ? "Too many tries. Wait a little." : "Could not start. Try again.", true);
          el("interview-retry").hidden = false;
        });
      });
    });

    el("chat-feed-btn").addEventListener("click", function () { location.href = "/feed"; });
    el("feed-back").addEventListener("click", function () { location.href = "/chat"; });
    el("feed-preset").value = feedPreset;
    el("feed-preset").addEventListener("change", function () {
      setFeedPreset(el("feed-preset").value, true);
    });
    el("feed-input").addEventListener("input", function () {
      autoGrow(el("feed-input"), 112);
    });
    el("feed-attach-btn").addEventListener("click", function () {
      el("feed-files").click();
    });
    el("feed-files").addEventListener("change", function () {
      addFeedFiles(el("feed-files").files || []);
      el("feed-files").value = "";
    });
    el("feed-input").addEventListener("paste", function (ev) {
      var files = clipboardFiles(ev);
      if (!files.length) return;
      ev.preventDefault();
      addFeedFiles(files);
    });
    el("feed-form").addEventListener("paste", function (ev) {
      var files = clipboardFiles(ev);
      if (!files.length) return;
      ev.preventDefault();
      addFeedFiles(files);
    });
    if (el("chat-attach-btn")) {
      el("chat-attach-btn").addEventListener("click", function () { el("chat-files").click(); });
    }
    if (el("chat-files")) {
      el("chat-files").addEventListener("change", function () {
        addChatFiles(el("chat-files").files || []);
        el("chat-files").value = "";
      });
    }
    el("chat-input").addEventListener("paste", function (ev) {
      var files = clipboardFiles(ev);
      if (!files.length) return;
      ev.preventDefault();
      ev.stopPropagation();
      addChatFiles(files);
    }, true);
    el("chat-form").addEventListener("paste", function (ev) {
      var files = clipboardFiles(ev);
      if (!files.length) return;
      ev.preventDefault();
      addChatFiles(files);
    }, true);
    el("feed-form").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var input = el("feed-input");
      var btn = el("feed-post-btn");
      if (btn.disabled) return;
      var text = input.value;
      if (!text.trim() && feedAttachments.length === 0) {
        setMsg("feed-msg", "Write something first.", true);
        return;
      }
      btn.disabled = true;
      setMsg("feed-msg", "");
      var payload;
      if (feedAttachments.length === 0) {
        payload = { text: text };
      } else {
        var parts = [];
        if (text.trim()) parts.push({ mime: "text/plain", content: text.trim() });
        for (var i = 0; i < feedAttachments.length; i++) {
          var fa = feedAttachments[i];
          var fPart = { mime: fa.mime, content: fa.content };
          if (fa.name) fPart.name = fa.name;
          parts.push(fPart);
        }
        payload = { parts: parts };
      }
      api("/api/posts", payload).then(function () {
        input.value = "";
        input.style.height = "";
        feedAttachments = [];
        var filesInput = el("feed-files");
        if (filesInput) filesInput.value = "";
        renderFeedAttachments();
        return loadFeed();
      }).then(function () {
        if (!el("feed-input").disabled) setMsg("feed-msg", "Posted.");
      }).catch(function (err) {
        btn.disabled = false;
        setMsg("feed-msg", postMsgFor(err && err.code), true);
      });
    });
    el("chat-room-lounge").addEventListener("click", function () { joinRoom("lounge"); });
    el("chat-room-join").addEventListener("click", function () { joinRoom(el("chat-room-name").value); });
    el("chat-room-name").addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") { ev.preventDefault(); joinRoom(el("chat-room-name").value); }
    });
    el("chat-advanced-btn").addEventListener("click", function () {
      var panel = el("chat-advanced-panel");
      var open = panel.hidden;
      panel.hidden = !open;
      el("chat-advanced-btn").setAttribute("aria-expanded", open ? "true" : "false");
      if (open) loadAdvanced();
    });
    el("chat-reauth").addEventListener("click", doReauthInChat);
    el("chat-presale").addEventListener("click", reserveOrCancelSpot);
    el("chat-vouch").addEventListener("click", toggleInvitePanel);
    if (el("chat-vouch-make")) el("chat-vouch-make").addEventListener("click", makeInvite);
    if (el("chat-vouch-panel-uses")) el("chat-vouch-panel-uses").addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") { ev.preventDefault(); makeInvite(); }
    });
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "visible") return;
      var path = location.pathname;
      if (path === "/chat" || path.indexOf("/chat/") === 0) {
        refreshMe();
        if (chatWs && chatWs.readyState === 1) {
          chatWs.send(JSON.stringify({ type: "join", room: chatRoom || roomFromPath() }));
        } else if (!me) {
          showPublicChat(roomFromPath());
        }
        var advPanel = el("chat-advanced-panel");
        if (advPanel && !advPanel.hidden) loadAdvanced(true);
      } else if (path === "/feed" || path.indexOf("/feed/") === 0) {
        loadFeed(true);
        loadMe().then(function (fresh) { if (fresh) applyProfile(fresh); }).catch(function () {});
      }
    });
    el("chat-name-edit").addEventListener("click", function () {
      el("chat-name-row").hidden = !el("chat-name-row").hidden;
      if (!el("chat-name-row").hidden) {
        try { el("chat-new-name").focus(); } catch (e) {}
      }
    });
    el("chat-save-name").addEventListener("click", saveName);
    el("chat-logout").addEventListener("click", function () {
      closeChat();
      api("/api/logout", {}).then(function () { location.href = "/"; }).catch(function () { location.href = "/"; });
    });
    el("chat-form").addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (chatAwaiting) return;
      if (!chatWs || chatWs.readyState !== 1) {
        setMsg("chat-msg", "Not connected yet.", true);
        return;
      }
      var text = el("chat-input").value;
      if (!text.trim() && chatAttachments.length === 0) return;
      if (chatAttachments.length) {
        chatAwaiting = true;
        el("chat-send").disabled = true;
        setMsg("chat-msg", "");
        var parts = chatAttachments.slice();
        if (text.trim()) parts.unshift({ mime: "text/plain", content: text });
        api("/api/messages", { room: chatRoom || "lounge", text: text, parts: parts }).then(function () {
          chatAwaiting = false;
          el("chat-send").disabled = false;
          el("chat-input").value = "";
          chatAttachments = [];
          renderChatAttachments();
          return api("/api/chat?room=" + encodeURIComponent(chatRoom || "lounge"));
        }).then(function (room) {
          if (room && room.messages) renderMessages(room.messages);
        }).catch(function (err) {
          chatAwaiting = false;
          el("chat-send").disabled = false;
          setMsg("chat-msg", err && err.code === "auth" ? "Sign in to post." : "Could not send that.", true);
        });
        return;
      }
      chatAwaiting = true;
      el("chat-send").disabled = true;
      setMsg("chat-msg", "");
      chatWs.send(JSON.stringify({ type: "send", text: text }));
    });
    el("chat-input").addEventListener("input", function () {
      autoGrow(el("chat-input"), 128);
    });
    wireEditor(
      el("chat-input"),
      function () { return chatPrev; },
      function (v) { chatPrev = v; },
      sendChatEdit,
      function (code) {
        if (code === "paste") setMsg("chat-msg", "Paste is off. Type it.", true);
      }
    );
  }

  function boot() {
    wireEvents();
    var path = location.pathname;
    if (path === "/v/interview" || path === "/v/interview/") {
      location.replace("/interview");
      return;
    }
    if (path.indexOf("/v/") === 0) {
      joinCode = decodeURIComponent(path.slice(3)).trim();
      show("join");
      setMsg("join-msg", "");
      setBusy(el("join-btn"), false, "Create passkey");
      return;
    }
    if (path === "/login") {
      show("login");
      setMsg("login-msg", "");
      setBusy(el("login-btn"), false, "Continue with passkey");
      return;
    }
    if (path === "/interview") { startInterview(); return; }
    if (path === "/dispute") { showDispute(); return; }
    if (path === "/chat" || path.indexOf("/chat/") === 0) { startChat(); return; }
    if (path === "/feed" || path.indexOf("/feed/") === 0) { startFeed(); return; }
    if (path === "/doors") { startDoors(); return; }
    loadMe().then(function (human) {
      if (human && human.status !== "removed") { routeByStatus(human.status); return; }
      show("landing");
    });
  }

  boot();
})();
