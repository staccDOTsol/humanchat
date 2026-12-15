"""humanchat transport policy.

humanchat rides qwencoin's torrent and Tor rails (tools/blob_transport.py:
Tor SOCKS5h, v3 onion services, BitTorrent). This module does not reimplement
Tor; it delegates to qwencoin's blob_transport module.

For humanchat the default stays on Tor. A missing local Tor must not fall back
to clearnet webseeds or clearnet peers: the dial is refused.

iOS cannot run Tor. iOS is the same proxy as the website and shows the same
warning: "This website is a proxy, not ideal, convenience only. If you care,
download the app."

The Cloudflare Worker cannot run Tor. These rails are the node/app side
transport only.
"""
from __future__ import annotations

import importlib.util
import os
import sys
from functools import lru_cache
from pathlib import Path
from types import ModuleType

TOR_SOCKS = ("127.0.0.1", 9050)
PROXY_WARNING = (
    "This website is a proxy, not ideal, convenience only. "
    "If you care, download the app."
)


class ClearnetRefused(RuntimeError):
    pass


def _blob_transport_candidates() -> list[Path]:
    out: list[Path] = []
    override = os.environ.get("HUMANCHAT_BLOB_TRANSPORT", "").strip()
    if override:
        out.append(Path(override).expanduser())
    out.append(
        Path("/Users/stacc/qwencoin-antigravity/aichat-release/tools/blob_transport.py")
    )
    out.append(
        Path.home()
        / "qwencoin-antigravity"
        / "aichat-release"
        / "tools"
        / "blob_transport.py"
    )
    return out


@lru_cache(maxsize=1)
def load_blob_transport() -> ModuleType:
    """Load qwencoin's blob_transport module without duplicating Tor code."""
    for path in _blob_transport_candidates():
        if not path.is_file():
            continue
        spec = importlib.util.spec_from_file_location("qwencoin_blob_transport", path)
        if spec is None or spec.loader is None:
            continue
        module = importlib.util.module_from_spec(spec)
        sys.modules.setdefault("qwencoin_blob_transport", module)
        spec.loader.exec_module(module)
        return module
    raise RuntimeError("qwencoin blob_transport.py was not found")


def tor_socks_ready(
    host: str = TOR_SOCKS[0],
    port: int = TOR_SOCKS[1],
    timeout: float = 1.5,
) -> bool:
    """Ask qwencoin's blob_transport whether local Tor SOCKS5 is ready."""
    blob_transport = load_blob_transport()
    probe = blob_transport.tor_socks_probe
    try:
        return bool(probe(host=host, port=port, timeout=timeout))
    except TypeError:
        # Older blob_transport signatures may not accept keyword host/port.
        return bool(probe(host, port, timeout))


def choose_transport(*, platform: str, tor_ready: bool | None = None) -> dict:
    """Return the humanchat transport decision.

    Never returns a clearnet fallback. If Tor is not available, the dial is
    refused. iOS is marked as the website proxy and is not given Tor.
    """
    plat = (platform or "").strip().lower()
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
    ready = tor_socks_ready() if tor_ready is None else bool(tor_ready)
    if not ready:
        raise ClearnetRefused(
            "local Tor is missing; humanchat refuses the clearnet fallback"
        )
    return {
        "platform": plat or "native",
        "tor": True,
        "transport": "tor",
        "clearnet_fallback": False,
        "allow_clearnet_webseeds": False,
        "allow_clearnet_peers": False,
        "socks": f"socks5h://{TOR_SOCKS[0]}:{TOR_SOCKS[1]}",
        "rails": "qwencoin.blob_transport",
    }
