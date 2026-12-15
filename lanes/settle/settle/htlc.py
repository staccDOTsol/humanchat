"""SHA-256 hash time-locked contracts (HTLCs) used by settlement plans.

The witness script is the same shape as hashfun's P2WSH HTLC (see
``ref/htlc.py``), only the hash is SHA-256 and all arithmetic here is
standard-library Python:

    OP_IF
        OP_SIZE 32 OP_EQUALVERIFY OP_SHA256 <secret_hash> OP_EQUALVERIFY
        <recipient_pub>
    OP_ELSE
        <locktime> OP_CHECKLOCKTIMEVERIFY OP_DROP <refund_pub>
    OP_ENDIF
    OP_CHECKSIG

A redeem spends the IF branch with the 32-byte secret; a refund spends the
ELSE branch only once the chain's time reaches ``locktime``.  The OP_SIZE
check pins the secret to 32 bytes on every chain, so one secret can never be
accepted at a different size on another leg.
"""

from __future__ import annotations

import hashlib
import secrets
import struct
from dataclasses import dataclass
from typing import Iterator, Optional, Tuple

OP_0 = 0x00
OP_IF = 0x63
OP_ELSE = 0x67
OP_ENDIF = 0x68
OP_DROP = 0x75
OP_SIZE = 0x82
OP_EQUALVERIFY = 0x88
OP_SHA256 = 0xA8
OP_CHECKSIG = 0xAC
OP_CHECKLOCKTIMEVERIFY = 0xB1

SECRET_LEN = 32
PUBKEY_LEN = 33


def sha256(data: bytes) -> bytes:
    """SHA-256 digest as 32 raw bytes."""
    return hashlib.sha256(data).digest()


def new_secret() -> Tuple[bytes, bytes]:
    """Return ``(secret, sha256(secret))`` with a fresh 32-byte secret."""
    secret = secrets.token_bytes(SECRET_LEN)
    return secret, sha256(secret)


def secret_for(label: str) -> Tuple[bytes, bytes]:
    """Deterministic secret derivation for tests / reproducible dry runs.

    Production callers should use :func:`new_secret` (CSPRNG) or inject a
    secret factory; this helper exists so tests can replay plans exactly.
    """
    secret = sha256(b"settle-test-secret\0" + label.encode("utf-8"))
    return secret, sha256(secret)


def party_pubkey(party: str) -> bytes:
    """Opaque 33-byte key commitment for a party label.

    The simulated chain never needs ECDSA signatures; it checks that the
    claiming party's key commitment equals the contract's recipient key and
    that the refunding party's commitment equals the refund key.  A real
    chain would use a compressed secp256k1 public key here instead.
    """
    return b"\x02" + sha256(b"settle-party-key\0" + party.encode("utf-8"))


def push(data: bytes) -> bytes:
    n = len(data)
    if n < 0x4C:
        return bytes([n]) + data
    if n <= 0xFF:
        return b"\x4C" + bytes([n]) + data
    if n <= 0xFFFF:
        return b"\x4D" + struct.pack("<H", n) + data
    return b"\x4E" + struct.pack("<I", n) + data


def script_num(n: int) -> bytes:
    """Minimal CScriptNum encoding (sign bit in the top byte)."""
    if n == 0:
        return b""
    neg, a = n < 0, abs(n)
    out = bytearray()
    while a:
        out.append(a & 0xFF)
        a >>= 8
    if out[-1] & 0x80:
        out.append(0x80 if neg else 0)
    elif neg:
        out[-1] |= 0x80
    return bytes(out)


def push_int(n: int) -> bytes:
    """Minimal push of a script integer (OP_0..OP_16 or data push)."""
    if n == 0:
        return bytes([OP_0])
    if n == -1 or 1 <= n <= 16:
        return bytes([0x50 + n])
    return push(script_num(n))


def parse_script(script: bytes) -> Iterator[Tuple[int, Optional[bytes]]]:
    """Yield ``(opcode, pushed_data_or_None)`` for each operation."""
    i = 0
    while i < len(script):
        op = script[i]
        i += 1
        if 1 <= op < 0x4C:
            data = script[i:i + op]
            i += op
            yield op, data
        elif op == 0x4C:
            n = script[i]
            yield op, script[i + 1:i + 1 + n]
            i += 1 + n
        elif op == 0x4D:
            n = struct.unpack("<H", script[i:i + 2])[0]
            yield op, script[i + 2:i + 2 + n]
            i += 2 + n
        elif op == 0x4E:
            n = struct.unpack("<I", script[i:i + 4])[0]
            yield op, script[i + 4:i + 4 + n]
            i += 4 + n
        else:
            yield op, None


def p2wsh_script(witness_script: bytes) -> bytes:
    """P2WSH output script: OP_0 <sha256(witness_script)>."""
    return b"\x00\x20" + sha256(witness_script)


@dataclass(frozen=True)
class Contract:
    secret_hash: bytes
    recipient_pub: bytes
    refund_pub: bytes
    locktime: int

    def __post_init__(self) -> None:
        if not isinstance(self.secret_hash, bytes) or len(self.secret_hash) != SECRET_LEN:
            raise ValueError("secret_hash must be 32 bytes")
        if not isinstance(self.recipient_pub, bytes) or len(self.recipient_pub) != PUBKEY_LEN:
            raise ValueError("recipient_pub must be 33 bytes")
        if not isinstance(self.refund_pub, bytes) or len(self.refund_pub) != PUBKEY_LEN:
            raise ValueError("refund_pub must be 33 bytes")
        if isinstance(self.locktime, bool) or not isinstance(self.locktime, int) or self.locktime < 0:
            raise ValueError("locktime must be a non-negative integer")

    def script(self) -> bytes:
        return (
            bytes([OP_IF, OP_SIZE]) + push_int(SECRET_LEN)
            + bytes([OP_EQUALVERIFY, OP_SHA256]) + push(self.secret_hash)
            + bytes([OP_EQUALVERIFY]) + push(self.recipient_pub)
            + bytes([OP_ELSE]) + push_int(self.locktime)
            + bytes([OP_CHECKLOCKTIMEVERIFY, OP_DROP]) + push(self.refund_pub)
            + bytes([OP_ENDIF, OP_CHECKSIG])
        )

    def script_pubkey(self) -> bytes:
        return p2wsh_script(self.script())

    def script_hex(self) -> str:
        return self.script().hex()

    def script_pubkey_hex(self) -> str:
        return self.script_pubkey().hex()

    def redeem(self, secret: bytes) -> bool:
        """True iff ``secret`` is exactly 32 bytes and opens this hashlock."""
        return isinstance(secret, bytes) and len(secret) == SECRET_LEN and sha256(secret) == self.secret_hash

    def can_refund(self, chain_time: int) -> bool:
        return chain_time >= self.locktime

    @classmethod
    def parse(cls, script: bytes) -> "Contract":
        ops = list(parse_script(script))
        try:
            shape = [op for op, _ in ops]
            if (shape[0], shape[1], shape[3], shape[4], shape[6], shape[8]) != (
                OP_IF, OP_SIZE, OP_EQUALVERIFY, OP_SHA256, OP_EQUALVERIFY, OP_ELSE
            ):
                raise ValueError
            if shape[2] != 0x01 or ops[2][1] != bytes([SECRET_LEN]):
                raise ValueError
            if shape[10] != OP_CHECKLOCKTIMEVERIFY or shape[11] != OP_DROP:
                raise ValueError
            if shape[13] != OP_ENDIF or shape[14] != OP_CHECKSIG or len(ops) != 15:
                raise ValueError
            h, recipient_pub = ops[5][1], ops[7][1]
            lt_op, lt_data = ops[9]
            if lt_data is None:
                if lt_op == OP_0:
                    locktime = 0
                elif 0x51 <= lt_op <= 0x60:
                    locktime = lt_op - 0x50
                else:
                    raise ValueError
            else:
                if not lt_data:
                    raise ValueError
                locktime = int.from_bytes(lt_data, "little")
            refund_pub = ops[12][1]
            if h is None or len(h) != SECRET_LEN:
                raise ValueError
            if recipient_pub is None or len(recipient_pub) != PUBKEY_LEN:
                raise ValueError
            if refund_pub is None or len(refund_pub) != PUBKEY_LEN:
                raise ValueError
        except (ValueError, IndexError, TypeError):
            raise ValueError("not a settle SHA-256 HTLC script")
        c = cls(h, recipient_pub, refund_pub, locktime)
        if c.script() != script:
            raise ValueError("non-canonical HTLC script")
        return c
