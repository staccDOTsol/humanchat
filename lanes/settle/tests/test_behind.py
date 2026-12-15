import json
import unittest

from settle import (
    FORBIDDEN_CHAIN_TERMS, FORBIDDEN_HUMAN_TERMS, HUMAN_MESSAGE,
    HumanVisibilityError, PlannerConfig, SettlementEngine, assert_human_safe,
    check_human_payload, human_projection, project_for_human,
)
from settle.planner import PlannerConfig as _PC
from tests.helpers import det_config, triangle_quotes


def _forbidden_tokens(text):
    low = text.lower()
    found = []
    for term in FORBIDDEN_HUMAN_TERMS:
        for form in (term, term + "s", term + "es"):
            if form in low:
                found.append(form)
    # "address" plural / "prices" etc. caught via simple stem-insensitive scan.
    for form in ("token", "wallet", "price", "chain", "swap", "ticker",
                 "secret", "plan", "quote", "htlc", "address", "txid",
                 "bridge", "ordinal", "inscription"):
        stem = form[:-1] if form.endswith("s") else form
        import re
        if re.search(rf"\b{re.escape(stem)}(?:s|es)?\b", low):
            found.append(stem)
    return sorted(set(found))


class HumanProjectionTests(unittest.TestCase):
    def assert_clean(self, payload):
        check_human_payload(payload)
        assert_human_safe(payload)
        serialized = json.dumps(payload, sort_keys=True)
        self.assertEqual(_forbidden_tokens(serialized), [], serialized)
        self.assertIsInstance(payload, (dict, list))
        if isinstance(payload, dict):
            self.assertIn(payload, ({}, {"message": HUMAN_MESSAGE}))

    def test_clean_projection_before_any_state(self):
        self.assert_clean(human_projection())
        self.assert_clean(human_projection(None))
        self.assert_clean(project_for_human())

    def test_projection_stays_clean_after_delist_slash_presale_and_cycles(self):
        engine = SettlementEngine(det_config())
        engine.add_quotes(triangle_quotes())
        self.assertTrue(engine.propose_cycles())
        self.assert_clean(human_projection(engine.snapshot()))
        self.assert_clean(human_projection(engine))

        # vouch lock + slash
        engine.ingest({
            "id": "v1", "kind": "vouch_lock", "voucher": "alice",
            "newcomer": "bob", "fork": "f-bob", "ticker": "HF1", "amount": 25,
        })
        self.assert_clean(human_projection(engine.snapshot()))
        engine.ingest({
            "id": "s1", "kind": "slash", "voucher": "alice",
            "newcomer": "bob", "fork": "f-bob", "ticker": "HF1", "amount": 25,
        })
        self.assert_clean(human_projection(engine.snapshot()))

        # real humanchat presale hold row (pending intent only)
        engine.ingest_source_row({
            "id": 1, "kind": "presale_hold", "human_id": "h-1",
            "payload": json.dumps({"kind": "presale_hold"}),
            "status": "pending", "created_at": 1001,
        })
        self.assert_clean(human_projection(engine.snapshot()))
        self.assert_clean(human_projection(engine.intents()))

        # fork delist removes quotes/plans and forfeits holdings
        engine.ingest({"id": "d1", "kind": "fork_delisted", "fork": "f-bob", "ticker": "HF2"})
        self.assert_clean(human_projection(engine.snapshot()))
        self.assert_clean(human_projection(engine.plans))
        self.assertEqual(engine.propose_cycles(), [])
        self.assert_clean(human_projection(engine.snapshot()))

        # parity cycles again on another engine/book (delisted ticker stays gone)
        fresh = SettlementEngine(det_config())
        fresh.add_quotes(triangle_quotes(mult=3))
        self.assertTrue(fresh.propose_cycles())
        self.assert_clean(human_projection(fresh.snapshot()))

    def test_projection_is_empty_or_single_handled_notice(self):
        for state in (None, {}, {"plans": [1, 2]}, ["anything"], 42):
            payload = human_projection(state)
            self.assertIn(payload, ({}, {"message": HUMAN_MESSAGE}))
            self.assertEqual(payload.get("message", HUMAN_MESSAGE), HUMAN_MESSAGE)
            self.assertEqual(_forbidden_tokens(json.dumps(payload)), [])

    def test_checker_rejects_every_forbidden_term_in_keys_and_values(self):
        for term in FORBIDDEN_HUMAN_TERMS:
            with self.subTest(term=term, where="key"):
                with self.assertRaises(HumanVisibilityError):
                    check_human_payload({term: "ok"})
            with self.subTest(term=term, where="value"):
                with self.assertRaises(HumanVisibilityError):
                    check_human_payload({"message": f"the {term} is hidden"})
            with self.subTest(term=term, where="plural"):
                with self.assertRaises(HumanVisibilityError):
                    check_human_payload({"note": f"many {term}s"})
            with self.subTest(term=term, where="nested"):
                with self.assertRaises(HumanVisibilityError):
                    check_human_payload({"rows": [{"label": f"my {term.upper()}"}]})

    def test_checker_rejects_common_disguised_fields_and_amounts(self):
        bad_payloads = [
            {"tx_id": "abc"},
            {"txId": "abc"},
            {"tokenAddress": "x"},
            {"wallet_address": "x"},
            {"amount": 5},
            {"sats": 1000},
            {"nested": {"value": 0}},
            {"nested": [1, 2, 3]},
            {"message": "Settlement moved 25"},
            {"message": "HTLC settled"},
            {"note": "ordinals"},
            {"note": "Inscriptions"},
            {"note": "token1"},
            {1: "numeric key"},
        ]
        for payload in bad_payloads:
            with self.subTest(payload=payload):
                with self.assertRaises(HumanVisibilityError):
                    check_human_payload(payload)
        with self.assertRaises(HumanVisibilityError):
            check_human_payload(b"raw bytes")

    def test_checker_accepts_clean_payloads(self):
        self.assertEqual(check_human_payload({}), {})
        self.assertEqual(check_human_payload({"message": HUMAN_MESSAGE}),
                         {"message": HUMAN_MESSAGE})
        self.assertEqual(check_human_payload({"ok": True, "message": "Handled behind the scenes"}),
                         {"ok": True, "message": "Handled behind the scenes"})
        self.assertEqual(check_human_payload([]), [])

    def test_checker_rejects_chain_and_asset_names(self):
        bad_messages = [
            "your BTC is ready",
            "qwencoin",
            "bitcoin",
            "Qwen",
            "QWEN",
            "bitcoin cash",
            "Bitcoin SV",
            "LTC settlement",
            "DOGE moved",
            "DASH ready",
            "eCash done",
            "QTUM settled",
            "Namecoin",
            "Peercoin",
            "DigiByte",
            "Syscoin",
            "Feathercoin",
            "Viacoin",
            "your sats arrived",
            "USDC",
            "SOL",
        ]
        for message in bad_messages:
            with self.subTest(message=message, where="value"):
                with self.assertRaises(HumanVisibilityError):
                    check_human_payload({"message": message})
        for term in FORBIDDEN_CHAIN_TERMS:
            with self.subTest(term=term, where="key"):
                with self.assertRaises(HumanVisibilityError):
                    check_human_payload({term: "ok"})
            with self.subTest(term=term, where="nested"):
                with self.assertRaises(HumanVisibilityError):
                    check_human_payload({"rows": [{"label": f"many {term}s"}]})
        # The one safe human projection stays accepted.
        self.assertEqual(
            check_human_payload({"message": HUMAN_MESSAGE}),
            {"message": HUMAN_MESSAGE},
        )


if __name__ == "__main__":
    unittest.main()
