# The server side of websockets is typed partly (its asyncio.Server): its unknowns are not ours.
# pyright: reportUnknownVariableType=false, reportUnknownMemberType=false, reportUnknownArgumentType=false

import asyncio
from collections.abc import AsyncIterator

import pytest
from websockets.asyncio.server import Server, ServerConnection, serve
from websockets.datastructures import Headers
from websockets.http11 import Request, Response
from websockets.typing import Subprotocol

from briefkasten_client.errors import BriefkastenError
from briefkasten_client.fakes_test import FakeSocket
from briefkasten_client.protocol import ExtendMessage, Extension, GapItem
from briefkasten_client.version import USER_AGENT
from briefkasten_client.websocket import (
    WebSocketConnection,
    closed_for_good,
    connect_websocket,
)


class Gateway:
    """A WebSocket server on a free local port that plays what the test says."""

    def __init__(self) -> None:
        self.headers: list[Headers] = []
        self.received: list[str | bytes] = []
        self.close_with = 1000
        self.server: Server | None = None

    async def handle(self, connection: ServerConnection) -> None:
        assert connection.request is not None
        self.headers.append(connection.request.headers)
        await connection.send("pong")
        await connection.send(b"binary")
        await connection.send('{"type": "gap", "since": "evt_0"}')
        self.received.append(await asyncio.wait_for(connection.recv(), 1))
        await connection.close(self.close_with, "bye")

    @property
    def url(self) -> str:
        assert self.server is not None
        return f"ws://127.0.0.1:{port_of(self.server)}/api/v1/stream"


def port_of(server: Server) -> int:
    for each in server.sockets:
        port: int = each.getsockname()[1]
        return port
    raise AssertionError("no socket")


@pytest.fixture
async def gateway() -> AsyncIterator[Gateway]:
    played = Gateway()
    server: Server = await serve(
        played.handle, "127.0.0.1", 0, subprotocols=[Subprotocol("briefkasten.v1")]
    )
    played.server = server
    yield played
    server.close()
    await server.wait_closed()


async def test_opens_with_the_subprotocol_the_token_and_the_user_agent(gateway: Gateway) -> None:
    socket = await connect_websocket(
        gateway.url, {"authorization": "Bearer bk_sub_test", "user-agent": "ignored"}
    )
    connection = WebSocketConnection(socket, 30_000)
    assert await connection.next() == GapItem("evt_0")
    await connection.send(ExtendMessage((Extension("dl_1"),)))
    assert await connection.next() is None
    assert socket.close_code == 1000
    await connection.close()
    headers = gateway.headers[0]
    assert headers["authorization"] == "Bearer bk_sub_test"
    assert headers["sec-websocket-protocol"] == "briefkasten.v1"
    assert headers.get_all("user-agent") == [USER_AGENT]
    assert gateway.received == ['{"type":"extend","deliveries":[{"delivery":"dl_1"}]}']


async def test_a_close_code_for_good_is_read(gateway: Gateway) -> None:
    gateway.close_with = 4404
    socket = await connect_websocket(gateway.url, {})
    connection = WebSocketConnection(socket, 30_000)
    assert await connection.next() == GapItem("evt_0")
    await socket.send("anything")
    with pytest.raises(BriefkastenError) as ended:
        await connection.next()
    assert ended.value.code == "not_found"
    await connection.close()


async def test_a_refused_upgrade_raises() -> None:
    async def refuse(connection: ServerConnection) -> None:
        raise AssertionError("never opens")

    def reject(connection: ServerConnection, request: Request) -> Response:
        return connection.respond(401, "no\n")

    server: Server = await serve(refuse, "127.0.0.1", 0, process_request=reject)
    try:
        with pytest.raises(Exception, match="401"):
            await connect_websocket(f"ws://127.0.0.1:{port_of(server)}/", {})
    finally:
        server.close()
        await server.wait_closed()


def test_close_codes() -> None:
    assert closed_for_good(1000) is None
    assert closed_for_good(None) is None
    refusal = closed_for_good(4400)
    assert refusal is not None
    assert refusal.code == "receipts_required"
    suspended = closed_for_good(4403)
    assert suspended is not None
    assert suspended.code == "tenant_suspended"


async def test_closing_a_closed_socket_is_quiet() -> None:
    socket = FakeSocket()

    async def fail() -> None:
        raise ConnectionError("gone")

    socket.close = fail  # type: ignore[method-assign]
    await WebSocketConnection(socket, 30_000).close()
