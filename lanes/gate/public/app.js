(function () {
  "use strict";

  var views = ["loading", "landing", "join", "login", "interview", "dispute", "chat", "gone"];
  var me = null;
  var joinCode = "";
  var chatWs = null;
  var chatLeaving = false;
  var chatRoom = "lounge";
  var chatPrev = "";
  var chatAwaiting = false;
  var chatForksLoaded = false;
  var interviewWs = null;
  var interviewPrev = "";
  var interviewDeadlineLocal = 0;
  var interviewTimerId = null;
  var interviewQuestionIndex = 0;
  var interviewQuestionNonce = "";
  var interviewSeq = 0;
  var interviewRetryBusy = false;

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
    if (code === "once") return "Name can change once.";
    if (code === "invalid_name") return "Use two words and three digits.";
    if (code === "frozen") return "Invites are paused.";
    if (code === "standing") return "You need 25 standing to invite.";
    if (code === "live_code") return "You already have a live invite.";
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
        interviewQuestionIndex = data.index;
        interviewQuestionNonce = data.nonce || "";
        interviewSeq = Number.isInteger(data.seq) ? data.seq : 0;
        el("interview-step").textContent = String(data.index + 1) + " / 3";
        el("interview-question").textContent = data.question;
        setMsg("interview-status", "Type your answer.");
        el("interview-retry").hidden = true;
        resetInterviewEditor();
        startInterviewTimer();
        try { el("interview-answer").focus({ preventScroll: true }); } catch (e) {}
      } else if (data.type === "scoring") {
        stopInterviewTimer();
        el("interview-answer").disabled = true;
        el("interview-send").disabled = true;
        setMsg("interview-status", "Checking your answers.");
        setDots("pending");
      } else if (data.type === "prover") {
        var dot = document.querySelector('[data-testid="prover-dot-' + data.index + '"]');
        if (dot) {
          dot.classList.remove("green", "red", "pending");
          dot.classList.add(data.state);
        }
      } else if (data.type === "done") {
        stopInterviewTimer();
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
    };
    ws.onerror = function () {};
  }

  function startInterview() {
    show("interview");
    el("interview-question").textContent = "Get ready.";
    el("interview-answer").disabled = true;
    el("interview-send").disabled = true;
    el("interview-retry").hidden = true;
    setMsg("interview-status", "Starting...");
    setDots("pending");
    loadMe().then(function (human) {
      if (!human) { location.href = "/login"; return; }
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
      if (!human) { location.href = "/login"; return; }
      if (human.status === "removed") show("gone");
      else if (human.status !== "disputed") routeByStatus(human.status);
    });
  }

  // ---- chat ----
  function closeChat() {
    chatLeaving = true;
    if (chatWs) { try { chatWs.close(); } catch (e) {} chatWs = null; }
  }

  function appendMessage(msg) {
    var list = el("chat-messages");
    var li = document.createElement("li");
    li.className = "msg";
    li.setAttribute("data-testid", "chat-message");
    li.setAttribute("data-message-id", String(msg.id));
    var top = document.createElement("div");
    top.className = "msg-top";
    var name = document.createElement("span");
    name.className = "msg-name";
    name.setAttribute("data-testid", "chat-message-name");
    name.textContent = msg.name;
    top.appendChild(name);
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
    var text = document.createElement("span");
    text.className = "msg-text";
    text.setAttribute("data-testid", "chat-message-text");
    text.textContent = msg.text;
    li.appendChild(top);
    li.appendChild(text);
    list.appendChild(li);
    while (list.children.length > 200) list.removeChild(list.firstChild);
    list.scrollTop = list.scrollHeight;
  }

  function renderMessages(list) {
    var container = el("chat-messages");
    while (container.firstChild) container.removeChild(container.firstChild);
    for (var i = 0; i < list.length; i++) appendMessage(list[i]);
  }

  function renderForks(forks) {
    var list = el("chat-forks-list");
    if (!list) return;
    while (list.firstChild) list.removeChild(list.firstChild);
    if (!forks || !forks.length) {
      setMsg("chat-forks-status", "No public forks yet.");
      return;
    }
    setMsg("chat-forks-status", "");
    for (var i = 0; i < forks.length; i++) {
      var fork = forks[i] || {};
      var li = document.createElement("li");
      li.className = "fork-item";
      var commitment = document.createElement("span");
      commitment.className = "fork-commitment";
      commitment.textContent = String(fork.commitment || "");
      var meta = document.createElement("span");
      meta.className = "fork-meta";
      meta.textContent = String(fork.created || "") + " · " + String(fork.status || "");
      li.appendChild(commitment);
      li.appendChild(meta);
      list.appendChild(li);
    }
  }

  function loadForks() {
    if (chatForksLoaded) return;
    chatForksLoaded = true;
    setMsg("chat-forks-status", "Loading...");
    fetch("/forks.json", { credentials: "same-origin" }).then(function (res) {
      if (!res.ok) throw new Error("error");
      return res.json();
    }).then(function (data) {
      var forks = Array.isArray(data) ? data : (data && Array.isArray(data.forks) ? data.forks : []);
      renderForks(forks);
    }).catch(function () {
      chatForksLoaded = false;
      setMsg("chat-forks-status", "Could not load public forks.", true);
    });
  }

  function setMoreOpen(open) {
    var btn = el("chat-more");
    var panel = el("chat-more-panel");
    if (!btn || !panel) return;
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) panel.removeAttribute("hidden");
    else panel.setAttribute("hidden", "");
    if (open) loadForks();
  }

  function applyProfile(human) {
    if (!human) return;
    me = human;
    el("chat-name").textContent = human.name;
    el("chat-standing").textContent = String(human.standing);
    el("chat-presale-state").textContent = human.presaleHeld ? "1 spot held" : "No spot held";
    el("chat-presale").textContent = human.presaleHeld ? "Release spot" : "Hold my spot";
    var vouchBtn = el("chat-vouch");
    if (human.status !== "proven") {
      vouchBtn.disabled = true;
      vouchBtn.title = "Unlocks when proven";
    } else if (human.frozen) {
      vouchBtn.disabled = true;
      vouchBtn.title = "Invites are paused";
    } else {
      vouchBtn.disabled = false;
      vouchBtn.title = "";
    }
    var presaleBtn = el("chat-presale");
    if (human.status !== "proven") {
      presaleBtn.disabled = true;
      presaleBtn.title = "Unlocks when proven";
    } else {
      presaleBtn.disabled = false;
      presaleBtn.title = "";
    }
    var editBtn = el("chat-name-edit");
    editBtn.disabled = !!human.nameEdited;
    if (human.nameEdited) editBtn.textContent = "Name set";
  }

  function refreshMe() {
    return api("/api/me").then(function (data) {
      applyProfile(data.human);
      return data.human;
    }).catch(function () { return null; });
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
        el("chat-name").textContent = data.you.name;
        el("chat-standing").textContent = String(data.you.standing);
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
        renderMessages(data.messages || []);
      } else if (data.type === "message") {
        appendMessage(data.message);
        if (me && data.message.author === me.id && chatAwaiting) {
          chatAwaiting = false;
          chatPrev = "";
          el("chat-input").value = "";
          el("chat-send").disabled = false;
        }
        refreshMe();
      } else if (data.type === "error") {
        if (data.code === "fresh_required") {
          chatAwaiting = false;
          el("chat-send").disabled = false;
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

  function startChat() {
    show("chat");
    setMoreOpen(false);
    el("chat-input").disabled = true;
    el("chat-send").disabled = true;
    setMsg("chat-msg", "");
    loadMe().then(function (human) {
      if (!human) { location.href = "/login"; return; }
      if (human.status === "removed") { show("gone"); return; }
      if (human.status !== "probation" && human.status !== "proven") { routeByStatus(human.status); return; }
      applyProfile(human);
      connectChat();
    });
  }

  function doReauthInChat() {
    var btn = el("chat-reauth");
    btn.disabled = true;
    setMsg("chat-msg", "Confirm your passkey...");
    doReauth().then(function (data) {
      btn.disabled = false;
      btn.hidden = true;
      if (me) me.fresh = true;
      chatAwaiting = false;
      chatPrev = "";
      el("chat-input").value = "";
      el("chat-send").disabled = false;
      setMsg("chat-msg", "Verified. Type your message again.");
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

  function makeInvite() {
    var btn = el("chat-vouch");
    btn.disabled = true;
    api("/api/vouch", {}).then(function (data) {
      btn.disabled = false;
      var link = location.origin + data.path;
      el("chat-vouch-link").value = link;
      el("chat-vouch-row").hidden = false;
      try { el("chat-vouch-link").focus(); el("chat-vouch-link").select(); } catch (e) {}
      setMsg("chat-msg", "Invite ready.");
      refreshMe();
    }).catch(function (err) {
      btn.disabled = false;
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
    el("interview-answer").addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
        ev.preventDefault();
        el("interview-send").click();
      }
    });
    el("interview-send").addEventListener("click", function () {
      if (!interviewWs || interviewWs.readyState !== 1) return;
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

    el("chat-more").addEventListener("click", function () {
      var btn = el("chat-more");
      var open = btn.getAttribute("aria-expanded") === "true";
      setMoreOpen(!open);
    });
    el("chat-reauth").addEventListener("click", doReauthInChat);
    el("chat-presale").addEventListener("click", reserveOrCancelSpot);
    el("chat-vouch").addEventListener("click", makeInvite);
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
      if (!text.trim()) return;
      chatAwaiting = true;
      el("chat-send").disabled = true;
      setMsg("chat-msg", "");
      chatWs.send(JSON.stringify({ type: "send", text: text }));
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
    if (path === "/chat") { startChat(); return; }
    loadMe().then(function (human) {
      if (human && human.status !== "removed") { routeByStatus(human.status); return; }
      show("landing");
    });
  }

  boot();
})();
