#!/usr/bin/env python3
"""Build the humanchat forks manifest from a public forks.json list."""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

COMMITMENT_RE = re.compile(r"^[0-9a-f]{64}$")
VALID_STATUSES = {"minted", "live", "delisted"}
LABEL_PREFIX = b"hashfun-humanfork-label\x00"


def _load_descriptor_fn():
    vendor = Path(__file__).resolve().parent / "vendor"
    vendor_str = str(vendor)
    if vendor_str not in sys.path:
        sys.path.insert(0, vendor_str)
    try:
        from hashfun.humanforks import descriptor_from_commitment  # type: ignore
        return descriptor_from_commitment
    except Exception:
        return None


def validate_commitment(value):
    if not isinstance(value, str) or not COMMITMENT_RE.match(value):
        raise ValueError(f"invalid commitment: {value!r}")
    return value


def label_for_commitment(commitment):
    validate_commitment(commitment)
    digest = hashlib.sha256(LABEL_PREFIX + bytes.fromhex(commitment)).digest()
    hexdigest = digest.hex()
    return {
        "name": "Human Fork " + hexdigest[:12],
        "ticker": "HF" + hexdigest[:8].upper(),
    }


def normalize_input(data):
    if isinstance(data, dict):
        if "forks" not in data:
            raise ValueError("input object must contain key 'forks'")
        data = data["forks"]
    if not isinstance(data, list):
        raise ValueError("input must be a JSON array or an object with key 'forks'")
    return data


def build_manifest(data, amd_seed_count=1):
    if not isinstance(amd_seed_count, int) or amd_seed_count < 1:
        raise ValueError("amd_seed_count must be an integer >= 1")

    entries = normalize_input(data)
    descriptor_fn = _load_descriptor_fn()

    by_commitment = {}
    for raw in entries:
        if not isinstance(raw, dict):
            raise ValueError("each fork entry must be an object")
        commitment = validate_commitment(raw.get("commitment"))
        status = raw.get("status")
        if status not in VALID_STATUSES:
            raise ValueError(f"invalid status for {commitment}: {status!r}")
        created = raw.get("created")
        if not isinstance(created, str) or not re.match(r"^\d{4}-\d{2}-\d{2}$", created):
            raise ValueError(f"invalid created date for {commitment}: {created!r}")

        if commitment in by_commitment:
            # One fork per distinct commitment. Prefer delisted if any duplicate says so.
            existing = by_commitment[commitment]
            if status == "delisted":
                existing["status"] = "delisted"
            continue

        by_commitment[commitment] = {
            "commitment": commitment,
            "created": created,
            "status": status,
        }

    mineable = sorted(
        (e for e in by_commitment.values() if e["status"] != "delisted"),
        key=lambda e: e["commitment"],
    )

    forks = []
    for index, entry in enumerate(mineable):
        commitment = entry["commitment"]
        labels = label_for_commitment(commitment)
        fork = {
            "commitment": commitment,
            "created": entry["created"],
            "status": entry["status"],
            "name": labels["name"],
            "ticker": labels["ticker"],
            "pow": "sha256d",
            "merge_parent": "qwencoin",
            "aux_parent": "qwencoin",
            "mineable_by": "anyone",
            "amd_seed_slot": index % amd_seed_count,
        }
        if descriptor_fn is not None:
            try:
                fork["descriptor"] = descriptor_fn(commitment).to_json()
            except Exception:
                pass
        forks.append(fork)

    delisted = []
    for entry in sorted(
        (e for e in by_commitment.values() if e["status"] == "delisted"),
        key=lambda e: e["commitment"],
    ):
        commitment = entry["commitment"]
        labels = label_for_commitment(commitment)
        delisted.append({
            "commitment": commitment,
            "created": entry["created"],
            "status": "delisted",
            "name": labels["name"],
            "ticker": labels["ticker"],
        })

    return {
        "schema": "hashfun-humanfork-manifest-v1",
        "amd_seed_count": amd_seed_count,
        "forks": forks,
        "delisted": delisted,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description="Build humanchat forks manifest")
    parser.add_argument("--input", required=True, help="Path to forks.json")
    parser.add_argument("--out", required=True, help="Path to output manifest.json")
    parser.add_argument("--amd-seeds", type=int, default=1, help="Number of AMD seed slots (>= 1)")
    args = parser.parse_args(argv)

    if args.amd_seeds < 1:
        parser.error("--amd-seeds must be >= 1")

    try:
        with open(args.input, "r", encoding="utf-8") as f:
            data = json.load(f)
        manifest = build_manifest(data, amd_seed_count=args.amd_seeds)
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2, sort_keys=True)
        f.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
