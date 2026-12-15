#!/usr/bin/env python3
"""Package the humanchat forks manifest as a private BitTorrent blob over Tor.

No clearnet fallback. No clearnet webseeds. No secrets.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

REPO_ROOT = Path(__file__).resolve().parents[3]
QWENCOIN_ROOT = Path("/Users/stacc/qwencoin-antigravity/aichat-release")


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {name} from {path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


_TRANSPORT_MOD = None


def _load_transport():
    global _TRANSPORT_MOD
    if _TRANSPORT_MOD is None:
        _TRANSPORT_MOD = _load_module("humanchat_rails_transport", REPO_ROOT / "rails" / "transport.py")
    return _TRANSPORT_MOD


def _load_blob_transport():
    tools_dir = QWENCOIN_ROOT / "tools"
    if str(QWENCOIN_ROOT) not in sys.path:
        sys.path.insert(0, str(QWENCOIN_ROOT))
    if str(tools_dir) not in sys.path:
        sys.path.insert(0, str(tools_dir))
    try:
        import tools.blob_transport as bt  # type: ignore
        return bt
    except Exception:
        return _load_module("qwencoin_blob_transport", tools_dir / "blob_transport.py")


def _host_of(value: str) -> str:
    v = (value or "").strip()
    if not v:
        return ""
    if "://" in v:
        try:
            return (urlsplit(v).hostname or "").lower()
        except Exception:
            return ""
    host = v.split("/", 1)[0]
    if "@" in host:
        host = host.rsplit("@", 1)[1]
    if host.startswith("["):
        host = host.split("]", 1)[0].lstrip("[")
    else:
        host = host.split(":", 1)[0]
    return host.lower()


def _is_onion(value: str) -> bool:
    host = _host_of(value)
    return bool(host) and host.endswith(".onion")


def _is_clearnet_http(value: str) -> bool:
    v = (value or "").strip().lower()
    if not (v.startswith("http://") or v.startswith("https://")):
        return False
    return not _is_onion(v)


def _sanitize_webseeds(webseeds):
    out = []
    for ws in webseeds or []:
        if isinstance(ws, str) and _is_onion(ws):
            out.append(ws)
    return out


def _sanitize_peers(peers):
    out = []
    for p in peers or []:
        if isinstance(p, str) and _is_onion(p):
            out.append(p)
    return out


def _magnet_has_clearnet(magnet: str) -> bool:
    if not magnet:
        return False
    try:
        parts = urlsplit(magnet)
        qs = parse_qs(parts.query, keep_blank_values=True)
    except Exception:
        return False
    for key in ("ws", "x.pe"):
        for val in qs.get(key, []):
            if _is_clearnet_http(val):
                return True
    return False


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _get(result, key, default=None):
    if isinstance(result, dict):
        return result.get(key, default)
    return getattr(result, key, default)


def _extract_infohash(result, key: str):
    if isinstance(result, dict):
        for k in (key, key.replace("_v1", ""), key.replace("_v2", "")):
            if k in result and result[k]:
                return str(result[k])
    return str(getattr(result, key, "") or "")


def _extract_magnet(result):
    if isinstance(result, dict):
        for k in ("magnet", "magnet_uri", "magnet_link"):
            if result.get(k):
                return str(result[k])
    for attr in ("magnet", "magnet_uri", "magnet_link"):
        v = getattr(result, attr, None)
        if v:
            return str(v)
    return ""


def _extract_torrent_path(result, fallback: Path) -> str:
    if isinstance(result, dict):
        for k in ("torrent_path", "torrent", "path"):
            if result.get(k):
                return str(result[k])
    for attr in ("torrent_path", "torrent", "path"):
        v = getattr(result, attr, None)
        if v:
            return str(v)
    return str(fallback)


def _torrent_is_private(path: Path, bt) -> bool:
    data = bt.bdecode(path.read_bytes())
    info = data.get(b"info") if isinstance(data, dict) else None
    if not isinstance(info, dict):
        return False
    return bool(info.get(b"private"))


def package_manifest(manifest_path: Path, out_dir: Path, platform: str = "native") -> dict:
    manifest_path = Path(manifest_path).resolve()
    out_dir = Path(out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    transport_mod = _load_transport()
    bt = _load_blob_transport()

    plat = (platform or "native").strip().lower()
    tor_ready = False
    if plat != "ios":
        tor_ready = bool(transport_mod.tor_socks_ready())

    decision = transport_mod.choose_transport(platform=plat, tor_ready=tor_ready)

    if plat != "ios" and not tor_ready:
        raise RuntimeError("Tor is not available; refusing to write a clearnet package")

    sha256 = _sha256_file(manifest_path)

    result = bt.host_local_file(
        str(manifest_path),
        out_dir=str(out_dir),
        tor_private=True,
    )

    infohash_v1 = _extract_infohash(result, "infohash_v1")
    infohash_v2 = _extract_infohash(result, "infohash_v2")
    magnet = _extract_magnet(result)
    torrent_out = _extract_torrent_path(result, out_dir / (manifest_path.name + ".torrent"))

    if not magnet:
        magnet = bt.build_magnet(
            infohash_v1=infohash_v1 or None,
            infohash_v2=infohash_v2 or None,
            name=manifest_path.name,
        )

    if _magnet_has_clearnet(magnet):
        raise RuntimeError("clearnet webseed refused in magnet")

    webseeds = _sanitize_webseeds(_get(result, "webseeds"))
    peers = _sanitize_peers(_get(result, "onion_peers") or _get(result, "peers"))

    result_tor_private = _get(result, "tor_private", True)
    if result_tor_private is False:
        raise RuntimeError("host_local_file returned a non-private torrent")

    torrent_file = Path(torrent_out)
    if torrent_file.exists() and not _torrent_is_private(torrent_file, bt):
        raise RuntimeError("written .torrent is not private")

    record = {
        "schema": "humanchat.fork-transport.v1",
        "sha256": sha256,
        "infohash_v1": infohash_v1,
        "infohash_v2": infohash_v2,
        "magnet": magnet,
        "torrent": torrent_out,
        "transport": decision,
        "clearnet_fallback": False,
        "tor_private": True,
        "webseeds": webseeds,
        "peers": peers,
    }

    out_file = out_dir / "fork-transport.json"
    out_file.write_text(json.dumps(record, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return record


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Package humanchat forks manifest over Tor/BitTorrent")
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--platform", choices=["native", "ios"], default="native")
    args = ap.parse_args(argv)

    try:
        record = package_manifest(Path(args.manifest), Path(args.out_dir), args.platform)
    except Exception as exc:
        print(json.dumps({"error": str(exc), "clearnet_fallback": False}), file=sys.stderr)
        return 2

    print(json.dumps(record, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
