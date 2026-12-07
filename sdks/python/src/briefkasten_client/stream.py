"""The client side of the event stream, over either transport.

It reconnects with a jittered, doubling backoff when the connection drops or is refused, and
resumes after the last event it handed on (``Last-Event-ID`` on SSE, ``?since=`` on a
WebSocket). A refused token (401, 403) or receipts required ends it with a
:class:`BriefkastenError`; so does a WebSocket the gateway closes because its tenant was
suspended or deleted. Every other failure goes to ``on_error`` and is retried.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal, TypeAlias, TypeVar
from urllib.parse import urlencode, urlsplit, urlunsplit

import httpx

from briefkasten_client.errors import BriefkastenError, api_error_of
from briefkasten_client.protocol import (
    RECEIPTS_SUFFIX,
    ClientMessage,
    EventItem,
    HelloItem,
    Item,
    encode_client_message,
)
from briefkasten_client.receipts import Sender
from briefkasten_client.sse import SseReader
from briefkasten_client.websocket import Connector, WebSocketConnection

__all__ = [
    "MAX_DELAY_MS",
    "Stream",
    "StreamConfig",
    "Transport",
    "is_final",
    "jittered",
    "refusal_of",
    "websocket_url",
    "with_query",
]

#: How the stream travels: ``auto`` is a WebSocket, falling back to SSE for good when the
#: gateway serves the stream over HTTP but no WebSocket opens (a proxy that does not pass
#: upgrades).
Transport: TypeAlias = Literal["auto", "websocket", "sse"]

#: The longest wait between two attempts.
MAX_DELAY_MS = 30_000.0
#: How long an SSE stream's request may take to answer, in seconds; its body may be idle for
#: good.
CONNECT_TIMEOUT = 30.0

T = TypeVar("T")


def jittered(delay_ms: float, random: float) -> float:
    """A reconnect's pause: a random part of the backoff, from half of it to all of it, so
    instances that lost the gateway at once do not come back at once."""
    return delay_ms / 2 + delay_ms / 2 * random


def with_query(url: str, params: list[tuple[str, str]]) -> str:
    """The URL with these query parameters added."""
    if not params:
        return url
    parts = urlsplit(url)
    query = "&".join(part for part in (parts.query, urlencode(params)) if part)
    return urlunsplit(parts._replace(query=query))


def websocket_url(url: str, since: str | None) -> str:
    """The WebSocket URL of a stream URL, resuming after ``since``."""
    parts = urlsplit(url)
    scheme = "wss" if parts.scheme == "https" else "ws"
    return with_query(
        urlunsplit(parts._replace(scheme=scheme)), [] if since is None else [("since", since)]
    )


def receipts_url(url: str) -> str:
    """Where an SSE client posts its receipts: the stream URL plus ``/receipts``, no query."""
    parts = urlsplit(url)
    path = parts.path.rstrip("/") + RECEIPTS_SUFFIX
    return urlunsplit(parts._replace(path=path, query=""))


async def refusal_of(response: httpx.Response) -> BriefkastenError:
    """The error a refused answer names: its body's code, else its status's."""
    try:
        body = await response.aread()
    except httpx.HTTPError:
        body = b""
    finally:
        await response.aclose()
    return api_error_of(response.status_code, body)


def is_final(status: int, refusal: BriefkastenError) -> bool:
    """Whether a refusal ends the stream for good: a refused token, or receipts not declared."""
    return status in (401, 403) or refusal.code == "receipts_required"


@dataclass
class StreamConfig:
    """What a stream needs: its URL and what goes with it, how it travels, its callbacks."""

    #: The stream URL with its filters and project, without the delivery parameters.
    url: str
    #: What every request carries: the User-Agent and the token.
    headers: dict[str, str]
    transport: Transport
    since: str | None
    instance: str | None
    receipts: bool
    prefetch: int | None
    delay_ms: float
    ping_ms: float
    http: httpx.AsyncClient
    connect: Connector
    sleep: Callable[[float], Awaitable[None]]
    random: Callable[[], float]
    on_error: Callable[[BaseException], None]
    #: A connection opened (on every reconnect).
    on_open: Callable[[], None] | None
    #: How to send upstream on the connection now open; called with ``None`` when it closes.
    on_sender: Callable[[Sender | None], None]


class _SseConnection:
    """One connection over SSE."""

    __slots__ = ("posting", "reader", "response")

    def __init__(self, response: httpx.Response, posting: bool) -> None:
        self.response = response
        self.reader = SseReader(response.aiter_bytes())
        #: Whether receipts are posted for it: from the start with a known instance, else from
        #: the hello on.
        self.posting = posting

    async def next(self) -> Item | None:
        return await self.reader.next()

    async def close(self) -> None:
        await self.response.aclose()


_Connection: TypeAlias = WebSocketConnection | _SseConnection


class _Stopped:
    """What a step answers when the stream was stopped meanwhile."""


_STOPPED = _Stopped()


class Stream:
    """One stream's state across its connections. ``next`` reads; ``close`` stops it, also
    while a ``next`` waits."""

    def __init__(self, config: StreamConfig) -> None:
        self.config = config
        #: The last event handed on: where the next connection resumes.
        self.last = config.since
        #: The instance, given or named by the gateway's hello: kept by every later connection.
        self.instance = config.instance
        #: The transport in use: ``auto`` falls back to SSE for good.
        self.using: Transport = config.transport
        self._delay = config.delay_ms
        self._connection: _Connection | None = None
        self._retrying = False
        self._stop = asyncio.Event()
        #: Cancels the step a ``next`` waits on: what a close does.
        self._cancel_current: Callable[[], bool] | None = None

    async def next(self) -> Item | None:
        """The next item, connection after connection; ``None`` once the stream was closed.
        Raises the refusal that ends the stream."""
        while not self._stop.is_set():
            connection = self._connection
            if connection is not None:
                try:
                    item = await self._unless_stopped(connection.next())
                except BriefkastenError:
                    await self._close_connection()
                    raise
                if isinstance(item, _Stopped):
                    break
                if item is None:
                    await self._close_connection()
                    continue
                self._note(item)
                return item
            if self._retrying:
                pause = jittered(self._delay, self.config.random())
                if isinstance(await self._unless_stopped(self.config.sleep(pause)), _Stopped):
                    break
                self._delay = min(self._delay * 2, MAX_DELAY_MS)
            self._retrying = True
            opened = await self._unless_stopped(self._open())
            if not isinstance(opened, _Stopped):
                self._connection = opened
        await self._close_connection()
        return None

    async def close(self) -> None:
        """Stops the stream and closes its connection; a ``next`` waiting answers ``None``."""
        self._stop.set()
        if self._cancel_current is not None:
            self._cancel_current()
        await self._close_connection()

    async def _unless_stopped(self, work: Awaitable[T]) -> T | _Stopped:
        """The work's answer, or ``_STOPPED`` when the stream is closed first (``close`` cancels
        the work)."""
        task = asyncio.ensure_future(work)
        self._cancel_current = task.cancel
        try:
            # A cancel of the caller ends the wait, not the work: the finally cancels it.
            await asyncio.wait((task,))
        finally:
            self._cancel_current = None
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        if task.cancelled():
            return _STOPPED
        return task.result()

    async def _close_connection(self) -> None:
        connection, self._connection = self._connection, None
        if connection is not None:
            self.config.on_sender(None)
            await connection.close()

    def _note(self, item: Item) -> None:
        """Keeps what an item says about the next connections: the last event, the instance the
        gateway named, and (on SSE) where the receipts go."""
        if isinstance(item, EventItem):
            self.last = item.event.id
        elif isinstance(item, HelloItem):
            # The gateway named the instance: the next connections keep it, and their leases.
            if self.instance is None:
                self.instance = item.hello.instance
            connection = self._connection
            if (
                isinstance(connection, _SseConnection)
                and not connection.posting
                and self.config.receipts
            ):
                connection.posting = True
                self.config.on_sender(self._post(item.hello.instance))

    def _opened(self) -> None:
        """A connection opened: the backoff starts again."""
        self._delay = self.config.delay_ms
        if self.config.on_open is not None:
            self.config.on_open()

    def stream_url(self) -> str:
        """The stream URL with its delivery parameters: the instance, receipts declared, a
        prefetch."""
        params: list[tuple[str, str]] = []
        if self.instance is not None:
            params.append(("instance", self.instance))
        if self.config.receipts:
            params.append(("receipts", "1"))
        if self.config.prefetch is not None:
            params.append(("prefetch", str(self.config.prefetch)))
        return with_query(self.config.url, params)

    def _request(self) -> httpx.Request:
        """The stream's request over HTTP (SSE, and the probe of a WebSocket that did not open),
        resuming after the last event."""
        headers = {**self.config.headers, "accept": "text/event-stream"}
        if self.last is not None:
            headers["last-event-id"] = self.last
        return self.config.http.build_request(
            "GET",
            self.stream_url(),
            headers=headers,
            timeout=httpx.Timeout(CONNECT_TIMEOUT, read=None),
        )

    async def _open(self) -> _Connection | None:
        """Opens a connection: ``None`` after a failure (reported). Raises the refusal that ends
        the stream."""
        if self.using == "sse":
            return await self._open_sse()
        return await self._open_websocket()

    async def _open_sse(self) -> _Connection | None:
        try:
            response = await self.config.http.send(self._request(), stream=True)
        except Exception as error:
            self.config.on_error(error)
            return None
        if not response.is_success:
            refusal = await refusal_of(response)
            if is_final(response.status_code, refusal):
                raise refusal
            self.config.on_error(refusal)
            return None
        self._opened()
        posting = self.instance is not None
        if self.instance is not None:
            self.config.on_sender(self._post(self.instance))
        return _SseConnection(response, posting)

    async def _open_websocket(self) -> _Connection | None:
        url = websocket_url(self.stream_url(), self.last)
        try:
            socket = await self.config.connect(url, self.config.headers)
        except Exception as failure:
            await self._probe(failure)
            return None
        self._opened()
        connection = WebSocketConnection(socket, self.config.ping_ms)
        if self.config.receipts:
            self.config.on_sender(connection.send)
        return connection

    async def _probe(self, failure: Exception) -> None:
        """Asks over HTTP why a WebSocket did not open: a refusal for good ends the stream,
        another is reported. With ``auto``, a gateway that serves the stream over HTTP is read
        over SSE from then on; otherwise the WebSocket's failure is reported."""
        try:
            response = await self.config.http.send(self._request(), stream=True)
        except Exception:
            self.config.on_error(failure)
            return
        if not response.is_success:
            refusal = await refusal_of(response)
            if is_final(response.status_code, refusal):
                raise refusal
            self.config.on_error(refusal)
            return
        await response.aclose()
        if self.config.transport == "auto":
            self.using = "sse"
            return
        self.config.on_error(failure)

    def _post(self, instance: str) -> Sender:
        """Sends receipts over SSE: a POST to the stream's ``/receipts``, with the instance, one
        message each."""
        url = receipts_url(self.config.url)
        headers = {**self.config.headers, "content-type": "application/json"}
        http = self.config.http

        async def send(message: ClientMessage) -> None:
            body = json.dumps({"instance": instance, "messages": [encode_client_message(message)]})
            response = await http.post(url, content=body, headers=headers)
            if not response.is_success:
                raise api_error_of(response.status_code, response.content)

        return send
