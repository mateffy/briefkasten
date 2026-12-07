"""The errors: a gateway's refusal, and what a handler fails with."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Literal, TypeGuard, get_args

from briefkasten_client.wire import field, parse

if TYPE_CHECKING:
    from briefkasten_client.protocol import ReceiptError

__all__ = [
    "ERROR_STATUS",
    "AlreadyRunning",
    "BriefkastenError",
    "ErrorCode",
    "ReceiptFailure",
    "api_error_of",
]

#: The gateway API's error codes.
ErrorCode = Literal[
    "bad_request",
    "bad_signature",
    "unauthorized",
    "forbidden",
    "tenant_suspended",
    "terms_not_accepted",
    "terms_version_mismatch",
    "not_found",
    "conflict",
    "read_only",
    "limit",
    "too_large",
    "rate_limited",
    "receipts_required",
    "unavailable",
]

#: Every error code with its HTTP status, in the API's order.
ERROR_STATUS: dict[ErrorCode, int] = {
    "bad_request": 400,
    "bad_signature": 400,
    "unauthorized": 401,
    "forbidden": 403,
    "tenant_suspended": 403,
    "terms_not_accepted": 400,
    "terms_version_mismatch": 400,
    "not_found": 404,
    "conflict": 409,
    "read_only": 409,
    "limit": 403,
    "too_large": 413,
    "rate_limited": 429,
    "receipts_required": 400,
    "unavailable": 501,
}

_CODES: frozenset[str] = frozenset(get_args(ErrorCode))


class BriefkastenError(Exception):
    """A refusal: of the gateway (``{ "error": { code, message } }``), or of this library.

    ``code`` is one of the API's error codes, ``status`` the HTTP status (the code's, or the
    one the answer came with: a 503 without a known code is a ``bad_request`` with status 503),
    and ``details`` what the error's body adds.
    """

    def __init__(
        self,
        code: ErrorCode,
        message: str,
        details: Any = None,
        status: int | None = None,
    ) -> None:
        super().__init__(message)
        self.code: ErrorCode = code
        self.message = message
        self.details: Any = details
        self.status = ERROR_STATUS[code] if status is None else status

    def __str__(self) -> str:
        return f"{self.code}: {self.message}"

    def __repr__(self) -> str:
        return f"BriefkastenError({self.code!r}, {self.message!r}, status={self.status})"


def _is_error_code(value: object) -> TypeGuard[ErrorCode]:
    return isinstance(value, str) and value in _CODES


def _code_of_status(status: int) -> ErrorCode:
    for code, each in ERROR_STATUS.items():
        if each == status:
            return code
    return "bad_request"


def api_error_of(status: int, body: bytes | str) -> BriefkastenError:
    """The error an answer's body describes, for a client that got a failure.

    A body without a known code takes its status's code; one without a message says the
    status.
    """
    error = field(parse(body), "error")
    code = field(error, "code")
    message = field(error, "message")
    return BriefkastenError(
        code if _is_error_code(code) else _code_of_status(status),
        message if isinstance(message, str) else f"HTTP {status}",
        field(error, "details"),
        status,
    )


class AlreadyRunning(Exception):
    """Raised by :func:`idempotent` while another run holds the key.

    The inbox fails the event with a ``retry_in`` of the lock's remaining time, so the duplicate
    waits instead of running twice.
    """

    def __init__(self, key: str, remaining_ms: float) -> None:
        super().__init__(f"{key} is running elsewhere")
        self.key = key
        #: How long the other run's lock still holds, in milliseconds.
        self.remaining_ms = remaining_ms


class ReceiptFailure(Exception):
    """A failure that says what its receipt reports, exactly (still trimmed to the limits)."""

    def __init__(self, message: str, receipt: ReceiptError) -> None:
        super().__init__(message)
        self.receipt = receipt
