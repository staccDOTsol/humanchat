import unittest

from settle.htlc import (
    Contract, OP_CHECKLOCKTIMEVERIFY, OP_SHA256, new_secret, p2wsh_script,
    party_pubkey, secret_for, sha256,
)
from settle.schema import validate_row


class HTLCTests(unittest.TestCase):
    def test_sha256_secret_roundtrip(self):
        secret, h = new_secret()
        self.assertEqual(len(secret), 32)
        self.assertEqual(sha256(secret), h)
        c = Contract(h, party_pubkey("bob"), party_pubkey("alice"), 2000)
        self.assertTrue(c.redeem(secret))
        self.assertFalse(c.redeem(secret[::-1]))
        self.assertFalse(c.redeem(b"short"))
        self.assertEqual(c.script(), Contract.parse(c.script()).script())

    def test_deterministic_secret_helper(self):
        s1, h1 = secret_for("x")
        s2, h2 = secret_for("x")
        self.assertEqual((s1, h1), (s2, h2))
        self.assertNotEqual(s1, secret_for("y")[0])
        self.assertEqual(sha256(s1), h1)

    def test_script_contains_sha256_and_locktime_and_parses(self):
        secret, h = secret_for("script")
        c = Contract(h, party_pubkey("recipient"), party_pubkey("refunder"), 123456)
        script = c.script()
        self.assertIn(bytes([OP_SHA256]), script)
        self.assertIn(bytes([OP_CHECKLOCKTIMEVERIFY]), script)
        self.assertEqual(c.script_pubkey(), p2wsh_script(script))
        parsed = Contract.parse(script)
        self.assertEqual(parsed, c)

    def test_parse_rejects_tampered_script(self):
        secret, h = secret_for("tamper")
        c = Contract(h, party_pubkey("r"), party_pubkey("f"), 100)
        script = bytearray(c.script())
        # Flipping a hashlock byte yields another canonical HTLC, but a different hashlock.
        idx = script.find(h)
        self.assertGreater(idx, 0)
        tampered = bytearray(script)
        tampered[idx] ^= 0x01
        parsed = Contract.parse(bytes(tampered))
        self.assertNotEqual(parsed.secret_hash, h)
        # Breaking the canonical script shape/opcodes is rejected.
        bad = bytearray(c.script())
        bad[0] = 0x67  # OP_ELSE where OP_IF belongs
        with self.assertRaises(ValueError):
            Contract.parse(bytes(bad))
        with self.assertRaises(ValueError):
            Contract.parse(b"garbage")
        with self.assertRaises(ValueError):
            Contract(h, b"short", party_pubkey("f"), 100)
        with self.assertRaises(ValueError):
            Contract(b"x" * 31, party_pubkey("r"), party_pubkey("f"), 100)

    def test_refund_only_at_locktime(self):
        _, h = secret_for("refund")
        c = Contract(h, party_pubkey("r"), party_pubkey("f"), 500)
        self.assertFalse(c.can_refund(499))
        self.assertTrue(c.can_refund(500))
        self.assertTrue(c.can_refund(501))

    def test_small_and_large_locktimes_roundtrip(self):
        _, h = secret_for("lt")
        for lt in (0, 1, 16, 17, 127, 128, 500_000_000, 1_700_000_000):
            c = Contract(h, party_pubkey("r"), party_pubkey("f"), lt)
            self.assertEqual(Contract.parse(c.script()).locktime, lt)


class SchemaValidationTests(unittest.TestCase):
    def test_valid_rows(self):
        row = validate_row({
            "id": "r1", "kind": "vouch_lock", "voucher": "a", "newcomer": "b",
            "fork": "f1", "ticker": "HF1", "amount": 25, "ts": 5,
        })
        self.assertEqual(row["amount"], 25)
        pp = validate_row({"id": "r2", "kind": "prover_pay", "prover": "p", "asset": "QWEN", "amount": 10})
        self.assertEqual(pp["payer"], "treasury")
        self.assertEqual(pp["chain"], "qwen")
        self.assertEqual(pp["lock_seconds"], 86400)
        dl = validate_row({"id": "r3", "kind": "fork_delisted", "fork": "f1", "ticker": "HF1"})
        self.assertEqual(dl["ticker"], "HF1")

    def test_rejects_bad_rows(self):
        base = {"id": "r1", "kind": "vouch_lock", "voucher": "a", "newcomer": "b",
                "fork": "f1", "ticker": "HF1", "amount": 25}
        bads = [
            {**base, "kind": "nope"},
            {**base, "amount": 0},
            {**base, "amount": -1},
            {**base, "amount": True},
            {**base, "amount": 1.5},
            {**base, "amount": "25"},
            {**base, "ticker": "hf1"},
            {**base, "extra": 1},
            {k: v for k, v in base.items() if k != "voucher"},
            {**base, "ts": -1},
            {**base, "id": ""},
            {"id": "x", "kind": "prover_pay", "prover": "p", "asset": "QWEN", "amount": 1, "lock_seconds": 5},
            {"id": "x", "kind": "prover_pay", "prover": "p", "asset": "BAD TICKER", "amount": 1},
            {"id": "x", "kind": "fork_delisted", "fork": "f"},
            ["not", "an", "object"],
        ]
        for b in bads:
            with self.subTest(b=b):
                from settle.schema import SchemaError
                with self.assertRaises(SchemaError):
                    validate_row(b)


if __name__ == "__main__":
    unittest.main()
