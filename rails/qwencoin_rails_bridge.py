#!/usr/bin/env python3
"""Bind humanchat's per-item chat path to qwencoin's onion mailbox/peer rails.

This is the thin humanchat-side layer that sits on qwencoin's transport rails
without editing qwencoin or any website/app source:

  * per-message / per-attachment private=1 torrents minted immediately
    (onion_transport.NearRealtimePublisher);
  * announcements delivered to qwencoin's `.onion` /graph/onion-inbox mailbox
    over Tor (same wire shape as blob_transport.inbox_append / inbox_list);
  * a local BEP-3 BitTorrent peer seeder on the publisher side;
  * qwencoin's tools/net.py seed_transport_plan() is accepted ONLY when it is
    Tor-only: any `clearnet_fallback`, clearnet effective transport, or
    clearnet selected seed is refused. Clearnet seeds are never returned for
    dialing and never dialed.

iOS cannot run Tor: iOS stays on the website proxy warning path
"This website is a proxy, not ideal, convenience only. If you care, download
the app." and never gets a clearnet fallback.

Passkeys: A passkey proves a device and its owner's check, not that someone
is a unique person.
"""
from __future__ import annotations

import importlib.util
import json
import os
import sys
from functools import lru_cache
from pathlib import Path
from types import ModuleType
from urllib.parse import urlsplit

import onion_transport as ot

QWENCOIN_SDK_ROOT = Path(
    os.environ.get("HUMANCHAT_QWENCOIN_SDK", "/Users/stacc/qwencoin-antigravity/qwencoin-sdk")
)
QWENCOIN_SDK_FALLBACK = Path("/Users/stacc/qwencoin-antigravity/aichat-release")
MAILBOX_PATH = "/graph/onion-inbox"
DEFAULT_SEED_PORT = 8733
NEAR_REALTIME_SCHEMA = ot.NEAR_REALTIME_SCHEMA


# ------------------------------------------------------------------ qwencoin loaders
@lru_cache(maxsize=1)
def load_qwencoin_net() -> ModuleType:
    """Load qwencoin tools/net.py read-only (for seed_transport_plan/onion_seeds)."""
    candidates = [
        QWENCOIN_SDK_ROOT / "tools" / "net.py",
        QWENCOIN_SDK_FALLBACK / "tools" / "net.py",
    ]
    for path in candidates:
        if not path.is_file():
            continue
        spec = importlib.util.spec_from_file_location("humanchat_qwencoin_net", path)
        if spec is None or spec.loader is None:
            continue
        module = importlib.util.module_from_spec(spec)
        sys.modules.setdefault("humanchat_qwencoin_net", module)
        spec.loader.exec_module(module)
        return module
    raise RuntimeError("qwencoin tools/net.py was not found")


# ------------------------------------------------------------------ seed plan / dial policy
def _normalize_onion_seed(seed, default_port: int = DEFAULT_SEED_PORT) -> str:
    """Validate a seed is a v3 .onion[:port] and return normalized host:port."""
    host, port = ot.parse_onion_peer(seed, default_port=default_port)
    return f"{host}:{port}"


def enforce_seed_plan(plan) -> dict:
    """Refuse any clearnet seed fallback in a qwencoin seed_transport_plan.

    qwencoin's tools/net.py seed_transport_plan() can return an explicit
    `effective_transport='clearnet'` with `clearnet_fallback=True` when no
    onion seeds exist. humanchat refuses that outright. Even a Tor plan's
    informational `clearnet_seeds` list is stripped and never returned as a
    dial candidate.
    """
    if not isinstance(plan, dict):
        raise ot.ClearnetRefused("qwencoin seed plan is not a dictionary; failing closed")
    if plan.get("clearnet_fallback"):
        raise ot.ClearnetRefused(
            "qwencoin seed plan fell back to clearnet seeds; humanchat refuses the fallback"
        )
    requested = str(plan.get("requested_transport") or "tor").strip().lower()
    effective = str(plan.get("effective_transport") or "").strip().lower()
    if requested == "clearnet":
        raise ot.ClearnetRefused("clearnet seed transport was requested; humanchat stays on Tor")
    if effective != "tor":
        raise ot.ClearnetRefused(
            f"qwencoin seed plan effective_transport={effective!r} is not Tor; refusing"
        )
    selected_raw = list(plan.get("selected_seeds") or [])
    selected = []
    for seed in selected_raw:
        # parse_onion_peer refuses clearnet hosts, URLs, IPs, v2 onions, etc.
        selected.append(_normalize_onion_seed(seed))
    onion_raw = list(plan.get("onion_seeds") or [])
    onion_seeds = []
    for seed in onion_raw:
        try:
            onion_seeds.append(_normalize_onion_seed(seed))
        except ot.ClearnetRefused:
            raise ot.ClearnetRefused(
                "qwencoin seed plan listed a non-onion entry in onion_seeds; failing closed"
            )
    clearnet_seeds = plan.get("clearnet_seeds") or []
    return {
        "ok": True,
        "requested_transport": "tor",
        "effective_transport": "tor",
        "selected_seeds": selected,
        "onion_seeds": onion_seeds,
        "clearnet_seeds": [],
        "clearnet_seeds_refused": len(clearnet_seeds),
        "clearnet_fallback": False,
        "onlynet_onion": True,
        "allow_clearnet_seeds": False,
        "policy": "tor_only_no_clearnet_seed_fallback",
    }


def humanchat_seed_plan(net_module=None) -> dict:
    """Get qwencoin's seed plan and enforce humanchat's no-clearnet-seed rule."""
    mod = net_module if net_module is not None else load_qwencoin_net()
    try:
        plan = mod.seed_transport_plan()
    except Exception as exc:  # fail closed; never guess clearnet
        raise ot.ClearnetRefused(
            f"qwencoin seed_transport_plan unavailable ({type(exc).__name__}); refusing to guess"
        )
    return enforce_seed_plan(plan)


def dial_onion_seed(seed, *, tor_ready=None, timeout: float = 15.0):
    """Dial one v3 .onion seed over Tor SOCKS5h; refuse clearnet before any dial."""
    host, port = ot.parse_onion_peer(seed, default_port=DEFAULT_SEED_PORT)
    if not ot._tor_ready(tor_ready):
        raise ot.TorUnavailable(
            "local Tor is down; onion seed dial refused with no clearnet fallback"
        )
    decision = ot.EgressPolicy("onion_only").decide(
        f"{host}:{port}", purpose="seed-dial", tor_down=False
    )
    if not decision.allowed or decision.kind != "onion_v3":
        raise ot.EgressDenied(f"seed dial denied: {decision.kind}: {decision.reason}")
    bt = ot.load_blob_transport()
    return bt.tor_socks5_connect(host, port, timeout=timeout)


def dial_seed_from_plan(plan, *, tor_ready=None, timeout: float = 15.0):
    """Enforce a seed plan and dial only its first v3 .onion seed."""
    safe = enforce_seed_plan(plan)
    seeds = safe.get("selected_seeds") or []
    if not seeds:
        raise ot.ClearnetRefused("no onion seed in plan; refusing to dial anything else")
    return dial_onion_seed(seeds[0], tor_ready=tor_ready, timeout=timeout)


# ------------------------------------------------------------------ .onion mailbox rails
def validate_mailbox_url(url) -> str:
    """Require http://<v3-onion>[:port]/graph/onion-inbox (no clearnet URLs)."""
    raw = str(url or "").strip()
    kind = ot.classify_endpoint(raw)
    if kind != "onion_v3":
        raise ot.ClearnetRefused(
            f"onion mailbox must be a v3 .onion URL (got {kind}: {url!r}); clearnet refused"
        )
    parts = urlsplit(raw)
    if parts.scheme.lower() != "http":
        raise ot.ClearnetRefused("qwencoin onion mailbox uses plain http inside Tor only")
    if (parts.path or "") != MAILBOX_PATH:
        raise ot.ClearnetRefused(
            f"onion mailbox path must be {MAILBOX_PATH} (got {parts.path!r})"
        )
    if parts.query or parts.fragment:
        raise ot.ClearnetRefused("onion mailbox URL must not carry query/fragment")
    return raw


def mailbox_url_for_onion(onion) -> str:
    """Build http://<v3-onion>[:port]/graph/onion-inbox from an onion host[:port]."""
    raw = str(onion or "").strip()
    if "://" in raw:
        return validate_mailbox_url(raw)
    if ot.classify_endpoint(raw) != "onion_v3":
        raise ot.ClearnetRefused(
            f"mailbox target must be a v3 .onion host[:port] (got {onion!r})"
        )
    return validate_mailbox_url(f"http://{raw}{MAILBOX_PATH}")


def normalize_mailbox_target(target) -> str:
    raw = str(target or "").strip()
    if "://" in raw:
        return validate_mailbox_url(raw)
    return mailbox_url_for_onion(raw)


def make_mailbox_entry(announcement: dict, *, from_onion: str = "") -> dict:
    """Wrap a near-realtime announcement for qwencoin /graph/onion-inbox POST."""
    if not isinstance(announcement, dict) or announcement.get("schema") != NEAR_REALTIME_SCHEMA:
        raise ValueError("not a near-realtime announcement")
    entry = {
        "envelope": json.dumps(announcement, sort_keys=True, separators=(",", ":"))
    }
    onion = str(from_onion or "").strip()
    if onion:
        host, _ = ot.parse_onion_peer(onion)
        entry["from_onion"] = host
    else:
        peers = announcement.get("onion_peers") or []
        if peers:
            try:
                host, _ = ot.parse_onion_peer(peers[0])
                entry["from_onion"] = host
            except Exception:
                pass
    return entry


def send_announcement_to_mailbox(
    announcement: dict,
    mailbox_url,
    *,
    tor_ready=None,
    timeout: float = 40.0,
    trace_path=None,
) -> dict:
    """POST one per-item announcement to a qwencoin .onion mailbox over Tor."""
    url = validate_mailbox_url(mailbox_url)
    entry = make_mailbox_entry(announcement)
    body = json.dumps(entry, sort_keys=True).encode("utf-8")
    path = ot.TorrentTorPath(trace_path=trace_path)
    status, _headers, resp = path.dial_http(
        url,
        purpose="near-realtime-mailbox",
        method="POST",
        body=body,
        headers={"Content-Type": "application/json"},
        timeout=timeout,
        tor_ready=tor_ready,
    )
    if not (200 <= int(status) < 300):
        raise ConnectionError(f"onion mailbox announce HTTP {status}")
    return {
        "ok": True,
        "via": "tor_onion_mailbox",
        "status": int(status),
        "url": url,
        "response_bytes": len(resp or b""),
    }


def onion_send(
    url,
    payload,
    *,
    tor_ready=None,
    timeout: float = 40.0,
    trace_path=None,
) -> dict:
    """humanchat-enforced counterpart of qwencoin rails/tools.py onion_send."""
    target = validate_mailbox_url(url)
    if isinstance(payload, dict):
        if payload.get("schema") == NEAR_REALTIME_SCHEMA:
            raw_body = json.dumps(make_mailbox_entry(payload), sort_keys=True)
        else:
            raw_body = json.dumps(payload, sort_keys=True)
    else:
        text = str(payload or "")
        raw_body = text if text.lstrip().startswith("{") else json.dumps({"envelope": text})
    path = ot.TorrentTorPath(trace_path=trace_path)
    status, _headers, body = path.dial_http(
        target,
        purpose="onion-send",
        method="POST",
        body=raw_body.encode("utf-8"),
        headers={"Content-Type": "application/json"},
        timeout=timeout,
        tor_ready=tor_ready,
    )
    return {
        "ok": 200 <= int(status) < 300,
        "status": int(status),
        "encrypted": False,
        "via": "tor_onion_mailbox",
        "body": (body or b"").decode("utf-8", "replace")[:800],
    }


def parse_mailbox_announcement(record):
    """Extract a humanchat near-realtime announcement from a qwencoin inbox record."""
    if not isinstance(record, dict):
        return None
    raw = record.get("envelope")
    if raw is None:
        raw = record.get("payload")
    if raw is None:
        raw = record.get("text")
    if raw is None and record.get("schema") == NEAR_REALTIME_SCHEMA:
        raw = record
    if isinstance(raw, str):
        if not raw.lstrip().startswith("{"):
            return None
        try:
            obj = json.loads(raw)
        except ValueError:
            return None
    elif isinstance(raw, dict):
        obj = raw
    else:
        return None
    if isinstance(obj, dict) and obj.get("schema") == NEAR_REALTIME_SCHEMA:
        return obj
    return None


def _mailbox_items_from_records(records):
    out = []
    for rec in reversed(list(records or [])):  # qwencoin inbox_list is newest-first
        ann = parse_mailbox_announcement(rec)
        if not ann:
            continue
        out.append(
            {
                "id": str(rec.get("id") or ""),
                "received_at": rec.get("received_at"),
                "from_onion": str(rec.get("from_onion") or ""),
                "announcement": ann,
            }
        )
    return out


def list_local_mailbox_announcements(blobs_dir, *, limit: int = 100) -> list:
    """Read pending near-realtime announcements from qwencoin's local inbox.jsonl."""
    bt = ot.load_blob_transport()
    records = bt.inbox_list(Path(blobs_dir), limit=int(limit))
    return _mailbox_items_from_records(records)


def fetch_remote_mailbox(
    mailbox_url,
    *,
    tor_ready=None,
    timeout: float = 40.0,
    trace_path=None,
) -> list:
    """GET a peer's qwencoin .onion mailbox over Tor and return announcements."""
    url = validate_mailbox_url(mailbox_url)
    path = ot.TorrentTorPath(trace_path=trace_path)
    status, _headers, body = path.dial_http(
        url,
        purpose="mailbox-fetch",
        method="GET",
        timeout=timeout,
        tor_ready=tor_ready,
    )
    if not (200 <= int(status) < 300):
        raise ConnectionError(f"onion mailbox GET HTTP {status}")
    try:
        obj = json.loads((body or b"").decode("utf-8", "replace"))
    except ValueError as exc:
        raise ValueError(f"onion mailbox returned invalid JSON: {exc}")
    messages = obj.get("messages") if isinstance(obj, dict) else []
    return _mailbox_items_from_records(messages or [])


class MailboxReceiver:
    """Poll a qwencoin .onion mailbox and fetch each announcement over Tor."""

    def __init__(self, blobs_dir, dest_dir, *, tor_ready=None, trace_path=None):
        self.blobs_dir = Path(blobs_dir)
        self.dest_dir = Path(dest_dir)
        self.tor_ready = tor_ready
        self.trace_path = trace_path
        self.seen = set()

    def _key(self, item: dict) -> str:
        if item.get("id"):
            return item["id"]
        ann = item.get("announcement") or {}
        return f"{ann.get('seq')}:{ann.get('sha256')}"

    def _accept(self, items, tor_ready):
        out = []
        for item in items:
            key = self._key(item)
            if key in self.seen:
                continue
            res = ot.receive_near_realtime_announcement(
                item["announcement"], self.dest_dir, tor_ready=tor_ready
            )
            self.seen.add(key)
            res["mailbox_id"] = key
            res["from_onion"] = item.get("from_onion") or ""
            out.append(res)
        return out

    def poll_local(self, *, tor_ready=None, limit: int = 100) -> list:
        tr = self.tor_ready if tor_ready is None else tor_ready
        items = list_local_mailbox_announcements(self.blobs_dir, limit=limit)
        return self._accept(items, tr)

    def poll_remote(self, mailbox_url, *, tor_ready=None, timeout: float = 40.0) -> list:
        tr = self.tor_ready if tor_ready is None else tor_ready
        items = fetch_remote_mailbox(
            mailbox_url,
            tor_ready=tr,
            timeout=timeout,
            trace_path=self.trace_path,
        )
        return self._accept(items, tr)


# ------------------------------------------------------------------ qwencoin tool counterparts
def host_file(target, out_dir, *, publisher_onion: str = "", tor_ready=None, encrypt: bool = False) -> dict:
    """Local-file-only counterpart of qwencoin host_file (refuses HF/clearnet)."""
    bt = ot.load_blob_transport()
    text = str(target or "").strip()
    parser = getattr(bt, "parse_host_directive", None)
    directive = parser(text) if callable(parser) else None
    if directive:
        text = directive.strip()
    low = text.lower()
    if low.startswith(("http://", "https://", "hf://")):
        raise ot.ClearnetRefused(
            "humanchat hosts only local files over Tor; Hugging Face/clearnet targets are refused"
        )
    parse_hf = getattr(bt, "parse_hf_url", None)
    if callable(parse_hf) and parse_hf(text):
        raise ot.ClearnetRefused("Hugging Face targets are refused for humanchat torrents")
    return ot.publish_private_blob(
        text,
        out_dir,
        publisher_onion=publisher_onion,
        tor_ready=tor_ready,
        encrypt=encrypt,
    )


def fetch_file(source, dest_path, *, tor_ready=None, expected_sha256: str = "") -> dict:
    """humanchat counterpart of qwencoin fetch_file: Tor-only, no clearnet webseeds."""
    if isinstance(source, str) and source.strip().startswith(("QWG-DM1:", "QWG-GC1:")):
        raise ValueError(
            "humanchat fetch_file refuses node-identity envelopes (no secret/key access)"
        )
    return ot.fetch_over_tor(
        source, dest_path, tor_ready=tor_ready, expected_sha256=expected_sha256
    )


def onion_rotate(blobs_dir, *, reason: str = "", local_port: int = 8080, tor_ready=None) -> dict:
    """Rotate this node's v3 onion via qwencoin NodeOnionManager (no key returned).

    Never called by tests against live Tor. Does not pass announce_sec, so it
    never loads a node identity secret.
    """
    if not ot._tor_ready(tor_ready):
        raise ot.TorUnavailable(
            "local Tor is down; onion rotation refused with no clearnet fallback"
        )
    bt = ot.load_blob_transport()
    mgr = bt.NodeOnionManager(Path(blobs_dir))
    state = mgr.rotate(local_port=int(local_port), reason=str(reason or ""))
    if not isinstance(state, dict):
        raise RuntimeError("qwencoin NodeOnionManager returned no state")
    out = {k: v for k, v in state.items() if k != "private_key"}
    onion = str(out.get("onion") or "")
    ot._require_onion_v3(onion, "rotated onion")
    return out


def transport_status(blobs_dir=None, *, tor_ready=None, seed_plan=None) -> dict:
    """Onion-only status view (no Tor ControlPort cookie / secret reads)."""
    if tor_ready is None:
        try:
            tor_ready = bool(ot.tor_socks_ready())
        except Exception:
            tor_ready = False
    active_onion = None
    inbox_count = 0
    if blobs_dir is not None:
        bd = Path(blobs_dir)
        state_file = bd / "onion_state.json"
        if state_file.is_file():
            try:
                st = json.loads(state_file.read_text(encoding="utf-8"))
                onion = str((st or {}).get("onion") or "")
                if onion and ot.classify_endpoint(onion) == "onion_v3":
                    active_onion = {"onion": onion}
            except (OSError, ValueError, TypeError):
                active_onion = None
        try:
            bt = ot.load_blob_transport()
            inbox_count = len(bt.inbox_list(bd, limit=100))
        except Exception:
            inbox_count = 0
    if seed_plan is None:
        try:
            seed_plan = humanchat_seed_plan()
        except Exception as exc:
            seed_plan = {"ok": False, "error": str(exc)[:160], "clearnet_fallback": False}
    return {
        "schema": "humanchat-transport-status/1",
        "rails": "qwencoin.blob_transport",
        "onion_only": True,
        "clearnet_fallback": False,
        "allow_clearnet_seeds": False,
        "allow_hf_webseeds": False,
        "bep19_hf_webseed_ready": False,
        "tor_socks5_ready": bool(tor_ready),
        "tor_control_checked": False,
        "socks": f"socks5h://{ot.TOR_SOCKS[0]}:{ot.TOR_SOCKS[1]}",
        "active_onion": active_onion,
        "inbox_count": inbox_count,
        "seed_plan": seed_plan,
    }


def ios_decision() -> dict:
    """iOS cannot run Tor: website proxy notice, never a clearnet fallback."""
    return ot.default_plan(platform="ios")


# ------------------------------------------------------------------ combined node
class HumanchatQwencoinNode:
    """humanchat endpoint wired to qwencoin private torrents + onion mailbox/peers."""

    def __init__(
        self,
        state_dir,
        *,
        publisher_onion: str = "",
        publisher_peer_port: int = ot.DEFAULT_BT_PEER_PORT,
        tor_ready=None,
        trace_path=None,
    ):
        self.state_dir = Path(state_dir)
        self.blobs_dir = self.state_dir / "blobs"
        self.publisher = ot.NearRealtimePublisher(
            self.state_dir,
            publisher_onion=publisher_onion,
            publisher_peer_port=int(publisher_peer_port),
            tor_ready=tor_ready,
            trace_path=trace_path,
        )
        self.trace_path = trace_path
        self.tor_ready = tor_ready
        self._seeder = None
        self.seeder_port = 0
        self._receiver = None

    def start_peer_rails(self, *, host: str = "127.0.0.1", port: int = ot.DEFAULT_BT_PEER_PORT) -> int:
        """Start qwencoin's BEP-3 seeder on loopback (exposed on the v3 onion :6881)."""
        if self._seeder is not None:
            return self.seeder_port
        bt = ot.load_blob_transport()
        seeder = bt.BitTorrentPeerSeeder(self.blobs_dir, host=host, port=int(port))
        self.seeder_port = int(seeder.start())
        self._seeder = seeder
        return self.seeder_port

    def stop_peer_rails(self) -> None:
        if self._seeder is not None:
            try:
                self._seeder.stop()
            finally:
                self._seeder = None
                self.seeder_port = 0

    def _deliver_mailboxes(self, announcement: dict, targets, tor_ready) -> list:
        results = []
        for target in targets or ():
            url = normalize_mailbox_target(target)
            results.append(
                send_announcement_to_mailbox(
                    announcement,
                    url,
                    tor_ready=tor_ready,
                    trace_path=self.trace_path,
                )
            )
        return results

    def send_message(
        self,
        text: str,
        *,
        mailbox_urls=(),
        recipients=(),
        tor_ready=None,
        encrypt: bool = False,
        publisher_onion: str = "",
    ) -> dict:
        tr = self.tor_ready if tor_ready is None else tor_ready
        po = publisher_onion or self.publisher.publisher_onion
        out = self.publisher.send_message(
            text,
            recipients=recipients,
            tor_ready=tr,
            encrypt=encrypt,
            publisher_onion=po,
        )
        out["mailbox_deliveries"] = self._deliver_mailboxes(
            out["announcement"], mailbox_urls, tr
        )
        return out

    def send_attachment(
        self,
        file_path,
        *,
        mailbox_urls=(),
        recipients=(),
        tor_ready=None,
        encrypt: bool = False,
        publisher_onion: str = "",
    ) -> dict:
        tr = self.tor_ready if tor_ready is None else tor_ready
        po = publisher_onion or self.publisher.publisher_onion
        out = self.publisher.send_attachment(
            file_path,
            recipients=recipients,
            tor_ready=tr,
            encrypt=encrypt,
            publisher_onion=po,
        )
        out["mailbox_deliveries"] = self._deliver_mailboxes(
            out["announcement"], mailbox_urls, tr
        )
        return out

    def poll_local_mailbox(self, *, dest_dir=None, tor_ready=None) -> list:
        tr = self.tor_ready if tor_ready is None else tor_ready
        if self._receiver is None:
            self._receiver = MailboxReceiver(
                self.blobs_dir,
                Path(dest_dir) if dest_dir is not None else self.state_dir / "received",
                tor_ready=tr,
                trace_path=self.trace_path,
            )
        return self._receiver.poll_local(tor_ready=tr)
