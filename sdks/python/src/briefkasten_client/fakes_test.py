"""Fakes the tests share: a clock they drive, a wire that keeps what was sent, an error log."""

from __future__ import annotations

import asyncio
import itertools
import json
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from typing import Any

import httpx

from briefkasten_client.clock import Cancel
from briefkasten_client.events import Event
from briefkasten_client.protocol import (
    ClientMessage,
    DeliveryInfo,
    Hello,
    HelloReceipts,
    encode_client_message,
)


@dataclass
class _Timer:
    at: float
    order: int
    run: Callable[[], None]
    cancelled: bool = False


class FakeClock:
    """A clock that moves only when a test says: ``advance`` runs the timers due, in order."""

    def __init__(self) -> None:
        self.at = 0.0
        self._timers: list[_Timer] = []
        self._order = itertools.count()

    def now(self) -> float:
        return self.at

    def set(self, run: Callable[[], None], ms: float) -> Cancel:
        timer = _Timer(self.at + ms, next(self._order), run)
        self._timers.append(timer)

        def cancel() -> None:
            timer.cancelled = True

        return cancel

    def pending(self) -> int:
        return sum(1 for each in self._timers if not each.cancelled)

    def advance(self, ms: float) -> None:
        target = self.at + ms
        while True:
            due = [each for each in self._timers if not each.cancelled and each.at <= target]
            if not due:
                break
            timer = min(due, key=lambda each: (each.at, each.order))
            self._timers.remove(timer)
            self.at = max(self.at, timer.at)
            timer.run()
        self.at = target


async def settle() -> None:
    """Lets every task that can run, run."""
    for _ in range(20):
        await asyncio.sleep(0)


@dataclass
class Wire:
    """A connection's sender: keeps each message as the wire's JSON, or refuses."""

    messages: list[dict[str, object]] = field(default_factory=list[dict[str, object]])
    failing: BaseException | None = None
    gate: asyncio.Event | None = None

    async def send(self, message: ClientMessage) -> None:
        if self.gate is not None:
            await self.gate.wait()
        if self.failing is not None:
            raise self.failing
        self.messages.append(encode_client_message(message))

    def receipts(self) -> dict[str, Any]:
        """Every receipt sent, by its delivery id (the last one of each)."""
        sent: dict[str, Any] = {}
        for message in json.loads(json.dumps(self.messages)):
            for receipt in message.get("receipts", []):
                sent[receipt["delivery"]] = receipt
        return sent

    def deliveries(self) -> list[list[str]]:
        """Each message's delivery ids."""
        found: list[list[str]] = []
        for message in self.messages:
            items = message.get("receipts", message.get("deliveries"))
            assert isinstance(items, list)
            ids: list[str] = []
            for item in items:  # pyright: ignore[reportUnknownVariableType]
                assert isinstance(item, dict)
                delivery = item["delivery"]  # pyright: ignore[reportUnknownVariableType]
                assert isinstance(delivery, str)
                ids.append(delivery)
            found.append(ids)
        return found


@dataclass
class Errors:
    """The errors a client reported."""

    seen: list[BaseException] = field(default_factory=list[BaseException])

    def __call__(self, error: BaseException) -> None:
        self.seen.append(error)


def event(id_: str = "evt_1", source: str = "ci", name: str = "deploy.started") -> Event:
    return Event(id_, "acme", "shop", "generic", source, "main", name, "2026-01-01T00:00:00Z", {})


def delivery(id_: str = "dl_1", lease_ms: int = 60_000, attempt: int = 1) -> DeliveryInfo:
    return DeliveryInfo(id_, attempt, lease_ms)


def hello(timeout_ms: int = 60_000, errors: bool = True, retry_ms: int = 10_000) -> Hello:
    return Hello("i_1", "workers", "one", HelloReceipts(timeout_ms, errors, retry_ms), None)


# ── transports ──────────────────────────────────────────────────────────────────


class FakeSocket:
    """An open WebSocket the test feeds: ``push`` a message, ``end`` with a close code."""

    def __init__(self) -> None:
        self.incoming: asyncio.Queue[str | bytes | None] = asyncio.Queue()
        self.sent: list[str] = []
        self.closed = False
        self.code: int | None = None
        self.failing: BaseException | None = None

    def push(self, message: str | bytes) -> None:
        self.incoming.put_nowait(message)

    def end(self, code: int | None = 1000) -> None:
        self.code = code
        self.incoming.put_nowait(None)

    async def recv(self) -> str | bytes | None:
        return await self.incoming.get()

    async def send(self, text: str) -> None:
        if self.failing is not None:
            raise self.failing
        if self.closed:
            raise ConnectionError("closed")
        self.sent.append(text)

    async def close(self) -> None:
        self.closed = True
        self.end(self.code or 1000)

    @property
    def close_code(self) -> int | None:
        return self.code


class FakeConnector:
    """Opens the sockets (or raises the errors) it was given, in order, and keeps each URL and
    the headers it was asked with. With none left, it waits until ``release``."""

    def __init__(self, *outcomes: FakeSocket | BaseException) -> None:
        self.outcomes = list(outcomes)
        self.calls: list[tuple[str, dict[str, str]]] = []
        self.released = asyncio.Event()

    async def __call__(self, url: str, headers: Any) -> FakeSocket:
        self.calls.append((url, dict(headers)))
        while not self.outcomes:
            await self.released.wait()
            self.released.clear()
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome


class Body:
    """An HTTP body the test feeds: ``push`` bytes, ``end`` it, or ``fail`` it."""

    def __init__(self) -> None:
        self.queue: asyncio.Queue[bytes | BaseException | None] = asyncio.Queue()
        self.closed = False

    def push(self, chunk: bytes | str) -> None:
        self.queue.put_nowait(chunk.encode() if isinstance(chunk, str) else chunk)

    def end(self) -> None:
        self.queue.put_nowait(None)

    def fail(self, error: BaseException) -> None:
        self.queue.put_nowait(error)

    async def chunks(self) -> AsyncIterator[bytes]:
        while True:
            chunk = await self.queue.get()
            if chunk is None:
                return
            if isinstance(chunk, BaseException):
                raise chunk
            yield chunk

    async def aclose(self) -> None:
        self.closed = True


Answer = Callable[[Any], Any]


class FakeHttp:
    """An HTTP client over httpx's mock transport: each request takes the next answer (a
    response, a ``Body`` for a 200 event stream, an error to raise, or a function of the
    request); the requests are kept."""

    def __init__(self, *answers: Any) -> None:
        self.answers = list(answers)
        self.requests: list[Any] = []
        self.client = httpx.AsyncClient(transport=httpx.MockTransport(self._handle))

    def _handle(self, request: Any) -> Any:
        self.requests.append(request)
        answer = self.answers.pop(0) if self.answers else httpx.Response(503)
        if callable(answer) and not isinstance(answer, Body):
            answer = answer(request)
        if isinstance(answer, BaseException):
            raise answer
        if isinstance(answer, Body):
            return httpx.Response(
                200, headers={"content-type": "text/event-stream"}, stream=_Stream(answer)
            )
        return answer


class _Stream(httpx.AsyncByteStream):
    """A ``Body`` as httpx's async byte stream."""

    def __init__(self, body: Body) -> None:
        self.body = body

    async def __aiter__(self) -> AsyncIterator[bytes]:
        async for chunk in self.body.chunks():
            yield chunk

    async def aclose(self) -> None:
        await self.body.aclose()


def refusal(status: int, code: str | None = None, message: str = "refused") -> Any:
    """An API refusal with its error body."""
    body = {"error": {"code": code, "message": message}} if code else {}
    return httpx.Response(status, json=body)


class Pauses:
    """The backoff's sleeps: kept, and over at once."""

    def __init__(self) -> None:
        self.waits: list[float] = []

    async def __call__(self, ms: float) -> None:
        self.waits.append(ms)
        await asyncio.sleep(0)
