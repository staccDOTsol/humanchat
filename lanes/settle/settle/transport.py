"""Tor-only delivery of pending settlement intents (no funds, no chain broadcast).

Enabled Tor delivery is wired to qwencoin's existing ``tools/blob_transport.py``
(loaded by path, or by the explicit ``SETTLE_BLOB_TRANSPORT_PATH`` override):

* :func:`tor_socks_probe` is used to require a live local Tor SOCKS5 listener.
* :func:`tor_socks5_connect` opens v3 ``.onion`` streams over Tor SOCKS5h
  (``ATYP=0x03`` domain names, zero DNS leaks).
* :func:`tor_http_request` posts the minimal pending-intent envelope over Tor.

Privacy rules enforced here before any qwencoin helper is called:
* Accept only v3 ``.onion`` destinations: exactly 56 base32 characters followed
  by ``.onion``.  Clearnet hosts, IP literals, v2 onions and userinfo URLs are
  rejected.
* If the local Tor SOCKS5h proxy is unavailable, refuse with
  :class:`TorUnavailable`.  There is no clearnet fallback, no SEEDS dialing,
  and no fallback environment flag.
* ``fetch_blob`` is never called, so clearnet webseeds/BitTorrent are not
  reachable through this module.

Privacy and safety by default:
* Constructing :class:`SettlementTransport` and submitting an intent only
  records a pending delivery for later Tor delivery.  No socket is opened.
* Opening a socket or posting a blob requires a person to enable the network
  explicitly (``allow_network=True`` on the transport or call).  Even then it
  is Tor-only to a v3 ``.onion`` URL, never a chain broadcast, never signing,
  and never moves funds.
* The CLI still refuses ``--live``; this module has no chain code at all.
"""

from __future__ import annotations

import importlib.util
import ipaddress
import json
import os
import re
import socket
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Tuple
from urllib.parse import urlsplit


DEFAULT_TOR_SOCKS_HOST = "127.0.0.1"
DEFAULT_TOR_SOCKS_PORT = int(os.environ.get("QWEN_TOR_SOCKS_PORT", "9050"))

DEFAULT_BLOB_TRANSPORT_PATH = (
    "/Users/stacc/qwencoin-antigravity/aichat-release/tools/blob_transport.py"
)
BLOB_TRANSPORT_PATH_ENV = "SETTLE_BLOB_TRANSPORT_PATH"
_QWEN_BLOB_TRANSPORT_HELPERS = (
    "tor_socks_probe", "tor_socks5_connect", "tor_http_request",
)
_BLOB_TRANSPORT: Any = None
_BLOB_TRANSPORT_PATH: Optional[str] = None

_ONION_LABEL_RE = re.compile(r"^[a-z2-7]{56}$")
_ONION_HOST_RE = re.compile(r"^[a-z2-7]{56}\.onion$")


class TransportError(RuntimeError):
    """Base error for the Tor-only settlement transport."""


class ClearnetDestinationRejected(TransportError, ValueError):
    """Destination was not a v3 .onion host (clearnet host or IP)."""


class TorUnavailable(TransportError):
    """Local Tor SOCKS5h is unavailable; clearnet fallback is refused."""


class NetworkDeliveryDisabled(TransportError):
    """A socket/post was attempted without explicit human enablement."""


# Short alias for callers.
ClearnetRejected = ClearnetDestinationRejected


@dataclass(frozen=True)
class OnionDestination:
    scheme: str
    host: str
    port: int
    path: str
    url: str


def _is_local_proxy_host(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _validate_proxy(proxy_host: str, proxy_port: int) -> Tuple[str, int]:
    if not isinstance(proxy_host, str) or not _is_local_proxy_host(proxy_host):
        raise TransportError(
            "Tor SOCKS5h proxy must be a local loopback address; refusing non-local proxy"
        )
    if isinstance(proxy_port, bool) or not isinstance(proxy_port, int) or not (1 <= proxy_port <= 65535):
        raise TransportError("Tor SOCKS5h proxy port must be an integer 1..65535")
    return proxy_host, proxy_port


def validate_onion_host(host: str) -> str:
    """Return a normalized v3 .onion host or raise ClearnetDestinationRejected."""
    if not isinstance(host, str) or not host:
        raise ClearnetDestinationRejected("destination host must be a v3 .onion host")
    candidate = host.lower()
    if _ONION_HOST_RE.fullmatch(candidate) is None:
        raise ClearnetDestinationRejected(
            f"refusing non-onion destination {host!r}: only 56-character base32 v3 .onion hosts are allowed"
        )
    return candidate


def validate_onion_destination(destination: str) -> OnionDestination:
    """Parse and validate an http(s)/tor URL whose host is a v3 .onion host.

    Bare onion hosts (without a scheme) are treated as ``http://``.  Any
    clearnet hostname or IPv4/IPv6 literal is rejected before any socket is
    touched.
    """
    if not isinstance(destination, str) or not destination.strip():
        raise ClearnetDestinationRejected("destination must be a non-empty v3 .onion URL")
    raw = destination.strip()
    if "://" not in raw:
        raw = "http://" + raw
    try:
        parts = urlsplit(raw)
    except ValueError as exc:
        raise ClearnetDestinationRejected(f"invalid destination URL: {exc}") from exc
    scheme = (parts.scheme or "").lower()
    if scheme not in ("http", "https", "tor"):
        raise ClearnetDestinationRejected(
            f"refusing URL scheme {scheme!r}: only onion http/https/tor destinations are allowed"
        )
    if parts.username is not None or parts.password is not None:
        raise ClearnetDestinationRejected("userinfo is not allowed in an onion destination URL")
    try:
        hostname = parts.hostname
    except ValueError as exc:
        raise ClearnetDestinationRejected(f"invalid destination host: {exc}") from exc
    host = validate_onion_host(hostname or "")
    try:
        port = parts.port
    except ValueError as exc:
        raise ClearnetDestinationRejected(f"invalid destination port: {exc}") from exc
    if port is None:
        port = 443 if scheme == "https" else 80
    if not (1 <= port <= 65535):
        raise ClearnetDestinationRejected("destination port must be 1..65535")
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    canonical = f"{scheme}://{host}"
    if port != (443 if scheme == "https" else 80):
        canonical += f":{port}"
    canonical += path
    return OnionDestination(scheme=scheme, host=host, port=port, path=path, url=canonical)


def _resolve_blob_transport_path(path: Optional[str] = None) -> Path:
    raw = path
    if raw is None:
        raw = (
            os.environ.get(BLOB_TRANSPORT_PATH_ENV)
            or os.environ.get("QWEN_BLOB_TRANSPORT_PATH")
        )
    if not raw:
        raw = DEFAULT_BLOB_TRANSPORT_PATH
    return Path(raw).expanduser().resolve()


def load_qwen_blob_transport(path: Optional[str] = None) -> Any:
    """Load qwencoin's existing ``blob_transport.py`` by path (read-only).

    qwencoin's file is never modified or copied.  ``path`` or the
    ``SETTLE_BLOB_TRANSPORT_PATH`` environment variable overrides the default
    location for tests or an alternative checkout.
    """
    global _BLOB_TRANSPORT, _BLOB_TRANSPORT_PATH
    resolved = _resolve_blob_transport_path(path)
    if not resolved.is_file():
        raise TransportError(
            f"qwencoin blob_transport.py not found at {resolved}; "
            "Tor delivery is refused (no clearnet fallback)"
        )
    spec = importlib.util.spec_from_file_location(
        "settle._qwen_blob_transport", str(resolved)
    )
    if spec is None or spec.loader is None:
        raise TransportError(f"cannot load qwencoin blob_transport.py from {resolved}")
    module = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(module)
    except Exception as exc:
        raise TransportError(
            f"failed to load qwencoin blob_transport.py from {resolved}: {exc}"
        ) from exc
    missing = [
        name for name in _QWEN_BLOB_TRANSPORT_HELPERS
        if not callable(getattr(module, name, None))
    ]
    if missing:
        raise TransportError(
            "qwencoin blob_transport.py is missing required Tor helpers: "
            + ", ".join(missing)
        )
    _BLOB_TRANSPORT = module
    _BLOB_TRANSPORT_PATH = str(resolved)
    return module


def get_qwen_blob_transport(path: Optional[str] = None) -> Any:
    """Return the loaded qwencoin blob_transport module (loading it once)."""
    if _BLOB_TRANSPORT is not None:
        if path is None:
            return _BLOB_TRANSPORT
        if str(_resolve_blob_transport_path(path)) == _BLOB_TRANSPORT_PATH:
            return _BLOB_TRANSPORT
    return load_qwen_blob_transport(path)


def _local_tor_available(proxy_host: str, proxy_port: int, timeout: float) -> bool:
    """Probe the local Tor SOCKS5h listener via qwencoin's tor_socks_probe."""
    try:
        mod = get_qwen_blob_transport()
        return bool(mod.tor_socks_probe(proxy_host, proxy_port, timeout=timeout))
    except (TransportError, OSError, ConnectionError):
        return False


def _require_local_tor(proxy_host: str, proxy_port: int, timeout: float) -> None:
    if not _local_tor_available(proxy_host, proxy_port, timeout):
        raise TorUnavailable(
            "local Tor SOCKS5h proxy is not available at "
            f"{proxy_host}:{proxy_port}; refusing to use a clearnet fallback"
        )


def _socks5_connect_onion(
    dest: OnionDestination,
    *,
    proxy_host: str,
    proxy_port: int,
    timeout: float,
) -> socket.socket:
    _require_local_tor(proxy_host, proxy_port, min(timeout, 2.0))
    mod = get_qwen_blob_transport()
    return mod.tor_socks5_connect(
        dest.host,
        dest.port,
        proxy_host=proxy_host,
        proxy_port=proxy_port,
        timeout=timeout,
    )


def open_onion_socket(
    destination: str,
    *,
    allow_network: bool = False,
    proxy_host: str = DEFAULT_TOR_SOCKS_HOST,
    proxy_port: int = DEFAULT_TOR_SOCKS_PORT,
    timeout: float = 35.0,
) -> socket.socket:
    """Open a TCP stream to a v3 .onion destination over local Tor SOCKS5h.

    Disabled by default: ``allow_network=True`` is required.  Clearnet hosts
    and IP literals are rejected before any socket is opened, and missing Tor
    raises :class:`TorUnavailable`.
    """
    dest = validate_onion_destination(destination)
    if not allow_network:
        raise NetworkDeliveryDisabled(
            "network delivery is disabled by default; a person must explicitly enable Tor-only delivery"
        )
    proxy_host, proxy_port = _validate_proxy(proxy_host, proxy_port)
    return _socks5_connect_onion(dest, proxy_host=proxy_host, proxy_port=proxy_port, timeout=timeout)


def tor_http_request(
    url: str,
    *,
    method: str = "GET",
    body: bytes = b"",
    headers: Optional[Mapping[str, str]] = None,
    allow_network: bool = False,
    proxy_host: str = DEFAULT_TOR_SOCKS_HOST,
    proxy_port: int = DEFAULT_TOR_SOCKS_PORT,
    timeout: float = 40.0,
) -> Tuple[int, Dict[str, str], bytes]:
    """Perform one HTTP/1.1 request to a v3 .onion host over Tor SOCKS5h.

    Disabled unless ``allow_network=True``.  The request is delegated to
    qwencoin's ``tor_http_request`` (which uses its ``tor_socks5_connect``);
    no urllib/clearnet code path exists here.
    """
    dest = validate_onion_destination(url)
    if not allow_network:
        raise NetworkDeliveryDisabled(
            "posting is disabled by default; a person must explicitly enable Tor-only delivery"
        )
    proxy_host, proxy_port = _validate_proxy(proxy_host, proxy_port)
    _require_local_tor(proxy_host, proxy_port, min(timeout, 2.0))
    mod = get_qwen_blob_transport()
    return mod.tor_http_request(
        dest.url,
        method=method.upper(),
        body=body,
        headers=dict(headers) if headers else None,
        proxy_host=proxy_host,
        proxy_port=proxy_port,
        timeout=timeout,
    )


def build_delivery_envelope(intent: Mapping[str, Any]) -> Dict[str, Any]:
    """Minimal envelope for a pending settlement intent (no secrets/plans/amounts)."""
    if not isinstance(intent, Mapping):
        raise TransportError("intent must be a mapping")
    intent_id = intent.get("id")
    kind = intent.get("kind")
    status = intent.get("status", "pending")
    if not isinstance(intent_id, str) or not intent_id:
        raise TransportError("intent id is required")
    if not isinstance(kind, str) or not kind:
        raise TransportError("intent kind is required")
    if status != "pending":
        raise TransportError("only pending settlement intents can be queued for delivery")
    return {
        "schema": "humanchat-settle-delivery/1",
        "intent_id": intent_id,
        "kind": kind,
        "status": "pending",
        "transport": "tor_socks5h",
        "tor_only": True,
        "funds_moved": False,
    }


def post_blob(
    destination: str,
    payload: Mapping[str, Any],
    *,
    allow_network: bool = False,
    proxy_host: str = DEFAULT_TOR_SOCKS_HOST,
    proxy_port: int = DEFAULT_TOR_SOCKS_PORT,
    timeout: float = 40.0,
) -> Dict[str, Any]:
    """POST a JSON envelope to an onion URL over Tor only.

    Disabled unless ``allow_network=True``.  Never signs, never broadcasts a
    chain transaction, never moves funds.
    """
    dest = validate_onion_destination(destination)
    if not allow_network:
        raise NetworkDeliveryDisabled(
            "posting a delivery blob is disabled by default; a person must explicitly enable Tor-only delivery"
        )
    proxy_host, proxy_port = _validate_proxy(proxy_host, proxy_port)
    body = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    status, _headers, response = tor_http_request(
        dest.url,
        method="POST",
        body=body,
        headers={"Content-Type": "application/json"},
        allow_network=True,
        proxy_host=proxy_host,
        proxy_port=proxy_port,
        timeout=timeout,
    )
    if not (200 <= status < 300):
        raise TransportError(f"Tor onion delivery endpoint returned HTTP {status}")
    try:
        decoded: Any = json.loads(response.decode("utf-8")) if response else None
    except (UnicodeDecodeError, json.JSONDecodeError):
        decoded = None
    return {
        "ok": True,
        "status": status,
        "destination": dest.url,
        "tor_only": True,
        "funds_moved": False,
        "response": decoded,
    }


class SettlementTransport:
    """Queue/deliver pending settlement intents over Tor-only onion transport.

    By default ``submit`` only records a pending delivery (no sockets, no
    probing).  Set ``allow_network=True`` on the transport or on a single call
    to actually POST the minimal envelope over local Tor SOCKS5h to a v3
    ``.onion`` URL.  Missing Tor raises :class:`TorUnavailable` and never falls
    back to clearnet.
    """

    def __init__(
        self,
        *,
        proxy_host: str = DEFAULT_TOR_SOCKS_HOST,
        proxy_port: int = DEFAULT_TOR_SOCKS_PORT,
        allow_network: bool = False,
        timeout: float = 40.0,
    ) -> None:
        self.proxy_host, self.proxy_port = _validate_proxy(proxy_host, proxy_port)
        self.allow_network = bool(allow_network)
        self.timeout = float(timeout)
        self.pending_deliveries: List[Dict[str, Any]] = []
        self.delivered: List[Dict[str, Any]] = []

    @property
    def network_enabled(self) -> bool:
        return bool(self.allow_network)

    def _record(self, envelope: Mapping[str, Any], dest: OnionDestination) -> Dict[str, Any]:
        seq = len(self.pending_deliveries) + len(self.delivered) + 1
        return {
            "delivery_id": f"tor-delivery-{seq}",
            "intent_id": envelope["intent_id"],
            "kind": envelope["kind"],
            "status": "pending",
            "transport": "tor_socks5h",
            "destination": dest.url,
            "network_attempted": False,
            "tor_only": True,
            "funds_moved": False,
        }

    def record_pending(self, intent: Mapping[str, Any], destination: str) -> Dict[str, Any]:
        """Validate the onion destination and record a pending delivery only."""
        dest = validate_onion_destination(destination)
        envelope = build_delivery_envelope(intent)
        record = self._record(envelope, dest)
        self.pending_deliveries.append(record)
        return dict(record)

    def submit(
        self,
        intent: Mapping[str, Any],
        destination: str,
        *,
        allow_network: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Queue a pending intent; POST only if a person explicitly enabled it."""
        dest = validate_onion_destination(destination)
        envelope = build_delivery_envelope(intent)
        enabled = self.allow_network or bool(allow_network)
        record = self._record(envelope, dest)
        self.pending_deliveries.append(record)
        if not enabled:
            return dict(record)
        result = post_blob(
            dest.url,
            envelope,
            allow_network=True,
            proxy_host=self.proxy_host,
            proxy_port=self.proxy_port,
            timeout=self.timeout,
        )
        self.pending_deliveries.remove(record)
        delivered = dict(record)
        delivered["status"] = "delivered"
        delivered["network_attempted"] = True
        delivered["http_status"] = result["status"]
        self.delivered.append(delivered)
        return dict(delivered)

    # Friendly alias.
    deliver = submit

    def enqueue_intents(
        self,
        intents: Iterable[Mapping[str, Any]],
        destination: str,
        *,
        allow_network: Optional[bool] = None,
    ) -> List[Dict[str, Any]]:
        """Submit pending settlement intents to ``destination`` in order."""
        dest = validate_onion_destination(destination)
        out: List[Dict[str, Any]] = []
        for intent in intents:
            if isinstance(intent, Mapping) and intent.get("status", "pending") != "pending":
                continue
            out.append(self.submit(intent, dest.url, allow_network=allow_network))
        return out

    def pending(self) -> List[Dict[str, Any]]:
        return [dict(r) for r in self.pending_deliveries]

    def delivered_records(self) -> List[Dict[str, Any]]:
        return [dict(r) for r in self.delivered]
