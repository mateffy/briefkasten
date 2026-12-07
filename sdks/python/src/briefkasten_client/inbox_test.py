import asyncio
import json
import logging
import os
import signal
import threading
from typing import Any

import pytest

from briefkasten_client.errors import AlreadyRunning, BriefkastenError
from briefkasten_client.events import Event
from briefkasten_client.fakes_test import FakeConnector, FakeSocket, settle
from briefkasten_client.inbox import Context, Inbox, LogLine

URL = "http://gateway.test"
ENVELOPE: dict[str, object] = {
    "id": "evt_1",
    "tenant": "acme",
    "project": "shop",
    "adapter": "generic",
    "source": "ci",
    "target": "main",
    "event": "deploy.started",
    "at": "2026-01-01T00:00:00Z",
    "body": {"n": 1},
}
HELLO = json.dumps(
    {
        "type": "hello",
        "instance": "i_1",
        "subscriber": "workers",
        "mode": "one",
        "receipts": {"timeoutMs": 60000, "errors": True, "retryMs": 0},
        "prefetch": None,
    }
)


def event(id_: str = "evt_1", name: str = "deploy.started", delivery: str | None = None) -> str:
    message: dict[str, object] = {"type": "event", "event": {**ENVELOPE, "id": id_, "event": name}}
    if delivery is not None:
        message["delivery"] = {"id": delivery, "attempt": 1, "leaseMs": 60000}
    return json.dumps(message)


def receipts(socket: FakeSocket) -> dict[str, Any]:
    found: dict[str, Any] = {}
    for text in socket.sent:
        if text != "ping":
            for receipt in json.loads(text).get("receipts", []):
                found[receipt["delivery"]] = receipt
    return found


def inbox(socket: FakeSocket, **options: Any) -> Inbox:
    return Inbox(
        URL, "bk_sub_test", transport="websocket", connect=FakeConnector(socket), **options
    )


async def until(check: Any, seconds: float = 2) -> None:
    for _ in range(int(seconds / 0.005)):
        if check():
            return
        await asyncio.sleep(0.005)
    raise AssertionError("never")


# ── options ─────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("token", [None, ""])
def test_a_missing_token_is_refused_at_once(token: str | None) -> None:
    with pytest.raises(BriefkastenError) as refused:
        Inbox(URL, token)
    assert refused.value.code == "unauthorized"
    assert "environment variable" in refused.value.message


def test_a_bad_instance_or_url_is_refused_at_once(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(BriefkastenError) as bad:
        Inbox(URL, "t", instance="no spaces")
    assert bad.value.code == "bad_request"
    monkeypatch.setenv("BRIEFKASTEN_INSTANCE", "no spaces")
    with pytest.raises(BriefkastenError):
        Inbox(URL, "t")
    with pytest.raises(BriefkastenError):
        Inbox("not a url", "t", instance="i_1")


@pytest.mark.parametrize(
    ("env", "given", "sent"),
    [("i_env", None, "i_env"), ("i_env", "i_given", "i_given"), ("", None, None)],
)
async def test_the_instance_defaults_to_briefkasten_instance(
    monkeypatch: pytest.MonkeyPatch, env: str, given: str | None, sent: str | None
) -> None:
    monkeypatch.setenv("BRIEFKASTEN_INSTANCE", env)
    socket = FakeSocket()
    connect = FakeConnector(socket)
    made = Inbox(URL, "t", transport="websocket", instance=given, connect=connect)
    running = asyncio.ensure_future(made.run())
    await until(lambda: connect.calls)
    await made.close()
    await running
    url = connect.calls[0][0]
    assert (f"instance={sent}" in url) if sent else ("instance" not in url)


# ── handlers ────────────────────────────────────────────────────────────────────


async def test_every_matching_handler_runs_in_order_sync_ones_in_a_thread() -> None:
    socket = FakeSocket()
    made = inbox(socket)
    ran: list[str] = []
    loop_thread = threading.current_thread()

    @made.on("ci:deploy.*")
    async def first(event: Event, ctx: Context) -> None:
        ran.append(f"first {event.id} {event.body['n']}")

    @made.on(["other:x", "ci:deploy.started"])
    def second(event: Event, ctx: Context) -> None:
        assert threading.current_thread() is not loop_thread
        ran.append("second")

    async def later(event: Event, ctx: Context) -> None:
        ran.append("awaited")

    def third(event: Event, ctx: Context) -> Any:
        return later(event, ctx)

    assert made.on("ci:**", third) is third
    made.on("ci:build.*", first)
    socket.push(event())
    async with made:
        await until(lambda: len(ran) == 3)
    assert ran == ["first evt_1 1", "second", "awaited"]


async def test_the_first_failure_is_the_outcome_and_every_failure_is_told() -> None:
    socket = FakeSocket()
    made = inbox(socket, receipts=True)
    told: list[BaseException] = []
    made.on_error(told.append)
    ran: list[str] = []

    @made.on("ci:deploy.*")
    async def fails(event: Event, ctx: Context) -> None:
        raise ValueError("first")

    @made.on("ci:deploy.*")
    def also_fails(event: Event, ctx: Context) -> None:
        raise KeyError("second")

    @made.on("ci:deploy.*")
    async def runs_anyway(event: Event, ctx: Context) -> None:
        ran.append(event.id)

    socket.push(HELLO)
    socket.push(event(delivery="dl_1"))
    async with made:
        await until(lambda: "dl_1" in receipts(socket))
    sent = receipts(socket)["dl_1"]
    assert sent["outcome"] == "failed"
    assert sent["error"]["message"] == "first"
    assert sent["error"]["type"] == "ValueError"
    assert ran == ["evt_1"]
    assert [type(each).__name__ for each in told] == ["ValueError", "KeyError"]


async def test_already_running_is_retried_after_the_lock() -> None:
    socket = FakeSocket()
    made = inbox(socket, receipts=True)

    @made.on("ci:**")
    async def running(event: Event, ctx: Context) -> None:
        raise AlreadyRunning(event.id, 61_500)

    made.on_error(ignore)
    socket.push(HELLO)
    socket.push(event(delivery="dl_1"))
    async with made:
        await until(lambda: "dl_1" in receipts(socket))
    assert receipts(socket)["dl_1"] == {
        "delivery": "dl_1",
        "outcome": "failed",
        "durationMs": receipts(socket)["dl_1"]["durationMs"],
        "retryIn": 62,
    }


async def test_the_context_settles_by_hand_logs_and_knows_its_delivery() -> None:
    socket = FakeSocket()
    made = inbox(socket, receipts=True)
    told: list[BaseException] = []
    made.on_error(told.append)
    seen: list[Context] = []

    @made.on("ci:deploy.started")
    def by_hand(event: Event, ctx: Context) -> None:
        seen.append(ctx)
        ctx.log("starting")
        ctx.nack(retry_in=30, error=RuntimeError("not yet"))
        raise RuntimeError("ignored outcome")

    @made.on("ci:deploy.finished")
    async def acked(event: Event, ctx: Context) -> None:
        ctx.ack()
        raise RuntimeError("ignored too")

    socket.push(HELLO)
    socket.push(event("evt_1", delivery="dl_1"))
    socket.push(event("evt_2", "deploy.finished", delivery="dl_2"))
    async with made:
        await until(lambda: len(told) == 3)
    sent = receipts(socket)
    assert sent["dl_1"]["retryIn"] == 30
    assert sent["dl_1"]["error"]["message"] == "not yet"
    assert sent["dl_2"]["outcome"] == "done"
    ctx = seen[0]
    assert ctx.event.id == "evt_1"
    assert ctx.delivery is not None
    assert ctx.delivery.id == "dl_1"
    assert not ctx.cancelled.is_set()
    assert repr(ctx) == (
        "Context(event='evt_1', delivery=DeliveryInfo(id='dl_1', attempt=1, lease_ms=60000))"
    )
    assert isinstance(told[0], LogLine)
    assert str(told[0]) == "ci:deploy.started evt_1: starting"


async def test_without_an_error_handler_errors_go_to_the_logger(
    caplog: pytest.LogCaptureFixture,
) -> None:
    socket = FakeSocket()
    made = inbox(socket)

    @made.on("ci:**")
    async def fails(event: Event, ctx: Context) -> None:
        raise ValueError("unheard")

    socket.push(event())
    with caplog.at_level(logging.WARNING, logger="briefkasten"):
        async with made:
            await until(lambda: caplog.records)
    assert caplog.records[0].getMessage() == "briefkasten: unheard"


async def test_on_event_runs_after_each_handled_event() -> None:
    socket = FakeSocket()
    stored: list[str] = []
    told: list[BaseException] = []

    async def store(event: Event) -> None:
        stored.append(event.id)
        if event.id == "evt_2":
            raise OSError("disk full")

    made = inbox(socket, on_event=store)
    made.on_error(told.append)
    socket.push(event("evt_1"))
    socket.push(event("evt_2"))
    async with made:
        await until(lambda: len(told) == 1)
    assert stored == ["evt_1", "evt_2"]

    plain = FakeSocket()
    synced: list[str] = []

    def sync(event: Event) -> None:
        synced.append(event.id)

    other = inbox(plain, on_event=sync)
    plain.push(event("evt_3"))
    async with other:
        await until(lambda: synced == ["evt_3"])


@pytest.mark.parametrize(("receipts_on", "concurrency", "most"), [(True, 2, 2), (False, 8, 1)])
async def test_events_run_up_to_the_concurrency_with_receipts_else_one_at_a_time(
    receipts_on: bool, concurrency: int, most: int
) -> None:
    socket = FakeSocket()
    made = inbox(socket, receipts=receipts_on, concurrency=concurrency)
    running = 0
    peak = 0
    done: list[str] = []

    @made.on("ci:**")
    async def slow(event: Event, ctx: Context) -> None:
        nonlocal running, peak
        running += 1
        peak = max(peak, running)
        await asyncio.sleep(0.02)
        running -= 1
        done.append(event.id)

    for index in range(4):
        socket.push(event(f"evt_{index}", delivery=f"dl_{index}" if receipts_on else None))
    async with made:
        await until(lambda: len(done) == 4)
    assert peak == most
    assert done == [f"evt_{index}" for index in range(4)] or receipts_on


# ── running and closing ─────────────────────────────────────────────────────────


async def test_close_waits_for_a_running_handler_and_cancels_it_after_the_drain() -> None:
    socket = FakeSocket()
    made = inbox(socket, receipts=True, drain_ms=20)
    finished: list[str] = []

    @made.on("ci:**")
    async def long(event: Event, ctx: Context) -> None:
        await ctx.cancelled.wait()
        finished.append(ctx.cancelled.reason or "")

    socket.push(HELLO)
    socket.push(event(delivery="dl_1"))
    running = asyncio.ensure_future(made.run())
    await until(lambda: made._stream is not None)  # pyright: ignore[reportPrivateUsage]
    await settle()
    await made.close()
    await running
    assert finished == ["the client closes"]
    assert await made.wait_closed() is None


async def test_it_runs_once_and_a_close_before_the_run_ends_it_at_once() -> None:
    made = inbox(FakeSocket())
    await made.close()
    await made.close()
    await made.run()
    with pytest.raises(RuntimeError):
        await made.run()
    assert await made.wait_closed() is None


async def test_a_final_refusal_ends_the_run_and_is_told_once() -> None:
    socket = FakeSocket()
    made = inbox(socket)
    told: list[BaseException] = []
    made.on_error(told.append)
    socket.end(4403)
    with pytest.raises(BriefkastenError) as ended:
        await made.run()
    assert ended.value.code == "tenant_suspended"
    assert told == [ended.value]
    assert await made.wait_closed() is ended.value
    await made.close()


async def test_async_with_raises_the_refusal_it_ended_on() -> None:
    socket = FakeSocket()
    made = inbox(socket)
    made.on_error(ignore)
    socket.end(4404)
    with pytest.raises(BriefkastenError) as ended:
        async with made:
            await made.wait_closed()
    assert ended.value.code == "not_found"

    other = FakeSocket()
    failing = inbox(other)
    failing.on_error(ignore)
    other.end(4404)
    with pytest.raises(KeyError):
        await raise_inside(failing)


async def raise_inside(made: Inbox) -> None:
    async with made:
        await made.wait_closed()
        raise KeyError("the app's own")


def ignore(_error: BaseException) -> None:
    pass


async def test_leaving_an_inbox_that_never_ran() -> None:
    made = inbox(FakeSocket())
    await made.__aexit__(None, None, None)


def test_run_sync_runs_until_sigterm() -> None:
    def connect_then_stop(url: str, headers: Any) -> Any:
        os.kill(os.getpid(), signal.SIGTERM)
        return FakeConnector(FakeSocket())(url, headers)

    made = Inbox(URL, "t", transport="websocket", connect=connect_then_stop)
    made.run_sync()


def test_run_sync_raises_the_refusal() -> None:
    socket = FakeSocket()

    async def connect(url: str, headers: Any) -> FakeSocket:
        socket.end(4404)
        return socket

    made = Inbox(URL, "t", transport="websocket", connect=connect)
    made.on_error(ignore)
    with pytest.raises(BriefkastenError):
        made.run_sync()


def test_run_sync_off_the_main_thread_runs_without_signals() -> None:
    raised: list[BaseException] = []

    async def connect(url: str, headers: Any) -> FakeSocket:
        socket = FakeSocket()
        socket.end(4404)
        return socket

    def run() -> None:
        made = Inbox(URL, "t", transport="websocket", connect=connect)
        made.on_error(ignore)
        try:
            made.run_sync()
        except BriefkastenError as error:
            raised.append(error)

    thread = threading.Thread(target=run)
    thread.start()
    thread.join()
    assert len(raised) == 1
