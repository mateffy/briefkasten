import json
from collections.abc import AsyncIterator

from briefkasten_client.protocol import EventItem, GapItem
from briefkasten_client.sse import SseReader

ENVELOPE = {
    "id": "evt_1",
    "tenant": "acme",
    "project": "shop",
    "adapter": "generic",
    "source": "ci",
    "target": "main",
    "event": "deploy.started",
    "at": "2026-01-01T00:00:00Z",
    "body": {"note": "€"},
}


async def body(*chunks: bytes, error: BaseException | None = None) -> AsyncIterator[bytes]:
    for chunk in chunks:
        yield chunk
    if error is not None:
        raise error


async def items(reader: SseReader) -> list[object]:
    found: list[object] = []
    while (item := await reader.next()) is not None:
        found.append(item)
    return found


async def test_reads_frames_across_chunks() -> None:
    frame = (
        f"id: evt_1\nevent: event\ndata: {json.dumps(ENVELOPE, ensure_ascii=False)}\n\n".encode()
    )
    split = frame.index("€".encode()) + 1
    reader = SseReader(
        body(
            b": ping\n\n",
            frame[:split],
            frame[split:],
            b'event: gap\r\ndata: {"since": "evt_0"}\r\n\r\n',
        )
    )
    found = await items(reader)
    assert len(found) == 2
    event = found[0]
    assert isinstance(event, EventItem)
    assert event.event.body == {"note": "€"}
    assert found[1] == GapItem("evt_0")


async def test_skips_unreadable_frames_and_a_frame_cut_off() -> None:
    reader = SseReader(body(b"data: nope\n\n", b'event: gap\ndata: {"since": "x"}'))
    assert await items(reader) == []


async def test_a_body_that_fails_ends() -> None:
    reader = SseReader(body(b'event: gap\ndata: {"since": "x"}\n\n', error=OSError("reset")))
    assert await items(reader) == [GapItem("x")]
    assert await reader.next() is None
