import asyncio
import json
from typing import Any

import httpx
import pytest

from briefkasten_client.client import listen, stream_base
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
from briefkasten_client.protocol import Hello
from briefkasten_client.receipts import Delivered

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
    "type": "hello",
    "instance": "i_named",
    "subscriber": "workers",
    "mode": "one",
    "receipts": {"timeoutMs": 60000, "errors": True, "retryMs": 10000},
    "prefetch": None,
}


def event(id_: str = "evt_1", name: str = "deploy.started", delivery: str | None = None) -> str:
    message: dict[str, object] = {"type": "event", "event": {**ENVELOPE, "id": id_, "event": name}}
    if delivery is not None:
        message["delivery"] = {"id": delivery, "attempt": 1, "leaseMs": 60000}
    return json.dumps(message)


def sent(socket: FakeSocket) -> list[Any]:
    return [json.loads(each) for each in socket.sent if each != "ping"]


def test_listen_refuses_a_bad_instance_or_url_at_once() -> None:
    with pytest.raises(BriefkastenError) as bad:
        listen("http://gateway.test", "t", instance="not an id")
    assert bad.value.code == "bad_request"
    with pytest.raises(BriefkastenError) as url:
        listen("gateway.test", "t")
    assert url.value.code == "bad_request"
    with pytest.raises(BriefkastenError):
        listen("ftp://gateway.test", "t")
    assert stream_base("https://g.test/t/acme//") == "https://g.test/t/acme/api/v1/stream"


async def test_filters_go_as_full_addresses_with_the_project_and_the_token() -> None:
    socket = FakeSocket()
    connect = FakeConnector(socket)
    stream = listen(
        "http://gateway.test/t/acme/",
        "bk_sub_test",
        filters=["ci:deploy.*", "shop:generic:ci:**"],
        project="shop",
        transport="websocket",
        prefetch=0,
        connect=connect,
    )
    async with stream:
        socket.push(event())
        delivered = await anext(stream)
        assert delivered.event.id == "evt_1"
    url, headers = connect.calls[0]
    assert url == (
        "ws://gateway.test/t/acme/api/v1/stream?filter=%2A%3A%2A%3Aci%3A%2A%2A%3Adeploy.%2A"
        "&filter=shop%3Ageneric%3Aci%3A%2A%2A&project=shop"
    )
    assert headers["authorization"] == "Bearer bk_sub_test"
    assert headers["user-agent"].startswith("briefkasten-python/")


async def test_without_a_token_no_authorization_is_sent() -> None:
    body = Body()
    http = FakeHttp(body)
    stream = listen("http://gateway.test", None, http=http.client)
    body.push(f"id: evt_1\nevent: event\ndata: {json.dumps(ENVELOPE)}\n\n")
    async with stream:
        await anext(stream)
    assert "authorization" not in http.requests[0].headers
    assert not http.client.is_closed


async def test_an_event_the_filters_do_not_match_is_acked_and_not_handed_on() -> None:
    socket = FakeSocket()
    stream = listen(
        "http://gateway.test",
        "t",
        filters=["ci:deploy.*"],
        transport="websocket",
        receipts=True,
        connect=FakeConnector(socket),
    )
    socket.push(json.dumps(HELLO))
    socket.push(event("evt_1", "build.started", delivery="dl_1"))
    socket.push(event("evt_2", delivery="dl_2"))
    delivered = await anext(stream)
    assert delivered.event.id == "evt_2"
    delivered.ack()
    await stream.close()
    assert sent(socket) == [
        {
            "type": "receipts",
            "receipts": [
                {"delivery": "dl_1", "outcome": "done", "durationMs": 0},
                {"delivery": "dl_2", "outcome": "done", "durationMs": 0},
            ],
        }
    ]


async def test_gaps_hellos_revokes_and_a_redelivery_of_a_done_event() -> None:
    socket = FakeSocket()
    gaps: list[str] = []
    hellos: list[Hello] = []
    stream = listen(
        "http://gateway.test",
        "t",
        transport="websocket",
        receipts=True,
        on_gap=gaps.append,
        on_hello=hellos.append,
        connect=FakeConnector(socket),
    )
    socket.push(json.dumps(HELLO))
    socket.push(json.dumps({"type": "gap", "since": "evt_0"}))
    socket.push(event("evt_1", delivery="dl_1"))
    socket.push(json.dumps({"type": "revoke", "delivery": "dl_1", "reason": "expired"}))
    socket.push(event("evt_0", delivery="dl_0"))
    first = await anext(stream)
    other = await anext(stream)
    assert other.event.id == "evt_0"
    other.ack()
    assert first.cancelled.is_set()
    first.ack()
    socket.push(event("evt_1", delivery="dl_2"))
    socket.push(event("evt_2", delivery="dl_3"))
    second = await anext(stream)
    assert second.event.id == "evt_2"
    assert gaps == ["evt_0"]
    assert [each.instance for each in hellos] == ["i_named"]
    second.ack()
    await stream.close()
    receipts = sent(socket)[0]["receipts"]
    assert [each["delivery"] for each in receipts] == ["dl_0", "dl_1", "dl_2", "dl_3"]


async def test_without_callbacks_gaps_hellos_and_errors_go_unheard() -> None:
    socket = FakeSocket()
    stream = listen(
        "http://gateway.test",
        "t",
        transport="websocket",
        connect=FakeConnector(OSError("down"), socket),
        http=FakeHttp(httpx.ConnectError("down")).client,
        sleep=Pauses(),
    )
    socket.push(json.dumps(HELLO))
    socket.push(json.dumps({"type": "gap", "since": "evt_0"}))
    socket.push(event())
    assert (await anext(stream)).event.id == "evt_1"
    await stream.close()


async def test_a_final_refusal_is_raised_once_and_the_stream_ends() -> None:
    errors: list[BaseException] = []
    http = FakeHttp(refusal(503), refusal(401, "unauthorized"))
    stream = listen(
        "http://gateway.test", "t", on_error=errors.append, sleep=Pauses(), http=http.client
    )
    with pytest.raises(BriefkastenError) as final:
        await anext(stream)
    assert final.value.code == "unauthorized"
    assert [getattr(each, "status", None) for each in errors] == [503]
    with pytest.raises(StopAsyncIteration):
        await anext(stream)


async def test_close_ends_an_iteration_that_waits_and_closes_its_own_http() -> None:
    body = Body()
    seen: list[Delivered] = []
    stream = listen("http://gateway.test", "t", http=FakeHttp(body).client)

    async def read() -> None:
        async for delivered in stream:
            seen.append(delivered)

    reading = asyncio.ensure_future(read())
    await settle()
    await stream.close()
    await reading
    assert seen == []
    assert body.closed

    owned = listen("http://gateway.test", "t", transport="websocket", connect=FakeConnector())
    waiting = asyncio.ensure_future(anext(owned))
    await settle()
    await owned.close()
    with pytest.raises(StopAsyncIteration):
        await waiting


async def test_closing_before_any_read_does_nothing_more() -> None:
    stream = listen("http://gateway.test", "t")
    await stream.close()
    await stream.close()
    with pytest.raises(StopAsyncIteration):
        await anext(stream)


async def test_close_waits_for_the_held_deliveries_and_sends_their_receipts_first() -> None:
    socket = FakeSocket()
    stream = listen(
        "http://gateway.test",
        "t",
        transport="websocket",
        receipts=True,
        drain_ms=5000,
        connect=FakeConnector(socket),
    )
    socket.push(event("evt_1", delivery="dl_1"))
    delivered = await anext(stream)
    closing = asyncio.ensure_future(stream.close())
    await settle()
    assert not closing.done()
    assert not socket.closed
    # Handed on before the close: not handed on after it started.
    socket.push(event("evt_2", delivery="dl_2"))
    delivered.ack()
    await closing
    assert socket.closed
    assert [each["delivery"] for each in sent(socket)[0]["receipts"]] == ["dl_1"]
    assert not delivered.cancelled.is_set()


async def test_the_drain_ends_and_the_rest_are_cancelled() -> None:
    socket = FakeSocket()
    stream = listen(
        "http://gateway.test",
        "t",
        transport="websocket",
        receipts=True,
        drain_ms=10,
        connect=FakeConnector(socket),
    )
    socket.push(event("evt_1", delivery="dl_1"))
    socket.push(event("evt_2", delivery="dl_2"))
    delivered = await anext(stream)
    await stream.close()
    assert delivered.cancelled.is_set()
    assert delivered.cancelled.reason == "the client closes"
    assert sent(socket) == []


async def test_an_item_read_while_closing_is_not_handed_on() -> None:
    socket = FakeSocket()
    stream = listen(
        "http://gateway.test",
        "t",
        transport="websocket",
        receipts=True,
        drain_ms=5000,
        connect=FakeConnector(socket),
    )
    socket.push(event("evt_1", delivery="dl_1"))
    held = await anext(stream)
    reading = asyncio.ensure_future(anext(stream))
    await settle()
    closing = asyncio.ensure_future(stream.close())
    await settle()
    socket.push(event("evt_2", delivery="dl_2"))
    with pytest.raises(StopAsyncIteration):
        await reading
    held.ack()
    await closing


async def test_a_reconnect_waits_on_the_loop_by_default() -> None:
    first, second = FakeSocket(), FakeSocket()
    stream = listen(
        "http://gateway.test",
        "t",
        transport="websocket",
        reconnect_delay_ms=2,
        connect=FakeConnector(first, second),
    )
    first.end(1006)
    second.push(event())
    async with stream:
        assert (await anext(stream)).event.id == "evt_1"
