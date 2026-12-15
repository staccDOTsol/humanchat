import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from build_forks import build_manifest, label_for_commitment, main


def c(seed):
    return hashlib.sha256(seed.encode()).hexdigest()


class BuildForksTests(unittest.TestCase):
    def test_determinism(self):
        data = [
            {"commitment": c("a"), "created": "2024-01-01", "status": "live"},
            {"commitment": c("b"), "created": "2024-01-02", "status": "minted"},
        ]
        m1 = build_manifest(data, amd_seed_count=2)
        m2 = build_manifest(data, amd_seed_count=2)
        self.assertEqual(m1, m2)
        fork_a = next(f for f in m1["forks"] if f["commitment"] == c("a"))
        self.assertEqual(fork_a["name"], label_for_commitment(c("a"))["name"])
        self.assertEqual(fork_a["ticker"], label_for_commitment(c("a"))["ticker"])

    def test_round_robin_slots(self):
        data = [
            {"commitment": c("a"), "created": "2024-01-01", "status": "live"},
            {"commitment": c("b"), "created": "2024-01-02", "status": "live"},
            {"commitment": c("c"), "created": "2024-01-03", "status": "live"},
        ]
        manifest = build_manifest(data, amd_seed_count=2)
        slots = [f["amd_seed_slot"] for f in manifest["forks"]]
        self.assertEqual(slots, [0, 1, 0])

    def test_delisted_excluded_from_schedule(self):
        data = [
            {"commitment": c("a"), "created": "2024-01-01", "status": "live"},
            {"commitment": c("b"), "created": "2024-01-02", "status": "delisted"},
            {"commitment": c("c"), "created": "2024-01-03", "status": "live"},
        ]
        manifest = build_manifest(data, amd_seed_count=1)
        self.assertEqual(len(manifest["forks"]), 2)
        self.assertEqual(len(manifest["delisted"]), 1)
        self.assertEqual(manifest["delisted"][0]["commitment"], c("b"))
        self.assertNotIn(c("b"), [f["commitment"] for f in manifest["forks"]])

    def test_anyone_can_mine(self):
        data = [{"commitment": c("a"), "created": "2024-01-01", "status": "live"}]
        manifest = build_manifest(data)
        fork = manifest["forks"][0]
        self.assertEqual(fork["mineable_by"], "anyone")
        self.assertEqual(fork["pow"], "sha256d")
        self.assertEqual(fork["merge_parent"], "qwencoin")
        self.assertEqual(fork["aux_parent"], "qwencoin")

    def test_vendor_hashfun_descriptor(self):
        data = [{"commitment": c("a"), "created": "2024-01-01", "status": "live"}]
        manifest = build_manifest(data)
        fork = manifest["forks"][0]
        self.assertEqual(fork["aux_parent"], "qwencoin")
        self.assertIn("descriptor", fork)
        descriptor = fork["descriptor"]
        self.assertIsInstance(descriptor, dict)
        meta = descriptor.get("meta")
        self.assertEqual(meta, c("a"))

    def test_bad_input(self):
        with self.assertRaises(ValueError):
            build_manifest([{"commitment": "not-hex", "created": "2024-01-01", "status": "live"}])
        with self.assertRaises(ValueError):
            build_manifest({"nope": []})
        with self.assertRaises(ValueError):
            build_manifest([{"commitment": c("a"), "created": "2024-01-01", "status": "bogus"}])

    def test_object_with_forks_key(self):
        data = {"forks": [{"commitment": c("a"), "created": "2024-01-01", "status": "live"}]}
        manifest = build_manifest(data)
        self.assertEqual(len(manifest["forks"]), 1)

    def test_cli(self):
        with tempfile.TemporaryDirectory() as td:
            inp = Path(td) / "forks.json"
            out = Path(td) / "manifest.json"
            inp.write_text(json.dumps([
                {"commitment": c("a"), "created": "2024-01-01", "status": "live"},
                {"commitment": c("b"), "created": "2024-01-02", "status": "delisted"},
            ]))
            rc = main(["--input", str(inp), "--out", str(out), "--amd-seeds", "3"])
            self.assertEqual(rc, 0)
            manifest = json.loads(out.read_text())
            self.assertEqual(manifest["amd_seed_count"], 3)
            self.assertEqual(len(manifest["forks"]), 1)
            self.assertEqual(len(manifest["delisted"]), 1)


if __name__ == "__main__":
    unittest.main()
