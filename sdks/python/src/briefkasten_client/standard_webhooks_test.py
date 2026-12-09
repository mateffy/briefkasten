"""The Standard Webhooks vectors every briefkasten runtime and SDK is checked against
(packages/briefkasten-conformance/vectors/standard-webhooks.json), and the rest of the module."""

from __future__ import annotations

import json
import time
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

import briefkasten_client
from briefkasten_client.conformance_test import suite_dir
from briefkasten_client.standard_webhooks import (
    WEBHOOK_ID,
    WEBHOOK_SIGNATURE,
    WEBHOOK_TIMESTAMP,
    WEBHOOK_TOLERANCE_SECONDS,
    EndpointKey,
    EndpointPublicKey,
    EndpointSecret,
    WebhookError,
    asymmetric_signature,
    challenge_response,
    public_key_bytes,
    secret_bytes,
    secret_key_bytes,
    symmetric_signature,
    valid_endpoint_id,
    verify_challenge_response,
    verify_webhook,
)

VECTORS: dict[str, Any] = json.loads(
    (suite_dir() / "vectors" / "standard-webhooks.json").read_text()
)

# The test-only keys of the spec's own examples, as the shared vectors hold them.
SYMMETRIC: dict[str, Any] = next(c for c in VECTORS["sign"] if c["kind"] == "symmetric")
ASYMMETRIC: dict[str, Any] = next(c for c in VECTORS["sign"] if c["kind"] == "asymmetric")
SECRET: str = SYMMETRIC["secret"]
SECRET_KEY: str = ASYMMETRIC["secretKey"]
PUBLIC_KEY: str = ASYMMETRIC["publicKey"]


def titled(cases: list[dict[str, Any]]) -> Any:
    return pytest.mark.parametrize("case", cases, ids=[case.get("title", "") for case in cases])


def test_the_tolerance_is_the_vectors() -> None:
    assert VECTORS["toleranceSeconds"] == WEBHOOK_TOLERANCE_SECONDS


@titled(VECTORS["sign"])
def test_the_sign_vectors(case: dict[str, Any]) -> None:
    if case["kind"] == "symmetric":
        signed = symmetric_signature(case["secret"], case["id"], case["timestamp"], case["payload"])
        assert signed == case["signature"]
        return
    signed = asymmetric_signature(
        case["secretKey"], case["endpointId"], case["id"], case["timestamp"], case["payload"]
    )
    assert signed == case["signature"]
    seed = secret_key_bytes(case["secretKey"])
    assert seed is not None
    public = Ed25519PrivateKey.from_private_bytes(seed).public_key()
    assert public.public_bytes(Encoding.Raw, PublicFormat.Raw) == public_key_bytes(
        case["publicKey"]
    )
    headers = {WEBHOOK_ID: case["id"], WEBHOOK_TIMESTAMP: str(case["timestamp"])}
    verified = verify_webhook(
        {**headers, WEBHOOK_SIGNATURE: case["signature"]},
        case["payload"].encode(),
        public_keys=[case["publicKey"]],
        endpoint_id=case["endpointId"],
        tolerance_seconds=None,
    )
    assert verified.secret is None


@titled(VECTORS["verify"])
def test_the_verify_vectors(case: dict[str, Any]) -> None:
    def verify() -> briefkasten_client.VerifiedWebhook:
        return verify_webhook(
            case["headers"],
            case["payload"],
            secrets=case.get("secrets", ()),
            public_keys=case.get("publicKeys", ()),
            endpoint_id=case.get("endpointId"),
            now=case["now"],
        )

    if not case["valid"]:
        with pytest.raises(WebhookError) as refused:
            verify()
        assert refused.value.code == case["error"]
        assert str(refused.value) == f"webhook {case['error']}"
        return
    verified = verify()
    assert verified.id == case["headers"]["webhook-id"]
    assert verified.timestamp == int(case["headers"]["webhook-timestamp"])
    assert (verified.secret is not None) == bool(case.get("secrets"))


@titled(VECTORS["keys"])
def test_the_key_vectors(case: dict[str, Any]) -> None:
    read = {"whsec": secret_bytes, "whpk": public_key_bytes, "whsk": secret_key_bytes}
    assert (read[case["kind"]](case["key"]) is not None) == case["valid"]


@pytest.mark.parametrize("case", VECTORS["endpointIds"])
def test_the_endpoint_id_vectors(case: dict[str, Any]) -> None:
    assert valid_endpoint_id(case["endpointId"]) == case["valid"]


@titled(VECTORS["challenge"])
def test_the_challenge_vectors(case: dict[str, Any]) -> None:
    key: EndpointKey = (
        EndpointSecret(case["secret"])
        if case["kind"] == "symmetric"
        else EndpointPublicKey(case["publicKey"], case["endpointId"])
    )
    assert challenge_response(key, case["challenge"]) == case["response"]
    assert verify_challenge_response([key], case["challenge"], case["response"])


@titled(VECTORS["challengeChecks"])
def test_the_challenge_check_vectors(case: dict[str, Any]) -> None:
    keys = [EndpointSecret(case["secret"])]
    assert verify_challenge_response(keys, case["challenge"], case["header"]) == case["valid"]


def test_signing_refuses_what_it_cannot_sign_with() -> None:
    with pytest.raises(ValueError, match="secret"):
        symmetric_signature("whsec_", "msg_1", 1, b"")
    with pytest.raises(ValueError, match="endpoint id"):
        asymmetric_signature(SECRET_KEY, "ep.1", "msg_1", 1, b"")
    with pytest.raises(ValueError, match="secret key"):
        asymmetric_signature(PUBLIC_KEY, "ep_1", "msg_1", 1, b"")


def test_base64_is_read_padded_or_not_and_nothing_else() -> None:
    assert public_key_bytes(PUBLIC_KEY.rstrip("=")) is not None
    assert public_key_bytes(PUBLIC_KEY + "==") is None
    assert public_key_bytes("whpk_uWKK13PfwqyOgrqT0OrWKcS2\nuVD7e89+oUKnkoPjx7w=") is None
    assert public_key_bytes("whpk_A") is None


def signed(timestamp: int, payload: bytes = b"{}") -> dict[str, str]:
    """The headers of a delivery signed with SECRET at a time."""
    return {
        WEBHOOK_ID: "msg_1",
        WEBHOOK_TIMESTAMP: str(timestamp),
        WEBHOOK_SIGNATURE: symmetric_signature(SECRET, "msg_1", timestamp, payload),
    }


def test_verifying_checks_the_clock_and_the_tolerance() -> None:
    fresh = verify_webhook(signed(int(time.time())), b"{}", secrets=[SECRET])
    assert fresh.secret == SECRET
    with pytest.raises(WebhookError) as refused:
        verify_webhook(signed(1000), b"{}", secrets=[SECRET])
    assert refused.value.code == "too_old"
    assert verify_webhook(signed(1000), b"{}", secrets=[SECRET], tolerance_seconds=None)
    with pytest.raises(WebhookError):
        verify_webhook(signed(1000), b"{}", secrets=[SECRET], tolerance_seconds=10, now=1011.5)


def test_an_empty_header_is_missing() -> None:
    with pytest.raises(WebhookError) as refused:
        verify_webhook({**signed(1000), WEBHOOK_ID: ""}, b"{}", secrets=[SECRET])
    assert refused.value.code == "missing_headers"


def test_keys_that_do_not_read_are_skipped_and_v2a_needs_an_endpoint_id() -> None:
    headers = {
        WEBHOOK_ID: "msg_1",
        WEBHOOK_TIMESTAMP: "1000",
        WEBHOOK_SIGNATURE: asymmetric_signature(SECRET_KEY, "ep_1", "msg_1", 1000, "{}"),
    }

    def verify(endpoint_id: str | None) -> briefkasten_client.VerifiedWebhook:
        return verify_webhook(
            headers,
            "{}",
            secrets=["whsec_"],
            public_keys=["whpk_", PUBLIC_KEY],
            endpoint_id=endpoint_id,
            tolerance_seconds=None,
        )

    with pytest.raises(WebhookError) as refused:
        verify(None)
    assert refused.value.code == "no_match"
    assert verify("ep_1").secret is None
    with pytest.raises(WebhookError):
        verify_webhook(headers, "{}", endpoint_id="ep_1", tolerance_seconds=None)


def test_a_challenge_needs_a_key_that_reads() -> None:
    for key in (
        EndpointSecret("whsec_"),
        EndpointPublicKey("whpk_", "ep_1"),
        EndpointPublicKey(PUBLIC_KEY, "ep.1"),
    ):
        with pytest.raises(ValueError, match="not a Standard Webhooks key"):
            challenge_response(key, "challenge")
    response = challenge_response(EndpointSecret(SECRET), "challenge")
    keys = [EndpointSecret("whsec_"), EndpointSecret(SECRET)]
    assert verify_challenge_response(keys, "challenge", response)
