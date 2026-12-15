(function () {
  "use strict";

  var OS_GROUPS = [
    { id: "mac", label: "macOS" },
    { id: "win", label: "Windows" },
    { id: "linux", label: "Linux" },
    { id: "android", label: "Android" }
  ];

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function mb(size) {
    if (typeof size !== "number" || !isFinite(size) || size <= 0) return "";
    if (size < 1024 * 1024) return Math.round(size / 1024) + " KB";
    return (size / (1024 * 1024)).toFixed(size >= 10 * 1024 * 1024 ? 0 : 1) + " MB";
  }

  function safeGithubUrl(raw) {
    try {
      var u = new URL(raw);
      return u.protocol === "https:" && u.hostname === "github.com" ? u.href : null;
    } catch (e) {
      return null;
    }
  }

  function assetLabel(name) {
    return name.replace(/^humanchat[^a-zA-Z]?/, "");
  }

  function classify(name) {
    var n = String(name).toLowerCase();
    if (n.endsWith(".dmg")) return { os: "mac", arch: n.indexOf("-arm64") >= 0 ? "arm64" : "x64", primary: true };
    if (n.endsWith(".zip")) {
      if (n.indexOf("-mac") >= 0) return { os: "mac", arch: n.indexOf("-arm64") >= 0 ? "arm64" : "x64", primary: false };
      if (n.indexOf("-win") >= 0) return { os: "win", arch: n.indexOf("-arm64") >= 0 ? "arm64" : "x64", primary: false };
      return null;
    }
    if (n.endsWith("-setup.exe")) return { os: "win", arch: n.indexOf("-arm64") >= 0 ? "arm64" : "x64", primary: true };
    if (n.endsWith(".appimage")) return { os: "linux", arch: n.indexOf("-arm64") >= 0 ? "arm64" : "x64", primary: true };
    if (n.endsWith(".deb")) return { os: "linux", arch: n.indexOf("-arm64") >= 0 ? "arm64" : "x64", primary: false };
    if (n.endsWith(".apk")) return { os: "android", arch: "", primary: true };
    return null;
  }

  function archLabel(os, arch) {
    if (os === "mac") return arch === "arm64" ? "Apple silicon" : "Intel";
    if (os === "android") return "";
    return arch === "arm64" ? "ARM64" : "x64";
  }

  function makeLink(asset, extraClass) {
    var url = safeGithubUrl(asset.browser_download_url);
    if (!url) return null;
    var a = el("a", "dl-link " + (extraClass || ""));
    a.href = url;
    a.rel = "noopener noreferrer";
    a.setAttribute("download", "");
    a.appendChild(el("span", "dl-name", asset.name));
    var size = mb(asset.size);
    if (size) a.appendChild(el("span", "dl-size", size));
    return a;
  }

  // ---- platform / arch detection ----

  function webglApple() {
    try {
      var c = document.createElement("canvas");
      var gl = c.getContext("webgl") || c.getContext("experimental-webgl");
      if (!gl) return null;
      var ext = gl.getExtension("WEBGL_debug_renderer_info");
      var renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      if (!renderer) return null;
      if (/Apple\s+(M\d|Silicon|GPU)/i.test(renderer)) return true;
      if (/Intel|AMD|NVIDIA|Radeon|Geforce/i.test(renderer)) return false;
      return /Apple/i.test(renderer) ? true : null;
    } catch (e) {
      return null;
    }
  }

  function detect() {
    var out = { os: "", arch: "", isIPad: false };
    var ua = navigator.userAgent || "";
    var platform = (navigator.platform || "") + " " + ua;
    var uad = navigator.userAgentData;
    var hasUad = !!(uad && typeof uad.getHighEntropyValues === "function");

    function archFromUad(uaArch) {
      if (uaArch === "arm") return "arm64";
      if (uaArch === "x86") return "x64";
      return "";
    }

    function refineUad(os) {
      if (!hasUad) return Promise.resolve(out);
      return uad.getHighEntropyValues(["architecture"]).then(function (v) {
        var a = archFromUad(((v && v.architecture) || "").toLowerCase());
        if (a) {
          out.arch = a;
        } else if (!out.arch && os === "linux") {
          // Could not determine Linux architecture -> leave blank so both show.
          out.arch = "";
        }
        return out;
      }).catch(function () { return out; });
    }

    var maxTouch = typeof navigator.maxTouchPoints === "number" ? navigator.maxTouchPoints : 0;
    var isMacUa = /Macintosh|Mac OS X/i.test(platform) && !/iPhone|iPad|iPod/i.test(ua);
    if (isMacUa && maxTouch > 1) {
      out.os = "ios";
      out.isIPad = true;
      return Promise.resolve(out);
    }
    if (/iPhone|iPad|iPod/i.test(ua)) {
      out.os = "ios";
      return Promise.resolve(out);
    }
    if (/Android/i.test(ua)) {
      out.os = "android";
      return Promise.resolve(out);
    }
    if (/Windows/i.test(platform)) {
      out.os = "win";
      out.arch = "";
      if (hasUad) {
        return refineUad("win").then(function (r) {
          if (!r.arch) r.arch = /ARM64|aarch64|ARM/i.test(ua) ? "arm64" : "x64";
          return r;
        });
      }
      out.arch = /ARM64|aarch64|ARM/i.test(ua) ? "arm64" : "x64";
      return Promise.resolve(out);
    }
    if (/Mac OS X|Macintosh/i.test(platform)) {
      out.os = "mac";
    } else if (/Linux|X11|CrOS/i.test(platform)) {
      out.os = "linux";
      out.arch = "";
      if (hasUad) {
        return refineUad("linux").then(function (r) { return r; });
      }
      if (/aarch64|arm64/i.test(ua)) out.arch = "arm64";
      return Promise.resolve(out);
    } else {
      return Promise.resolve(out);
    }

    // Fine-tune arch with userAgentData when available (macOS Safari lies in the UA).
    if (hasUad) {
      return uad.getHighEntropyValues(["architecture"]).then(function (v) {
        var a = archFromUad(((v && v.architecture) || "").toLowerCase());
        if (out.os === "mac" && a) out.arch = a;
        if (!out.arch) {
          if (out.os === "mac") {
            var apple = webglApple();
            if (apple === true) out.arch = "arm64";
            else if (apple === false) out.arch = "x64";
          }
        }
        return out;
      }).catch(function () { return out; });
    }

    if (out.os === "mac") {
      var apple = webglApple();
      if (apple === true) out.arch = "arm64";
      else if (apple === false) out.arch = "x64";
    }
    return Promise.resolve(out);
  }

  function extrasFor(os, arch, assets) {
    // returns list of asset names that should sit alongside the primary suggestion
    var out = [];
    assets.forEach(function (a) {
      var c = classify(a.name);
      if (!c) return;
      if (c.os === os && c.arch === arch) out.push({ a: a, c: c });
    });
    return out;
  }

  function renderSuggested(det, assets) {
    var box = document.getElementById("dl-suggested");
    var note = document.getElementById("dl-note");
    box.textContent = "";
    if (!assets.length) {
      note.textContent = "Download list unavailable right now.";
      box.hidden = true;
      return;
    }

    if (det.os === "ios") {
      note.textContent = det.isIPad ? "iPad" : "iPhone or iPad";
      box.hidden = false;
      var p = el("p", "lead", "There is no iOS download yet. The iOS build is unsigned and not on TestFlight.");
      box.appendChild(p);
      return;
    }
    if (!det.os) {
      note.textContent = "Choose a build below.";
      box.hidden = true;
      return;
    }

    var picked = [];
    if (det.os === "mac" && !det.arch) {
      // Safari on Apple silicon reports Intel; if we still can't tell, offer both equally.
      picked = assets.filter(function (a) {
        var c = classify(a.name);
        return c && c.os === "mac" && c.primary;
      });
      note.textContent = "macOS detected. Could not tell Intel from Apple silicon, so both are below.";
    } else if (det.os === "linux" && !det.arch) {
      // Linux arch unknown: show both Linux architectures rather than assume x64.
      picked = assets.filter(function (a) {
        var c = classify(a.name);
        return c && c.os === "linux" && c.primary;
      });
      note.textContent = "Linux detected. Could not tell ARM64 from x64, so both are below.";
    } else {
      var all = extrasFor(det.os, det.arch, assets);
      // primary first
      picked = all.slice().sort(function (x, y) {
        return (y.c.primary ? 1 : 0) - (x.c.primary ? 1 : 0);
      });
      note.textContent = OS_GROUPS.find(function (g) { return g.id === det.os; }).label +
        (archLabel(det.os, det.arch) ? " · " + archLabel(det.os, det.arch) : "");
    }

    if (!picked.length) {
      note.textContent = note.textContent + " (no matching build)";
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.appendChild(el("p", "eyebrow", "Suggested for you"));
    picked.forEach(function (item, idx) {
      var asset = item.a || item;
      var link = makeLink(asset, "dl-btn-link button-link");
      if (!link) return;
      link.className = "dl-link button-link";
      if (idx === 0) link.classList.add("primary-link");
      link.style.justifyContent = "center";
      link.style.flexDirection = "column";
      link.style.alignItems = "center";
      box.appendChild(link);
    });
  }

  function renderAll(assets) {
    var host = document.getElementById("dl-all");
    host.textContent = "";
    OS_GROUPS.forEach(function (group) {
      var items = assets.filter(function (a) {
        var c = classify(a.name);
        return c && c.os === group.id;
      });
      if (!items.length) return;
      var wrap = el("div", "dl-group");
      wrap.appendChild(el("h2", null, group.label));
      var list = el("ol", "dl-list");
      items.forEach(function (a) {
        var li = el("li");
        var link = makeLink(a, "");
        if (!link) return;
        var c = classify(a.name);
        if (c && archLabel(group.id, c.arch)) {
          link.firstChild.textContent = assetLabel(a.name) + " (" + archLabel(group.id, c.arch) + ")";
        }
        li.appendChild(link);
        list.appendChild(li);
      });
      wrap.appendChild(list);
      host.appendChild(wrap);
    });
  }

  function load() {
    fetch("/api/downloads", { headers: { accept: "application/json" } })
      .then(function (r) { if (!r.ok) throw new Error("status " + r.status); return r.json(); })
      .then(function (data) {
        var assets = (data && Array.isArray(data.assets) ? data.assets : []).filter(function (a) {
          return a && typeof a.name === "string" && safeGithubUrl(a.browser_download_url);
        });
        var tag = data.tag_name ? String(data.tag_name) : "";
        var tagEl = document.getElementById("dl-tag");
        tagEl.textContent = tag || "release";
        if (tag) {
          var tagLink = el("a", "link dl-release-notes", "Release notes");
          tagLink.href = "https://github.com/staccDOTsol/humanchat/releases/tag/" + encodeURIComponent(tag);
          tagLink.rel = "noopener noreferrer";
          tagLink.target = "_blank";
          tagEl.parentNode.insertBefore(tagLink, tagEl.nextSibling);
        }
        if (data.fallback) {
          var f = document.getElementById("dl-note");
          f.textContent = "Live release list unavailable; showing a known release.";
          f.className = "status dl-fallback";
        }
        return detect().then(function (det) {
          try {
            renderSuggested(det, assets);
          } catch (e) {
            var b = document.getElementById("dl-suggested");
            if (b) b.hidden = true;
          }
          renderAll(assets);
        });
      })
      .catch(function () {
        var note = document.getElementById("dl-note");
        if (note) note.textContent = "Could not load downloads right now.";
      });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load);
  else load();
})();
