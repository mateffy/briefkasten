"""The stream's wire protocol (``docs/briefkasten-protocol.md``).

Its path, the WebSocket's subprotocol and keep-alive, the close codes that end a stream, the
messages both ways, and the receipts' limits.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Literal, TypeAlias

from briefkasten_client.events import Event
from briefkasten_client.wire import field, is_record, parse, positive_int

__all__ = [
    "INSTANCE_ENV",
    "MAX_BATCH",
    "ClientMessage",
    "DeliveryInfo",
    "EventItem",
    "ExtendMessage",
    "Extension",
    "GapItem",
    "Hello",
    "HelloItem",
    "HelloReceipts",
    "Item",
    "Receipt",
    "ReceiptError",
    "ReceiptsMessage",
    "RevokeItem",
    "client_message_text",
    "decode_sse",
    "decode_ws",
    "encode_client_message",
    "is_instance_id",
    "trim_error",
    "truncate_bytes",
]

#: The stream, below the gateway's base URL.
STREAM_PATH = "/api/v1/stream"
#: Where a client on SSE posts its receipts, below the stream.
RECEIPTS_SUFFIX = "/receipts"
#: The WebSocket's subprotocol.
WS_PROTOCOL = "briefkasten.v1"
#: The WebSocket's keep-alive, a text message (never a ping frame), and its answer.
WS_PING = "ping"
WS_PONG = "pong"
#: A stream refused in place because the subscriber uses receipts.
CLOSE_RECEIPTS_REQUIRED = 4400
#: A stream ended because its tenant was suspended, or deleted.
CLOSE_SUSPENDED = 4403
CLOSE_DELETED = 4404
#: The most receipts or extends in one message.
MAX_BATCH = 100
#: The limits of a receipt's error, in UTF-8 bytes: all of it, its message, its type.
MAX_ERROR_BYTES = 2048
MAX_MESSAGE_BYTES = 512
MAX_TYPE_BYTES = 128
#: The environment variable that names this process's instance of a subscriber.
INSTANCE_ENV = "BRIEFKASTEN_INSTANCE"

_INSTANCE = re.compile(r"[A-Za-z0-9._-]{1,64}")


def is_instance_id(value: str) -> bool:
    """Whether a text is an instance id: 1 to 64 of ``A-Z a-z 0-9 . _ -``."""
    return _INSTANCE.fullmatch(value) is not None


@dataclass(frozen=True, slots=True)
class DeliveryInfo:
    """One event's delivery, with receipts: its id (the receipt names it), its attempt and its
    lease."""

    #: The delivery's id.
    id: str
    #: Which attempt this is, from 1.
    attempt: int
    #: How long the delivery is this instance's without an extend, in milliseconds.
    lease_ms: int

    @staticmethod
    def from_json(value: object) -> DeliveryInfo | None:
        """Reads a delivery; ``None`` for one that is not."""
        id_ = field(value, "id")
        attempt = positive_int(field(value, "attempt"))
        lease = positive_int(field(value, "leaseMs"))
        if not isinstance(id_, str) or not 1 <= len(id_) <= 64 or attempt is None or lease is None:
            return None
        return DeliveryInfo(id_, attempt, lease)


@dataclass(frozen=True, slots=True)
class HelloReceipts:
    """A subscriber's receipts policy."""

    #: How long a delivery is held without a receipt or an extend, in milliseconds.
    timeout_ms: int
    #: Whether a failed receipt may carry its error.
    errors: bool
    #: The wait before a failed event's first retry, in milliseconds.
    retry_ms: int


@dataclass(frozen=True, slots=True)
class Hello:
    """What the gateway expects of a connection: sent first to a subscriber in mode ``one`` or
    with receipts."""

    #: The connection's instance id: the one given, or the one the gateway named.
    instance: str
    #: The subscriber's name.
    subscriber: str
    #: How the subscriber's events are spread: to every connection, or to one instance.
    mode: Literal["all", "one"]
    #: The subscriber's receipts policy; ``None`` without receipts.
    receipts: HelloReceipts | None
    #: How many events an instance holds at once, when the subscriber sets it.
    prefetch: int | None

    @staticmethod
    def from_json(value: object) -> Hello | None:
        """Reads a hello; ``None`` for one that is not."""
        if not is_record(value) or "receipts" not in value or "prefetch" not in value:
            return None
        instance = value.get("instance")
        subscriber = value.get("subscriber")
        mode = value.get("mode")
        prefetch = value.get("prefetch")
        if (
            not isinstance(instance, str)
            or not is_instance_id(instance)
            or not isinstance(subscriber, str)
            or mode not in ("all", "one")
            or (prefetch is not None and positive_int(prefetch) is None)
        ):
            return None
        receipts = value.get("receipts")
        policy: HelloReceipts | None = None
        if receipts is not None:
            timeout = positive_int(field(receipts, "timeoutMs"))
            errors = field(receipts, "errors")
            retry = positive_int(field(receipts, "retryMs"), zero=True)
            if timeout is None or not isinstance(errors, bool) or retry is None:
                return None
            policy = HelloReceipts(timeout, errors, retry)
        return Hello(instance, subscriber, mode, policy, positive_int(prefetch))


@dataclass(frozen=True, slots=True)
class ReceiptError:
    """What a failed receipt reports: trimmed to 2048 UTF-8 bytes (:func:`trim_error`)."""

    message: str
    type: str | None = None
    stack: str | None = None

    def to_json(self) -> dict[str, object]:
        """The error in the wire's names, without the parts it lacks."""
        error: dict[str, object] = {"message": self.message}
        if self.type is not None:
            error["type"] = self.type
        if self.stack is not None:
            error["stack"] = self.stack
        return error


@dataclass(frozen=True, slots=True, eq=False)
class Receipt:
    """One event's outcome: ``done`` (an ack) or ``failed`` (a nack).

    Compared by identity: two receipts alike are still two receipts owed.
    """

    delivery: str
    outcome: Literal["done", "failed"]
    duration_ms: int
    #: Seconds until the retry; capped by the gateway at the backoff's maximum.
    retry_in: int | None = None
    error: ReceiptError | None = None

    def to_json(self) -> dict[str, object]:
        """The receipt in the wire's names."""
        receipt: dict[str, object] = {
            "delivery": self.delivery,
            "outcome": self.outcome,
            "durationMs": self.duration_ms,
        }
        if self.retry_in is not None:
            receipt["retryIn"] = self.retry_in
        if self.error is not None:
            receipt["error"] = self.error.to_json()
        return receipt


@dataclass(frozen=True, slots=True, eq=False)
class Extension:
    """A heartbeat for a long job: the lease becomes now plus the timeout."""

    delivery: str

    def to_json(self) -> dict[str, object]:
        """The extension in the wire's names."""
        return {"delivery": self.delivery}


@dataclass(frozen=True, slots=True)
class ReceiptsMessage:
    """Many receipts in one message, so a busy instance sends about one message a second."""

    receipts: tuple[Receipt, ...]


@dataclass(frozen=True, slots=True)
class ExtendMessage:
    """The leases a client extends, in one message."""

    deliveries: tuple[Extension, ...]


#: What a client sends.
ClientMessage: TypeAlias = ReceiptsMessage | ExtendMessage


def encode_client_message(message: ClientMessage) -> dict[str, object]:
    """A client message as the wire's JSON object."""
    if isinstance(message, ReceiptsMessage):
        return {"type": "receipts", "receipts": [each.to_json() for each in message.receipts]}
    return {"type": "extend", "deliveries": [each.to_json() for each in message.deliveries]}


def client_message_text(message: ClientMessage) -> str:
    """A client message as the text a WebSocket sends."""
    return json.dumps(encode_client_message(message), separators=(",", ":"))


def truncate_bytes(text: str, limit: int) -> str:
    """Text cut to at most ``limit`` UTF-8 bytes, never in the middle of a character."""
    encoded = text.encode("utf-8", "replace")
    if len(encoded) <= limit:
        return text
    return encoded[:limit].decode("utf-8", "ignore")


def _byte_length(text: str) -> int:
    return len(text.encode("utf-8", "replace"))


def trim_error(error: ReceiptError) -> ReceiptError:
    """An error cut to 2 KB: the message to 512 bytes, the type to 128, the stack to the rest;
    an empty stack is dropped."""
    message = truncate_bytes(error.message, MAX_MESSAGE_BYTES)
    kind = None if error.type is None else truncate_bytes(error.type, MAX_TYPE_BYTES)
    left = MAX_ERROR_BYTES - _byte_length(message) - (0 if kind is None else _byte_length(kind))
    stack = None if error.stack is None else truncate_bytes(error.stack, left)
    return ReceiptError(message, kind, stack or None)


@dataclass(frozen=True, slots=True)
class EventItem:
    """An event, with its delivery when the subscriber uses receipts."""

    event: Event
    delivery: DeliveryInfo | None


@dataclass(frozen=True, slots=True)
class GapItem:
    """Events after ``since`` were missed: the gateway no longer had them."""

    since: str


@dataclass(frozen=True, slots=True)
class HelloItem:
    """The gateway's hello."""

    hello: Hello


@dataclass(frozen=True, slots=True)
class RevokeItem:
    """The gateway took a delivery back: its lease ran out, or another instance settled it."""

    delivery: str
    reason: Literal["expired", "settled"]


#: What a stream carries.
Item: TypeAlias = EventItem | GapItem | HelloItem | RevokeItem


def _revoke(value: object) -> RevokeItem | None:
    delivery = field(value, "delivery")
    reason = field(value, "reason")
    if not isinstance(delivery, str) or reason not in ("expired", "settled"):
        return None
    return RevokeItem(delivery, reason)


def _gap(value: object) -> GapItem | None:
    since = field(value, "since")
    return GapItem(since) if isinstance(since, str) else None


def _hello(value: object) -> HelloItem | None:
    hello = Hello.from_json(value)
    return None if hello is None else HelloItem(hello)


def _event(value: object, delivery: object, required: bool) -> EventItem | None:
    event = Event.from_json(value)
    if event is None:
        return None
    if delivery is None and not required:
        return EventItem(event, None)
    info = DeliveryInfo.from_json(delivery)
    return None if info is None else EventItem(event, info)


def decode_ws(text: str) -> Item | None:
    """What one WebSocket message says; ``None`` for anything unreadable."""
    message = parse(text)
    if not is_record(message):
        return None
    kind = message.get("type")
    if kind == "gap":
        return _gap(message)
    if kind == "hello":
        return _hello(message)
    if kind == "revoke":
        return _revoke(message)
    if kind == "event":
        if "delivery" in message and message["delivery"] is None:
            return None
        return _event(message.get("event"), message.get("delivery"), required=False)
    return None


def decode_sse(frame: str) -> Item | None:
    """What one SSE frame (without its blank line) says; ``None`` for comments and unreadable
    frames."""
    lines = frame.replace("\r\n", "\n").split("\n")
    data = "\n".join(line[len("data:") :].lstrip() for line in lines if line.startswith("data:"))
    if data == "":
        return None
    value = parse(data)
    if "event: gap" in lines:
        return _gap(value)
    if "event: hello" in lines:
        return _hello(value)
    if "event: revoke" in lines:
        return _revoke(value)
    if "event: delivery" in lines:
        return _event(field(value, "event"), field(value, "delivery"), required=True)
    return _event(value, None, required=False)
