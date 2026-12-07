"""Reading server-sent events: frames parsed as the gateway writes them (``decodeSse``), no
third-party parser. Comments and unreadable frames are skipped."""

from __future__ import annotations

from collections.abc import AsyncIterator

from briefkasten_client.protocol import Item, decode_sse

__all__ = ["SseReader"]


class SseReader:
    """The items of an SSE body, as its bytes come."""

    __slots__ = ("_body", "_buffer", "_lines")

    def __init__(self, body: AsyncIterator[bytes]) -> None:
        self._body = body
        self._buffer = b""
        self._lines: list[str] = []

    async def next(self) -> Item | None:
        """The next readable frame's item; ``None`` when the body ended or failed (a frame cut
        off by the end is not one)."""
        while True:
            while (end := self._buffer.find(b"\n")) != -1:
                line = self._buffer[:end].decode("utf-8", "replace").removesuffix("\r")
                self._buffer = self._buffer[end + 1 :]
                if line:
                    self._lines.append(line)
                    continue
                frame, self._lines = "\n".join(self._lines), []
                item = decode_sse(frame)
                if item is not None:
                    return item
            try:
                chunk = await anext(self._body)
            except (StopAsyncIteration, Exception):
                return None
            self._buffer += chunk
