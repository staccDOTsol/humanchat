#!/usr/bin/env python3
"""Hand one humanchat chat message or attachment to the torrent+Tor bridge.

Called by the desktop app (apps/desktop/src/main/chatbridge.js) when a chat
message or feed post is sent. Reads one JSON object on stdin:

    {"items": [{"kind": "message", "text": "..."},
               {"kind": "attachment", "mime": "image/png", "content": "data:...;base64,..."}]}

Each item becomes its own private=1 torrent (qwencoin_rails_bridge.HumanchatQwencoinNode)
announced to qwencoin onion mailboxes over Tor. Policy:

  * Tor only. If local Tor SOCKS is not ready the item is refused; there is no
    clearnet fallback and no clearnet seed is ever dialed.
  * This never starts Tor, never touches the Tor control port, never reads a
    Tor cookie or key, and never creates an onion service. The publisher onion
    must already be known (HUMANCHAT_PUBLISHER_ONION or an existing
    onion_state.json); otherwise the item is refused.
  * Message text and attachment bytes are never printed. Output is a short
    JSON status with hashes only.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import onion_transport as ot  # noqa: E402
import qwencoin_rails_bridge as qb  # noqa: E402

MAX_ITEMS = 16
MAX_ITEM_BYTES = 8 * 1024 * 1024


def _decode_content(content: str) -> bytes:
    text = str(content or "")
    if text.startswith("data:") and "," in text:
        head, data = text.split(",", 1)
        if head.endswith(";base64"):
            return base64.b64decode(data, validate=False)
        from urllib.parse import unquote_to_bytes
        return unquote_to_bytes(data)
    return text.encode("utf-8")


def mailbox_targets(seed_plan_fn=qb.humanchat_seed_plan) -> list:
    """Onion mailbox URLs: HUMANCHAT_MAILBOX_URLS, else qwencoin's Tor-only onion seeds."""
    env = [u.strip() for u in os.environ.get("HUMANCHAT_MAILBOX_URLS", "").split(",") if u.strip()]
    if env:
        return [qb.normalize_mailbox_target(u) for u in env]
    try:
        plan = seed_plan_fn()
    except Exception:
        return []
    out = []
    for seed in plan.get("selected_seeds") or []:
        try:
            out.append(qb.mailbox_url_for_onion(seed))
        except Exception:
            continue
    return out


def _safe_delivery(d: dict) -> dict:
    return {k: d.get(k) for k in ("ok", "via", "status") if k in d}


def _discard_plaintext(payloads: Path, before: dict, fp) -> None:
    """A refused item must not leave its plaintext on disk."""
    try:
        if payloads.is_dir():
            for f in payloads.glob("*"):
                if before.get(f) != f.stat().st_mtime_ns:
                    f.unlink(missing_ok=True)
        if fp is not None:
            Path(fp).unlink(missing_ok=True)
    except OSError:
        pass


def handoff(payload: dict, state_dir, *, tor_ready=None, node=None, targets=None) -> dict:
    items = list((payload or {}).get("items") or [])[:MAX_ITEMS]
    tr = ot.tor_socks_ready() if tor_ready is None else bool(tor_ready)
    result = {"schema": "humanchat-rails-handoff/1", "tor_ready": tr, "clearnet_fallback": False, "items": []}
    if not items:
        return result
    if not tr:
        for it in items:
            result["items"].append({"kind": str(it.get("kind")), "ok": False, "refused": "tor_unavailable"})
        return result
    state = Path(state_dir)
    if node is None:
        node = qb.HumanchatQwencoinNode(state, tor_ready=tr, trace_path=state / "egress-trace.jsonl")
    urls = mailbox_targets() if targets is None else list(targets)
    out_dir = state / "outgoing"
    payloads = state / "payloads"
    for idx, it in enumerate(items):
        kind = str(it.get("kind") or "")
        entry = {"kind": kind, "ok": False}
        before = {f: f.stat().st_mtime_ns for f in payloads.glob("*")} if payloads.is_dir() else {}
        fp = None
        try:
            if kind == "message":
                text = str(it.get("text") or "")
                if not text.strip():
                    raise ValueError("empty message")
                if len(text.encode("utf-8")) > MAX_ITEM_BYTES:
                    raise ValueError("message too large")
                sent = node.send_message(text, mailbox_urls=urls, tor_ready=tr)
            elif kind == "attachment":
                data = _decode_content(it.get("content"))
                if not data or len(data) > MAX_ITEM_BYTES:
                    raise ValueError("attachment empty or too large")
                out_dir.mkdir(parents=True, exist_ok=True)
                digest = hashlib.sha256(data).hexdigest()
                fp = out_dir / f"att-{digest[:24]}"
                fp.write_bytes(data)
                sent = node.send_attachment(fp, mailbox_urls=urls, tor_ready=tr)
            else:
                raise ValueError("unknown item kind")
            ann = sent.get("announcement") or {}
            entry.update({
                "ok": True,
                "sha256": ann.get("sha256"),
                "tor_private": bool(ann.get("tor_private")),
                "magnet_set": bool(ann.get("magnet")),
                "mailbox_targets": len(urls),
                "mailbox_deliveries": [_safe_delivery(d) for d in sent.get("mailbox_deliveries") or []],
            })
        except ot.ClearnetRefused as exc:
            entry["refused"] = type(exc).__name__
        except Exception as exc:  # report the class only; never echo content
            entry["error"] = type(exc).__name__
        if not entry["ok"]:
            _discard_plaintext(payloads, before, fp)
        result["items"].append(entry)
    return result


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="humanchat_send")
    ap.add_argument("--state-dir", required=True)
    args = ap.parse_args(argv)
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        print(json.dumps({"ok": False, "error": "bad-json"}))
        return 2
    print(json.dumps(handoff(payload, args.state_dir), sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
