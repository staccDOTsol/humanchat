#!/usr/bin/env python3
"""Tests for fork_transport. No network, no live onion required."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[2]


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


ft = _load("fork_transport_under_test", HERE / "fork_transport.py")


class FakeBlobTransport:
    def __init__(self):
        self.calls = []

    def host_local_file(self, path, *, out_dir=None, tor_private=False, **kwargs):
        self.calls.append({"path": path, "tor_private": tor_private, "out_dir": out_dir, "kwargs": kwargs})
        torrent_path = str(Path(out_dir) / (Path(path).name + ".torrent"))
        return {
            "infohash_v1": "a" * 40,
            "infohash_v2": "b" * 64,
            "magnet": "magnet:?xt=urn:btih:" + "a" * 40 + "&dn=forks.json",
            "torrent_path": torrent_path,
            "webseeds": [
                "http://example.com/forks.json",
                "https://example.com/x",
                "http://abc.onion/forks.json",
            ],
            "onion_peers": ["1.2.3.4:6881", "xyz.onion:6881"],
            "tor_private": True,
        }

    def build_magnet(self, **kwargs):
        return "magnet:?xt=urn:btih:" + "a" * 40


class ForkTransportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.manifest = self.dir / "forks.json"
        self.manifest.write_bytes(b'{"forks": []}\n')
        self.out = self.dir / "out"

    def tearDown(self):
        self.tmp.cleanup()

    def _patch(self, tor_ready: bool):
        transport = ft._load_transport()
        orig_ready = transport.tor_socks_ready
        transport.tor_socks_ready = lambda *a, **k: tor_ready
        fake = FakeBlobTransport()
        orig_bt = ft._load_blob_transport
        ft._load_blob_transport = lambda: fake
        return transport, orig_ready, fake, orig_bt

    def _restore(self, transport, orig_ready, orig_bt):
        transport.tor_socks_ready = orig_ready
        ft._load_blob_transport = orig_bt

    def test_clearnet_refused_when_tor_not_ready(self):
        transport, orig_ready, fake, orig_bt = self._patch(False)
        try:
            with self.assertRaises(Exception):
                ft.package_manifest(self.manifest, self.out, platform="native")
            self.assertEqual(fake.calls, [])
            self.assertFalse((self.out / "fork-transport.json").exists())
        finally:
            self._restore(transport, orig_ready, orig_bt)

    def test_ios_returns_proxy_warning_without_tor(self):
        transport, orig_ready, fake, orig_bt = self._patch(False)
        try:
            rec = ft.package_manifest(self.manifest, self.out, platform="ios")
            self.assertEqual(rec["transport"]["transport"], "proxy")
            self.assertFalse(rec["transport"]["tor"])
            self.assertEqual(
                rec["transport"]["warning"],
                "This website is a proxy, not ideal, convenience only. If you care, download the app.",
            )
            self.assertFalse(rec["clearnet_fallback"])
            self.assertTrue(fake.calls)
            self.assertIn("out_dir", fake.calls[0])
            self.assertNotIn("out_path", fake.calls[0])
        finally:
            self._restore(transport, orig_ready, orig_bt)

    def test_magnet_has_no_clearnet_webseed(self):
        transport, orig_ready, fake, orig_bt = self._patch(True)
        try:
            rec = ft.package_manifest(self.manifest, self.out, platform="native")
            m = rec["magnet"].lower()
            self.assertNotIn("http://", m)
            self.assertNotIn("https://", m)
            for ws in rec["webseeds"]:
                host = ws.lower().split("://")[-1].split("/")[0].split(":")[0]
                self.assertTrue(host.endswith(".onion"))
            for p in rec["peers"]:
                self.assertTrue(p.lower().split(":")[0].endswith(".onion"))
        finally:
            self._restore(transport, orig_ready, orig_bt)

    def test_torrent_is_private(self):
        transport, orig_ready, fake, orig_bt = self._patch(True)
        try:
            rec = ft.package_manifest(self.manifest, self.out, platform="native")
            self.assertTrue(rec["tor_private"])
            self.assertTrue(fake.calls and fake.calls[0]["tor_private"] is True)
            self.assertIn("out_dir", fake.calls[0])
            self.assertNotIn("out_path", fake.calls[0])
        finally:
            self._restore(transport, orig_ready, orig_bt)

    def test_manifest_bytes_match_sha256(self):
        transport, orig_ready, fake, orig_bt = self._patch(True)
        try:
            rec = ft.package_manifest(self.manifest, self.out, platform="native")
            expected = hashlib.sha256(self.manifest.read_bytes()).hexdigest()
            self.assertEqual(rec["sha256"], expected)
            written = json.loads((self.out / "fork-transport.json").read_text())
            self.assertEqual(written["sha256"], expected)
            self.assertFalse(written["clearnet_fallback"])
            self.assertTrue(written["tor_private"])
        finally:
            self._restore(transport, orig_ready, orig_bt)

    def test_real_host_local_file_integration(self):
        try:
            bt = ft._load_blob_transport()
        except Exception:
            self.skipTest("qwencoin blob_transport not available")
        if not hasattr(bt, "host_local_file"):
            self.skipTest("host_local_file not available")

        transport = ft._load_transport()
        orig_ready = transport.tor_socks_ready
        transport.tor_socks_ready = lambda *a, **k: True
        try:
            rec = ft.package_manifest(self.manifest, self.out, platform="native")
            torrent_path = Path(rec["torrent"])
            self.assertTrue(torrent_path.exists(), f"torrent not written: {torrent_path}")
            self.assertTrue(rec["tor_private"])
        finally:
            transport.tor_socks_ready = orig_ready


if __name__ == "__main__":
    unittest.main()
