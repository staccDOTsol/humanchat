"""humanchat transport policy.

humanchat rides qwencoin's torrent and Tor rails (tools/blob_transport.py:
Tor SOCKS5h, v3 onion services, BitTorrent). For humanchat the default stays
on Tor. A missing local Tor must not fall back to clearnet.

iOS cannot run Tor. iOS is the same proxy as the website and shows the same
warning: "This website is a proxy, not ideal, convenience only. If you care,
download the app."
"""
from __future__ import annotations

import socket

TOR_SOCKS = ("127.0.0.1", 9050)


class ClearnetRefused(RuntimeError):
    pass


def tor_socks_ready(host: str = TOR_SOCKS[0], port: int = TOR_SOCKS[1], timeout: float = 1.5) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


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
            "warning": "This website is a proxy, not ideal, convenience only. If you care, download the app.",
        }
    ready = tor_socks_ready() if tor_ready is None else bool(tor_ready)
    if not ready:
        raise ClearnetRefused("local Tor is missing; humanchat refuses the clearnet fallback")
    return {
        "platform": plat or "native",
        "tor": True,
        "transport": "tor",
        "clearnet_fallback": False,
        "socks": "socks5h://127.0.0.1:9050",
    }
