"""Tests for humanchat torrent+Tor onion ingress/egress default path."""
from __future__ import annotations

import json
import os
import socket
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import onion_transport as ot  # noqa: E402

V3 = "abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwx"
ONION_HOST = f"{V3}.onion"
ONION_URL = f"http://{ONION_HOST}"
CLEARNET = (
    "https://humanchat.fyi",
    "https://humanchat.fyi/api/chat",
    "https://huggingface.co/staccs/qwencoin/resolve/main/README.md",
    "https://hf.co/staccs/qwencoin",
    "http://example.com/chat",
    "8.8.8.8",
    "http://93.184.216.34/",
)


def write_sample(path: Path, data: bytes = b"hello over tor\n") -> Path:
    path.write_bytes(data)
    return path


class DefaultPathTest(unittest.TestCase):
    def test_default_is_torrent_plus_tor_onion(self) -> None:
        with mock.patch.object(ot, "tor_socks_ready", return_value=True):
            plan = ot.default_plan()
        self.assertEqual(plan["transport"], "torrent+tor_onion")
        self.assertTrue(plan["tor"])
        self.assertTrue(plan["tor_ready"])
        self.assertEqual(plan["socks"], "socks5h://127.0.0.1:9050")
        self.assertEqual(plan["rails"], "qwencoin.blob_transport")
        self.assertEqual(plan["ingress"]["kind"], "tor_v3_onion_service")
        self.assertEqual(plan["ingress"]["over"], "tor")
        self.assertEqual(plan["egress"]["kind"], "torrent_over_tor_onion")
        self.assertEqual(plan["egress"]["over"], "tor_onion")
        self.assertTrue(plan["egress"]["torrent_private"])
        self.assertEqual(plan["egress"]["private_flag"], 1)
        self.assertFalse(plan["egress"]["allow_clearnet"])
        self.assertFalse(plan["egress"]["allow_clearnet_peers"])
        self.assertFalse(plan["egress"]["allow_clearnet_webseeds"])
        self.assertFalse(plan["egress"]["allow_hf_webseeds"])
        self.assertFalse(plan["egress"]["hf_webseeds_default"])
        self.assertEqual(plan["egress"]["webseeds_default"], [])
        self.assertFalse(plan["egress"]["allow_udp_dht"])
        self.assertFalse(plan["egress"]["allow_trackers"])
        self.assertFalse(plan["clearnet_fallback"])
        self.assertFalse(plan["egress"]["clearnet_fallback"])
        self.assertFalse(plan["near_realtime"]["batching"])
        self.assertEqual(plan["near_realtime"]["batch_window_seconds"], 0)
        self.assertTrue(plan["near_realtime"]["per_message_torrent"])
        self.assertTrue(plan["near_realtime"]["per_attachment_torrent"])
        self.assertEqual(plan["near_realtime"]["announce"], "tor_v3_onion_http")
        self.assertEqual(plan["near_realtime"]["fetch"], "tor_peer_or_webseed")
        endpoints = ot.default_route_endpoints(plan)
        self.assertEqual(endpoints["ingress_kind"], "tor_v3_onion_service")
        self.assertEqual(endpoints["egress_kind"], "torrent_over_tor_onion")
        self.assertFalse(endpoints["clearnet_allowed"])
        self.assertFalse(endpoints["clearnet_fallback"])

    def test_rails_loader_finds_qwencoin_blob_transport(self) -> None:
        bt = ot.load_blob_transport()
        for name in ("tor_socks_probe", "tor_socks5_connect", "tor_http_request",
                     "host_local_file", "fetch_blob", "build_magnet", "parse_magnet",
                     "bencode", "bdecode"):
            self.assertTrue(hasattr(bt, name), f"blob_transport missing {name}")

    def test_tor_probe_delegates_to_qwencoin(self) -> None:
        fake = mock.Mock()
        fake.tor_socks_probe.return_value = True
        with mock.patch.object(ot, "load_blob_transport", return_value=fake):
            self.assertTrue(ot.tor_socks_ready())
        fake.tor_socks_probe.assert_called_once_with(
            host="127.0.0.1", port=9050, timeout=1.5
        )


class ClearnetDeniedTest(unittest.TestCase):
    def test_clearnet_is_classified_and_denied_in_every_mode(self) -> None:
        for mode in ot.POLICY_MODES:
            policy = ot.EgressPolicy(mode)
            for ep in CLEARNET:
                with self.subTest(mode=mode, ep=ep):
                    self.assertEqual(ot.classify_endpoint(ep), "clearnet")
                    decision = policy.decide(ep, purpose="chat", tor_down=False)
                    self.assertFalse(decision.allowed)
                    self.assertEqual(decision.kind, "clearnet")
                    self.assertIn("no clearnet fallback", decision.reason)

    def test_clearnet_never_reaches_the_dialer(self) -> None:
        fake = mock.Mock()
        fake.tor_http_request.side_effect = AssertionError("clearnet must never be dialed")
        with tempfile.TemporaryDirectory() as tmp:
            path = ot.TorrentTorPath(trace_path=Path(tmp) / "trace.jsonl")
            with mock.patch.object(ot, "load_blob_transport", return_value=fake):
                for ep in CLEARNET:
                    with self.subTest(ep=ep):
                        with self.assertRaises(ot.EgressDenied):
                            path.dial_http(ep, purpose="chat", tor_ready=True)
                fake.tor_http_request.assert_not_called()
            trace = ot.verify_trace(Path(tmp) / "trace.jsonl")
            self.assertTrue(trace["verified"])
            self.assertEqual(trace["clearnet_allowed"], 0)
            self.assertEqual(trace["allowed"], 0)
            self.assertEqual(trace["denied"], len(CLEARNET))

    def test_unclassifiable_and_legacy_endpoints_fail_closed(self) -> None:
        policy = ot.EgressPolicy("onion_only")
        # unknown -> fail closed
        d = policy.decide("not a host", purpose="chat", tor_down=False)
        self.assertFalse(d.allowed)
        self.assertEqual(d.kind, "unknown")
        self.assertIn("fail-closed", d.reason)
        # v2 -> denied
        d2 = policy.decide("abcdefghijklmnop.onion", purpose="chat", tor_down=False)
        self.assertFalse(d2.allowed)
        self.assertEqual(d2.kind, "onion_v2")
        # LAN denied in default onion_only mode
        d3 = policy.decide("192.168.1.5", purpose="chat", tor_down=False)
        self.assertFalse(d3.allowed)
        self.assertEqual(d3.kind, "lan")
        # loopback is local IPC only, not remote chat egress
        d4 = policy.decide("127.0.0.1:9050", purpose="local-ipc", tor_down=False)
        self.assertTrue(d4.allowed)
        self.assertEqual(d4.kind, "loopback")


class TorDownNoFallbackTest(unittest.TestCase):
    def test_tor_down_denies_onion_and_never_falls_back(self) -> None:
        policy = ot.EgressPolicy("onion_only")
        decision = policy.decide(f"{ONION_URL}/graph/onion-inbox", "chat", tor_down=True)
        self.assertFalse(decision.allowed)
        self.assertEqual(decision.kind, "onion_v3")
        self.assertIn("tor_down", decision.reason)
        self.assertIn("no clearnet fallback", decision.reason)

    def test_default_plan_refuses_when_tor_is_down(self) -> None:
        with self.assertRaises(ot.TorUnavailable):
            ot.default_plan(tor_ready=False)
        with mock.patch.object(ot, "tor_socks_ready", return_value=False):
            with self.assertRaises(ot.TorUnavailable):
                ot.default_plan()
        self.assertTrue(issubclass(ot.TorUnavailable, ot.ClearnetRefused))

    def test_tor_down_dial_is_refused_and_trace_audits_clean(self) -> None:
        fake = mock.Mock()
        fake.tor_http_request.side_effect = AssertionError("must not dial while Tor is down")
        with tempfile.TemporaryDirectory() as tmp:
            trace_path = Path(tmp) / "trace.jsonl"
            path = ot.TorrentTorPath(trace_path=trace_path)
            with mock.patch.object(ot, "load_blob_transport", return_value=fake):
                with self.assertRaises(ot.TorUnavailable):
                    path.dial_http(
                        f"{ONION_URL}/graph/onion-inbox", purpose="chat", tor_ready=False
                    )
                fake.tor_http_request.assert_not_called()
            audit = ot.verify_trace(trace_path)
            self.assertTrue(audit["verified"])
            self.assertEqual(audit["tor_down_fallback"], 0)
            self.assertEqual(audit["clearnet_allowed"], 0)
            self.assertEqual(audit["denied"], 1)

    def test_tor_down_does_not_turn_clearnet_into_an_alternative(self) -> None:
        path = ot.TorrentTorPath()
        with self.assertRaises(ot.EgressDenied) as ctx:
            path.dial_http("https://humanchat.fyi", purpose="chat", tor_ready=False)
        self.assertIn("no clearnet fallback", str(ctx.exception))

    def test_fetch_over_tor_refuses_when_tor_is_down(self) -> None:
        fake = mock.Mock()
        fake.fetch_blob.side_effect = AssertionError("must not fetch while Tor is down")
        env = {
            "tor_private": True,
            "webseeds": [f"{ONION_URL}/graph/blob/" + "a" * 64],
            "magnet": "magnet:?xt=urn:btih:" + "0" * 40,
        }
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(ot, "load_blob_transport", return_value=fake):
                with self.assertRaises(ot.TorUnavailable):
                    ot.fetch_over_tor(env, Path(tmp) / "blob", tor_ready=False)
                fake.fetch_blob.assert_not_called()


class HFWebseedNotDefaultTest(unittest.TestCase):
    def test_hf_webseeds_are_not_the_default(self) -> None:
        plan = ot.default_plan(tor_ready=True)
        self.assertEqual(plan["egress"]["webseeds_default"], [])
        self.assertFalse(plan["egress"]["hf_webseeds_default"])
        self.assertFalse(plan["egress"]["allow_hf_webseeds"])
        self.assertFalse(plan["egress"]["allow_clearnet_webseeds"])

    def test_published_torrent_has_no_hf_or_clearnet_webseed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = write_sample(Path(tmp) / "message.txt")
            env = ot.publish_private_blob(
                src, Path(tmp) / "blobs", publisher_onion=ONION_HOST
            )
            self.assertEqual(env["webseeds"], [])
            self.assertEqual(env["onion_peers"], [f"{ONION_HOST}:6881"])
            self.assertIn("x.pe=", env["magnet"])
            self.assertNotIn("ws=", env["magnet"])
            self.assertNotIn("huggingface", env["magnet"].lower())
            self.assertNotIn("tr=", env["magnet"])
            bt = ot.load_blob_transport()
            parsed = bt.parse_magnet(env["magnet"])
            self.assertEqual(parsed["webseeds"], [])
            self.assertEqual(parsed["trackers"], [])
            meta = bt.bdecode(Path(env["torrent_path"]).read_bytes())
            self.assertNotIn(b"url-list", meta)

    def test_explicit_hf_or_clearnet_webseed_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = write_sample(Path(tmp) / "attachment.bin")
            out = Path(tmp) / "blobs"
            for bad in (
                "https://huggingface.co/staccs/qwencoin/resolve/main/README.md",
                "https://hf.co/staccs/qwencoin",
                "http://example.com",
            ):
                with self.subTest(base=bad):
                    with self.assertRaises(ot.ClearnetWebseedRefused):
                        ot.publish_private_blob(src, out, onion_webseed_base=bad)
            with self.assertRaises(ot.ClearnetWebseedRefused):
                ot.publish_private_blob(
                    src, out, onion_peers=["https://huggingface.co/staccs/qwencoin"]
                )

    def test_explicit_onion_webseed_is_allowed_and_stays_onion(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = write_sample(Path(tmp) / "message.txt")
            env = ot.publish_private_blob(
                src, Path(tmp) / "blobs", onion_webseed_base=ONION_URL
            )
            self.assertEqual(len(env["webseeds"]), 1)
            self.assertTrue(env["webseeds"][0].startswith(ONION_URL + "/graph/blob/"))
            parsed = ot.load_blob_transport().parse_magnet(env["magnet"])
            self.assertEqual(len(parsed["webseeds"]), 1)
            self.assertEqual(ot.classify_endpoint(parsed["webseeds"][0]), "onion_v3")

    def test_fetch_refuses_hf_webseed_before_any_dial(self) -> None:
        fake = mock.Mock()
        fake.fetch_blob.side_effect = AssertionError("clearnet webseed must not be fetched")
        env = {
            "tor_private": True,
            "webseeds": ["https://huggingface.co/staccs/qwencoin/resolve/main/README.md"],
        }
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(ot, "load_blob_transport", return_value=fake):
                with self.assertRaises(ot.ClearnetWebseedRefused):
                    ot.fetch_over_tor(env, Path(tmp) / "blob", tor_ready=True)
                fake.fetch_blob.assert_not_called()


class PrivateTorrentTest(unittest.TestCase):
    def test_generated_humanchat_torrent_is_private(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = write_sample(Path(tmp) / "chat.bin", b"x" * 1024)
            env = ot.publish_private_blob(
                src, Path(tmp) / "blobs", publisher_onion=ONION_HOST
            )
            self.assertTrue(env["tor_private"])
            self.assertTrue(Path(env["torrent_path"]).is_file())
            bt = ot.load_blob_transport()
            meta = bt.bdecode(Path(env["torrent_path"]).read_bytes())
            self.assertEqual(meta[b"info"][b"private"], 1)
            self.assertNotIn(b"announce", meta)
            self.assertNotIn(b"announce-list", meta)
            self.assertNotIn(b"url-list", meta)
            self.assertNotIn(b"httpseeds", meta)
            parsed = bt.parse_magnet(env["magnet"])
            self.assertEqual(parsed["trackers"], [])
            self.assertEqual(parsed["webseeds"], [])
            self.assertEqual(ot.validate_private_torrent(env["torrent_path"])["private"], 1)

    def test_non_private_torrent_is_rejected(self) -> None:
        bt = ot.load_blob_transport()
        with tempfile.TemporaryDirectory() as tmp:
            src = write_sample(Path(tmp) / "x.bin")
            env = bt.host_local_file(str(src), out_dir=Path(tmp) / "pub", tor_private=False)
            self.assertFalse(env["tor_private"])
            with self.assertRaises(ot.PrivateTorrentRequired):
                ot.validate_private_envelope(env)
            with self.assertRaises(ot.PrivateTorrentRequired):
                ot.validate_private_torrent(env["torrent_path"])

    def test_torrent_with_clearnet_webseed_or_tracker_is_rejected(self) -> None:
        bt = ot.load_blob_transport()
        with tempfile.TemporaryDirectory() as tmp:
            src = write_sample(Path(tmp) / "x.bin")
            env = bt.host_local_file(
                str(src),
                out_dir=Path(tmp) / "hf",
                webseed_base="https://huggingface.co/staccs/qwencoin",
                tor_private=True,
            )
            with self.assertRaises(ot.ClearnetRefused):
                ot.validate_private_envelope(env)
            with self.assertRaises(ot.ClearnetRefused):
                ot.validate_private_torrent(env["torrent_path"])
            # Adding an announce/tracker key must also be rejected.
            meta = bt.bdecode(Path(env["torrent_path"]).read_bytes())
            meta[b"announce"] = b"http://tracker.example/announce"
            with self.assertRaises(ot.PrivateTorrentRequired):
                ot.validate_private_torrent_bytes(bt.bencode(meta))


class DefaultOnionPeerRoundTripTest(unittest.TestCase):
    def test_default_publish_records_publisher_onion_peer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = write_sample(Path(tmp) / "message.txt")
            env = ot.publish_private_blob(
                src, Path(tmp) / "blobs", publisher_onion=ONION_HOST
            )
            self.assertEqual(env["webseeds"], [])
            self.assertEqual(env["onion_peers"], [f"{ONION_HOST}:6881"])
            self.assertIn("x.pe=", env["magnet"])
            self.assertNotIn("ws=", env["magnet"])
            self.assertNotIn("tr=", env["magnet"])
            parsed = ot.load_blob_transport().parse_magnet(env["magnet"])
            self.assertEqual(parsed["onion_peers"], [f"{ONION_HOST}:6881"])
            self.assertEqual(parsed["webseeds"], [])
            self.assertEqual(parsed["trackers"], [])
            self.assertTrue(env["tor_private"])

    def test_default_publish_resolves_env_and_state_onion(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = write_sample(Path(tmp) / "message.txt")
            with mock.patch.dict(
                os.environ, {"HUMANCHAT_PUBLISHER_ONION": ONION_HOST}
            ):
                env = ot.publish_private_blob(src, Path(tmp) / "blobs-env")
            self.assertEqual(env["onion_peers"], [f"{ONION_HOST}:6881"])
            state_dir = Path(tmp) / "blobs-state"
            state_dir.mkdir()
            (state_dir / "onion_state.json").write_text(
                json.dumps({"onion": ONION_HOST}), encoding="utf-8"
            )
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("HUMANCHAT_PUBLISHER_ONION", None)
                env2 = ot.publish_private_blob(src, state_dir)
            self.assertEqual(env2["onion_peers"], [f"{ONION_HOST}:6881"])

    def test_default_publish_fails_closed_without_onion_and_tor_down(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = write_sample(Path(tmp) / "message.txt")
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("HUMANCHAT_PUBLISHER_ONION", None)
                with self.assertRaises(ot.TorUnavailable):
                    ot.publish_private_blob(
                        src, Path(tmp) / "blobs", tor_ready=False
                    )
                fake = mock.Mock()
                fake.tor_list_onions.return_value = []
                with mock.patch.object(ot, "load_blob_transport", return_value=fake):
                    with self.assertRaises(ot.PublisherOnionUnavailable):
                        ot.publish_private_blob(
                            src, Path(tmp) / "blobs2", tor_ready=True
                        )

    def test_peer_only_fetch_roundtrip_real_bep3_local_seeder(self) -> None:
        bt = ot.load_blob_transport()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src = write_sample(
                tmp_path / "attachment.bin",
                bytes(range(256)) * 1200,  # 307200 bytes -> 2 pieces, multi-block
            )
            blobs = tmp_path / "blobs"
            env = ot.publish_private_blob(
                src, blobs, publisher_onion=ONION_HOST, tor_ready=True
            )
            seeder = bt.BitTorrentPeerSeeder(blobs, host="127.0.0.1", port=0)
            seeder_port = seeder.start()
            calls = []

            def fake_tor_connect(host, port, *args, **kwargs):
                calls.append((host, port))
                return socket.create_connection(("127.0.0.1", seeder_port), timeout=5.0)

            try:
                with mock.patch.object(
                    bt, "tor_socks5_connect", side_effect=fake_tor_connect
                ):
                    dest = tmp_path / "fetched.bin"
                    res = ot.fetch_over_tor(env, dest, tor_ready=True)
            finally:
                seeder.stop()
            self.assertEqual(dest.read_bytes(), src.read_bytes())
            self.assertTrue(res["via_tor"])
            self.assertEqual(res["transport"], "bt_peer_over_tor")
            self.assertTrue(res["verified"])
            self.assertEqual(res["source_url"], f"{ONION_HOST}:6881")
            self.assertTrue(calls)
            self.assertEqual(set(calls), {(ONION_HOST, 6881)})

    def test_peer_only_fetch_rejects_wrong_hash(self) -> None:
        bt = ot.load_blob_transport()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src = write_sample(tmp_path / "message.txt", b"hash check\n")
            blobs = tmp_path / "blobs"
            env = ot.publish_private_blob(
                src, blobs, publisher_onion=ONION_HOST, tor_ready=True
            )
            seeder = bt.BitTorrentPeerSeeder(blobs, host="127.0.0.1", port=0)
            seeder_port = seeder.start()
            try:
                def fake_tor_connect(host, port, *args, **kwargs):
                    return socket.create_connection(("127.0.0.1", seeder_port), timeout=5.0)

                with mock.patch.object(
                    bt, "tor_socks5_connect", side_effect=fake_tor_connect
                ):
                    dest = tmp_path / "fetched.bin"
                    with self.assertRaises(ValueError):
                        ot.fetch_over_tor(
                            env, dest, tor_ready=True, expected_sha256="0" * 64
                        )
            finally:
                seeder.stop()
            self.assertFalse(dest.exists())

    def test_peer_only_fetch_refuses_tor_down_and_clearnet_peer(self) -> None:
        fake = mock.Mock()
        fake.bt_peer_fetch_piece.side_effect = AssertionError("must not dial")
        base_env = {
            "tor_private": True,
            "webseeds": [],
            "onion_peers": [f"{ONION_HOST}:6881"],
            "infohash_v1": "a" * 40,
            "size": 10,
            "piece_length": 262144,
            "piece_count": 1,
            "blob_sha256": "b" * 64,
            "sha256": "b" * 64,
        }
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(ot, "load_blob_transport", return_value=fake):
                with self.assertRaises(ot.TorUnavailable):
                    ot.fetch_over_tor(
                        dict(base_env), Path(tmp) / "out", tor_ready=False
                    )
                bad = dict(base_env)
                bad["onion_peers"] = ["https://huggingface.co/staccs/qwencoin:6881"]
                with self.assertRaises(ot.ClearnetRefused):
                    ot.fetch_over_tor(bad, Path(tmp) / "out2", tor_ready=True)
                no_hash = dict(base_env)
                no_hash.pop("blob_sha256")
                no_hash.pop("sha256")
                with self.assertRaises(ot.PrivateTorrentRequired):
                    ot.fetch_over_tor(no_hash, Path(tmp) / "out3", tor_ready=True)
                fake.bt_peer_fetch_piece.assert_not_called()

    def test_fetch_with_onion_webseed_still_uses_fetch_blob_over_tor(self) -> None:
        fake = mock.Mock()
        fake.parse_magnet.return_value = {
            "webseeds": [], "onion_peers": [], "trackers": []
        }
        fake.fetch_blob.return_value = {
            "ok": True, "via_tor": True, "source_url": f"{ONION_URL}/graph/blob/" + "a" * 64,
            "sha256": "c" * 64, "bytes": 1, "path": "x",
        }
        env = {
            "tor_private": True,
            "webseeds": [f"{ONION_URL}/graph/blob/" + "a" * 64],
            "magnet": "",
        }
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(ot, "load_blob_transport", return_value=fake):
                res = ot.fetch_over_tor(env, Path(tmp) / "out", tor_ready=True)
        self.assertTrue(res["via_tor"])
        fake.fetch_blob.assert_called_once()
        self.assertTrue(fake.fetch_blob.call_args.kwargs["use_tor"])


class NearRealtimeTest(unittest.TestCase):
    def _published_env(self, tmp_path: Path):
        src = write_sample(tmp_path / "payload.txt", b"hello rt\n")
        return ot.publish_private_blob(
            src, tmp_path / "blobs", publisher_onion=ONION_HOST, tor_ready=True
        )

    def test_announce_over_tor_onion_http_and_deny_clearnet(self) -> None:
        fake = mock.Mock()
        fake.tor_http_request.return_value = (201, {}, b'{"ok":true}')
        with tempfile.TemporaryDirectory() as tmp:
            env = self._published_env(Path(tmp))
            ann = ot.make_near_realtime_announcement(env, kind="message", seq=1)
            with mock.patch.object(ot, "load_blob_transport", return_value=fake):
                res = ot.announce_near_realtime(
                    ann, f"{ONION_URL}/graph/onion-inbox", tor_ready=True
                )
                self.assertTrue(res["ok"])
                self.assertEqual(res["status"], 201)
                self.assertEqual(fake.tor_http_request.call_count, 1)
                with self.assertRaises(ot.EgressDenied):
                    ot.announce_near_realtime(
                        ann, "https://humanchat.fyi/inbox", tor_ready=True
                    )
                with self.assertRaises(ot.TorUnavailable):
                    ot.announce_near_realtime(
                        ann, f"{ONION_URL}/graph/onion-inbox", tor_ready=False
                    )
            self.assertEqual(fake.tor_http_request.call_count, 1)

    def test_local_end_to_end_sequence_arrives_per_message_no_batching(self) -> None:
        bt = ot.load_blob_transport()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            publisher = ot.NearRealtimePublisher(
                tmp_path / "pub", publisher_onion=ONION_HOST, tor_ready=True
            )
            recv_dir = tmp_path / "recv"
            arrivals = []
            send_windows = []

            def recipient(ann):
                res = ot.receive_near_realtime_announcement(
                    ann, recv_dir, tor_ready=True
                )
                arrivals.append((time.monotonic(), res))
                return {"seq": res["seq"]}

            seeder = bt.BitTorrentPeerSeeder(
                publisher.blobs_dir, host="127.0.0.1", port=0
            )
            seeder_port = seeder.start()

            def fake_tor_connect(host, port, *args, **kwargs):
                return socket.create_connection(("127.0.0.1", seeder_port), timeout=5.0)

            messages = ["first", "second", "third"]
            attachment = tmp_path / "attach.bin"
            attachment.write_bytes(bytes(range(256)) * 1100)
            infohashes = []
            all_announcements = []
            try:
                with mock.patch.object(
                    bt, "tor_socks5_connect", side_effect=fake_tor_connect
                ):
                    for i, text in enumerate(messages, 1):
                        t0 = time.monotonic()
                        out = publisher.send_message(
                            text, recipients=[recipient], tor_ready=True
                        )
                        t1 = time.monotonic()
                        send_windows.append((t0, t1))
                        self.assertEqual(out["seq"], i)
                        self.assertEqual(len(arrivals), i)
                        self.assertEqual(arrivals[-1][1]["kind"], "message")
                        self.assertEqual(arrivals[-1][1]["text"], text)
                        self.assertEqual(arrivals[-1][1]["seq"], i)
                        ann = out["announcement"]
                        self.assertEqual(ann["onion_peers"], [f"{ONION_HOST}:6881"])
                        self.assertEqual(ann["webseeds"], [])
                        self.assertIn("x.pe=", ann["magnet"])
                        self.assertNotIn("tr=", ann["magnet"])
                        self.assertEqual(
                            ot.validate_private_torrent(out["blob"]["torrent_path"])["private"], 1
                        )
                        infohashes.append(ann["blob"]["infohash_v1"])
                        all_announcements.append(ann)
                    t0 = time.monotonic()
                    out_att = publisher.send_attachment(
                        attachment, recipients=[recipient], tor_ready=True
                    )
                    t1 = time.monotonic()
                    send_windows.append((t0, t1))
                    self.assertEqual(out_att["seq"], 4)
                    self.assertEqual(len(arrivals), 4)
                    att_arrival = arrivals[-1][1]
                    self.assertEqual(att_arrival["kind"], "attachment")
                    self.assertEqual(
                        Path(att_arrival["path"]).read_bytes(),
                        attachment.read_bytes(),
                    )
                    self.assertIn("x.pe=", out_att["announcement"]["magnet"])
                    infohashes.append(out_att["announcement"]["blob"]["infohash_v1"])
                    all_announcements.append(out_att["announcement"])
            finally:
                seeder.stop()

            self.assertEqual(len(set(infohashes)), 4)
            self.assertEqual(len({a["blob"]["blob_sha256"] for a in all_announcements}), 4)
            for a in all_announcements:
                self.assertNotIn("torrent_path", a["blob"])
            for i, (arrival_t, res) in enumerate(arrivals):
                self.assertGreaterEqual(arrival_t, send_windows[i][0])
                self.assertLessEqual(arrival_t, send_windows[i][1])
                self.assertLess(send_windows[i][1] - send_windows[i][0], 5.0)
            self.assertEqual(
                [res["seq"] for _, res in arrivals], [1, 2, 3, 4]
            )
            self.assertEqual(
                [res["text"] for _, res in arrivals[:3]], messages
            )


class IngressAndPolicyLineTest(unittest.TestCase):
    def test_onion_ingress_never_returns_private_key(self) -> None:
        fake = mock.Mock()
        fake.tor_create_onion_service.return_value = {
            "onion": f"{V3}.onion",
            "service_id": V3,
            "virtual_port": 80,
            "local_port": 8080,
            "bt_port": 6881,
            "detached": True,
            "private_key": "dummy-not-a-real-key",
        }
        with mock.patch.object(ot, "load_blob_transport", return_value=fake):
            res = ot.ensure_onion_ingress(8080, tor_ready=True)
        self.assertNotIn("private_key", res)
        self.assertNotIn("dummy-not-a-real-key", json.dumps(res))
        self.assertEqual(res["ingress_kind"], "tor_v3_onion_service")
        self.assertEqual(res["onion"], f"{V3}.onion")

    def test_onion_ingress_refused_when_tor_down(self) -> None:
        with self.assertRaises(ot.TorUnavailable):
            ot.ensure_onion_ingress(8080, tor_ready=False)

    def test_passkey_line_is_preserved_exactly(self) -> None:
        self.assertEqual(
            ot.PASSKEY_LINE,
            "A passkey proves a device and its owner's check, not that someone is a unique person.",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
