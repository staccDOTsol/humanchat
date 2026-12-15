import io
import json
import os
import socket
import tempfile
import unittest
from unittest import mock

import settle.transport as transport_module
from settle import (
    ClearnetDestinationRejected, HUMAN_MESSAGE, NetworkDeliveryDisabled,
    SettlementEngine, SettlementTransport, TorUnavailable, TransportError,
    check_human_payload, human_projection, load_qwen_blob_transport,
    open_onion_socket, post_blob, tor_http_request,
    validate_onion_destination, validate_onion_host,
)
from settle.cli import main as cli_main
from tests.helpers import det_config, triangle_quotes

ONION = "a" * 56 + ".onion"
ONION_URL = f"http://{ONION}/graph/onion-inbox"
INTENT = {"id": "row-1", "kind": "prover_pay", "status": "pending"}


class DestinationValidationTests(unittest.TestCase):
    def test_valid_v3_onion_urls_accepted(self):
        d = validate_onion_destination(ONION_URL)
        self.assertEqual(d.host, ONION)
        self.assertEqual(d.port, 80)
        self.assertEqual(d.path, "/graph/onion-inbox")
        self.assertEqual(validate_onion_destination(f"{ONION}:8080/x").port, 8080)
        self.assertEqual(validate_onion_destination(f"https://{ONION}/p").port, 443)
        self.assertEqual(validate_onion_destination(f"tor://{ONION}/p").host, ONION)
        self.assertEqual(validate_onion_host(ONION), ONION)
        # Uppercase is normalized to lowercase.
        self.assertEqual(validate_onion_host(ONION.upper()), ONION)

    def test_clearnet_urls_and_ip_addresses_rejected(self):
        bad = [
            "http://example.com/x",
            "https://aichat.fyi/graph/onion-inbox",
            "http://157.157.221.29:56877",
            "http://127.0.0.1:8080/x",
            "http://[::1]:8080/x",
            "1.2.3.4",
            "::1",
            "example.com",
            "ftp://" + ONION,
            "file:///etc/passwd",
            "http://" + "a" * 55 + ".onion",
            "http://" + "a" * 57 + ".onion",
            "http://" + "a" * 16 + ".onion",  # v2
            "http://" + "a" * 55 + "1.onion",  # invalid base32 char
            f"http://{ONION}.evil.com/x",
            f"http://user@{ONION}/x",
            f"http://{ONION}@evil.com/x",
            f"http://{ONION}:99999/x",
            "",
        ]
        for dest in bad:
            with self.subTest(dest=dest):
                with self.assertRaises(ClearnetDestinationRejected):
                    validate_onion_destination(dest)

    def test_clearnet_rejected_even_when_network_enabled_before_socket(self):
        transport = SettlementTransport(allow_network=True, proxy_port=1)
        with mock.patch("settle.transport.socket.create_connection",
                        side_effect=AssertionError("socket must not open")) as m:
            with self.assertRaises(ClearnetDestinationRejected):
                transport.submit(INTENT, "http://example.com/inbox")
            with self.assertRaises(ClearnetDestinationRejected):
                transport.submit(INTENT, "http://157.157.221.29:56877")
        m.assert_not_called()


class DefaultNoNetworkTests(unittest.TestCase):
    def test_default_only_records_pending_intent_no_socket(self):
        transport = SettlementTransport(proxy_port=1)
        with mock.patch("settle.transport.socket.create_connection",
                        side_effect=AssertionError("socket must not open")) as m:
            rec = transport.submit(INTENT, ONION_URL)
            rec2 = transport.record_pending(
                {"id": "row-2", "kind": "presale_hold", "status": "pending"}, ONION_URL)
            self.assertEqual(rec["status"], "pending")
            self.assertFalse(rec["network_attempted"])
            self.assertEqual(rec["transport"], "tor_socks5h")
            self.assertIs(rec["tor_only"], True)
            self.assertIs(rec["funds_moved"], False)
            self.assertEqual(rec2["status"], "pending")
            self.assertEqual(len(transport.pending()), 2)
            self.assertEqual(transport.delivered_records(), [])
        m.assert_not_called()

    def test_open_and_post_disabled_by_default(self):
        with mock.patch("settle.transport.socket.create_connection",
                        side_effect=AssertionError("socket must not open")) as m:
            with self.assertRaises(NetworkDeliveryDisabled):
                open_onion_socket(ONION_URL)
            with self.assertRaises(NetworkDeliveryDisabled):
                post_blob(ONION_URL, {"hello": "world"})
            with self.assertRaises(NetworkDeliveryDisabled):
                tor_http_request(ONION_URL)
        m.assert_not_called()

    def test_pending_intent_must_have_pending_status(self):
        t = SettlementTransport()
        with self.assertRaises(TransportError):
            t.submit({"id": "x", "kind": "prover_pay", "status": "done"}, ONION_URL)
        with self.assertRaises(TransportError):
            t.submit({"kind": "prover_pay"}, ONION_URL)
        # enqueue skips non-pending rows rather than delivering them
        out = t.enqueue_intents([
            {"id": "a", "kind": "prover_pay", "status": "cancelled"},
            INTENT,
        ], ONION_URL)
        self.assertEqual([r["intent_id"] for r in out], ["row-1"])

    def test_envelope_has_no_secrets_plans_or_funds_fields(self):
        t = SettlementTransport()
        t.submit({"id": "p1", "kind": "prover_pay", "status": "pending",
                  "secret": "deadbeef", "amount": 999, "plan": "x"}, ONION_URL)
        # Only the minimal envelope fields are ever sent/recorded; raw intent
        # extras are not copied into the envelope.
        from settle.transport import build_delivery_envelope
        env = build_delivery_envelope({"id": "p1", "kind": "prover_pay",
                                       "status": "pending", "secret": "deadbeef"})
        self.assertEqual(set(env), {
            "schema", "intent_id", "kind", "status", "transport", "tor_only", "funds_moved",
        })
        self.assertIs(env["funds_moved"], False)


class MissingTorTests(unittest.TestCase):
    def _closed_port(self):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.bind(("127.0.0.1", 0))
            return s.getsockname()[1]
        finally:
            s.close()

    def test_missing_tor_refuses_and_never_falls_back(self):
        port = self._closed_port()
        calls = []
        real_create = socket.create_connection

        def tracking_create(address, timeout=None, *a, **kw):
            calls.append(address)
            host = address[0]
            if host != "127.0.0.1":
                raise AssertionError(f"attempted non-local destination {address!r}")
            return real_create(address, timeout=timeout, *a, **kw)

        transport = SettlementTransport(proxy_port=port, allow_network=True,
                                        timeout=0.5)
        env = {"QWEN_ALLOW_CLEARNET_FALLBACK": "0", "QWEN_TRANSPORT": "tor"}
        with mock.patch.dict(os.environ, env, clear=False), \
                mock.patch("settle.transport.socket.create_connection",
                           side_effect=tracking_create) as m:
            with self.assertRaises(TorUnavailable) as ctx:
                transport.submit(INTENT, ONION_URL)
        self.assertIn("Tor", str(ctx.exception))
        self.assertIn("clearnet fallback", str(ctx.exception))
        self.assertTrue(m.called)
        self.assertTrue(calls)
        for addr in calls:
            self.assertEqual(addr[0], "127.0.0.1")
            self.assertEqual(addr[1], port)
            self.assertNotIn("onion", addr)
        # No delivered record; the intent remains queued as pending only.
        self.assertEqual(transport.delivered_records(), [])
        self.assertEqual([r["status"] for r in transport.pending()], ["pending"])
        self.assertFalse(transport.delivered_records())

    def test_missing_tor_for_post_and_open(self):
        port = self._closed_port()
        with self.assertRaises(TorUnavailable):
            open_onion_socket(ONION_URL, allow_network=True, proxy_port=port, timeout=0.3)
        with self.assertRaises(TorUnavailable):
            post_blob(ONION_URL, {"intent_id": "x"}, allow_network=True,
                      proxy_port=port, timeout=0.3)
        with self.assertRaises(TorUnavailable):
            tor_http_request(ONION_URL, allow_network=True, proxy_port=port, timeout=0.3)


class FakeSocket:
    """In-memory socket that answers SOCKS5h handshake and one HTTP response."""

    def __init__(self, http_body=b'{"ok":true}'):
        self.sent = []
        self.incoming = bytearray()
        self.http_body = http_body
        self.closed = False
        self.timeout = None

    def settimeout(self, value):
        self.timeout = value

    def sendall(self, data):
        self.sent.append(bytes(data))
        if data == b"\x05\x01\x00":
            self.incoming.extend(b"\x05\x00")
        elif data[:4] == b"\x05\x01\x00\x03":
            self.incoming.extend(b"\x05\x00\x00\x01\x00\x00\x00\x00\x00\x00")
        elif data.startswith(b"POST ") or data.startswith(b"GET "):
            response = (
                b"HTTP/1.1 200 OK\r\n"
                b"Content-Type: application/json\r\n"
                b"Connection: close\r\n\r\n" + self.http_body
            )
            self.incoming.extend(response)

    def recv(self, n):
        if not self.incoming:
            return b""
        chunk = bytes(self.incoming[:n])
        del self.incoming[:n]
        return chunk

    def close(self):
        self.closed = True

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


class EnabledTorOnlyTests(unittest.TestCase):
    def test_enabled_delivery_posts_only_over_socks5h_domain_to_onion(self):
        fake = FakeSocket()
        transport = SettlementTransport(allow_network=True)
        with mock.patch("settle.transport._local_tor_available", return_value=True), \
                mock.patch("settle.transport.socket.create_connection",
                           return_value=fake) as m:
            rec = transport.submit(INTENT, ONION_URL)
        self.assertEqual(m.call_args[0][0], ("127.0.0.1", 9050))
        self.assertEqual(rec["status"], "delivered")
        self.assertTrue(rec["network_attempted"])
        self.assertEqual(rec["http_status"], 200)
        self.assertEqual(transport.pending(), [])
        self.assertEqual(len(transport.delivered_records()), 1)
        # SOCKS5 connect request must use ATYP=0x03 domain name with onion host.
        connect_req = next(s for s in fake.sent if s[:4] == b"\x05\x01\x00\x03")
        self.assertEqual(connect_req[4], len(ONION))
        self.assertEqual(connect_req[5:5 + len(ONION)].decode("ascii"), ONION)
        # HTTP request is POST to the onion path with the minimal envelope.
        http_req = next(s for s in fake.sent if s.startswith(b"POST "))
        self.assertIn(b"POST /graph/onion-inbox HTTP/1.1\r\n", http_req)
        self.assertIn(f"Host: {ONION}\r\n".encode(), http_req)
        head, body = http_req.split(b"\r\n\r\n", 1)
        envelope = json.loads(body.decode())
        self.assertEqual(envelope["intent_id"], "row-1")
        self.assertIs(envelope["funds_moved"], False)
        self.assertIs(envelope["tor_only"], True)
        self.assertNotIn("secret", envelope)
        self.assertNotIn("amount", envelope)

    def test_enabled_http_error_does_not_mark_delivered(self):
        fake = FakeSocket()
        # Override response to 500 by intercepting sendall.
        orig = fake.sendall

        def send500(data):
            if data.startswith(b"POST "):
                fake.sent.append(bytes(data))
                fake.incoming.extend(b"HTTP/1.1 500 nope\r\nContent-Length: 0\r\n\r\n")
            else:
                orig(data)

        fake.sendall = send500
        transport = SettlementTransport(allow_network=True)
        with mock.patch("settle.transport._local_tor_available", return_value=True), \
                mock.patch("settle.transport.socket.create_connection", return_value=fake):
            with self.assertRaises(TransportError):
                transport.submit(INTENT, ONION_URL)
        self.assertEqual(transport.delivered_records(), [])
        self.assertEqual([r["status"] for r in transport.pending()], ["pending"])


class StubQwenBlobTransport:
    """Stand-in for qwencoin's loaded blob_transport module."""

    def __init__(self, *, tor_ready=True, status=200):
        self.tor_ready = tor_ready
        self.status = status
        self.probe_calls = []
        self.connect_calls = []
        self.http_calls = []
        self.fetch_calls = []

    def tor_socks_probe(self, host="127.0.0.1", port=9050, timeout=1.5):
        self.probe_calls.append((host, port, timeout))
        return self.tor_ready

    def tor_socks5_connect(self, target_host, target_port, *,
                           proxy_host="127.0.0.1", proxy_port=9050,
                           timeout=35.0):
        self.connect_calls.append(
            (target_host, target_port, proxy_host, proxy_port, timeout))
        if not self.tor_ready:
            raise AssertionError("tor_socks5_connect must not run when Tor is missing")
        return mock.MagicMock(name="onion_socket")

    def tor_http_request(self, url, *, method="GET", body=b"", headers=None,
                         proxy_host="127.0.0.1", proxy_port=9050,
                         timeout=40.0):
        self.http_calls.append({
            "url": url, "method": method, "body": body, "headers": headers,
            "proxy_host": proxy_host, "proxy_port": proxy_port,
            "timeout": timeout,
        })
        if not self.tor_ready:
            raise AssertionError("tor_http_request must not run when Tor is missing")
        return self.status, {"content-type": "application/json"}, b'{"ok":true}'

    def fetch_blob(self, *args, **kwargs):
        self.fetch_calls.append((args, kwargs))
        raise AssertionError("fetch_blob must never be called by settle")


class QwenBlobTransportWiringTests(unittest.TestCase):
    def test_enabled_delivery_uses_qwencoin_tor_helpers(self):
        stub = StubQwenBlobTransport()
        transport = SettlementTransport(allow_network=True, proxy_port=9050)
        with mock.patch.object(transport_module, "_BLOB_TRANSPORT", stub):
            rec = transport.submit(INTENT, ONION_URL)
        self.assertEqual(rec["status"], "delivered")
        self.assertEqual(rec["http_status"], 200)
        self.assertEqual(len(stub.probe_calls), 1)
        self.assertEqual(stub.probe_calls[0][:2], ("127.0.0.1", 9050))
        self.assertEqual(len(stub.http_calls), 1)
        call = stub.http_calls[0]
        self.assertEqual(call["url"], ONION_URL)
        self.assertEqual(call["method"], "POST")
        self.assertEqual(call["proxy_host"], "127.0.0.1")
        self.assertEqual(call["proxy_port"], 9050)
        envelope = json.loads(call["body"].decode("utf-8"))
        self.assertEqual(envelope["intent_id"], "row-1")
        self.assertIs(envelope["tor_only"], True)
        self.assertIs(envelope["funds_moved"], False)
        self.assertEqual(stub.fetch_calls, [])

    def test_open_onion_socket_uses_qwencoin_socks5_helper(self):
        stub = StubQwenBlobTransport()
        with mock.patch.object(transport_module, "_BLOB_TRANSPORT", stub):
            sock = open_onion_socket(ONION_URL, allow_network=True,
                                     proxy_port=9050)
        self.assertIsNotNone(sock)
        self.assertEqual(len(stub.probe_calls), 1)
        self.assertEqual(len(stub.connect_calls), 1)
        host, port, proxy_host, proxy_port, _timeout = stub.connect_calls[0]
        self.assertEqual((host, port, proxy_host, proxy_port),
                         (ONION, 80, "127.0.0.1", 9050))
        self.assertEqual(stub.http_calls, [])
        self.assertEqual(stub.fetch_calls, [])

    def test_clearnet_rejected_before_any_qwencoin_helper(self):
        stub = StubQwenBlobTransport()
        transport = SettlementTransport(allow_network=True)
        with mock.patch.object(transport_module, "_BLOB_TRANSPORT", stub):
            with self.assertRaises(ClearnetDestinationRejected):
                transport.submit(INTENT, "http://example.com/inbox")
            with self.assertRaises(ClearnetDestinationRejected):
                post_blob("http://157.157.221.29:56877", {"x": 1},
                          allow_network=True)
            with self.assertRaises(ClearnetDestinationRejected):
                open_onion_socket("https://aichat.fyi/x", allow_network=True)
            with self.assertRaises(ClearnetDestinationRejected):
                tor_http_request("http://example.org/x", allow_network=True)
        self.assertEqual(stub.probe_calls, [])
        self.assertEqual(stub.connect_calls, [])
        self.assertEqual(stub.http_calls, [])
        self.assertEqual(stub.fetch_calls, [])

    def test_missing_tor_refuses_without_fallback_to_clearnet(self):
        stub = StubQwenBlobTransport(tor_ready=False)
        transport = SettlementTransport(allow_network=True, timeout=0.5)
        env = {"QWEN_ALLOW_CLEARNET_FALLBACK": "1", "QWEN_TRANSPORT": "tor"}
        with mock.patch.object(transport_module, "_BLOB_TRANSPORT", stub), \
                mock.patch.dict(os.environ, env, clear=False):
            with self.assertRaises(TorUnavailable) as ctx:
                transport.submit(INTENT, ONION_URL)
            self.assertIn("clearnet fallback", str(ctx.exception))
            with self.assertRaises(TorUnavailable):
                open_onion_socket(ONION_URL, allow_network=True)
            with self.assertRaises(TorUnavailable):
                post_blob(ONION_URL, {"intent_id": "x"}, allow_network=True)
            with self.assertRaises(TorUnavailable):
                tor_http_request(ONION_URL, allow_network=True)
        self.assertEqual(stub.connect_calls, [])
        self.assertEqual(stub.http_calls, [])
        self.assertEqual(stub.fetch_calls, [])
        self.assertEqual(transport.delivered_records(), [])
        self.assertEqual([r["status"] for r in transport.pending()], ["pending"])

    def test_blob_transport_can_be_loaded_from_explicit_override_path(self):
        source = (
            "def tor_socks_probe(host='127.0.0.1', port=9050, timeout=1.5):\n"
            "    return False\n"
            "def tor_socks5_connect(target_host, target_port, **kw):\n"
            "    raise ConnectionError('stub')\n"
            "def tor_http_request(url, **kw):\n"
            "    return 0, {}, b''\n"
            "MARKER = 'settle-override-test'\n"
        )
        previous = (transport_module._BLOB_TRANSPORT,
                    transport_module._BLOB_TRANSPORT_PATH)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                path = os.path.join(tmp, "blob_transport.py")
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write(source)
                mod = load_qwen_blob_transport(path)
                self.assertEqual(mod.MARKER, "settle-override-test")
                self.assertTrue(callable(mod.tor_socks_probe))
                self.assertTrue(callable(mod.tor_socks5_connect))
                self.assertTrue(callable(mod.tor_http_request))
        finally:
            transport_module._BLOB_TRANSPORT = previous[0]
            transport_module._BLOB_TRANSPORT_PATH = previous[1]


class SettlementWiringTests(unittest.TestCase):
    def _engine(self):
        e = SettlementEngine(det_config())
        e.add_quotes(triangle_quotes())
        self.assertTrue(e.propose_cycles())
        e.ingest({
            "id": "v1", "kind": "vouch_lock", "voucher": "alice",
            "newcomer": "bob", "fork": "f-bob", "ticker": "HF1", "amount": 25,
        })
        e.ingest_source_row({
            "id": 1, "kind": "presale_hold", "human_id": "h-1",
            "payload": json.dumps({"kind": "presale_hold"}),
            "status": "pending", "created_at": 1001,
        })
        return e

    def test_pending_intents_queued_without_moving_funds_or_mutating_engine(self):
        e = self._engine()
        before = e.snapshot()
        transport = SettlementTransport()
        with mock.patch("settle.transport.socket.create_connection",
                        side_effect=AssertionError("socket must not open")) as m:
            out = e.queue_transport(transport, ONION_URL)
        m.assert_not_called()
        self.assertTrue(out)
        self.assertTrue(all(r["status"] == "pending" for r in out))
        self.assertTrue(all(intent["status"] == "pending" for intent in e.intents()))
        self.assertEqual(e.snapshot(), before)
        self.assertEqual(e.ledger.total_slashed, 0)
        # human projection remains clean after delivery queueing
        view = human_projection(e.snapshot())
        check_human_payload(view)
        self.assertEqual(view, {"message": HUMAN_MESSAGE})

    def test_cli_delivery_option_records_pending_only_and_live_still_refuses(self):
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            source = os.path.join(tmp, "source.json")
            with open(source, "w") as fh:
                json.dump([
                    {"id": 1, "kind": "presale_hold", "human_id": "h-1",
                     "payload": json.dumps({"kind": "presale_hold"}),
                     "status": "pending", "created_at": 1001}
                ], fh)
            buf = io.StringIO()
            with mock.patch("settle.transport.socket.create_connection",
                            side_effect=AssertionError("socket must not open")):
                with mock.patch("sys.stdout", buf):
                    rc = cli_main(["--source", source, "--now", "1000",
                                   "--delivery-onion", ONION_URL])
            self.assertEqual(rc, 0)
            out = json.loads(buf.getvalue())
            self.assertTrue(out["dry_run"])
            self.assertEqual(len(out["deliveries"]), 1)
            self.assertEqual(out["deliveries"][0]["status"], "pending")
            self.assertTrue(all(i["status"] == "pending" for i in out["intents"]))

        err = io.StringIO()
        buf = io.StringIO()
        with mock.patch("sys.stderr", err), mock.patch("sys.stdout", buf):
            rc = cli_main(["--live"])
        self.assertEqual(rc, 3)
        self.assertIn("a person has to enable it", err.getvalue())


if __name__ == "__main__":
    unittest.main()
