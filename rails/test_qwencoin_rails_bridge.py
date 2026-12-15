"""Tests for the humanchat <-> qwencoin onion mailbox/peer rails bridge."""
from __future__ import annotations

import json
import socket
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import onion_transport as ot  # noqa: E402
import qwencoin_rails_bridge as qb  # noqa: E402

V3 = "abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwx"
ONION_HOST = f"{V3}.onion"
ONION_URL = f"http://{ONION_HOST}"
MAILBOX_URL = f"{ONION_URL}/graph/onion-inbox"


def _published_env(tmp_path: Path, text: str = "hello mailbox\n"):
    src = tmp_path / "payload.txt"
    src.write_bytes(text.encode("utf-8"))
    return ot.publish_private_blob(
        src, tmp_path / "blobs", publisher_onion=ONION_HOST, tor_ready=True
    )


class SeedNoClearnetTest(unittest.TestCase):
    def test_default_plan_declares_no_clearnet_seeds_and_ios_warning(self) -> None:
        plan = ot.default_plan(tor_ready=True)
        self.assertFalse(plan["allow_clearnet_seeds"])
        self.assertTrue(plan["onion_seeds_only"])
        self.assertFalse(plan["egress"]["allow_clearnet_seeds"])
        self.assertTrue(plan["egress"]["onion_seeds_only"])
        ios = qb.ios_decision()
        self.assertEqual(ios["transport"], "proxy")
        self.assertEqual(
            ios["warning"],
            "This website is a proxy, not ideal, convenience only. If you care, download the app.",
        )
        self.assertFalse(ios["clearnet_fallback"])

    def test_enforce_seed_plan_refuses_clearnet_fallback_flag(self) -> None:
        plan = {
            "ok": True,
            "requested_transport": "tor",
            "effective_transport": "clearnet",
            "selected_seeds": ["157.157.221.29:56877"],
            "onion_seeds": [],
            "clearnet_seeds": ["157.157.221.29:56877"],
            "clearnet_fallback": True,
            "onlynet_onion": False,
        }
        with self.assertRaises(ot.ClearnetRefused):
            qb.enforce_seed_plan(plan)

    def test_enforce_seed_plan_refuses_non_tor_and_requested_clearnet(self) -> None:
        with self.assertRaises(ot.ClearnetRefused):
            qb.enforce_seed_plan({"effective_transport": "clearnet", "clearnet_fallback": False})
        with self.assertRaises(ot.ClearnetRefused):
            qb.enforce_seed_plan({"requested_transport": "clearnet", "effective_transport": "tor"})
        with self.assertRaises(ot.ClearnetRefused):
            qb.enforce_seed_plan({"requested_transport": "tor", "effective_transport": "unspecified"})
        with self.assertRaises(ot.ClearnetRefused):
            qb.enforce_seed_plan("not-a-plan")

    def test_enforce_seed_plan_refuses_clearnet_selected_seed_even_if_tor(self) -> None:
        plan = {
            "requested_transport": "tor",
            "effective_transport": "tor",
            "selected_seeds": ["157.157.221.29:56877"],
            "onion_seeds": [f"{ONION_HOST}:8733"],
            "clearnet_seeds": ["157.157.221.29:56877"],
            "clearnet_fallback": False,
        }
        with self.assertRaises(ot.ClearnetRefused):
            qb.enforce_seed_plan(plan)

    def test_enforce_seed_plan_fails_closed_on_non_onion_onion_seeds(self) -> None:
        plan = {
            "requested_transport": "tor",
            "effective_transport": "tor",
            "selected_seeds": [f"{ONION_HOST}:8733"],
            "onion_seeds": ["https://huggingface.co/staccs/qwencoin"],
            "clearnet_seeds": [],
            "clearnet_fallback": False,
        }
        with self.assertRaises(ot.ClearnetRefused):
            qb.enforce_seed_plan(plan)

    def test_enforce_seed_plan_strips_informational_clearnet_seeds(self) -> None:
        plan = {
            "requested_transport": "tor",
            "effective_transport": "tor",
            "selected_seeds": [f"{ONION_HOST}:8733"],
            "onion_seeds": [f"{ONION_HOST}:8733"],
            "clearnet_seeds": ["157.157.221.29:56877", "seed.example.com:8733"],
            "clearnet_fallback": False,
        }
        safe = qb.enforce_seed_plan(plan)
        self.assertTrue(safe["ok"])
        self.assertEqual(safe["effective_transport"], "tor")
        self.assertEqual(safe["selected_seeds"], [f"{ONION_HOST}:8733"])
        self.assertEqual(safe["clearnet_seeds"], [])
        self.assertEqual(safe["clearnet_seeds_refused"], 2)
        self.assertFalse(safe["clearnet_fallback"])
        self.assertTrue(safe["onlynet_onion"])
        self.assertFalse(safe["allow_clearnet_seeds"])

    def test_humanchat_seed_plan_uses_qwencoin_plan_and_refuses_fallback(self) -> None:
        class FallbackNet:
            @staticmethod
            def seed_transport_plan():
                return {
                    "requested_transport": "tor",
                    "effective_transport": "clearnet",
                    "selected_seeds": ["157.157.221.29:56877"],
                    "clearnet_seeds": ["157.157.221.29:56877"],
                    "clearnet_fallback": True,
                }

        class TorNet:
            @staticmethod
            def seed_transport_plan():
                return {
                    "requested_transport": "tor",
                    "effective_transport": "tor",
                    "selected_seeds": [f"{ONION_HOST}:8733"],
                    "onion_seeds": [f"{ONION_HOST}:8733"],
                    "clearnet_seeds": ["157.157.221.29:56877"],
                    "clearnet_fallback": False,
                }

        class BrokenNet:
            @staticmethod
            def seed_transport_plan():
                raise RuntimeError("missing onion seeds file")

        with self.assertRaises(ot.ClearnetRefused):
            qb.humanchat_seed_plan(FallbackNet())
        safe = qb.humanchat_seed_plan(TorNet())
        self.assertEqual(safe["selected_seeds"], [f"{ONION_HOST}:8733"])
        self.assertEqual(safe["clearnet_seeds"], [])
        with self.assertRaises(ot.ClearnetRefused):
            qb.humanchat_seed_plan(BrokenNet())

    def test_dial_onion_seed_refuses_clearnet_and_tor_down_before_dial(self) -> None:
        fake = mock.Mock()
        fake.tor_socks5_connect.return_value = "sock"
        with mock.patch.object(ot, "load_blob_transport", return_value=fake):
            with self.assertRaises(ot.ClearnetRefused):
                qb.dial_onion_seed("157.157.221.29:56877", tor_ready=True)
            with self.assertRaises(ot.ClearnetRefused):
                qb.dial_onion_seed("https://huggingface.co/staccs/qwencoin", tor_ready=True)
            with self.assertRaises(ot.ClearnetRefused):
                qb.dial_onion_seed("abcdefghijklmnop.onion:8733", tor_ready=True)
            fake.tor_socks5_connect.assert_not_called()
            with self.assertRaises(ot.TorUnavailable):
                qb.dial_onion_seed(f"{ONION_HOST}:8733", tor_ready=False)
            fake.tor_socks5_connect.assert_not_called()
            sock = qb.dial_onion_seed(f"{ONION_HOST}:8733", tor_ready=True)
        self.assertEqual(sock, "sock")
        fake.tor_socks5_connect.assert_called_once_with(ONION_HOST, 8733, timeout=15.0)

    def test_dial_seed_from_plan_never_dials_with_empty_or_fallback_plan(self) -> None:
        fake = mock.Mock()
        fake.tor_socks5_connect.side_effect = AssertionError("must not dial")
        with mock.patch.object(ot, "load_blob_transport", return_value=fake):
            with self.assertRaises(ot.ClearnetRefused):
                qb.dial_seed_from_plan(
                    {
                        "requested_transport": "tor",
                        "effective_transport": "tor",
                        "selected_seeds": [],
                        "clearnet_seeds": ["157.157.221.29:56877"],
                        "clearnet_fallback": False,
                    },
                    tor_ready=True,
                )
            with self.assertRaises(ot.ClearnetRefused):
                qb.dial_seed_from_plan(
                    {
                        "requested_transport": "tor",
                        "effective_transport": "clearnet",
                        "selected_seeds": ["157.157.221.29:56877"],
                        "clearnet_fallback": True,
                    },
                    tor_ready=True,
                )
        fake.tor_socks5_connect.assert_not_called()


class MailboxPolicyTest(unittest.TestCase):
    def test_mailbox_url_requires_onion_v3_http_and_exact_path(self) -> None:
        for bad in (
            "https://humanchat.fyi/graph/onion-inbox",
            "https://huggingface.co/staccs/qwencoin",
            "http://example.com/graph/onion-inbox",
            "http://93.184.216.34/graph/onion-inbox",
            "http://abcdefghijklmnop.onion/graph/onion-inbox",
            f"https://{ONION_HOST}/graph/onion-inbox",
            f"{ONION_URL}/other-path",
            f"{ONION_URL}/graph/onion-inbox?x=1",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ot.ClearnetRefused):
                    qb.validate_mailbox_url(bad)
        self.assertEqual(qb.validate_mailbox_url(MAILBOX_URL), MAILBOX_URL)
        self.assertEqual(qb.mailbox_url_for_onion(ONION_HOST), MAILBOX_URL)
        self.assertEqual(qb.mailbox_url_for_onion(ONION_URL + "/graph/onion-inbox"), MAILBOX_URL)

    def test_mailbox_entry_roundtrips_through_qwencoin_inbox_rails(self) -> None:
        bt = ot.load_blob_transport()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            env = _published_env(tmp_path)
            ann = ot.make_near_realtime_announcement(env, kind="message", seq=1)
            entry = qb.make_mailbox_entry(ann)
            self.assertEqual(entry["from_onion"], ONION_HOST)
            rec = bt.inbox_append(tmp_path / "mailbox", entry)
            self.assertEqual(rec["kind"], "raw")
            self.assertEqual(rec["from_onion"], ONION_HOST)
            listed = bt.inbox_list(tmp_path / "mailbox", limit=10)
            self.assertEqual(len(listed), 1)
            items = qb._mailbox_items_from_records(listed)
            self.assertEqual(len(items), 1)
            self.assertEqual(items[0]["announcement"]["kind"], "message")
            self.assertEqual(items[0]["announcement"]["seq"], 1)
            self.assertEqual(items[0]["announcement"]["sha256"], ann["sha256"])

    def test_send_announcement_to_mailbox_uses_tor_http_and_refuses_clearnet(self) -> None:
        fake = mock.Mock()
        fake.tor_http_request.return_value = (201, {}, b'{"ok":true}')
        with tempfile.TemporaryDirectory() as tmp:
            env = _published_env(Path(tmp))
            ann = ot.make_near_realtime_announcement(env, kind="attachment", seq=2)
            with mock.patch.object(ot, "load_blob_transport", return_value=fake):
                res = qb.send_announcement_to_mailbox(ann, MAILBOX_URL, tor_ready=True)
                self.assertTrue(res["ok"])
                self.assertEqual(res["status"], 201)
                self.assertEqual(res["via"], "tor_onion_mailbox")
                fake.tor_http_request.assert_called_once()
                args, kwargs = fake.tor_http_request.call_args
                self.assertEqual(args[0], MAILBOX_URL)
                self.assertEqual(kwargs["method"], "POST")
                posted = json.loads(kwargs["body"].decode("utf-8"))
                inner = json.loads(posted["envelope"])
                self.assertEqual(inner["schema"], ot.NEAR_REALTIME_SCHEMA)
                self.assertEqual(inner["kind"], "attachment")
                before = fake.tor_http_request.call_count
                with self.assertRaises(ot.ClearnetRefused):
                    qb.send_announcement_to_mailbox(ann, "https://humanchat.fyi/inbox", tor_ready=True)
                with self.assertRaises(ot.TorUnavailable):
                    qb.send_announcement_to_mailbox(ann, MAILBOX_URL, tor_ready=False)
                self.assertEqual(fake.tor_http_request.call_count, before)

    def test_onion_send_wraps_payload_and_refuses_clearnet(self) -> None:
        fake = mock.Mock()
        fake.tor_http_request.return_value = (201, {}, b"ok")
        with mock.patch.object(ot, "load_blob_transport", return_value=fake):
            res = qb.onion_send(MAILBOX_URL, "hello", tor_ready=True)
            self.assertTrue(res["ok"])
            body = json.loads(fake.tor_http_request.call_args.kwargs["body"].decode("utf-8"))
            self.assertEqual(body, {"envelope": "hello"})
            before = fake.tor_http_request.call_count
            with self.assertRaises(ot.ClearnetRefused):
                qb.onion_send("https://humanchat.fyi/graph/onion-inbox", "hello", tor_ready=True)
            self.assertEqual(fake.tor_http_request.call_count, before)

    def test_fetch_remote_mailbox_parses_messages_and_denies_clearnet(self) -> None:
        fake = mock.Mock()
        with tempfile.TemporaryDirectory() as tmp:
            env = _published_env(Path(tmp))
            ann = ot.make_near_realtime_announcement(env, kind="message", seq=3)
            entry = qb.make_mailbox_entry(ann)
            rec = {
                "id": "rec-1",
                "received_at": 123,
                "kind": "raw",
                "from_onion": ONION_HOST,
                "envelope": entry["envelope"],
            }
            fake.tor_http_request.return_value = (
                200,
                {},
                json.dumps({"messages": [rec]}).encode("utf-8"),
            )
            with mock.patch.object(ot, "load_blob_transport", return_value=fake):
                items = qb.fetch_remote_mailbox(MAILBOX_URL, tor_ready=True)
                self.assertEqual(len(items), 1)
                self.assertEqual(items[0]["id"], "rec-1")
                self.assertEqual(items[0]["announcement"]["seq"], 3)
                before = fake.tor_http_request.call_count
                with self.assertRaises(ot.ClearnetRefused):
                    qb.fetch_remote_mailbox("https://humanchat.fyi/graph/onion-inbox", tor_ready=True)
                self.assertEqual(fake.tor_http_request.call_count, before)


class MailboxPeerLoopbackTest(unittest.TestCase):
    def test_per_item_messages_and_attachment_over_qwencoin_mailbox_peer_loopback(self) -> None:
        bt = ot.load_blob_transport()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            node = qb.HumanchatQwencoinNode(
                tmp_path / "pub",
                publisher_onion=ONION_HOST,
                publisher_peer_port=6881,
                tor_ready=True,
            )
            seeder_port = node.start_peer_rails(host="127.0.0.1", port=0)
            mailbox_dir = tmp_path / "recipient" / "blobs"

            # Use qwencoin's real NodeTransportDaemon HTTP inbox, but avoid binding 6881.
            orig_seeder_cls = bt.BitTorrentPeerSeeder

            class _NoDaemonSeeder:
                def __init__(self, *args, **kwargs):
                    pass

                def start(self):
                    raise OSError("daemon seeder disabled in test")

                def stop(self):
                    pass

            bt.BitTorrentPeerSeeder = _NoDaemonSeeder
            daemon = bt.NodeTransportDaemon(mailbox_dir, host="127.0.0.1", port=0)
            try:
                info = daemon.start(publish_onion=False)
            finally:
                bt.BitTorrentPeerSeeder = orig_seeder_cls

            dialed = []

            def fake_tor_connect(host, port, *args, **kwargs):
                dialed.append((host, port))
                if host != ONION_HOST:
                    raise AssertionError(f"unexpected host dial {host}:{port}")
                if port == 80:
                    target = ("127.0.0.1", info["port"])
                elif port == 6881:
                    target = ("127.0.0.1", seeder_port)
                else:
                    raise AssertionError(f"unexpected port dial {host}:{port}")
                return socket.create_connection(target, timeout=5.0)

            receiver = qb.MailboxReceiver(mailbox_dir, tmp_path / "received", tor_ready=True)
            attachment = tmp_path / "attach.bin"
            attachment.write_bytes(bytes(range(256)) * 1100)
            try:
                with mock.patch.object(bt, "tor_socks5_connect", side_effect=fake_tor_connect):
                    t0 = time.monotonic()
                    out1 = node.send_message(
                        "first over mailbox", mailbox_urls=[MAILBOX_URL], tor_ready=True
                    )
                    got1 = receiver.poll_local(tor_ready=True)
                    t1 = time.monotonic()
                    self.assertTrue(out1["mailbox_deliveries"][0]["ok"])
                    self.assertEqual(out1["mailbox_deliveries"][0]["status"], 201)
                    self.assertEqual(len(got1), 1)
                    self.assertEqual(got1[0]["kind"], "message")
                    self.assertEqual(got1[0]["text"], "first over mailbox")
                    self.assertEqual(got1[0]["seq"], 1)
                    self.assertEqual(got1[0]["fetch"]["transport"], "bt_peer_over_tor")
                    self.assertTrue(got1[0]["fetch"]["verified"])
                    self.assertLess(t1 - t0, 5.0)

                    out2 = node.send_message(
                        "second over mailbox", mailbox_urls=[MAILBOX_URL], tor_ready=True
                    )
                    got2 = receiver.poll_local(tor_ready=True)
                    self.assertEqual(len(got2), 1)
                    self.assertEqual(got2[0]["text"], "second over mailbox")
                    self.assertEqual(got2[0]["seq"], 2)
                    self.assertEqual(out2["announcement"]["onion_peers"], [f"{ONION_HOST}:6881"])

                    out3 = node.send_attachment(
                        attachment, mailbox_urls=[MAILBOX_URL], tor_ready=True
                    )
                    got3 = receiver.poll_local(tor_ready=True)
                    self.assertEqual(len(got3), 1)
                    self.assertEqual(got3[0]["kind"], "attachment")
                    self.assertEqual(Path(got3[0]["path"]).read_bytes(), attachment.read_bytes())
                    self.assertEqual(got3[0]["seq"], 3)
                    self.assertTrue(out3["mailbox_deliveries"][0]["ok"])

                    # No re-delivery of already-seen mailbox records.
                    self.assertEqual(receiver.poll_local(tor_ready=True), [])
            finally:
                daemon.stop()
                node.stop_peer_rails()

            self.assertEqual({h for h, _ in dialed}, {ONION_HOST})
            self.assertTrue({p for _, p in dialed} <= {80, 6881})
            self.assertEqual(sum(1 for _, p in dialed if p == 80), 3)
            self.assertGreaterEqual(sum(1 for _, p in dialed if p == 6881), 3)
            self.assertEqual(dialed[:4], [(ONION_HOST, 80), (ONION_HOST, 6881)] * 2)
            records = bt.inbox_list(mailbox_dir, limit=10)
            self.assertEqual(len(records), 3)
            self.assertTrue(all(r["kind"] == "raw" for r in records))
            self.assertTrue(all(r["from_onion"] == ONION_HOST for r in records))


class ToolCounterpartsTest(unittest.TestCase):
    def test_host_file_refuses_hf_clearnet_and_hosts_local_private_torrent(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src = tmp_path / "note.txt"
            src.write_text("local only", encoding="utf-8")
            with self.assertRaises(ot.ClearnetRefused):
                qb.host_file(
                    "https://huggingface.co/staccs/qwencoin/resolve/main/README.md",
                    tmp_path / "out",
                    tor_ready=True,
                )
            with self.assertRaises(ot.ClearnetRefused):
                qb.host_file(
                    "host this file: https://huggingface.co/staccs/qwencoin",
                    tmp_path / "out",
                    tor_ready=True,
                )
            env = qb.host_file(
                f"host this file: {src}",
                tmp_path / "out",
                publisher_onion=ONION_HOST,
                tor_ready=True,
            )
            self.assertTrue(env["tor_private"])
            self.assertEqual(env["webseeds"], [])
            self.assertEqual(env["onion_peers"], [f"{ONION_HOST}:6881"])

    def test_fetch_file_refuses_identity_envelope_and_delegates_to_tor_fetch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                qb.fetch_file("QWG-DM1:abcd", Path(tmp) / "x", tor_ready=True)
            with mock.patch.object(
                ot, "fetch_over_tor", return_value={"ok": True, "via_tor": True}
            ) as m:
                res = qb.fetch_file(
                    {"tor_private": True, "webseeds": [f"{ONION_URL}/graph/blob/" + "a" * 64]},
                    Path(tmp) / "y",
                    tor_ready=True,
                    expected_sha256="a" * 64,
                )
        self.assertTrue(res["ok"])
        m.assert_called_once()
        self.assertTrue(m.call_args.kwargs["tor_ready"])

    def test_onion_rotate_strips_private_key_and_refuses_tor_down(self) -> None:
        fake = mock.Mock()
        fake.NodeOnionManager.return_value.rotate.return_value = {
            "onion": ONION_HOST,
            "seq": 1,
            "private_key": "dummy-not-a-real-key",
        }
        with mock.patch.object(ot, "load_blob_transport", return_value=fake):
            with self.assertRaises(ot.TorUnavailable):
                qb.onion_rotate("/tmp/nope", tor_ready=False)
            state = qb.onion_rotate("/tmp/pub", reason="test", tor_ready=True)
        self.assertNotIn("private_key", state)
        self.assertEqual(state["onion"], ONION_HOST)
        fake.NodeOnionManager.return_value.rotate.assert_called_once()

    def test_transport_status_is_onion_only_without_controlport_secret_read(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            blobs = Path(tmp) / "blobs"
            blobs.mkdir()
            (blobs / "onion_state.json").write_text(
                json.dumps({"onion": ONION_HOST, "private_key": "dummy"}), encoding="utf-8"
            )
            st = qb.transport_status(
                blobs,
                tor_ready=True,
                seed_plan={"ok": True, "selected_seeds": [f"{ONION_HOST}:8733"], "clearnet_seeds": []},
            )
        self.assertTrue(st["onion_only"])
        self.assertFalse(st["clearnet_fallback"])
        self.assertFalse(st["allow_clearnet_seeds"])
        self.assertFalse(st["allow_hf_webseeds"])
        self.assertFalse(st["bep19_hf_webseed_ready"])
        self.assertTrue(st["tor_control_checked"] is False)
        self.assertEqual(st["active_onion"], {"onion": ONION_HOST})
        self.assertNotIn("private_key", json.dumps(st))

    def test_passkey_line_unchanged(self) -> None:
        self.assertEqual(
            ot.PASSKEY_LINE,
            "A passkey proves a device and its owner's check, not that someone is a unique person.",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
