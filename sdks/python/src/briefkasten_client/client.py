"""The low-level stream: :func:`listen` yields each event with what settles it."""

from __future__ import annotations

import asyncio
import functools
import random
import ssl
from collections.abc import Awaitable, Callable, Iterable
from types import TracebackType
from urllib.parse import urlsplit

import httpx

from briefkasten_client.cancellation import Cancellation
from briefkasten_client.clock import Clock, LoopCaller, SystemClock
from briefkasten_client.errors import BriefkastenError
from briefkasten_client.patterns import Patterns, address_pattern
from briefkasten_client.protocol import (
    STREAM_PATH,
    EventItem,
    GapItem,
    Hello,
    HelloItem,
    ReceiptError,
    RevokeItem,
    is_instance_id,
)
from briefkasten_client.receipts import Delivered, Outbox, Redact, Sender, Tracker
from briefkasten_client.stream import Stream, StreamConfig, Transport, with_query
from briefkasten_client.version import USER_AGENT
from briefkasten_client.websocket import Connector, connect_websocket

__all__ = [
    "DRAIN_MS",
    "PING_MS",
    "RECONNECT_DELAY_MS",
    "Listen",
    "check_instance",
    "listen",
    "stream_base",
]

#: The first wait before a reconnect, in milliseconds.
RECONNECT_DELAY_MS = 1000.0
#: How often a WebSocket says the text ``ping``, in milliseconds.
PING_MS = 30_000.0
#: On close, how long the deliveries handed on may still be settled, in milliseconds.
DRAIN_MS = 10_000.0


def stream_base(url: str) -> str:
    """The stream URL of a gateway's base URL (``<url>/api/v1/stream``, trailing slashes
    trimmed); a ``bad_request`` :class:`BriefkastenError` for one that is not http(s)."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise BriefkastenError("bad_request", f"url {url!r}: an http or https URL")
    return f"{url.rstrip('/')}{STREAM_PATH}"


def check_instance(instance: str | None) -> None:
    """Refuses an instance id that is not one, before any connection."""
    if instance is not None and not is_instance_id(instance):
        raise BriefkastenError("bad_request", f"instance {instance!r}: 1-64 of A-Z a-z 0-9 . _ -")


@functools.cache
def _tls() -> ssl.SSLContext:
    """Httpx's TLS configuration, made once: making it loads the CA bundle (about 50 ms), which
    every client would otherwise do again."""
    return httpx.create_ssl_context()


async def _sleep(ms: float) -> None:
    await asyncio.sleep(ms / 1000)


def listen(
    url: str,
    token: str | None = None,
    *,
    filters: Iterable[str] = (),
    project: str | None = None,
    since: str | None = None,
    transport: Transport = "sse",
    reconnect_delay_ms: float = RECONNECT_DELAY_MS,
    receipts: bool = False,
    instance: str | None = None,
    prefetch: int | None = None,
    max_run_ms: float | None = None,
    drain_ms: float = DRAIN_MS,
    ping_ms: float = PING_MS,
    redact_error: Callable[[BaseException], ReceiptError] | None = None,
    on_gap: Callable[[str], None] | None = None,
    on_hello: Callable[[Hello], None] | None = None,
    on_error: Callable[[BaseException], None] | None = None,
    on_open: Callable[[], None] | None = None,
    http: httpx.AsyncClient | None = None,
    connect: Connector | None = None,
    clock: Clock | None = None,
    sleep: Callable[[float], Awaitable[None]] | None = None,
    jitter: Callable[[], float] | None = None,
) -> Listen:
    """The events of a gateway's stream that match any filter (all without one), connection
    after connection.

    Use it as an async context manager and iterate it::

        async with listen("https://briefkasten.example", token, receipts=True) as stream:
            async for delivered in stream:
                await deploy(delivered.event.body)
                delivered.ack()

    Each item is a :class:`Delivered`; with receipts, settle it with ``ack()`` or ``nack()``. A
    refusal for good (``unauthorized``, ``forbidden``, ``tenant_suspended``, ``not_found``,
    ``receipts_required``) is raised from the iteration, once; every other failure goes to
    ``on_error`` and is retried, with a backoff from ``reconnect_delay_ms`` (jittered, doubled
    up to 30 s). A filter is a short ``source:event`` pattern or a full address glob
    (:func:`address_pattern`). The default transport is SSE.

    Closing (leaving the ``async with``, or :meth:`Listen.close`) hands nothing more on, gives
    the deliveries handed on ``drain_ms`` to be settled, cancels the rest, sends what is owed,
    and only then closes the connection.

    ``url`` is the gateway, e.g. ``https://briefkasten.example``, or a tenant's base on a
    multi-tenant gateway (``https://briefkasten.example/t/acme``). ``http`` and ``connect`` are
    the HTTP client and the WebSocket opener (an own ``httpx.AsyncClient`` for proxies or
    certificates); ``clock``, ``sleep`` and ``jitter`` are for tests. An invalid ``instance`` or
    URL raises a ``bad_request`` :class:`BriefkastenError` at once.
    """
    check_instance(instance)
    patterns = [address_pattern(each) for each in filters]
    params = [("filter", each) for each in patterns]
    if project is not None:
        params.append(("project", project))
    headers = {"user-agent": USER_AGENT}
    if token:
        headers["authorization"] = f"Bearer {token}"
    return Listen(
        _Options(
            url=with_query(stream_base(url), params),
            headers=headers,
            transport=transport,
            since=since,
            reconnect_delay_ms=reconnect_delay_ms,
            receipts=receipts,
            instance=instance,
            prefetch=prefetch if prefetch is None or prefetch > 0 else None,
            max_run_ms=max_run_ms,
            drain_ms=drain_ms,
            ping_ms=ping_ms,
            redact=redact_error,
            on_gap=on_gap,
            on_hello=on_hello,
            on_error=on_error,
            on_open=on_open,
            http=http,
            connect=connect or connect_websocket,
            clock=clock or SystemClock(),
            sleep=sleep or _sleep,
            jitter=jitter or random.random,
            filters=Patterns(patterns),
        )
    )


class _Options:
    """What :func:`listen` was given, checked."""

    def __init__(
        self,
        *,
        url: str,
        headers: dict[str, str],
        transport: Transport,
        since: str | None,
        reconnect_delay_ms: float,
        receipts: bool,
        instance: str | None,
        prefetch: int | None,
        max_run_ms: float | None,
        drain_ms: float,
        ping_ms: float,
        redact: Redact | None,
        on_gap: Callable[[str], None] | None,
        on_hello: Callable[[Hello], None] | None,
        on_error: Callable[[BaseException], None] | None,
        on_open: Callable[[], None] | None,
        http: httpx.AsyncClient | None,
        connect: Connector,
        clock: Clock,
        sleep: Callable[[float], Awaitable[None]],
        jitter: Callable[[], float],
        filters: Patterns,
    ) -> None:
        self.url = url
        self.headers = headers
        self.transport: Transport = transport
        self.since = since
        self.reconnect_delay_ms = reconnect_delay_ms
        self.receipts = receipts
        self.instance = instance
        self.prefetch = prefetch
        self.max_run_ms = max_run_ms
        self.drain_ms = drain_ms
        self.ping_ms = ping_ms
        self.redact = redact
        self.on_gap = on_gap
        self.on_hello = on_hello
        self.on_error = on_error
        self.on_open = on_open
        self.http = http
        self.connect = connect
        self.clock = clock
        self.sleep = sleep
        self.jitter = jitter
        self.filters = filters


class _Running:
    """A started stream: its connection's state, its deliveries and its receipts."""

    def __init__(self, options: _Options, on_error: Callable[[BaseException], None]) -> None:
        call = LoopCaller(asyncio.get_running_loop())
        self.http = options.http or httpx.AsyncClient(verify=_tls())
        self.owns_http = options.http is None
        self.outbox = Outbox(call, options.clock, on_error)
        self.tracker = Tracker(
            call, options.clock, self.outbox, redact=options.redact, max_run_ms=options.max_run_ms
        )
        self.stream = Stream(
            StreamConfig(
                url=options.url,
                headers=options.headers,
                transport=options.transport,
                since=options.since,
                instance=options.instance,
                receipts=options.receipts,
                prefetch=options.prefetch,
                delay_ms=options.reconnect_delay_ms,
                ping_ms=options.ping_ms,
                http=self.http,
                connect=options.connect,
                sleep=options.sleep,
                random=options.jitter,
                on_error=on_error,
                on_open=options.on_open,
                on_sender=self._sender,
            )
        )

    def _sender(self, send: Sender | None) -> None:
        if send is None:
            self.outbox.detach()
        else:
            self.outbox.attach(send)


class Listen:
    """The deliveries of :func:`listen`: an async iterator of :class:`Delivered`, and an async
    context manager that closes it."""

    def __init__(self, options: _Options) -> None:
        self._options = options
        self._running: _Running | None = None
        #: Cancelled once the close's drain is over: every delivery's cancellation is its child.
        self._closing = Cancellation()
        self._stopping = False
        self._closed: asyncio.Future[None] | None = None

    def _report(self, error: BaseException) -> None:
        if self._options.on_error is not None:
            self._options.on_error(error)

    def _start(self) -> _Running:
        if self._running is None:
            self._running = _Running(self._options, self._report)
        return self._running

    def __aiter__(self) -> Listen:
        return self

    async def __aenter__(self) -> Listen:
        return self

    async def __aexit__(
        self,
        kind: type[BaseException] | None,
        error: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self.close()

    async def __anext__(self) -> Delivered:
        """The next delivery to hand on; raises the refusal that ends the stream, once."""
        if self._stopping:
            raise StopAsyncIteration
        running = self._start()
        while True:
            try:
                item = await running.stream.next()
            except BriefkastenError:
                await self.close()
                raise
            # Closing: what is owed is still sent, but nothing more is handed on.
            if item is None or self._stopping:
                raise StopAsyncIteration
            if isinstance(item, GapItem):
                if self._options.on_gap is not None:
                    self._options.on_gap(item.since)
            elif isinstance(item, HelloItem):
                running.tracker.greet(item.hello)
                if self._options.on_hello is not None:
                    self._options.on_hello(item.hello)
            elif isinstance(item, RevokeItem):
                running.tracker.revoke(item.delivery)
            else:
                delivered = self._delivered(running, item)
                if delivered is not None:
                    return delivered

    def _delivered(self, running: _Running, item: EventItem) -> Delivered | None:
        delivered = running.tracker.track(item.event, item.delivery, self._closing)
        if delivered is None:
            return None
        # The gateway filters too; one that does not is filtered here, so a filter means the
        # same everywhere. What is not for this client is done with.
        filters = self._options.filters
        if filters and not filters.matches(item.event):
            delivered.ack()
            return None
        return delivered

    async def close(self) -> None:
        """Closes gracefully, once: hands nothing more on, gives the deliveries handed on the
        drain to be settled, cancels the rest, sends what is owed, and closes the connection."""
        if self._closed is None:
            self._closed = asyncio.ensure_future(self._shutdown())
        await asyncio.shield(self._closed)

    async def _shutdown(self) -> None:
        self._stopping = True
        running = self._running
        if running is None:
            return
        await running.tracker.drained(self._options.drain_ms)
        self._closing.cancel("the client closes")
        await running.outbox.flush()
        await running.stream.close()
        running.tracker.close()
        running.outbox.close()
        if running.owns_http:
            await running.http.aclose()
