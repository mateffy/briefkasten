"""The stream over a WebSocket.

Subprotocol ``briefkasten.v1``, the token in the ``Authorization`` header, ``?since=`` to
resume, the text ``ping`` as its keep-alive (never a ping frame: on Cloudflare the text is
answered without waking the gateway's Durable Object, a frame wakes it), and receipts sent on
the socket.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping
from contextlib import suppress
from typing import Protocol

from websockets.asyncio.client import ClientConnection
from websockets.asyncio.client import connect as websockets_connect
from websockets.exceptions import ConnectionClosed
from websockets.typing import Subprotocol

from briefkasten_client.errors import BriefkastenError
from briefkasten_client.protocol import (
    CLOSE_DELETED,
    CLOSE_RECEIPTS_REQUIRED,
    CLOSE_SUSPENDED,
    WS_PING,
    WS_PONG,
    WS_PROTOCOL,
    ClientMessage,
    Item,
    client_message_text,
    decode_ws,
)
from briefkasten_client.version import USER_AGENT

__all__ = ["Connector", "Socket", "WebSocketConnection", "closed_for_good", "connect_websocket"]

#: How long opening a WebSocket may take, and closing one, in seconds.
OPEN_TIMEOUT = 10.0
CLOSE_TIMEOUT = 5.0


class Socket(Protocol):
    """One open WebSocket, as the stream reads it."""

    async def recv(self) -> str | bytes | None:
        """The next message; ``None`` once the socket closed."""
        ...

    async def send(self, text: str) -> None:
        """Sends a text message; raises when the socket closed."""
        ...

    async def close(self) -> None:
        """Closes the socket."""
        ...

    @property
    def close_code(self) -> int | None:
        """The close code the other side sent, once the socket closed."""
        ...


#: Opens a WebSocket to a URL with these headers, offering ``briefkasten.v1``; raises when it
#: does not open.
Connector = Callable[[str, Mapping[str, str]], Awaitable[Socket]]


class _WebSocketsSocket:
    """A socket of the ``websockets`` library."""

    __slots__ = ("_connection",)

    def __init__(self, connection: ClientConnection) -> None:
        self._connection = connection

    async def recv(self) -> str | bytes | None:
        try:
            return await self._connection.recv()
        except ConnectionClosed:
            return None

    async def send(self, text: str) -> None:
        await self._connection.send(text)

    async def close(self) -> None:
        await self._connection.close()

    @property
    def close_code(self) -> int | None:
        return self._connection.close_code


async def connect_websocket(url: str, headers: Mapping[str, str]) -> Socket:
    """Opens a WebSocket with the ``websockets`` library: only ``briefkasten.v1`` offered, this
    library's User-Agent, no ping frames, no limit on a message's size."""
    connection = await websockets_connect(
        url,
        subprotocols=[Subprotocol(WS_PROTOCOL)],
        additional_headers={
            name: value for name, value in headers.items() if name.lower() != "user-agent"
        },
        user_agent_header=USER_AGENT,
        ping_interval=None,
        max_size=None,
        open_timeout=OPEN_TIMEOUT,
        close_timeout=CLOSE_TIMEOUT,
    )
    return _WebSocketsSocket(connection)


def closed_for_good(code: int | None) -> BriefkastenError | None:
    """The refusal a close code means, for those that end the stream."""
    if code == CLOSE_RECEIPTS_REQUIRED:
        return BriefkastenError(
            "receipts_required",
            "the gateway refused the stream: the subscriber uses delivery receipts",
        )
    if code == CLOSE_SUSPENDED:
        return BriefkastenError(
            "tenant_suspended", "the gateway ended the stream: the tenant was suspended"
        )
    if code == CLOSE_DELETED:
        return BriefkastenError("not_found", "the gateway ended the stream: the tenant was deleted")
    return None


class WebSocketConnection:
    """One connection over a WebSocket: its items, its pings, and a sender for the outbox."""

    __slots__ = ("_pings", "_socket")

    def __init__(self, socket: Socket, ping_ms: float) -> None:
        self._socket = socket
        self._pings = asyncio.ensure_future(self._ping(ping_ms))

    async def _ping(self, ping_ms: float) -> None:
        with suppress(Exception):
            while True:
                await asyncio.sleep(ping_ms / 1000)
                await self._socket.send(WS_PING)

    async def next(self) -> Item | None:
        """The next item; ``None`` when the connection ended. A close code that ends the stream
        for good raises its refusal."""
        while True:
            message = await self._socket.recv()
            if message is None:
                refusal = closed_for_good(self._socket.close_code)
                if refusal is not None:
                    raise refusal
                return None
            if isinstance(message, str) and message != WS_PONG:
                item = decode_ws(message)
                if item is not None:
                    return item

    async def send(self, message: ClientMessage) -> None:
        """Sends a client message on the socket: the outbox's sender."""
        await self._socket.send(client_message_text(message))

    async def close(self) -> None:
        """Stops the pings and closes the socket."""
        self._pings.cancel()
        with suppress(Exception):
            await self._socket.close()
