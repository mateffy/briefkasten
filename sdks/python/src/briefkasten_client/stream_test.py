import asyncio
import json
from dataclasses import dataclass, field, replace
from typing import Any

import httpx
import pytest

from briefkasten_client.errors import BriefkastenError
from briefkasten_client.fakes_test import (
    Body,
    FakeConnector,
    FakeHttp,
    FakeSocket,
    Pauses,
    refusal,
    settle,
)
from briefkasten_client.protocol import (
    EventItem,
    GapItem,
    HelloItem,
    Receipt,
    ReceiptsMessage,
    RevokeItem,
)
from briefkasten_client.receipts import Sender
from briefkasten_client.stream import (
    Stream,
    StreamConfig,
    is_final,
    jittered,
    receipts_url,
    refusal_of,
    websocket_url,
    with_query,
)

URL = "http://gateway.test/api/v1/stream?filter=%2A%3A%2A%3Aci%3A%2A%2A%3Adeploy.%2A"
ENVELOPE: dict[str, object] = {
    "id": "evt_1",
    "tenant": "acme",
    "project": "shop",
    "adapter": "generic",
    "source": "ci",
    "target": "main",
    "event": "deploy.started",
    "at": "2026-01-01T00:00:00Z",
    "body": {},
}
HELLO: dict[str, object] = {
    "instance": "i_named",
    "subscriber": "workers",
    "mode": "one",
    "receipts": {"timeoutMs": 60000, "errors": True, "retryMs": 0},
    "prefetch": None,
}


def sse_event(id_: str = "evt_1") -> str:
    return f"id: {id_}\nevent: event\ndata: {json.dumps({**ENVELOPE, 'id': id_})}\n\n"


def ws_event(id_: str = "evt_1") -> str:
    return json.dumps({"type": "event", "event": {**ENVELOPE, "id": id_}})


@dataclass
class Seen:
    errors: list[BaseException] = field(default_factory=list[BaseException])
    senders: list[Sender | None] = field(default_factory=list[Sender | None])
    opened: int = 0
    pauses: Pauses = field(default_factory=Pauses)


def make(
    http: FakeHttp, connect: FakeConnector | None = None, **change: Any
) -> tuple[Stream, Seen]:
    seen = Seen()

    def on_open() -> None:
        seen.opened += 1

    config = StreamConfig(
        url=URL,
        headers={"user-agent": "briefkasten-python/test", "authorization": "Bearer bk_sub_test"},
        transport="sse",
        since=None,
        instance=None,
        receipts=False,
        prefetch=None,
        delay_ms=100,
        ping_ms=30_000,
        http=http.client,
        connect=connect or FakeConnector(),
        sleep=seen.pauses,
        random=lambda: 0.5,
        on_error=seen.errors.append,
        on_open=on_open,
        on_sender=seen.senders.append,
    )
    return Stream(replace(config, **change)), seen


# ── URLs ────────────────────────────────────────────────────────────────────────


def test_urls() -> None:
    assert with_query("http://g/s", []) == "http://g/s"
    assert with_query("http://g/s", [("a", "1 2")]) == "http://g/s?a=1+2"
    assert with_query("http://g/s?x=1", [("a", "*:b")]) == "http://g/s?x=1&a=%2A%3Ab"
    assert websocket_url("https://g/s?x=1", "evt_1") == "wss://g/s?x=1&since=evt_1"
    assert websocket_url("http://g/s", None) == "ws://g/s"
    assert receipts_url("http://g/t/acme/api/v1/stream/?filter=x") == (
        "http://g/t/acme/api/v1/stream/receipts"
    )


def test_a_pause_is_from_half_the_delay_to_all_of_it() -> None:
    assert jittered(1000, 0) == 500
    assert jittered(1000, 0.999) == pytest.approx(999.5)


def test_what_ends_a_stream_for_good() -> None:
    assert is_final(401, BriefkastenError("unauthorized", "x"))
    assert is_final(403, BriefkastenError("forbidden", "x"))
    assert is_final(400, BriefkastenError("receipts_required", "x"))
    assert not is_final(400, BriefkastenError("bad_request", "x"))
    assert not is_final(503, BriefkastenError("bad_request", "x"))


async def test_a_refusal_whose_body_fails_takes_its_statuss_code() -> None:
    body = Body()
    body.fail(httpx.ReadError("reset"))
    response = httpx.Response(404, stream=_stream(body))
    assert (await refusal_of(response)).code == "not_found"


def _stream(body: Body) -> httpx.AsyncByteStream:
    from briefkasten_client.fakes_test import _Stream  # pyright: ignore[reportPrivateUsage]

    return _Stream(body)


# ── SSE ─────────────────────────────────────────────────────────────────────────


async def test_sse_reads_items_and_resumes_with_last_event_id() -> None:
    first, second = Body(), Body()
    http = FakeHttp(first, second)
    stream, seen = make(http, since="evt_0", prefetch=3)
    first.push(sse_event("evt_1"))
    first.push('event: gap\ndata: {"since": "evt_0"}\n\n')
    first.push('event: revoke\ndata: {"delivery": "dl_1", "reason": "expired"}\n\n')
    first.end()
    item = await stream.next()
    assert isinstance(item, EventItem)
    assert item.event.id == "evt_1"
    assert await stream.next() == GapItem("evt_0")
    assert await stream.next() == RevokeItem("dl_1", "expired")
    second.push(sse_event("evt_2"))
    assert isinstance(await stream.next(), EventItem)
    request = http.requests[0]
    assert str(request.url) == f"{URL}&prefetch=3"
    assert request.headers["accept"] == "text/event-stream"
    assert request.headers["authorization"] == "Bearer bk_sub_test"
    assert request.headers["user-agent"] == "briefkasten-python/test"
    assert request.headers["last-event-id"] == "evt_0"
    assert http.requests[1].headers["last-event-id"] == "evt_1"
    assert seen.opened == 2
    assert seen.pauses.waits == [75]
    assert first.closed
    await stream.close()
    assert second.closed
    assert seen.senders == [None, None]


async def test_sse_without_receipts_posts_nothing() -> None:
    body = Body()
    stream, seen = make(FakeHttp(body))
    body.push(f"event: hello\ndata: {json.dumps(HELLO)}\n\n")
    assert isinstance(await stream.next(), HelloItem)
    assert stream.instance == "i_named"
    assert seen.senders == []
    await stream.close()


async def test_sse_posts_receipts_from_the_hello_on() -> None:
    first, second = Body(), Body()
    posted: list[httpx.Request] = []

    def accept(request: httpx.Request) -> httpx.Response:
        posted.append(request)
        return httpx.Response(204)

    http = FakeHttp(first, accept, second, refusal(401, "unauthorized"))
    stream, seen = make(http, receipts=True)
    first.push(f"event: hello\ndata: {json.dumps(HELLO)}\n\n")
    first.push(f"event: hello\ndata: {json.dumps(HELLO)}\n\n")
    assert isinstance(await stream.next(), HelloItem)
    assert isinstance(await stream.next(), HelloItem)
    assert len(seen.senders) == 1
    send = seen.senders[0]
    assert send is not None
    await send(ReceiptsMessage((Receipt("dl_1", "done", 3),)))
    assert str(posted[0].url) == "http://gateway.test/api/v1/stream/receipts"
    assert posted[0].headers["content-type"] == "application/json"
    assert posted[0].headers["authorization"] == "Bearer bk_sub_test"
    assert json.loads(posted[0].content) == {
        "instance": "i_named",
        "messages": [
            {
                "type": "receipts",
                "receipts": [{"delivery": "dl_1", "outcome": "done", "durationMs": 3}],
            }
        ],
    }
    # The next connection names the instance, and posts from its start.
    first.end()
    second.push(sse_event())
    assert isinstance(await stream.next(), EventItem)
    assert "instance=i_named&receipts=1" in str(http.requests[2].url)
    assert len(seen.senders) == 3
    later = seen.senders[2]
    assert later is not None
    with pytest.raises(BriefkastenError) as refused:
        await later(ReceiptsMessage((Receipt("dl_2", "done", 3),)))
    assert refused.value.code == "unauthorized"
    await stream.close()


async def test_sse_refusals_are_retried_with_backoff_until_one_is_final() -> None:
    body = Body()
    body.push(sse_event())
    body.end()
    http = FakeHttp(
        refusal(503),
        refusal(429, "rate_limited"),
        httpx.ConnectError("refused"),
        body,
        refusal(500),
        refusal(400, "receipts_required"),
    )
    stream, seen = make(http)
    assert isinstance(await stream.next(), EventItem)
    with pytest.raises(BriefkastenError) as final:
        await stream.next()
    assert final.value.code == "receipts_required"
    codes = [getattr(each, "code", type(each).__name__) for each in seen.errors]
    assert codes == ["bad_request", "rate_limited", "ConnectError", "bad_request"]
    # 100, 200, 400 ms jittered at a half; reset after the open; then 100, 200.
    assert seen.pauses.waits == [75, 150, 300, 75, 150]


@pytest.mark.parametrize(("status", "code"), [(401, "unauthorized"), (403, "tenant_suspended")])
async def test_a_refused_token_ends_the_stream(status: int, code: str) -> None:
    stream, seen = make(FakeHttp(refusal(status, code)))
    with pytest.raises(BriefkastenError) as final:
        await stream.next()
    assert final.value.code == code
    assert seen.errors == []


# ── WebSocket ───────────────────────────────────────────────────────────────────


async def test_a_websocket_reads_items_and_resumes_with_since() -> None:
    first, second = FakeSocket(), FakeSocket()
    connect = FakeConnector(first, second)
    stream, seen = make(FakeHttp(), connect, transport="websocket", instance="i_1", receipts=True)
    first.push("pong")
    first.push(b"binary")
    first.push("not json")
    first.push(ws_event("evt_1"))
    first.end(1006)
    assert isinstance(await stream.next(), EventItem)
    second.push(ws_event("evt_2"))
    assert isinstance(await stream.next(), EventItem)
    assert connect.calls[0][0] == (
        "ws://gateway.test/api/v1/stream?filter=%2A%3A%2A%3Aci%3A%2A%2A%3Adeploy.%2A"
        "&instance=i_1&receipts=1"
    )
    assert connect.calls[0][1]["authorization"] == "Bearer bk_sub_test"
    assert connect.calls[1][0].endswith("&since=evt_1")
    assert seen.opened == 2
    assert seen.senders[0] is not None
    assert seen.senders[1] is None
    send = seen.senders[2]
    assert send is not None
    await send(ReceiptsMessage((Receipt("dl_1", "done", 0),)))
    assert json.loads(second.sent[0]) == {
        "type": "receipts",
        "receipts": [{"delivery": "dl_1", "outcome": "done", "durationMs": 0}],
    }
    await stream.close()
    assert second.closed


@pytest.mark.parametrize(
    ("code", "error"),
    [(4400, "receipts_required"), (4403, "tenant_suspended"), (4404, "not_found")],
)
async def test_a_close_code_ends_the_stream_for_good(code: int, error: str) -> None:
    socket = FakeSocket()
    stream, _ = make(FakeHttp(), FakeConnector(socket), transport="websocket")
    socket.end(code)
    with pytest.raises(BriefkastenError) as final:
        await stream.next()
    assert final.value.code == error
    assert socket.closed


async def test_a_websocket_says_ping_as_text() -> None:
    socket = FakeSocket()
    stream, _ = make(FakeHttp(), FakeConnector(socket), transport="websocket", ping_ms=5)
    reading = asyncio.ensure_future(stream.next())
    await asyncio.sleep(0.05)
    assert socket.sent[:2] == ["ping", "ping"]
    socket.failing = ConnectionError("gone")
    await asyncio.sleep(0.02)
    await stream.close()
    assert await reading is None


async def test_auto_falls_back_to_sse_for_good_when_the_probe_answers() -> None:
    body = Body()
    http = FakeHttp(httpx.Response(200, content=b""), body)
    connect = FakeConnector(OSError("no upgrade"))
    stream, seen = make(http, connect, transport="auto", on_open=None)
    body.push(sse_event())
    assert isinstance(await stream.next(), EventItem)
    assert stream.using == "sse"
    assert len(connect.calls) == 1
    assert seen.errors == []
    assert seen.pauses.waits == [75]
    await stream.close()


async def test_a_forced_websocket_reports_the_failure_and_tries_again() -> None:
    socket = FakeSocket()
    failure = OSError("no upgrade")
    http = FakeHttp(httpx.Response(200, content=b""), httpx.ConnectError("down"))
    connect = FakeConnector(failure, failure, socket)
    stream, seen = make(http, connect, transport="websocket")
    socket.push(ws_event())
    assert isinstance(await stream.next(), EventItem)
    assert seen.errors == [failure, failure]
    assert stream.using == "websocket"
    await stream.close()


async def test_the_probe_tells_a_refusal() -> None:
    http = FakeHttp(refusal(503), refusal(401, "unauthorized"))
    connect = FakeConnector(OSError("x"), OSError("x"))
    stream, seen = make(http, connect, transport="auto")
    with pytest.raises(BriefkastenError) as final:
        await stream.next()
    assert final.value.code == "unauthorized"
    assert [getattr(each, "status", None) for each in seen.errors] == [503]


# ── closing ─────────────────────────────────────────────────────────────────────


async def test_close_ends_a_read_that_waits() -> None:
    body = Body()
    stream, _ = make(FakeHttp(body))
    reading = asyncio.ensure_future(stream.next())
    await settle()
    await stream.close()
    assert await reading is None
    assert body.closed
    assert await stream.next() is None


async def test_close_ends_a_backoff_and_an_attempt() -> None:
    stream, seen = make(FakeHttp(refusal(503)))
    never = asyncio.Event()

    async def wait(ms: float) -> None:
        seen.pauses.waits.append(ms)
        await never.wait()

    stream.config.sleep = wait
    reading = asyncio.ensure_future(stream.next())
    await settle()
    assert seen.pauses.waits == [75]
    await stream.close()
    assert await reading is None

    connect = FakeConnector()
    opening, _ = make(FakeHttp(), connect, transport="websocket")
    reading = asyncio.ensure_future(opening.next())
    await settle()
    assert len(connect.calls) == 1
    await opening.close()
    assert await reading is None


async def test_a_connection_that_opened_as_the_stream_closed_is_closed() -> None:
    socket = FakeSocket()
    connect = FakeConnector()
    stream, _ = make(FakeHttp(), connect, transport="websocket")
    reading = asyncio.ensure_future(stream.next())
    await settle()
    connect.outcomes.append(socket)
    connect.released.set()
    # The attempt ends in the same step the stream is stopped.
    stream._stop.set()  # pyright: ignore[reportPrivateUsage]
    assert await reading is None
    assert socket.closed


async def test_a_cancelled_read_cancels_its_work() -> None:
    body = Body()
    stream, _ = make(FakeHttp(body))
    reading = asyncio.ensure_future(stream.next())
    await settle()
    reading.cancel()
    with pytest.raises(asyncio.CancelledError):
        await reading
    await stream.close()
