"""Deterministic SHA-256 generation for backtest reports.

The fingerprint is computed over the canonical JSON representation defined in
:mod:`blockchain.schemas.backtest_schema`. The result is a 64-character
lowercase hexadecimal digest, matching the ``bytes32`` value stored on chain.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Mapping

from blockchain.schemas.backtest_schema import canonicalize_report, split_report

__all__ = [
    "canonical_json_bytes",
    "compute_report_hash",
    "compute_public_hash",
    "compute_private_commitment",
    "normalize_result_hash",
    "result_hash_to_bytes32",
    "sha256_file",
    "sha256_hex",
]

_HASH_CHARS = frozenset("0123456789abcdef")


def canonical_json_bytes(payload: Mapping[str, Any]) -> bytes:
    """Serialize a canonical payload deterministically.

    Keys are sorted, separators contain no whitespace and non-ASCII text is
    emitted as UTF-8. The report schema stores every numeric leaf as a string,
    so ``json.dumps`` cannot introduce float formatting differences.
    """

    text = json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )
    return text.encode("utf-8")


def sha256_hex(data: bytes) -> str:
    """Return the lowercase hexadecimal SHA-256 digest of ``data``."""

    return hashlib.sha256(data).hexdigest()


def compute_report_hash(report: Mapping[str, Any]) -> str:
    """Validate, canonicalize and hash a backtest report."""

    canonical = canonicalize_report(report)
    return sha256_hex(canonical_json_bytes(canonical))


def compute_public_hash(report: Mapping[str, Any]) -> str:
    """Hash only the public half of a report (summary + daily equity).

    This is the value a seeker can independently recompute from the public
    report stored in the shared database, without ever seeing the strategy
    config or trade fills.
    """

    public, _ = split_report(report)
    return sha256_hex(canonical_json_bytes(public))


def compute_private_commitment(report: Mapping[str, Any]) -> str:
    """Commit to the private half (config + trade fills) without revealing it.

    Only this hash goes on chain; the private plaintext never leaves the
    provider's machine unless the provider chooses to reveal it for a dispute.
    """

    _, private = split_report(report)
    return sha256_hex(canonical_json_bytes(private))


def sha256_file(path: str | Path) -> str:
    """Return the SHA-256 digest of a file without loading it all into memory."""

    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def normalize_result_hash(value: str | bytes | bytearray) -> str:
    """Return a 64-character lowercase hex digest.

    Accepts ``0x``-prefixed or bare hex strings and raw 32-byte values, so the
    same helper works for CLI input, JSON output and Web3 ``bytes32`` results.
    """

    if isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
        if len(raw) != 32:
            raise ValueError("result hash must be 32 bytes")
        return raw.hex()

    if not isinstance(value, str):
        raise TypeError("result hash must be a string or bytes")

    text = value.strip().lower()
    if text.startswith("0x"):
        text = text[2:]
    if len(text) != 64 or any(character not in _HASH_CHARS for character in text):
        raise ValueError("result hash must be a 32-byte SHA-256 hex digest")
    return text


def result_hash_to_bytes32(value: str | bytes | bytearray) -> bytes:
    """Convert a result hash into the raw 32 bytes expected by Solidity."""

    return bytes.fromhex(normalize_result_hash(value))
