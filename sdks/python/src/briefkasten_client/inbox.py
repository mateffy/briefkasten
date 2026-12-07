"""The inbox: a client of a gateway that runs handlers.

Make an :class:`Inbox`, register handlers with :meth:`Inbox.on`, then :meth:`Inbox.run` it (or
:meth:`Inbox.run_sync` from a script).
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import os
import signal
from collections.abc import Awaitable, Callable, Iterable, Sequence
from contextlib import suppress
from types import TracebackType
from typing import TypeVar, overload

from briefkasten_client.cancellation import Cancellation
from briefkasten_client.client import (
    DRAIN_MS,
    PING_MS,
    RECONNECT_DELAY_MS,
    Listen,
    check_instance,
    listen,
    stream_base,
)
from briefkasten_client.errors import BriefkastenError
from briefkasten_client.events import Event
from briefkasten_client.patterns import Patterns
from briefkasten_client.protocol import INSTANCE_ENV, DeliveryInfo, Hello, ReceiptError
from briefkasten_client.receipts import Delivered, concurrency_of, settle_by
from briefkasten_client.stream import Transport
from briefkasten_client.websocket import Connector

__all__ = ["Context", "Handler", "Inbox", "LogLine"]

#: Where the inbox tells errors when no error handler is registered.
logger = logging.getLogger("briefkasten")

#: A handler: a coroutine function, or a plain function (run in a thread), of the event and its
#: context. Returning is done; raising is failed, with the error in the receipt.
Handler = Callable[[Event, "Context"], Awaitable[None] | None]
#: An error handler: hears every error the inbox goes on after, and the one it ends on.
ErrorHandler = Callable[[BaseException], None]

H = TypeVar("H", bound=Handler)
E = TypeVar("E", bound=ErrorHandler)


class LogLine(Exception):
    """A line a handler told with :meth:`Context.log`, as the error handlers hear it."""


class Context:
    """What a handler gets beside the event: its delivery, its cancellation, and how to settle
    it by hand."""

    __slots__ = ("_delivered", "_report")

    def __init__(self, delivered: Delivered, report: Callable[[BaseException], None]) -> None:
        self._delivered = delivered
        self._report = report

    def __repr__(self) -> str:
        return f"Context(event={self.event.id!r}, delivery={self.delivery!r})"

    @property
    def event(self) -> Event:
        """The event."""
        return self._delivered.event

    @property
    def delivery(self) -> DeliveryInfo | None:
        """With receipts, the event's delivery (its id, attempt and lease); ``None`` without."""
        return self._delivered.delivery

    @property
    def cancelled(self) -> Cancellation:
        """Set when the gateway takes the delivery back, when it runs past ``max_run_ms``, and
        when the inbox closes (after its drain). It is a request: the handler decides when to
        stop (``is_set()``, ``await wait()``, or ``wait_sync()`` in a sync handler)."""
        return self._delivered.cancelled

    def ack(self) -> None:
        """Answers the event done by hand; how the handler ends is then ignored. Without
        receipts it does nothing."""
        self._delivered.ack()

    def nack(self, *, retry_in: float | None = None, error: BaseException | None = None) -> None:
        """Answers the event failed by hand, retried in ``retry_in`` seconds (else by the
        subscriber's policy), with ``error`` in the receipt; how the handler ends is then
        ignored. Without receipts it does nothing."""
        self._delivered.nack(retry_in=retry_in, error=error)

    def log(self, message: str) -> None:
        """Tells the error handlers a line, naming the event."""
        event = self.event
        self._report(LogLine(f"{event.source}:{event.event} {event.id}: {message}"))


class _Registered:
    __slots__ = ("handler", "patterns")

    def __init__(self, patterns: Patterns, handler: Handler) -> None:
        self.patterns = patterns
        self.handler = handler


async def _call(handler: Handler, event: Event, context: Context) -> None:
    """Runs a handler: a coroutine function on the loop, any other in a thread (and what it
    answers awaited, if it is awaitable)."""
    if inspect.iscoroutinefunction(handler):
        result = handler(event, context)
    else:
        result = await asyncio.to_thread(handler, event, context)
    if inspect.isawaitable(result):
        await result


class Inbox:
    """A client of a gateway that runs handlers.

    It connects out over a WebSocket (SSE when no WebSocket opens), receives the events it
    subscribed to, and runs every handler whose pattern matches, in registration order: one
    event at a time, in order, without receipts; with ``receipts``, up to ``concurrency`` at
    once, each answered ``done`` or ``failed`` by how its handlers ended (the first failure).
    After any drop it reconnects with backoff; a subscriber in mode ``all`` resumes after the
    last event it handled, one in mode ``one`` where the gateway keeps its group's place::

        inbox = Inbox("https://briefkasten.example", os.environ.get("BRIEFKASTEN_TOKEN"))

        @inbox.on("github:pull_request.opened")
        async def opened(event: Event, ctx: Context) -> None:
            print(event.body["number"])

        inbox.run_sync()

    It checks its options at once: a missing token raises an ``unauthorized``
    :class:`BriefkastenError` ("is its environment variable set?"), an invalid instance or URL a
    ``bad_request`` one. ``instance`` defaults to ``BRIEFKASTEN_INSTANCE``.
    """

    def __init__(
        self,
        url: str,
        token: str | None,
        *,
        filters: Iterable[str] = (),
        project: str | None = None,
        since: str | None = None,
        transport: Transport = "auto",
        reconnect_delay_ms: float = RECONNECT_DELAY_MS,
        receipts: bool = False,
        instance: str | None = None,
        prefetch: int | None = None,
        concurrency: int | None = None,
        max_run_ms: float | None = None,
        drain_ms: float = DRAIN_MS,
        ping_ms: float = PING_MS,
        redact_error: Callable[[BaseException], ReceiptError] | None = None,
        on_event: Callable[[Event], Awaitable[None] | None] | None = None,
        on_hello: Callable[[Hello], None] | None = None,
        on_gap: Callable[[str], None] | None = None,
        connect: Connector | None = None,
    ) -> None:
        if not token:
            raise BriefkastenError(
                "unauthorized",
                "Inbox needs a subscriber token (bk_sub_…): is its environment variable set?",
            )
        given = os.environ.get(INSTANCE_ENV) if instance is None else instance
        check_instance(given or None)
        stream_base(url)
        self._handlers: list[_Registered] = []
        self._errors: list[ErrorHandler] = []
        self._on_event = on_event
        self._concurrency = concurrency_of(receipts, concurrency, prefetch)
        self._listen = self._make_listen(
            url,
            token,
            filters=list(filters),
            project=project,
            since=since,
            transport=transport,
            reconnect_delay_ms=reconnect_delay_ms,
            receipts=receipts,
            instance=given or None,
            prefetch=prefetch,
            max_run_ms=max_run_ms,
            drain_ms=drain_ms,
            ping_ms=ping_ms,
            redact_error=redact_error,
            on_hello=on_hello,
            on_gap=on_gap,
            connect=connect,
        )
        self._ran = False
        self._stream: Listen | None = None
        self._task: asyncio.Future[None] | None = None
        self._done: asyncio.Future[BriefkastenError | None] | None = None

    def _make_listen(
        self,
        url: str,
        token: str,
        *,
        filters: Sequence[str],
        project: str | None,
        since: str | None,
        transport: Transport,
        reconnect_delay_ms: float,
        receipts: bool,
        instance: str | None,
        prefetch: int | None,
        max_run_ms: float | None,
        drain_ms: float,
        ping_ms: float,
        redact_error: Callable[[BaseException], ReceiptError] | None,
        on_hello: Callable[[Hello], None] | None,
        on_gap: Callable[[str], None] | None,
        connect: Connector | None,
    ) -> Callable[[], Listen]:
        """What makes the stream once the inbox runs, on its loop."""

        def make() -> Listen:
            return listen(
                url,
                token,
                filters=filters,
                project=project,
                since=since,
                transport=transport,
                receipts=receipts,
                instance=instance,
                prefetch=prefetch,
                max_run_ms=max_run_ms,
                redact_error=redact_error,
                on_gap=on_gap,
                on_hello=on_hello,
                on_error=self._report,
                connect=connect,
                reconnect_delay_ms=reconnect_delay_ms,
                drain_ms=drain_ms,
                ping_ms=ping_ms,
            )

        return make

    @overload
    def on(self, pattern: str | Sequence[str]) -> Callable[[H], H]: ...

    @overload
    def on(self, pattern: str | Sequence[str], handler: H) -> H: ...

    def on(self, pattern: str | Sequence[str], handler: H | None = None) -> H | Callable[[H], H]:
        """Runs ``handler`` for every event that matches the pattern (short or full, see
        :func:`address_pattern`), or any of several. As a decorator, or called with the
        handler. Every matching handler runs, in the order they were registered."""
        patterns = Patterns([pattern] if isinstance(pattern, str) else pattern)

        def register(each: H) -> H:
            self._handlers.append(_Registered(patterns, each))
            return each

        return register if handler is None else register(handler)

    def on_error(self, handler: E) -> E:
        """Hears every error the inbox goes on after (connections that failed or were refused,
        receipts that could not be sent, handlers that failed, :meth:`Context.log` lines) and
        the one it ends on. Without one, they go to the ``briefkasten`` logger. A decorator."""
        self._errors.append(handler)
        return handler

    def _report(self, error: BaseException) -> None:
        if not self._errors:
            logger.warning("briefkasten: %s", error)
        for handler in self._errors:
            handler(error)

    async def run(self) -> None:
        """Connects and runs the handlers until :meth:`close`, then returns. When the gateway
        refuses the stream for good (``unauthorized``, ``forbidden``, ``tenant_suspended``,
        ``not_found``, ``receipts_required``), it tells the error handlers and raises that
        :class:`BriefkastenError`. It runs once."""
        if self._ran:
            raise RuntimeError("an Inbox runs once")
        self._ran = True
        done = self._finished()
        if done.done():
            # Closed before it ran.
            return
        stream = self._stream = self._listen()
        ended: BriefkastenError | None = None
        slots = asyncio.Semaphore(self._concurrency)
        running: set[asyncio.Task[None]] = set()
        try:
            while True:
                # Without room for another event, the next one is not read.
                await slots.acquire()
                try:
                    delivered = await stream.__anext__()
                except StopAsyncIteration:
                    break
                except BriefkastenError as error:
                    ended = error
                    break
                task = asyncio.ensure_future(self._handle(delivered))
                running.add(task)
                task.add_done_callback(running.discard)
                task.add_done_callback(lambda _: slots.release())
        finally:
            await stream.close()
            await asyncio.gather(*running, return_exceptions=True)
            if ended is not None:
                self._report(ended)
            done.set_result(ended)
        if ended is not None:
            raise ended

    def _finished(self) -> asyncio.Future[BriefkastenError | None]:
        if self._done is None:
            self._done = asyncio.get_running_loop().create_future()
        return self._done

    async def _handle(self, delivered: Delivered) -> None:
        """Runs one event through every matching handler; with receipts its outcome is its
        receipt: the first failure, else done."""
        context = Context(delivered, self._report)
        failure: BaseException | None = None
        for registered in self._handlers:
            if not registered.patterns.matches(delivered.event):
                continue
            try:
                await _call(registered.handler, delivered.event, context)
            except Exception as error:
                self._report(error)
                failure = failure or error
        settle_by(delivered, failure)
        if self._on_event is not None:
            try:
                result = self._on_event(delivered.event)
                if inspect.isawaitable(result):
                    await result
            except Exception as error:
                self._report(error)

    async def close(self) -> None:
        """Takes no more events, waits for the running handlers (at most ``drain_ms``, 10 s by
        default, then sets their cancellation and still waits for them), sends their receipts,
        then closes the connection. Before :meth:`run`, the run returns at once."""
        done = self._finished()
        if self._stream is None:
            if not done.done():
                done.set_result(None)
            return
        await self._stream.close()
        await asyncio.shield(done)

    async def wait_closed(self) -> BriefkastenError | None:
        """Waits until the inbox ended: answers the error it ended on, or ``None`` after
        :meth:`close`."""
        return await asyncio.shield(self._finished())

    def run_sync(self) -> None:
        """Runs the inbox until SIGINT or SIGTERM (a graceful close), from code that is not
        async: ``asyncio.run(...)``. Raises the refusal it ended on."""
        asyncio.run(self._run_until_signal())

    async def _run_until_signal(self) -> None:
        loop = asyncio.get_running_loop()
        for each in (signal.SIGINT, signal.SIGTERM):
            with suppress(NotImplementedError, RuntimeError, ValueError):
                loop.add_signal_handler(each, lambda: asyncio.ensure_future(self.close()))
        try:
            await self.run()
        finally:
            for each in (signal.SIGINT, signal.SIGTERM):
                with suppress(NotImplementedError, RuntimeError, ValueError):
                    loop.remove_signal_handler(each)

    async def __aenter__(self) -> Inbox:
        """Runs the inbox in the background until the block ends."""
        self._task = asyncio.ensure_future(self.run())
        return self

    async def __aexit__(
        self,
        kind: type[BaseException] | None,
        error: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self.close()
        if self._task is None:
            return
        ended = await asyncio.gather(self._task, return_exceptions=True)
        if error is None and isinstance(ended[0], BriefkastenError):
            raise ended[0]
