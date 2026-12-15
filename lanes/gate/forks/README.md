# Humanchat Forks Lane

Builds a deterministic manifest of humanchat forks from the public `GET /forks.json` list.

## Rules

- One silent SHA-256 qwencoin fork per proven human commitment.
- Merge-mined with qwencoin as both merge parent and aux parent.
- Anyone (human or agent) can mine every fork (`mineable_by: "anyone"`).
- Delisted commitments are recorded in `delisted` and excluded from the mining schedule.
- Labels are deterministic:
  - `digest = sha256(b"hashfun-humanfork-label\x00" + bytes.fromhex(commitment))`
  - `name = "Human Fork " + digest.hex()[:12]`
  - `ticker = "HF" + digest.hex()[:8].upper()`
- AMD seeds are assigned round-robin over mineable forks sorted by commitment: `amd_seed_slot = index % amd_seed_count`.

## Usage

```bash
python3 forks/build_forks.py --input forks.json --out forks/manifest.json [--amd-seeds N]
```

`--amd-seeds` defaults to `1` and must be `>= 1`.

## Input

A JSON array of `{commitment, created, status}` objects, or an object with key `forks` containing that array. `commitment` must be 64 lowercase hex characters. `status` is `minted`, `live`, or `delisted`.

## Tests

```bash
cd forks && python3 -m unittest test_build_forks.py
```
