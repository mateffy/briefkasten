import json

import pytest

from briefkasten_client.events import Event
from briefkasten_client.protocol import (
    DeliveryInfo,
    EventItem,
    ExtendMessage,
    Extension,
    GapItem,
    Hello,
    HelloItem,
    HelloReceipts,
    Receipt,
    ReceiptError,
    ReceiptsMessage,
    RevokeItem,
    client_message_text,
    decode_sse,
    decode_ws,
    encode_client_message,
    is_instance_id,
    trim_error,
    truncate_bytes,
)

ENVELOPE: dict[str, object] = {
    "id": "evt_1",
    "tenant": "acme",
    "project": "shop",
    "adapter": "github",
    "source": "gh",
    "target": "acme/shop",
    "event": "push",
    "at": "2026-01-01T00:00:00.000Z",
    "body": {},
}
EVENT = Event(
    "evt_1", "acme", "shop", "github", "gh", "acme/shop", "push", "2026-01-01T00:00:00.000Z", {}
)
HELLO: dict[str, object] = {
    "instance": "i_1",
    "subscriber": "workers",
    "mode": "one",
    "receipts": {"timeoutMs": 60000, "errors": True, "retryMs": 0},
    "prefetch": 10,
}


def test_instance_ids() -> None:
    assert is_instance_id("i_abc-1.2")
    assert is_instance_id("a" * 64)
    assert not is_instance_id("a" * 65)
    assert not is_instance_id("")
    assert not is_instance_id("with space")
    assert not is_instance_id("trailing\n")


def test_delivery_info() -> None:
    assert DeliveryInfo.from_json({"id": "dl_1", "attempt": 2, "leaseMs": 60000}) == DeliveryInfo(
        "dl_1", 2, 60000
    )
    assert DeliveryInfo.from_json({"id": "", "attempt": 1, "leaseMs": 1}) is None
    assert DeliveryInfo.from_json({"id": "d" * 65, "attempt": 1, "leaseMs": 1}) is None
    assert DeliveryInfo.from_json({"id": "dl", "attempt": 0, "leaseMs": 1}) is None
    assert DeliveryInfo.from_json({"id": "dl", "attempt": 1}) is None
    assert DeliveryInfo.from_json({"id": 3, "attempt": 1, "leaseMs": 1}) is None


def test_hello() -> None:
    assert Hello.from_json(HELLO) == Hello(
        "i_1", "workers", "one", HelloReceipts(60000, True, 0), 10
    )
    assert Hello.from_json({**HELLO, "receipts": None, "prefetch": None}) == Hello(
        "i_1", "workers", "one", None, None
    )


@pytest.mark.parametrize(
    "change",
    [
        {"instance": "not an id"},
        {"instance": 3},
        {"subscriber": None},
        {"mode": "some"},
        {"prefetch": 0},
        {"receipts": {"timeoutMs": 0, "errors": True, "retryMs": 0}},
        {"receipts": {"timeoutMs": 1, "errors": "yes", "retryMs": 0}},
        {"receipts": {"timeoutMs": 1, "errors": True, "retryMs": -1}},
    ],
)
def test_a_hello_that_is_not_one(change: dict[str, object]) -> None:
    assert Hello.from_json({**HELLO, **change}) is None


def test_a_hello_needs_receipts_and_prefetch_even_when_null() -> None:
    without = {key: value for key, value in HELLO.items() if key != "prefetch"}
    assert Hello.from_json(without) is None
    assert Hello.from_json("hello") is None


def test_client_messages() -> None:
    receipts = ReceiptsMessage(
        (
            Receipt("dl_1", "done", 12),
            Receipt("dl_2", "failed", 3, 60, ReceiptError("no", "Frozen", "at x")),
        )
    )
    assert encode_client_message(receipts) == {
        "type": "receipts",
        "receipts": [
            {"delivery": "dl_1", "outcome": "done", "durationMs": 12},
            {
                "delivery": "dl_2",
                "outcome": "failed",
                "durationMs": 3,
                "retryIn": 60,
                "error": {"message": "no", "type": "Frozen", "stack": "at x"},
            },
        ],
    }
    extend = ExtendMessage((Extension("dl_1"),))
    assert json.loads(client_message_text(extend)) == {
        "type": "extend",
        "deliveries": [{"delivery": "dl_1"}],
    }
    assert client_message_text(extend) == '{"type":"extend","deliveries":[{"delivery":"dl_1"}]}'


def test_receipts_are_compared_by_identity() -> None:
    assert Receipt("dl_1", "done", 0) != Receipt("dl_1", "done", 0)
    assert ReceiptError("x") == ReceiptError("x")
    assert ReceiptError("x").to_json() == {"message": "x"}


def test_truncate_bytes_never_cuts_a_character() -> None:
    assert truncate_bytes("abc", 3) == "abc"
    assert truncate_bytes("€€", 4) == "€"
    assert truncate_bytes("€€", 6) == "€€"
    assert truncate_bytes("a€", 3) == "a"


def test_trim_error_keeps_to_the_limits() -> None:
    trimmed = trim_error(ReceiptError("€" * 200, "T" * 200, "s" * 3000))
    assert trimmed.message == "€" * 170
    assert trimmed.type == "T" * 128
    assert trimmed.stack == "s" * (2048 - 510 - 128)
    assert trim_error(ReceiptError("x", stack="")) == ReceiptError("x")
    assert trim_error(ReceiptError("x")) == ReceiptError("x")
    assert trim_error(ReceiptError("x", stack="s" * 3000)).stack == "s" * 2047


def test_decode_ws() -> None:
    assert decode_ws(json.dumps({"type": "event", "event": ENVELOPE})) == EventItem(EVENT, None)
    delivered = {
        "type": "event",
        "event": ENVELOPE,
        "delivery": {"id": "dl_1", "attempt": 1, "leaseMs": 5},
    }
    assert decode_ws(json.dumps(delivered)) == EventItem(EVENT, DeliveryInfo("dl_1", 1, 5))
    assert decode_ws(json.dumps({"type": "gap", "since": "evt_0"})) == GapItem("evt_0")
    assert decode_ws(json.dumps({"type": "hello", **HELLO})) == HelloItem(
        Hello("i_1", "workers", "one", HelloReceipts(60000, True, 0), 10)
    )
    assert decode_ws(json.dumps({"type": "revoke", "delivery": "dl_1", "reason": "expired"})) == (
        RevokeItem("dl_1", "expired")
    )


@pytest.mark.parametrize(
    "text",
    [
        "pong",
        "[]",
        json.dumps({"type": "other"}),
        json.dumps({"type": "gap", "since": 3}),
        json.dumps({"type": "hello"}),
        json.dumps({"type": "revoke", "delivery": "dl_1", "reason": "bored"}),
        json.dumps({"type": "revoke", "reason": "expired"}),
        json.dumps({"type": "event", "event": {}}),
        json.dumps({"type": "event", "event": ENVELOPE, "delivery": None}),
        json.dumps({"type": "event", "event": ENVELOPE, "delivery": {"id": "dl_1"}}),
    ],
)
def test_decode_ws_skips_what_it_cannot_read(text: str) -> None:
    assert decode_ws(text) is None


def test_decode_sse() -> None:
    data = json.dumps(ENVELOPE)
    assert decode_sse(f"id: evt_1\nevent: event\ndata: {data}") == EventItem(EVENT, None)
    assert decode_sse(f"data: {data}") == EventItem(EVENT, None)
    delivered = json.dumps(
        {"event": ENVELOPE, "delivery": {"id": "dl_1", "attempt": 1, "leaseMs": 5}}
    )
    assert decode_sse(f"id: evt_1\r\nevent: delivery\r\ndata: {delivered}") == EventItem(
        EVENT, DeliveryInfo("dl_1", 1, 5)
    )
    assert decode_sse('event: gap\ndata: {"since": "evt_0"}') == GapItem("evt_0")
    assert decode_sse(f"event: hello\ndata: {json.dumps(HELLO)}") == HelloItem(
        Hello("i_1", "workers", "one", HelloReceipts(60000, True, 0), 10)
    )
    assert decode_sse('event: revoke\ndata: {"delivery": "dl_1", "reason": "settled"}') == (
        RevokeItem("dl_1", "settled")
    )


def test_decode_sse_joins_data_lines() -> None:
    assert decode_sse('event: gap\ndata: {"since":\ndata:  "evt_0"}') == GapItem("evt_0")


@pytest.mark.parametrize(
    "frame",
    [
        ": ping",
        "event: event",
        "data: not json",
        f"event: delivery\ndata: {json.dumps(ENVELOPE)}",
        'event: gap\ndata: {"since": 1}',
    ],
)
def test_decode_sse_skips_comments_and_what_it_cannot_read(frame: str) -> None:
    assert decode_sse(frame) is None
