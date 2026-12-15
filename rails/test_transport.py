"""Small policy tests for the humanchat rails transport."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import transport  # noqa: E402


class TransportPolicyTest(unittest.TestCase):
    def test_tor_ready_uses_tor(self) -> None:
        chosen = transport.choose_transport(platform="linux", tor_ready=True)
        self.assertEqual(chosen["transport"], "tor")
        self.assertTrue(chosen["tor"])
        self.assertFalse(chosen["clearnet_fallback"])
        self.assertFalse(chosen["allow_clearnet_webseeds"])
        self.assertFalse(chosen["allow_clearnet_peers"])
        self.assertEqual(chosen["socks"], "socks5h://127.0.0.1:9050")
        self.assertEqual(chosen["rails"], "qwencoin.blob_transport")

    def test_missing_tor_refuses_clearnet(self) -> None:
        with self.assertRaises(transport.ClearnetRefused):
            transport.choose_transport(platform="linux", tor_ready=False)
        with mock.patch.object(transport, "tor_socks_ready", return_value=False):
            with self.assertRaises(transport.ClearnetRefused):
                transport.choose_transport(platform="macos")

    def test_ios_is_proxy_with_warning(self) -> None:
        chosen = transport.choose_transport(platform="ios", tor_ready=True)
        self.assertEqual(chosen["transport"], "proxy")
        self.assertFalse(chosen["tor"])
        self.assertFalse(chosen["clearnet_fallback"])
        self.assertEqual(
            chosen["warning"],
            "This website is a proxy, not ideal, convenience only. "
            "If you care, download the app.",
        )

    def test_tor_probe_delegates_to_qwencoin_blob_transport(self) -> None:
        fake_module = mock.Mock()
        fake_module.tor_socks_probe.return_value = True
        with mock.patch.object(transport, "load_blob_transport", return_value=fake_module):
            self.assertTrue(transport.tor_socks_ready())
        fake_module.tor_socks_probe.assert_called_once_with(
            host="127.0.0.1", port=9050, timeout=1.5
        )


if __name__ == "__main__":
    unittest.main()
