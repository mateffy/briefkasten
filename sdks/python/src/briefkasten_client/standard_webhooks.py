"""Standard Webhooks (https://www.standardwebhooks.com, the spec at
https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md): what
a briefkasten gateway signs a push delivery to your app with, and what you verify it with here.

- The headers: ``webhook-id`` (the same on every attempt), ``webhook-timestamp`` (unix seconds)
  and ``webhook-signature``, a space-separated list of signatures, so a key can be rotated
  without a gap: the delivery is signed with every active key.
- Symmetric (``v1``): HMAC-SHA256 over ``<id>.<timestamp>.<payload>``, keyed with the bytes after
  ``whsec_``, base64.
- Asymmetric (``v2a``): Ed25519 over the SHA-256 of ``<endpoint id>.<id>.<timestamp>.<payload>``,
  verified with the ``whpk_`` public key and the endpoint id the producer shared. ``v1a`` (Ed25519
  over the content itself, no endpoint id) is what the spec defined before: it is verified, never
  produced.
- The timestamp must be within five minutes of now, either way; the id is the idempotency key.
- Endpoint verification (the spec's extension): a ``webhook-challenge`` is answered with
  ``webhook-challenge-response``, an HMAC with a key derived from the endpoint's key.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import math
import re
import time
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Literal

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

__all__ = [
    "WEBHOOK_CHALLENGE",
    "WEBHOOK_CHALLENGE_RESPONSE",
    "WEBHOOK_ID",
    "WEBHOOK_SIGNATURE",
    "WEBHOOK_TIMESTAMP",
    "WEBHOOK_TOLERANCE_SECONDS",
    "EndpointKey",
    "EndpointPublicKey",
    "EndpointSecret",
    "VerifiedWebhook",
    "WebhookError",
    "WebhookRefusal",
    "asymmetric_signature",
    "challenge_response",
    "public_key_bytes",
    "secret_bytes",
    "secret_key_bytes",
    "symmetric_signature",
    "valid_endpoint_id",
    "verify_challenge_response",
    "verify_webhook",
]

WEBHOOK_ID = "webhook-id"
WEBHOOK_TIMESTAMP = "webhook-timestamp"
WEBHOOK_SIGNATURE = "webhook-signature"
WEBHOOK_CHALLENGE = "webhook-challenge"
WEBHOOK_CHALLENGE_RESPONSE = "webhook-challenge-response"

#: How far a delivery's timestamp may be from now, either way, by default.
WEBHOOK_TOLERANCE_SECONDS = 300

_ED25519_BYTES = 32
_MIN_WHSEC_BYTES = 24
_SECRET_PREFIX = "whsec_"
_PUBLIC_PREFIX = "whpk_"
_SIGNING_PREFIX = "whsk_"
_WEV_LABEL = b"wev-v1"
_BASE64 = re.compile(r"[A-Za-z0-9+/]*={0,2}")
_DIGITS = re.compile(r"[0-9]+")

#: Why a delivery does not verify.
WebhookRefusal = Literal["missing_headers", "invalid_headers", "no_match", "too_old", "too_new"]


class WebhookError(Exception):
    """A delivery that does not verify; ``code`` says why, in the spec's words:
    ``missing_headers`` (a header is missing or empty), ``invalid_headers`` (``webhook-timestamp``
    is not an integer), ``no_match`` (no signature verifies with any key), ``too_old`` or
    ``too_new`` (the timestamp is further from now than the tolerance)."""

    def __init__(self, code: WebhookRefusal) -> None:
        super().__init__(f"webhook {code}")
        self.code: WebhookRefusal = code


@dataclass(frozen=True)
class VerifiedWebhook:
    """A delivery that verified: its ``webhook-id`` (the idempotency key), its timestamp (unix
    seconds), and the secret that verified it (``None`` for a public key)."""

    id: str
    timestamp: int
    secret: str | None


def _decode_base64(text: str) -> bytes | None:
    """Standard base64, padded or not; ``None`` when the text is not written in it."""
    trimmed = text.rstrip("=")
    if not _BASE64.fullmatch(text) or len(trimmed) % 4 == 1:
        return None
    return base64.b64decode(trimmed + "=" * (-len(trimmed) % 4))


def secret_bytes(secret: str) -> bytes | None:
    """The key of a symmetric secret (``whsec_`` optional, base64 of at least 24 bytes); else
    ``None``."""
    key = _decode_base64(secret.removeprefix(_SECRET_PREFIX))
    return key if key is not None and len(key) >= _MIN_WHSEC_BYTES else None


def _prefixed_key(key: str, prefix: str) -> bytes | None:
    raw = _decode_base64(key[len(prefix) :]) if key.startswith(prefix) else None
    return raw if raw is not None and len(raw) == _ED25519_BYTES else None


def public_key_bytes(public_key: str) -> bytes | None:
    """The 32 bytes of a ``whpk_`` public key (the prefix required); else ``None``."""
    return _prefixed_key(public_key, _PUBLIC_PREFIX)


def secret_key_bytes(secret_key: str) -> bytes | None:
    """The 32-byte seed of a ``whsk_`` secret key (the prefix required); else ``None``."""
    return _prefixed_key(secret_key, _SIGNING_PREFIX)


def valid_endpoint_id(endpoint_id: str) -> bool:
    """Whether an endpoint id can be signed for: not empty, and without a ``.``."""
    return endpoint_id != "" and "." not in endpoint_id


def _bytes_of(payload: str | bytes) -> bytes:
    return payload.encode() if isinstance(payload, str) else payload


def _content(id: str, timestamp: int, payload: bytes, endpoint_id: str | None = None) -> bytes:
    """What a signature covers: ``[<endpoint id>.]<id>.<timestamp>.<payload>``."""
    head = f"{id}.{timestamp}." if endpoint_id is None else f"{endpoint_id}.{id}.{timestamp}."
    return head.encode() + payload


def _hmac(key: bytes, message: bytes) -> bytes:
    return hmac.new(key, message, hashlib.sha256).digest()


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode()


def symmetric_signature(secret: str, id: str, timestamp: int, payload: str | bytes) -> str:
    """A ``v1`` signature, ``v1,<base64>``, with a ``whsec_`` secret."""
    key = secret_bytes(secret)
    if key is None:
        raise ValueError("not a Standard Webhooks secret (whsec_ and at least 24 bytes, base64)")
    return f"v1,{_b64(_hmac(key, _content(id, timestamp, _bytes_of(payload))))}"


def asymmetric_signature(
    secret_key: str, endpoint_id: str, id: str, timestamp: int, payload: str | bytes
) -> str:
    """A ``v2a`` signature, ``v2a,<base64>``, with a ``whsk_`` secret key, for one endpoint."""
    if not valid_endpoint_id(endpoint_id):
        raise ValueError("an endpoint id must not be empty, nor hold a '.'")
    seed = secret_key_bytes(secret_key)
    if seed is None:
        raise ValueError("not a Standard Webhooks secret key (whsk_ and 32 bytes, base64)")
    digest = hashlib.sha256(_content(id, timestamp, _bytes_of(payload), endpoint_id)).digest()
    signing = Ed25519PrivateKey.from_private_bytes(seed)
    return f"v2a,{_b64(signing.sign(digest))}"


def _signatures_of(header: str, version: str) -> list[str]:
    """The signatures of a header under one version: entries without a comma, and those under
    another version, are skipped."""
    prefix = f"{version},"
    return [entry[len(prefix) :] for entry in header.split(" ") if entry.startswith(prefix)]


def _verifies_asymmetric(
    public_keys: Iterable[str],
    endpoint_id: str | None,
    *,
    id: str,
    timestamp: int,
    signature: str,
    payload: bytes,
) -> bool:
    keys = [raw for raw in map(public_key_bytes, public_keys) if raw is not None]
    candidates: list[tuple[str, bytes]] = []
    if endpoint_id is not None and valid_endpoint_id(endpoint_id):
        digest = hashlib.sha256(_content(id, timestamp, payload, endpoint_id)).digest()
        candidates += [(value, digest) for value in _signatures_of(signature, "v2a")]
    plain = _content(id, timestamp, payload)
    candidates += [(value, plain) for value in _signatures_of(signature, "v1a")]
    decoded = [(raw, signed) for text, signed in candidates if (raw := _decode_base64(text))]
    for key in keys:
        verifier = Ed25519PublicKey.from_public_bytes(key)
        for raw, signed in decoded:
            try:
                verifier.verify(raw, signed)
            except InvalidSignature:
                continue
            return True
    return False


def _header(headers: Mapping[str, str], name: str) -> str | None:
    """A header in any case; ``None`` when it is absent or empty."""
    value = next((value for key, value in headers.items() if key.lower() == name), None)
    return value or None


def verify_webhook(
    headers: Mapping[str, str],
    payload: str | bytes,
    *,
    secrets: Iterable[str] = (),
    public_keys: Iterable[str] = (),
    endpoint_id: str | None = None,
    tolerance_seconds: int | None = WEBHOOK_TOLERANCE_SECONDS,
    now: float | None = None,
) -> VerifiedWebhook:
    """Verifies a Standard Webhooks delivery: its headers, and the raw body exactly as it came
    (never JSON parsed and written again). The headers are checked, then the timestamp, then
    every signature against every key, in constant time for ``v1``; a refusal raises
    :class:`WebhookError`.

    ``secrets`` are ``whsec_`` secrets (several, for a rotation); ``public_keys`` are trusted
    ``whpk_`` public keys, with the ``endpoint_id`` the producer shared. ``tolerance_seconds``
    ``None`` checks no timestamp; ``now`` is unix seconds (default: the clock).
    """
    id = _header(headers, WEBHOOK_ID)
    stamp = _header(headers, WEBHOOK_TIMESTAMP)
    signature = _header(headers, WEBHOOK_SIGNATURE)
    if id is None or stamp is None or signature is None:
        raise WebhookError("missing_headers")
    if not _DIGITS.fullmatch(stamp):
        raise WebhookError("invalid_headers")
    timestamp = int(stamp)
    if tolerance_seconds is not None:
        current = math.floor(time.time() if now is None else now)
        if current - timestamp > tolerance_seconds:
            raise WebhookError("too_old")
        if timestamp - current > tolerance_seconds:
            raise WebhookError("too_new")
    body = _bytes_of(payload)
    given = [value.encode() for value in _signatures_of(signature, "v1")]
    for secret in secrets:
        key = secret_bytes(secret)
        if key is not None:
            expected = _b64(_hmac(key, _content(id, timestamp, body))).encode()
            # Every signature is compared, none skipped, so the time says nothing about which
            # matched.
            matches = [hmac.compare_digest(expected, value) for value in given]
            if any(matches):
                return VerifiedWebhook(id=id, timestamp=timestamp, secret=secret)
    if _verifies_asymmetric(
        public_keys, endpoint_id, id=id, timestamp=timestamp, signature=signature, payload=body
    ):
        return VerifiedWebhook(id=id, timestamp=timestamp, secret=None)
    raise WebhookError("no_match")


@dataclass(frozen=True)
class EndpointSecret:
    """A symmetric endpoint's key for endpoint verification: its ``whsec_`` secret."""

    secret: str


@dataclass(frozen=True)
class EndpointPublicKey:
    """An asymmetric endpoint's key for endpoint verification: its ``whpk_`` public key and the
    endpoint id it signs for."""

    public_key: str
    endpoint_id: str


#: An endpoint's key for endpoint verification.
EndpointKey = EndpointSecret | EndpointPublicKey


def _endpoint_key(key: EndpointKey) -> tuple[bytes, str] | None:
    """The key bytes and the signature version of an endpoint key; ``None`` when it does not
    read."""
    if isinstance(key, EndpointSecret):
        raw = secret_bytes(key.secret)
        return None if raw is None else (raw, "v1")
    raw = public_key_bytes(key.public_key)
    if raw is None or not valid_endpoint_id(key.endpoint_id):
        return None
    return raw + f".{key.endpoint_id}".encode(), "v2a"


def challenge_response(key: EndpointKey, challenge: str) -> str:
    """The answer to an endpoint verification challenge: the ``webhook-challenge-response``
    header for a ``webhook-challenge``, ``<version>,base64(HMAC(HMAC(key, "wev-v1"),
    challenge))``."""
    parsed = _endpoint_key(key)
    if parsed is None:
        raise ValueError(
            "not a Standard Webhooks key (a whsec_ secret, or a whpk_ public key and an endpoint"
            " id)"
        )
    raw, version = parsed
    verification = _hmac(raw, _WEV_LABEL)
    return f"{version},{_b64(_hmac(verification, challenge.encode()))}"


def verify_challenge_response(keys: Iterable[EndpointKey], challenge: str, header: str) -> bool:
    """Whether a ``webhook-challenge-response`` header answers a challenge with one of the
    endpoint's keys: the whole header, compared in constant time."""
    matched = False
    for key in keys:
        if _endpoint_key(key) is not None:
            expected = challenge_response(key, challenge).encode()
            matched = hmac.compare_digest(expected, header.encode()) or matched
    return matched
