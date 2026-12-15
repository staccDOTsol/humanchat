import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import humanchat_send as hs  # noqa: E402
import onion_transport as ot  # noqa: E402


class FakeNode:
    def __init__(self):
        self.calls = []

    def _out(self, kind):
        return {"announcement": {"sha256": "ab" * 32, "tor_private": True, "magnet": "magnet:?x"},
                "mailbox_deliveries": [{"ok": True, "via": "tor_onion_mailbox", "status": 200, "url": "x"}]}

    def send_message(self, text, **kw):
        self.calls.append(("message", text, kw))
        return self._out("message")

    def send_attachment(self, path, **kw):
        self.calls.append(("attachment", Path(path).read_bytes(), kw))
        return self._out("attachment")


ONION = "http://" + "a" * 56 + ".onion/graph/onion-inbox"


class HandoffTests(unittest.TestCase):
    def test_tor_down_refuses_everything_without_fallback(self):
        with tempfile.TemporaryDirectory() as d:
            node = FakeNode()
            res = hs.handoff({"items": [{"kind": "message", "text": "hi"}]}, d, tor_ready=False, node=node)
        self.assertFalse(res["clearnet_fallback"])
        self.assertEqual(res["items"][0]["refused"], "tor_unavailable")
        self.assertEqual(node.calls, [])

    def test_message_and_attachment_each_handed_to_bridge(self):
        with tempfile.TemporaryDirectory() as d:
            node = FakeNode()
            res = hs.handoff({"items": [
                {"kind": "message", "text": "hello human"},
                {"kind": "attachment", "mime": "image/png", "content": "data:image/png;base64,aGk="},
            ]}, d, tor_ready=True, node=node, targets=[ONION])
        self.assertEqual([c[0] for c in node.calls], ["message", "attachment"])
        self.assertEqual(node.calls[1][1], b"hi")
        self.assertEqual(node.calls[0][2]["mailbox_urls"], [ONION])
        self.assertTrue(all(i["ok"] for i in res["items"]))
        self.assertNotIn("hello human", json.dumps(res))
        self.assertNotIn("url", json.dumps(res["items"][0]["mailbox_deliveries"]))

    def test_clearnet_mailbox_env_is_refused(self):
        import os
        old = os.environ.get("HUMANCHAT_MAILBOX_URLS")
        os.environ["HUMANCHAT_MAILBOX_URLS"] = "https://example.com/graph/onion-inbox"
        try:
            with self.assertRaises(ot.ClearnetRefused):
                hs.mailbox_targets()
        finally:
            if old is None:
                os.environ.pop("HUMANCHAT_MAILBOX_URLS", None)
            else:
                os.environ["HUMANCHAT_MAILBOX_URLS"] = old

    def test_seed_plan_failure_gives_no_targets_not_clearnet(self):
        def boom():
            raise ot.ClearnetRefused("fell back to clearnet")
        self.assertEqual(hs.mailbox_targets(boom), [])

    def test_clearnet_seed_in_plan_is_dropped(self):
        plan = {"selected_seeds": ["1.2.3.4:8733", "b" * 56 + ".onion:8733"]}
        urls = hs.mailbox_targets(lambda: plan)
        self.assertEqual(len(urls), 1)
        self.assertIn(".onion", urls[0])


if __name__ == "__main__":
    unittest.main()
