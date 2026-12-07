import json

from briefkasten_client.errors import (
    ERROR_STATUS,
    AlreadyRunning,
    BriefkastenError,
    ReceiptFailure,
    api_error_of,
)
from briefkasten_client.protocol import ReceiptError


def test_an_error_takes_its_codes_status() -> None:
    error = BriefkastenError("unauthorized", "no token")
    assert (error.code, error.message, error.status, error.details) == (
        "unauthorized",
        "no token",
        401,
        None,
    )
    assert str(error) == "unauthorized: no token"
    assert repr(error) == "BriefkastenError('unauthorized', 'no token', status=401)"


def test_the_status_may_be_the_answers() -> None:
    assert BriefkastenError("bad_request", "x", status=503).status == 503


def test_every_code_has_the_apis_status() -> None:
    assert ERROR_STATUS["tenant_suspended"] == 403
    assert ERROR_STATUS["receipts_required"] == 400
    assert ERROR_STATUS["unavailable"] == 501
    assert len(ERROR_STATUS) == 15


def test_api_error_of_reads_the_body() -> None:
    body = json.dumps(
        {"error": {"code": "tenant_suspended", "message": "suspended", "details": {"a": 1}}}
    )
    error = api_error_of(403, body)
    assert (error.code, error.message, error.status, error.details) == (
        "tenant_suspended",
        "suspended",
        403,
        {"a": 1},
    )


def test_a_body_without_a_known_code_takes_its_statuss() -> None:
    assert api_error_of(429, b'{"error": {"code": "slow_down"}}').code == "rate_limited"
    assert api_error_of(404, b"not json").code == "not_found"
    error = api_error_of(503, b"{}")
    assert (error.code, error.message, error.status) == ("bad_request", "HTTP 503", 503)


def test_already_running_and_receipt_failure() -> None:
    running = AlreadyRunning("evt_1", 1500)
    assert (running.key, running.remaining_ms, str(running)) == (
        "evt_1",
        1500,
        "evt_1 is running elsewhere",
    )
    failure = ReceiptFailure("exit 1", ReceiptError("exit 1", "exit"))
    assert str(failure) == "exit 1"
    assert failure.receipt == ReceiptError("exit 1", "exit")
