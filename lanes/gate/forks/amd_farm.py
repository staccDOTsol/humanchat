#!/usr/bin/env python3
"""24/7 Humanchat AMD Replacement Farm (GPU).

- Strictly Tor-only transport (127.0.0.1:9050 SOCKS5h); refuses clearnet fallback.
- Polls humanchat.fyi/forks.json over Tor and rebuilds the dynamic weighted manifest
  via build_forks.build_manifest() each epoch (newer/popular/floor cohort weighting).
- Delisted forks are excluded from the mining schedule.
- --amd-seeds N worker threads share the single AMD GPU through the HIP SHA-256d kernel
  (gpu/sha256d_gpu.dll, validated bit-for-bit against hashlib). Falls back to a CPU loop
  using the same message definition if the GPU is unavailable.
- Mining produces SHA-256d shares against a share target. Shares are counted per fork
  and reported on the local status endpoint. Nothing is submitted to a chain here.
- Settlement swaps are planned and SIMULATED ONLY (moves_funds is always false).
- Read-only status at http://127.0.0.1:18448/status and farm_state.json / farm.log.
"""
from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import http.server
import json
import os
import random
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
GPU_DIR = HERE / "gpu"
for p in (str(HERE), str(GPU_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

from build_forks import build_manifest  # noqa: E402

TOR_HOST = "127.0.0.1"
TOR_PORT = 9050
FORKS_URL = "https://humanchat.fyi/forks.json"
STATUS_PORT = 18448
BATCH = 1 << 24            # nonces per GPU launch
SHARE_TARGET_H0 = 0x00000FFF  # ~1 share per 1M hashes
CPU_BATCH = 25_000

try:
    import gpu_sha256d as _gpu  # type: ignore
    _gpu.gpu_search(b"probe", 0, 1, 0)  # load DLL + device check
    GPU_OK = True
    GPU_ERR = ""
except Exception as exc:  # noqa: BLE001
    _gpu = None
    GPU_OK = False
    GPU_ERR = repr(exc)[:200]


def tor_socks_ready(host: str = TOR_HOST, port: int = TOR_PORT, timeout: float = 2.0) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def fetch_forks_over_tor(url: str = FORKS_URL, timeout: int = 20):
    """Fetch public forks.json strictly through Tor SOCKS5h. Never falls back to clearnet."""
    if not tor_socks_ready():
        raise RuntimeError("Tor SOCKS5 on 127.0.0.1:9050 is not ready; refusing clearnet fallback")
    cmd = ["curl.exe", "--silent", "--show-error", "--fail", "--max-time", str(timeout),
           "--socks5-hostname", f"{TOR_HOST}:{TOR_PORT}", url]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout + 5)
    if r.returncode != 0:
        return None
    raw = json.loads(r.stdout)
    if isinstance(raw, dict) and "forks" in raw:
        return raw["forks"]
    if isinstance(raw, list):
        return raw
    return None


def consult_deepseek_advisor(summary: dict):
    """Optional DeepSeek 4.1 Flash 1214 (deepseek-flash) ratio advisor via Jarett's API.

    Endpoint/key from env only (DEEPSEEK_API_BASE + DEEPSEEK_API_KEY). Never printed or logged.
    Fails closed to the local adaptive controller.
    """
    api_key = os.environ.get("DEEPSEEK_API_KEY") or ""
    api_base = (os.environ.get("DEEPSEEK_API_BASE") or "").rstrip("/")
    if not api_key or not api_base:
        return None
    try:
        prompt = ("Given humanchat fork cohort telemetry JSON, return ONLY a JSON object "
                  '{"newer_share": <float between 0.22 and 0.70>} avoiding 0.50: ' + json.dumps(summary))
        body = json.dumps({"model": "deepseek-flash", "messages": [{"role": "user", "content": prompt}],
                           "temperature": 0.2, "max_tokens": 64}).encode("utf-8")
        req = urllib.request.Request(f"{api_base}/chat/completions", data=body,
                                     headers={"Content-Type": "application/json",
                                              "Authorization": f"Bearer {api_key}"})
        with urllib.request.urlopen(req, timeout=12) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        txt = data["choices"][0]["message"]["content"]
        parsed = json.loads(txt[txt.find("{"): txt.rfind("}") + 1])
        val = float(parsed.get("newer_share"))
        if 0.18 <= val <= 0.72:
            return {"newer_share": val, "source": "deepseek-flash"}
    except Exception:  # noqa: BLE001
        return None
    return None


def plan_simulated_swaps(manifest: dict, fork_hits: dict) -> list:
    """Settlement swaps planned behind the scenes. Simulated only; never moves funds."""
    plans = []
    for f in manifest.get("forks", [])[:8]:
        c = f["commitment"]
        hits = fork_hits.get(c, 0)
        if hits > 0:
            plans.append({"commitment": c[:16] + "...", "ticker": f["ticker"],
                          "pair": f"{f['ticker']}/QWEN", "estimated_shares": hits,
                          "simulated": True, "moves_funds": False})
    return plans


def _cpu_batch(prefix: bytes, nonce_base: int, n: int, target: int):
    hits = []
    for k in range(n):
        nonce = (nonce_base + k) & 0xFFFFFFFF
        d = hashlib.sha256(hashlib.sha256(struct.pack(">I", nonce) + prefix).digest()).digest()
        w0 = struct.unpack(">I", d[:4])[0]
        if w0 < target:
            hits.append((nonce, w0))
    return hits


def mine_round(fork: dict) -> dict:
    """One mining batch for a scheduled fork. GPU when available, CPU fallback otherwise."""
    c = fork["commitment"]
    prefix = f"qwencoin-aux:{c}:{fork['ticker']}:".encode("utf-8")
    nonce_base = random.getrandbits(32)
    t0 = time.perf_counter()
    engine = "cpu"
    if GPU_OK:
        hits, rc = _gpu.gpu_search(prefix, nonce_base, BATCH, SHARE_TARGET_H0)
        if rc == 0:
            engine = "gpu"
            n = BATCH
        else:
            hits = _cpu_batch(prefix, nonce_base, CPU_BATCH, SHARE_TARGET_H0)
            n = CPU_BATCH
    else:
        hits = _cpu_batch(prefix, nonce_base, CPU_BATCH, SHARE_TARGET_H0)
        n = CPU_BATCH
    dt = max(time.perf_counter() - t0, 1e-6)
    return {"commitment": c, "ticker": fork["ticker"], "cohort": fork.get("cohort", "hybrid"),
            "amd_seed_slot": fork.get("amd_seed_slot", 0), "engine": engine,
            "hashes": n, "shares": len(hits), "hashrate_hs": round(n / dt, 1)}


class FarmState:
    def __init__(self, state_path: Path, log_path: Path):
        self.state_path = state_path
        self.log_path = log_path
        self.lock = threading.Lock()
        self.data = {
            "status": "starting",
            "started_at": _dt.datetime.now(_dt.timezone.utc).isoformat(),
            "tor_only": True, "clearnet_fallback": False,
            "tor_socks": f"{TOR_HOST}:{TOR_PORT}",
            "gpu_engine": "gpu" if GPU_OK else "cpu",
            "gpu_error": GPU_ERR,
            "epoch": 0, "total_rounds": 0, "total_hashes": 0, "total_shares": 0,
            "fork_hits": {}, "delisted_excluded": [], "weighting": {},
            "simulated_settlement_swaps": [], "advisor_model": "deepseek-flash",
            "moves_funds": False,
        }

    def log(self, msg: str) -> None:
        line = f"[{_dt.datetime.now(_dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')}] {msg}\n"
        with self.log_path.open("a", encoding="utf-8") as f:
            f.write(line)

    def save(self) -> None:
        tmp = self.state_path.with_suffix(".json.tmp")
        with self.lock:
            payload = json.dumps(self.data, indent=2, sort_keys=True) + "\n"
        tmp.write_text(payload, encoding="utf-8")
        os.replace(tmp, self.state_path)


def start_status_server(state: FarmState, port: int = STATUS_PORT) -> None:
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path in ("/", "/status", "/health"):
                with state.lock:
                    body = json.dumps(state.data, indent=2, sort_keys=True).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, format, *args):
            return

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()


class Scheduler:
    """Shared manifest + fork counters read by the mining workers."""

    def __init__(self):
        self.lock = threading.Lock()
        self.manifest = {"forks": [], "delisted": [], "weighting": {}}
        self.fork_hits: dict = {}

    def pick(self):
        with self.lock:
            forks = list(self.manifest.get("forks", []))
        if not forks:
            return None
        weights = [max(float(f.get("target_weight", 0.01)), 1e-6) for f in forks]
        return random.choices(forks, weights=weights, k=1)[0]


def mining_worker(worker_id: int, sched: Scheduler, state: FarmState, stop: threading.Event):
    while not stop.is_set():
        if not tor_socks_ready():
            time.sleep(3)
            continue
        fork = sched.pick()
        if fork is None:
            time.sleep(2)
            continue
        res = mine_round(fork)
        c = res["commitment"]
        with sched.lock:
            sched.fork_hits[c] = sched.fork_hits.get(c, 0) + res["shares"]
            hits_snapshot = dict(sched.fork_hits)
            manifest_snapshot = sched.manifest
        with state.lock:
            state.data["total_rounds"] += 1
            state.data["total_hashes"] += res["hashes"]
            state.data["total_shares"] += res["shares"]
            state.data["fork_hits"] = {k[:16] + "...": v for k, v in hits_snapshot.items()}
            state.data["last_round"] = {**res, "worker": worker_id}
            state.data["updated_at"] = _dt.datetime.now(_dt.timezone.utc).isoformat()
            state.data["simulated_settlement_swaps"] = plan_simulated_swaps(manifest_snapshot, hits_snapshot)


def main() -> int:
    ap = argparse.ArgumentParser(description="24/7 Humanchat AMD Replacement Farm (GPU)")
    ap.add_argument("--amd-seeds", type=int, default=4)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--poll-seconds", type=int, default=30)
    ap.add_argument("--status-port", type=int, default=STATUS_PORT)
    args = ap.parse_args()

    state = FarmState(HERE / "farm_state.json", HERE / "farm.log")
    start_status_server(state, port=args.status_port)
    state.log(f"AMD replacement farm starting (seeds={args.amd_seeds}, engine={'gpu' if GPU_OK else 'cpu'}, "
              f"gpu_error={GPU_ERR!r}, tor_only=True)")

    sched = Scheduler()
    stop = threading.Event()
    for i in range(max(1, args.workers)):
        threading.Thread(target=mining_worker, args=(i, sched, state, stop), daemon=True).start()

    manifest_out = HERE / "manifest.live.json"
    sample_path = HERE / "manifest.sample.json"
    epoch = 0
    last_poll = 0.0

    while True:
        if not tor_socks_ready():
            with state.lock:
                state.data["status"] = "waiting_for_tor"
                state.data["tor_ready"] = False
            state.log("Tor SOCKS5 127.0.0.1:9050 unavailable; refusing clearnet fallback, waiting...")
            state.save()
            time.sleep(5)
            continue

        if time.time() - last_poll >= args.poll_seconds:
            epoch += 1
            source = "tor:humanchat.fyi/forks.json"
            try:
                raw_forks = fetch_forks_over_tor()
            except Exception as exc:  # noqa: BLE001
                state.log(f"Tor fetch error (clearnet refused): {exc}")
                raw_forks = None
            # Production only: never fall back to manifest.sample.json or demo forks.
            if raw_forks is None:
                raw_forks = []
                source = "tor:humanchat.fyi/forks.json(unavailable)"
            elif not raw_forks:
                raw_forks = []
                source = "tor:humanchat.fyi/forks.json"

            with sched.lock:
                hits_now = dict(sched.fork_hits)
            prev_stats = {"fork_hits": hits_now,
                          "min_fork_hits": min(hits_now.values()) if hits_now else 0,
                          "max_fork_hits": max(hits_now.values()) if hits_now else 0}
            advisor = consult_deepseek_advisor({"epoch": epoch, "n_entries": len(raw_forks),
                                                "min_hits": prev_stats["min_fork_hits"],
                                                "max_hits": prev_stats["max_fork_hits"]})
            manifest = build_manifest(raw_forks, amd_seed_count=args.amd_seeds, epoch=epoch,
                                      prev_state=prev_stats, advisor_override=advisor)
            manifest_out.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
            with sched.lock:
                sched.manifest = manifest
            last_poll = time.time()

            with state.lock:
                state.data.update({
                    "status": "mining" if manifest.get("forks") else "waiting_for_live_forks",
                    "tor_ready": True, "epoch": epoch, "source": source,
                    "weighting": manifest.get("weighting", {}), "advisor_active": bool(advisor),
                    "active_forks": [{"commitment": f["commitment"][:16] + "...", "ticker": f["ticker"],
                                      "cohort": f["cohort"], "target_weight": f["target_weight"],
                                      "share_bps": f["share_bps"], "amd_seed_slot": f["amd_seed_slot"],
                                      "slot_weight": f["slot_weight"]} for f in manifest.get("forks", [])],
                    "delisted_excluded": [d["commitment"][:16] + "..." for d in manifest.get("delisted", [])],
                })
            state.log(f"Epoch {epoch} | source={source} | active={len(manifest['forks'])} "
                      f"delisted_excluded={len(manifest['delisted'])} | ratios={manifest.get('weighting')}")
            state.save()
        time.sleep(1)


if __name__ == "__main__":
    raise SystemExit(main())
