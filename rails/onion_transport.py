#!/usr/bin/env python3
"""humanchat torrent+Tor onion ingress/egress (default path).

humanchat's default ingress is a v3 .onion service; the default egress is a
private BitTorrent swarm carried only over Tor (.onion peers/webseeds, no
clearnet, no UDP DHT, no trackers, no Hugging Face webseeds by default).

This module does not reimplement Tor or BitTorrent. It loads qwencoin's
blob_transport.py rails (Tor SOCKS5h, v3 onion services, BitTorrent) and puts
the onion-only egress policy contract in front of every dial:

  - clearnet is denied in every policy mode;
  - Tor down denies onion dials and NEVER falls back to clearnet;
  - unclassifiable endpoints fail closed;
  - humanchat torrents are private=1 and carry no clearnet webseeds.

The policy contract mirrors work/surfaces/sane/egress.py.txt (v3 .onion only,
clearnet denied in every mode, tor_down denies onion dials and never falls
back, fail-closed on unclassifiable endpoints). stdlib only.
"""
from __future__ import annotations

import hashlib
import importlib.util
import ipaddress
import json
import os
import re
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from types import ModuleType
from urllib.parse import urlsplit

TOR_SOCKS = ("127.0.0.1", 9050)
ONION_V3_LEN = 56
POLICY_MODES = ("onion_only", "onion_with_lan_discovery")
DEFAULT_POLICY_MODE = "onion_only"
DEFAULT_INGRESS_KIND = "tor_v3_onion_service"
DEFAULT_EGRESS_KIND = "torrent_over_tor_onion"
DEFAULT_BT_PEER_PORT = 6881
PEER_BLOCK_SIZE = 131072
NEAR_REALTIME_SCHEMA = "humanchat-near-realtime/1"
PROXY_WARNING = (
    "This website is a proxy, not ideal, convenience only. "
    "If you care, download the app."
)
# Keep this exact line wherever passkeys are described; do not oversell uniqueness.
PASSKEY_LINE = (
    "A passkey proves a device and its owner's check, not that someone is a unique person."
)

_DNS_LABEL = re.compile(
    r"^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?"
    r"(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$"
)


class ClearnetRefused(RuntimeError):
    """Base refusal: humanchat will not use clearnet for chat ingress/egress."""


class TorUnavailable(ClearnetRefused):
    """Local Tor is down; the dial is refused and there is no clearnet fallback."""


class EgressDenied(ClearnetRefused):
    """The egress policy denied this endpoint (clearnet, v2, LAN, unknown)."""


class PrivateTorrentRequired(RuntimeError):
    """A humanchat torrent was not private=1 or carried a forbidden field."""


class ClearnetWebseedRefused(ClearnetRefused):
    """A clearnet/Hugging Face webseed was requested for a humanchat torrent."""


class PublisherOnionUnavailable(RuntimeError):
    """No publisher v3 .onion peer is known for the default onion-peer publish."""


# ------------------------------------------------------------------ Onion-only policy contract
def is_v3(endpoint) -> bool:
    """Return True iff endpoint is a canonical lowercase v3 .onion address."""
    body = str(endpoint).removesuffix(".onion")
    return len(body) == ONION_V3_LEN and all(
        c in "abcdefghijklmnopqrstuvwxyz234567" for c in body
    )


def _host_of(endpoint) -> str:
    """Extract a host from an endpoint (scheme/port/path tolerated)."""
    raw = str(endpoint or "").strip()
    if not raw:
        return ""
    if "://" in raw:
        try:
            return (urlsplit(raw).hostname or "").lower()
        except ValueError:
            return ""
    head = raw.split("/", 1)[0]
    if head.startswith("["):
        end = head.find("]")
        return head[1:end].lower() if end > 0 else ""
    if ":" in head:
        try:
            ipaddress.ip_address(head)
            return head
        except ValueError:
            pass
        if head.count(":") == 1:
            head = head.rsplit(":", 1)[0]
        else:
            return ""
    return head


def classify_endpoint(endpoint) -> str:
    """-> onion_v3 | onion_v2 | lan | loopback | clearnet | unknown."""
    host = _host_of(endpoint)
    if not host or any(ch.isspace() for ch in host):
        return "unknown"
    hl = host.lower()
    if hl.endswith(".onion"):
        body = host[: -len(".onion")]
        if is_v3(host):
            return "onion_v3"
        if len(body) == 16 and all(
            c in "abcdefghijklmnopqrstuvwxyz234567" for c in body
        ):
            return "onion_v2"
        return "unknown"
    if hl.endswith(".local"):
        return "lan"
    if hl == "localhost":
        return "loopback"
    try:
        ip = ipaddress.ip_address(hl)
    except ValueError:
        return "clearnet" if ("." in hl and _DNS_LABEL.match(hl)) else "unknown"
    if ip.is_loopback:
        return "loopback"
    if ip.is_private or ip.is_link_local:
        return "lan"
    return "clearnet"


@dataclass(frozen=True)
class EgressDecision:
    allowed: bool
    kind: str
    reason: str
    mode: str


class EgressPolicy:
    """Onion-only egress decisions. Clearnet is denied in EVERY mode;
    modes differ only in whether local LAN discovery is permitted.
    Tor-down denies onion dials explicitly and never falls back to clearnet."""

    def __init__(self, mode: str = DEFAULT_POLICY_MODE):
        if mode not in POLICY_MODES:
            raise ValueError(f"invalid egress policy mode: {mode!r}")
        self.mode = mode

    def decide(self, endpoint, purpose, tor_down: bool = False) -> EgressDecision:
        kind = classify_endpoint(endpoint)
        if kind == "onion_v3":
            if tor_down:
                return EgressDecision(
                    False,
                    kind,
                    "tor_down: no clearnet fallback; queue or fail",
                    self.mode,
                )
            return EgressDecision(
                True, kind, "tor transport: onion-only egress", self.mode
            )
        if kind == "loopback":
            return EgressDecision(
                True, kind, "local IPC (OS-ACL protected)", self.mode
            )
        if kind == "lan":
            if self.mode == "onion_with_lan_discovery":
                return EgressDecision(
                    True,
                    kind,
                    "local LAN discovery segment; authenticated grant required at action layer",
                    self.mode,
                )
            return EgressDecision(False, kind, "lan disabled under onion_only", self.mode)
        if kind == "onion_v2":
            return EgressDecision(
                False, kind, "onion v2 deprecated; v3 required (§8 validity filter)", self.mode
            )
        if kind == "clearnet":
            return EgressDecision(
                False,
                kind,
                "no clearnet fallback (§1: trackers/DHT/public DNS are dead)",
                self.mode,
            )
        return EgressDecision(
            False, kind, "fail-closed: unclassifiable endpoint", self.mode
        )


class EgressTrace:
    """Append-only JSONL dial trace (acceptance evidence for no direct egress)."""

    def __init__(self, path):
        self.path = Path(path)

    def record(self, decision: EgressDecision, endpoint, purpose, tor_down: bool = False) -> dict:
        rec = {
            "ts": datetime.now(timezone.utc).isoformat(),
            "endpoint": str(endpoint),
            "kind": decision.kind,
            "purpose": str(purpose),
            "allowed": bool(decision.allowed),
            "reason": decision.reason,
            "mode": decision.mode,
            "tor_down": bool(tor_down),
        }
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, sort_keys=True) + "\n")
        return rec


def verify_trace(path) -> dict:
    """Audit a trace: verified iff zero clearnet-allowed dials and zero
    onion-allowed dials while Tor was down. Missing/corrupt traces fail closed."""
    path = Path(path)
    out = {
        "verified": False,
        "dials": 0,
        "allowed": 0,
        "denied": 0,
        "clearnet_allowed": 0,
        "tor_down_fallback": 0,
        "error": "",
    }
    if not path.exists():
        out["error"] = "trace missing"
        return out
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError as exc:
        out["error"] = f"trace unreadable: {exc}"
        return out
    for line in lines:
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
            kind = rec["kind"]
            allowed = bool(rec["allowed"])
            down = bool(rec.get("tor_down"))
        except (ValueError, KeyError, TypeError):
            out["error"] = "corrupt trace line"
            return out
        out["dials"] += 1
        if allowed:
            out["allowed"] += 1
            if kind == "clearnet":
                out["clearnet_allowed"] += 1
            elif kind == "onion_v3" and down:
                out["tor_down_fallback"] += 1
        else:
            out["denied"] += 1
    out["verified"] = (
        out["error"] == ""
        and out["clearnet_allowed"] == 0
        and out["tor_down_fallback"] == 0
        and out["dials"] > 0
    )
    return out


# ------------------------------------------------------------------ qwencoin rails loader
def _blob_transport_candidates() -> list[Path]:
    out: list[Path] = []
    override = os.environ.get("HUMANCHAT_BLOB_TRANSPORT", "").strip()
    if override:
        out.append(Path(override).expanduser())
    out.append(
        Path("/Users/stacc/qwencoin-antigravity/qwencoin-sdk/tools/blob_transport.py")
    )
    out.append(
        Path.home()
        / "qwencoin-antigravity"
        / "qwencoin-sdk"
        / "tools"
        / "blob_transport.py"
    )
    out.append(
        Path("/Users/stacc/qwencoin-antigravity/aichat-release/tools/blob_transport.py")
    )
    out.append(
        Path.home() / "qwencoin-antigravity" / "aichat-release" / "tools" / "blob_transport.py"
    )
    # Desktop rails copy (and this lane's sibling copy) as fallbacks.
    here = Path(__file__).resolve().parent
    out.append(here.parent / "desktop" / "rails" / "blob_transport.py")
    out.append(Path("/Users/stacc/Documents/Skydive/humanchat-apps/desktop/rails/blob_transport.py"))
    seen: list[Path] = []
    for p in out:
        if p not in seen:
            seen.append(p)
    return seen


@lru_cache(maxsize=1)
def load_blob_transport() -> ModuleType:
    """Load qwencoin's blob_transport module without duplicating Tor code."""
    for path in _blob_transport_candidates():
        if not path.is_file():
            continue
        spec = importlib.util.spec_from_file_location("humanchat_qwencoin_blob_transport", path)
        if spec is None or spec.loader is None:
            continue
        module = importlib.util.module_from_spec(spec)
        sys.modules.setdefault("humanchat_qwencoin_blob_transport", module)
        spec.loader.exec_module(module)
        return module
    raise RuntimeError("qwencoin blob_transport.py was not found")


def tor_socks_ready(
    host: str = TOR_SOCKS[0], port: int = TOR_SOCKS[1], timeout: float = 1.5
) -> bool:
    """Ask qwencoin's blob_transport whether local Tor SOCKS5 is ready."""
    probe = load_blob_transport().tor_socks_probe
    try:
        return bool(probe(host=host, port=port, timeout=timeout))
    except TypeError:
        return bool(probe(host, port, timeout))


def _tor_ready(tor_ready: bool | None) -> bool:
    return tor_socks_ready() if tor_ready is None else bool(tor_ready)


# ------------------------------------------------------------------ Default ingress/egress plan
def default_plan(*, platform: str = "native", tor_ready: bool | None = None) -> dict:
    """Return humanchat's default ingress/egress plan.

    Default is torrent+Tor over v3 onion. If Tor is down the plan is refused
    (TorUnavailable); there is no clearnet fallback. iOS cannot run Tor and is
    left on the website proxy warning path (not a torrent+Tor default).
    """
    plat = (platform or "native").strip().lower()
    if plat == "ios":
        return {
            "platform": "ios",
            "tor": False,
            "transport": "proxy",
            "clearnet_fallback": False,
            "allow_clearnet_webseeds": False,
            "allow_clearnet_peers": False,
            "warning": PROXY_WARNING,
        }
    if not _tor_ready(tor_ready):
        raise TorUnavailable(
            "local Tor is down; humanchat refuses the dial with no clearnet fallback"
        )
    socks = f"socks5h://{TOR_SOCKS[0]}:{TOR_SOCKS[1]}"
    return {
        "platform": plat,
        "transport": "torrent+tor_onion",
        "tor": True,
        "tor_ready": True,
        "socks": socks,
        "rails": "qwencoin.blob_transport",
        "clearnet_fallback": False,
        "allow_clearnet_seeds": False,
        "onion_seeds_only": True,
        "ingress": {
            "kind": DEFAULT_INGRESS_KIND,
            "onion_version": "v3",
            "over": "tor",
            "socks": socks,
            "clearnet_fallback": False,
        },
        "egress": {
            "kind": DEFAULT_EGRESS_KIND,
            "over": "tor_onion",
            "socks": socks,
            "torrent_private": True,
            "private_flag": 1,
            "allow_clearnet": False,
            "allow_clearnet_peers": False,
            "allow_clearnet_webseeds": False,
            "allow_hf_webseeds": False,
            "hf_webseeds_default": False,
            "webseeds_default": [],
            "allow_udp_dht": False,
            "allow_trackers": False,
            "allow_clearnet_seeds": False,
            "onion_seeds_only": True,
            "clearnet_fallback": False,
        },
        "near_realtime": {
            "batching": False,
            "batch_window_seconds": 0,
            "per_message_torrent": True,
            "per_attachment_torrent": True,
            "announce": "tor_v3_onion_http",
            "fetch": "tor_peer_or_webseed",
            "mode": "per-message/per-attachment private torrent over Tor",
        },
    }


def default_route_endpoints(plan: dict) -> dict:
    """Convenience view of the plan's default endpoint kinds."""
    return {
        "ingress_kind": plan["ingress"]["kind"],
        "egress_kind": plan["egress"]["kind"],
        "clearnet_allowed": False,
        "clearnet_fallback": False,
    }


# ------------------------------------------------------------------ private torrent validation
def _require_onion_v3(endpoint, what: str) -> str:
    kind = classify_endpoint(endpoint)
    if kind != "onion_v3":
        raise ClearnetWebseedRefused(
            f"{what} must be a v3 .onion endpoint (got {kind}: {endpoint!r}); "
            "clearnet/Hugging Face webseeds are refused"
        )
    return str(endpoint)


def parse_onion_peer(peer, *, default_port: int = DEFAULT_BT_PEER_PORT) -> tuple[str, int]:
    """Validate and parse 'v3onion.onion[:port]' (no scheme/path/clearnet)."""
    raw = str(peer or "").strip()
    if (not raw or "://" in raw or "/" in raw or "?" in raw
            or "#" in raw or "@" in raw or "[" in raw or "]" in raw):
        raise ClearnetWebseedRefused(
            f"onion peer must be v3 .onion[:port] (got {peer!r}); no URLs/clearnet allowed"
        )
    host = raw
    port = int(default_port)
    if ":" in raw:
        if raw.count(":") != 1:
            raise ClearnetWebseedRefused(f"invalid onion peer {peer!r}")
        host, port_s = raw.rsplit(":", 1)
        if not port_s.isdigit():
            raise ClearnetWebseedRefused(f"invalid onion peer port in {peer!r}")
        port = int(port_s)
    if not (1 <= port <= 65535):
        raise ClearnetWebseedRefused(f"onion peer port out of range in {peer!r}")
    kind = classify_endpoint(host)
    if kind != "onion_v3":
        raise ClearnetWebseedRefused(
            f"onion peer must be a v3 .onion endpoint (got {kind}: {peer!r}); "
            "clearnet/Hugging Face peers are refused"
        )
    return host.lower(), port


def _normalize_onion_peer(peer) -> str:
    host, port = parse_onion_peer(peer)
    return f"{host}:{port}"


def resolve_publisher_onion(
    *,
    out_dir=None,
    publisher_onion: str = "",
    tor_ready: bool | None = None,
) -> str:
    """Resolve the publisher's v3 .onion host for default onion-peer publishing.

    Order: explicit publisher_onion, HUMANCHAT_PUBLISHER_ONION, qwencoin
    NodeOnionManager state in out_dir/onion_state.json, then the single live
    detached onion if Tor reports exactly one. Fails closed otherwise; never
    falls back to clearnet. Only public onion addresses are read/stored, never
    Tor private keys.
    """
    cand = str(publisher_onion or "").strip()
    if cand:
        if "://" in cand:
            host = _host_of(cand)
        else:
            host, _ = parse_onion_peer(cand)
        if classify_endpoint(host) != "onion_v3":
            raise ClearnetWebseedRefused(
                f"publisher_onion must be a v3 .onion address (got {publisher_onion!r})"
            )
        return host.lower()
    env_onion = os.environ.get("HUMANCHAT_PUBLISHER_ONION", "").strip()
    if env_onion:
        host, _ = parse_onion_peer(env_onion)
        return host
    if out_dir is not None:
        state_file = Path(out_dir) / "onion_state.json"
        if state_file.is_file():
            try:
                state = json.loads(state_file.read_text(encoding="utf-8"))
                onion = str((state or {}).get("onion") or "").strip()
                if onion:
                    host, _ = parse_onion_peer(onion)
                    return host
            except (OSError, ValueError, TypeError):
                pass
    if not _tor_ready(tor_ready):
        raise TorUnavailable(
            "local Tor is down and no publisher v3 .onion peer is known; "
            "refusing default publish with no clearnet fallback"
        )
    bt = load_blob_transport()
    try:
        live = bt.tor_list_onions(hint_dir=Path(out_dir) if out_dir else None)
    except Exception:
        live = []
    if len(live) == 1:
        host, _ = parse_onion_peer(live[0])
        return host
    raise PublisherOnionUnavailable(
        "no publisher v3 .onion peer is known (pass publisher_onion, set "
        "HUMANCHAT_PUBLISHER_ONION, or create the onion ingress first)"
    )


def validate_private_torrent_bytes(data: bytes) -> dict:
    """Verify a .torrent is private=1 and has no tracker/clearnet/webseed leak."""
    bt = load_blob_transport()
    meta = bt.bdecode(data)
    if not isinstance(meta, dict):
        raise PrivateTorrentRequired("torrent metainfo is not a dictionary")
    info = meta.get(b"info")
    if not isinstance(info, dict):
        raise PrivateTorrentRequired("torrent has no info dictionary")
    if info.get(b"private") != 1:
        raise PrivateTorrentRequired("torrent info.private must be 1 for humanchat")
    for key in (b"announce", b"announce-list"):
        if meta.get(key):
            raise PrivateTorrentRequired(
                f"tracker key {key.decode('ascii')} is not allowed in humanchat private torrents"
            )
    url_list = meta.get(b"url-list")
    if url_list:
        if isinstance(url_list, (bytes, str)):
            url_list = [url_list]
        for raw in url_list:
            url = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
            _require_onion_v3(url, "torrent webseed")
    if meta.get(b"httpseeds"):
        raise PrivateTorrentRequired("BEP-17 httpseeds are not allowed in humanchat torrents")
    name = info.get(b"name", b"")
    if isinstance(name, bytes):
        name = name.decode("utf-8", "replace")
    return {"private": 1, "name": str(name), "webseeds": len(url_list or [])}


def validate_private_torrent(path) -> dict:
    p = Path(path)
    if not p.is_file():
        raise PrivateTorrentRequired(f"torrent file not found: {p}")
    return validate_private_torrent_bytes(p.read_bytes())


def validate_private_envelope(env: dict) -> dict:
    """Verify a qwen-blob/1 envelope/magnet is private and clearnet-free."""
    if not isinstance(env, dict):
        raise PrivateTorrentRequired("envelope is not a dictionary")
    if env.get("tor_private") is not True:
        raise PrivateTorrentRequired("envelope tor_private must be True")
    bt = load_blob_transport()
    for url in env.get("webseeds") or []:
        _require_onion_v3(url, "envelope webseed")
    for peer in env.get("onion_peers") or []:
        parse_onion_peer(peer)
    magnet = env.get("magnet") or ""
    if magnet:
        parsed = bt.parse_magnet(magnet)
        for url in parsed.get("webseeds") or []:
            _require_onion_v3(url, "magnet webseed")
        if parsed.get("trackers"):
            raise PrivateTorrentRequired("magnet trackers are not allowed in humanchat torrents")
        for peer in parsed.get("onion_peers") or []:
            parse_onion_peer(peer)
    tpath = env.get("torrent_path")
    if tpath:
        validate_private_torrent(tpath)
    return env


# ------------------------------------------------------------------ publish / fetch over Tor
def publish_private_blob(
    file_path,
    out_dir,
    *,
    onion_webseed_base: str = "",
    onion_peers=None,
    publisher_onion: str = "",
    publisher_peer_port: int = DEFAULT_BT_PEER_PORT,
    tor_ready: bool | None = None,
    encrypt: bool = False,
) -> dict:
    """Mint a private=1 humanchat torrent for one message/attachment.

    No webseed is baked in by default. The default path records the
    publisher's v3 .onion BitTorrent peer (x.pe=<onion>:6881) so a recipient
    with no onion webseed can fetch pieces over Tor from v3 onion peers.
    Explicit v3 .onion webseed bases/peers are accepted; clearnet and Hugging
    Face webseeds/peers are refused before qwencoin's host_local_file is
    called.
    """
    bases: list[str] = []
    if onion_webseed_base:
        bases.append(_require_onion_v3(onion_webseed_base, "onion_webseed_base"))
    raw_peers = list(onion_peers or [])
    peers = [_normalize_onion_peer(peer) for peer in raw_peers]
    if not peers and (publisher_onion or not bases):
        if not (1 <= int(publisher_peer_port) <= 65535):
            raise ClearnetWebseedRefused(
                f"publisher_peer_port out of range: {publisher_peer_port!r}"
            )
        host = resolve_publisher_onion(
            out_dir=out_dir,
            publisher_onion=publisher_onion,
            tor_ready=tor_ready,
        )
        peers = [f"{host}:{int(publisher_peer_port)}"]
    bt = load_blob_transport()
    env = bt.host_local_file(
        str(file_path),
        out_dir=Path(out_dir),
        webseed_base=bases[0] if bases else "",
        onion_peers=peers,
        encrypt=encrypt,
        tor_private=True,
    )
    validate_private_envelope(env)
    return env


def _envelope_from_source(source, bt) -> dict:
    if isinstance(source, dict):
        return dict(source)
    s = str(source or "").strip()
    if not s:
        raise ValueError("empty blob source")
    if s.startswith("{"):
        obj = json.loads(s)
        return dict(obj) if isinstance(obj, dict) else {}
    if s.startswith("magnet:?"):
        return dict(bt.parse_magnet(s))
    raise ValueError("source must be a magnet URI, qwen-blob JSON envelope, or dict")


def _fetch_from_single_onion_peer(
    bt,
    host: str,
    port: int,
    infohash_v1: str,
    piece_length: int,
    piece_count: int,
    size: int,
) -> bytes:
    """Fetch all pieces of a blob from one v3 .onion BEP-3 peer over Tor."""
    if not hasattr(bt, "bt_peer_fetch_piece"):
        raise RuntimeError("qwencoin blob_transport lacks bt_peer_fetch_piece")
    out = bytearray()
    for index in range(piece_count):
        remaining_total = size - index * piece_length
        if remaining_total <= 0:
            raise ValueError("piece_count/size mismatch in peer fetch source")
        want_piece = min(piece_length, remaining_total)
        if index == piece_count - 1 and remaining_total > piece_length:
            raise ValueError("piece_count too small for blob size")
        got_piece = bytearray()
        begin = 0
        while begin < want_piece:
            want_block = min(PEER_BLOCK_SIZE, want_piece - begin)
            chunk = bt.bt_peer_fetch_piece(
                host,
                port,
                infohash_v1,
                index,
                begin,
                want_block,
                use_tor=True,
            )
            if not isinstance(chunk, (bytes, bytearray)) or len(chunk) != want_block:
                raise ConnectionError(
                    f"short BEP-3 block at piece {index} offset {begin}"
                )
            got_piece.extend(chunk)
            begin += want_block
        out.extend(got_piece)
    if len(out) != size:
        raise ValueError(f"peer fetch assembled {len(out)} bytes, expected {size}")
    return bytes(out)


def _fetch_blob_from_onion_peers(
    env: dict,
    peers,
    dest_path,
    *,
    bt,
    expected_sha256: str = "",
) -> dict:
    """Fetch a blob from v3 .onion BEP-3 peers over Tor and verify content hash.

    Used when the envelope/magnet has no onion webseed. Every peer must be a
    v3 .onion host[:port]; clearnet peers are refused before any dial. Piece
    requests go through qwencoin bt_peer_fetch_piece(use_tor=True) and the
    assembled bytes are verified against the envelope/source SHA-256.
    """
    infohash = str(env.get("infohash_v1") or "").strip().lower()
    if len(infohash) != 40 or any(c not in "0123456789abcdef" for c in infohash):
        raise PrivateTorrentRequired(
            "peer-only fetch source has no valid infohash_v1"
        )
    try:
        size = int(env.get("size") or 0)
        piece_length = int(
            env.get("piece_length")
            or getattr(bt, "DEFAULT_PIECE_LENGTH", 262_144)
        )
    except (TypeError, ValueError) as exc:
        raise ValueError(f"invalid peer fetch metadata: {exc}")
    if size <= 0 or piece_length <= 0:
        raise ValueError("peer-only fetch requires positive size and piece_length")
    piece_count = int(env.get("piece_count") or 0)
    if piece_count <= 0:
        piece_count = (size + piece_length - 1) // piece_length
    want_sha = (expected_sha256 or env.get("sha256") or "").strip().lower()
    blob_sha_want = str(env.get("blob_sha256") or "").strip().lower()
    if not (want_sha and len(want_sha) == 64) and not (
        blob_sha_want and len(blob_sha_want) == 64
    ):
        raise PrivateTorrentRequired(
            "peer-only fetch requires a content SHA-256 to verify "
            "(envelope blob_sha256/sha256 or expected_sha256)"
        )
    parsed_peers = [parse_onion_peer(p) for p in peers]
    last_err: Exception | None = None
    data = None
    used_host = ""
    used_port = 0
    for host, port in parsed_peers:
        try:
            data = _fetch_from_single_onion_peer(
                bt, host, port, infohash, piece_length, piece_count, size
            )
            used_host, used_port = host, port
            break
        except Exception as exc:  # try next onion peer
            last_err = exc
            continue
    if data is None:
        raise ConnectionError(f"all onion peers failed ({last_err})")

    blob_sha = hashlib.sha256(data).hexdigest()
    if blob_sha_want and blob_sha != blob_sha_want:
        raise ValueError(
            f"blob SHA-256 verification FAILED: got {blob_sha}, expected {blob_sha_want}"
        )
    if env.get("enc_key") and env.get("enc_iv"):
        from graph.e2ee import aead_decrypt
        aad = f"qwen-blob:{env.get('sha256', '')}".encode("ascii")
        data = aead_decrypt(
            bytes.fromhex(str(env["enc_key"])),
            bytes.fromhex(str(env["enc_iv"])),
            data,
            aad,
        )
    actual_sha = hashlib.sha256(data).hexdigest()
    if want_sha:
        if len(want_sha) != 64 or actual_sha != want_sha:
            raise ValueError(
                f"SHA-256 verification FAILED: got {actual_sha}, expected {want_sha}"
            )
        verified = True
    else:
        verified = bool(blob_sha_want and blob_sha == blob_sha_want)
    dest = Path(dest_path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)
    return {
        "ok": True,
        "path": str(dest),
        "bytes": len(data),
        "sha256": actual_sha,
        "verified": verified,
        "via_tor": True,
        "source_url": f"{used_host}:{used_port}",
        "transport": "bt_peer_over_tor",
    }


def fetch_over_tor(
    source,
    dest_path,
    *,
    tor_ready: bool | None = None,
    expected_sha256: str = "",
) -> dict:
    """Fetch a humanchat blob strictly over Tor; refuse clearnet endpoints.

    If the source has onion webseed(s), qwencoin fetch_blob is called with
    use_tor=True after validating every webseed is a v3 .onion endpoint. If
    there is no onion webseed, the default publish path records the
    publisher's v3 .onion BEP-3 peer; this function then fetches pieces from
    v3 .onion peers via qwencoin bt_peer_fetch_piece(use_tor=True) and verifies
    the content SHA-256. Tor down always refuses with no clearnet fallback.
    """
    bt = load_blob_transport()
    env = _envelope_from_source(source, bt)
    webseeds = env.get("webseeds") or []
    peers = env.get("onion_peers") or []
    if not webseeds and not peers:
        raise ClearnetRefused(
            "no onion webseed or onion peer in source; refusing clearnet fetch"
        )
    for url in webseeds:
        _require_onion_v3(url, "fetch webseed")
    if env.get("trackers"):
        raise PrivateTorrentRequired("fetch source contains trackers; refused")
    for peer in peers:
        parse_onion_peer(peer)
    magnet = env.get("magnet") or ""
    if magnet and hasattr(bt, "parse_magnet"):
        parsed = bt.parse_magnet(magnet)
        if isinstance(parsed, dict):
            if parsed.get("trackers"):
                raise PrivateTorrentRequired(
                    "magnet trackers are not allowed in humanchat torrents"
                )
            for url in parsed.get("webseeds") or []:
                _require_onion_v3(url, "magnet webseed")
            for peer in parsed.get("onion_peers") or []:
                parse_onion_peer(peer)
    if env.get("tor_private") is False:
        raise PrivateTorrentRequired("fetch source is not a private torrent")
    if not _tor_ready(tor_ready):
        raise TorUnavailable(
            "local Tor is down; refusing fetch with no clearnet fallback"
        )
    if not webseeds:
        return _fetch_blob_from_onion_peers(
            env,
            peers,
            dest_path,
            bt=bt,
            expected_sha256=expected_sha256,
        )
    result = bt.fetch_blob(
        source, dest_path, use_tor=True, expected_sha256=expected_sha256
    )
    if not result.get("via_tor"):
        raise ClearnetRefused("qwencoin fetch_blob did not report a Tor fetch")
    used = result.get("source_url") or ""
    if used:
        _require_onion_v3(used, "fetched webseed")
    return result


def ensure_onion_ingress(
    local_port: int,
    *,
    virtual_port: int = 80,
    bt_local_port: int = 6881,
    tor_ready: bool | None = None,
    ctrl_host: str = "127.0.0.1",
    ctrl_port: int = 9051,
) -> dict:
    """Create/describe the default v3 onion ingress via qwencoin's rails.

    The Tor private key returned by ADD_ONION is intentionally stripped from
    the result and is never persisted, logged, or returned to callers.
    """
    if not _tor_ready(tor_ready):
        raise TorUnavailable(
            "local Tor is down; onion ingress refused with no clearnet fallback"
        )
    bt = load_blob_transport()
    res = bt.tor_create_onion_service(
        local_port,
        virtual_port=virtual_port,
        bt_local_port=bt_local_port,
        detach=True,
        ctrl_host=ctrl_host,
        ctrl_port=ctrl_port,
    )
    onion = res.get("onion") or ""
    _require_onion_v3(onion, "onion ingress")
    out = {k: v for k, v in res.items() if k != "private_key"}
    out["ingress_kind"] = DEFAULT_INGRESS_KIND
    return out


# ------------------------------------------------------------------ near-real-time per-item path
def make_near_realtime_announcement(blob_env: dict, *, kind: str = "message", seq: int = 0) -> dict:
    """Wrap one published private torrent as a near-realtime announcement.

    Each message or attachment has its own private=1 torrent and is announced
    immediately with its v3 .onion peer/webseed endpoints and magnet.
    """
    if kind not in ("message", "attachment"):
        raise ValueError(f"invalid near-realtime kind: {kind!r}")
    validate_private_envelope(blob_env)
    blob = {k: v for k, v in blob_env.items() if k != "torrent_path"}
    announcement = {
        "schema": NEAR_REALTIME_SCHEMA,
        "kind": kind,
        "seq": int(seq),
        "name": str(blob_env.get("name") or blob_env.get("blob_name") or ""),
        "sha256": str(blob_env.get("sha256") or ""),
        "onion_peers": list(blob_env.get("onion_peers") or []),
        "webseeds": list(blob_env.get("webseeds") or []),
        "magnet": str(blob_env.get("magnet") or ""),
        "tor_private": True,
        "blob": blob,
    }
    for peer in announcement["onion_peers"]:
        parse_onion_peer(peer)
    for url in announcement["webseeds"]:
        _require_onion_v3(url, "announcement webseed")
    return announcement


def announce_near_realtime(
    announcement: dict,
    recipient,
    *,
    tor_ready: bool | None = None,
    timeout: float = 40.0,
) -> dict:
    """Announce one per-item torrent to a recipient immediately.

    recipient may be a callable (used by local/in-process receivers/tests) or
    an http://<v3>.onion/... URL. URL announcements go through TorrentTorPath
    HTTP-over-Tor enforcement: clearnet recipients are denied and Tor-down
    refuses with no fallback.
    """
    if announcement.get("schema") != NEAR_REALTIME_SCHEMA:
        raise ValueError("not a near-realtime announcement")
    if callable(recipient):
        out = recipient(json.loads(json.dumps(announcement)))
        return {"ok": True, "via": "local_callback", "result": out}
    url = str(recipient or "").strip()
    path = TorrentTorPath()
    # qwencoin's /graph/onion-inbox expects {"envelope": "<text>", ...} so the
    # announcement survives inbox_append() as a raw envelope record.
    mailbox_entry = {
        "envelope": json.dumps(announcement, sort_keys=True, separators=(",", ":"))
    }
    peers = announcement.get("onion_peers") or []
    if peers:
        try:
            from_host, _ = parse_onion_peer(peers[0])
            mailbox_entry["from_onion"] = from_host
        except Exception:
            pass
    body = json.dumps(mailbox_entry, sort_keys=True).encode("utf-8")
    status, _headers, resp = path.dial_http(
        url,
        purpose="near-realtime-announce",
        method="POST",
        body=body,
        headers={"Content-Type": "application/json"},
        timeout=timeout,
        tor_ready=tor_ready,
    )
    if not (200 <= int(status) < 300):
        raise ConnectionError(f"near-realtime announce HTTP {status}")
    return {
        "ok": True,
        "via": "tor_onion_http",
        "status": int(status),
        "url": url,
        "response_bytes": len(resp or b""),
    }


def receive_near_realtime_announcement(
    announcement,
    dest_dir,
    *,
    tor_ready: bool | None = None,
    expected_sha256: str = "",
) -> dict:
    """Fetch one announced message/attachment over Tor and return it promptly."""
    if isinstance(announcement, str):
        announcement = json.loads(announcement)
    if not isinstance(announcement, dict):
        raise ValueError("announcement must be a dict or JSON object")
    if announcement.get("schema") != NEAR_REALTIME_SCHEMA:
        raise ValueError("not a near-realtime announcement")
    kind = announcement.get("kind")
    if kind not in ("message", "attachment"):
        raise ValueError(f"invalid near-realtime kind: {kind!r}")
    blob = announcement.get("blob")
    if not isinstance(blob, dict):
        raise ValueError("announcement missing blob envelope")
    validate_private_envelope(blob)
    seq = int(announcement.get("seq") or 0)
    raw_name = str(announcement.get("name") or blob.get("name") or "blob")
    safe_name = Path(raw_name).name.replace("\x00", "").strip() or "blob"
    if safe_name in (".", ".."):
        safe_name = "blob"
    dest = Path(dest_dir) / f"{seq:06d}-{safe_name}"
    res = fetch_over_tor(
        blob,
        dest,
        tor_ready=tor_ready,
        expected_sha256=expected_sha256 or str(announcement.get("sha256") or ""),
    )
    out = {
        "ok": True,
        "kind": kind,
        "seq": seq,
        "name": safe_name,
        "path": str(dest),
        "bytes": res.get("bytes"),
        "sha256": res.get("sha256"),
        "fetch": res,
        "announcement": announcement,
    }
    if kind == "message":
        out["text"] = dest.read_text(encoding="utf-8", errors="replace")
    return out


class NearRealtimePublisher:
    """Publish each message/attachment as its own private torrent immediately.

    No batching window: every send() call mints a private=1 torrent, records
    the publisher's v3 .onion peer by default, and announces it right away to
    each recipient (onion URL over Tor or a local callable).
    """

    def __init__(
        self,
        out_dir,
        *,
        publisher_onion: str = "",
        publisher_peer_port: int = DEFAULT_BT_PEER_PORT,
        tor_ready: bool | None = None,
        trace_path=None,
    ):
        self.out_dir = Path(out_dir)
        self.blobs_dir = self.out_dir / "blobs"
        self.payloads_dir = self.out_dir / "payloads"
        self.publisher_onion = publisher_onion
        self.publisher_peer_port = int(publisher_peer_port)
        self.tor_ready = tor_ready
        self.path = TorrentTorPath(trace_path=trace_path)
        self._seq = 0

    def _publish_and_announce(
        self,
        file_path,
        *,
        kind: str,
        seq: int,
        recipients,
        tor_ready,
        encrypt: bool,
        publisher_onion: str,
    ) -> dict:
        tr = self.tor_ready if tor_ready is None else tor_ready
        po = publisher_onion or self.publisher_onion
        env = self.path.publish(
            file_path,
            self.blobs_dir,
            publisher_onion=po,
            publisher_peer_port=self.publisher_peer_port,
            tor_ready=tr,
            encrypt=encrypt,
        )
        announce = make_near_realtime_announcement(env, kind=kind, seq=seq)
        delivered = []
        for recipient in (recipients or ()):
            delivered.append(
                announce_near_realtime(announce, recipient, tor_ready=tr)
            )
        return {
            "seq": seq,
            "kind": kind,
            "announcement": announce,
            "blob": env,
            "delivered": delivered,
        }

    def send_message(
        self,
        text: str,
        *,
        recipients=(),
        tor_ready: bool | None = None,
        encrypt: bool = False,
        publisher_onion: str = "",
    ) -> dict:
        self._seq += 1
        seq = self._seq
        self.payloads_dir.mkdir(parents=True, exist_ok=True)
        payload = self.payloads_dir / f"msg-{seq:06d}.txt"
        payload.write_text(str(text), encoding="utf-8")
        try:
            return self._publish_and_announce(
                payload,
                kind="message",
                seq=seq,
                recipients=recipients,
                tor_ready=tor_ready,
                encrypt=encrypt,
                publisher_onion=publisher_onion,
            )
        except Exception:
            self._seq -= 1
            raise

    def send_attachment(
        self,
        file_path,
        *,
        recipients=(),
        tor_ready: bool | None = None,
        encrypt: bool = False,
        publisher_onion: str = "",
    ) -> dict:
        self._seq += 1
        seq = self._seq
        try:
            return self._publish_and_announce(
                file_path,
                kind="attachment",
                seq=seq,
                recipients=recipients,
                tor_ready=tor_ready,
                encrypt=encrypt,
                publisher_onion=publisher_onion,
            )
        except Exception:
            self._seq -= 1
            raise


# ------------------------------------------------------------------ enforced chokepoint object
class TorrentTorPath:
    """Default humanchat path: private torrents over Tor onion, with policy
    enforcement and an optional append-only dial trace."""

    def __init__(
        self,
        *,
        mode: str = DEFAULT_POLICY_MODE,
        trace_path=None,
        socks: tuple[str, int] = TOR_SOCKS,
    ):
        self.policy = EgressPolicy(mode)
        self.trace = EgressTrace(trace_path) if trace_path else None
        self.socks = socks

    def plan(self, *, platform: str = "native", tor_ready: bool | None = None) -> dict:
        return default_plan(platform=platform, tor_ready=tor_ready)

    def _decide(self, endpoint, purpose: str, tor_ready: bool | None) -> EgressDecision:
        down = not _tor_ready(tor_ready)
        decision = self.policy.decide(endpoint, purpose=purpose, tor_down=down)
        if self.trace is not None:
            self.trace.record(decision, endpoint=endpoint, purpose=purpose, tor_down=down)
        if not decision.allowed:
            if down and decision.kind == "onion_v3":
                raise TorUnavailable(decision.reason)
            raise EgressDenied(f"{decision.kind}: {decision.reason}")
        return decision

    def dial_http(
        self,
        url: str,
        *,
        purpose: str = "chat",
        method: str = "GET",
        body: bytes = b"",
        headers: dict | None = None,
        timeout: float = 40.0,
        tor_ready: bool | None = None,
    ) -> tuple[int, dict, bytes]:
        """Dial an HTTP endpoint over Tor after enforcing onion-only policy."""
        decision = self._decide(url, purpose, tor_ready)
        if decision.kind != "onion_v3":
            raise EgressDenied(f"only v3 onion HTTP dials are allowed (got {decision.kind})")
        bt = load_blob_transport()
        return bt.tor_http_request(
            url,
            method=method,
            body=body,
            headers=headers,
            proxy_host=self.socks[0],
            proxy_port=self.socks[1],
            timeout=timeout,
        )

    def dial_socket(
        self,
        host: str,
        port: int,
        *,
        purpose: str = "chat",
        timeout: float = 35.0,
        tor_ready: bool | None = None,
    ):
        """Open a TCP socket through Tor SOCKS5h after enforcing onion-only policy."""
        endpoint = f"{host}:{port}"
        decision = self._decide(endpoint, purpose, tor_ready)
        if decision.kind != "onion_v3":
            raise EgressDenied(f"only v3 onion socket dials are allowed (got {decision.kind})")
        bt = load_blob_transport()
        return bt.tor_socks5_connect(
            host,
            port,
            proxy_host=self.socks[0],
            proxy_port=self.socks[1],
            timeout=timeout,
        )

    def ingress(self, local_port: int, **kwargs) -> dict:
        return ensure_onion_ingress(local_port, **kwargs)

    def publish(self, file_path, out_dir, **kwargs) -> dict:
        return publish_private_blob(file_path, out_dir, **kwargs)

    def fetch(self, source, dest_path, **kwargs) -> dict:
        return fetch_over_tor(source, dest_path, **kwargs)
