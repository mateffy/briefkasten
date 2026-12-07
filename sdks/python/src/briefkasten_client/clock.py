"""Time, and the event loop the client runs on.

The receipts' timers go through a :class:`Clock`, so a test can drive them. The loop is where
everything of a client happens; a sync handler runs in a thread and settles its delivery from
there, so what it does is handed to the loop through :class:`LoopCaller`.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Callable
from contextlib import suppress
from typing import Protocol

__all__ = ["Cancel", "Clock", "LoopCaller", "SystemClock", "resolve"]

#: Cancels a timer; doing so twice, or after it ran, does nothing.
Cancel = Callable[[], None]


class Clock(Protocol):
    """A clock and timers, in milliseconds. ``set`` is called on the loop's thread."""

    def now(self) -> float:
        """Milliseconds on a monotonic clock."""
        ...

    def set(self, run: Callable[[], None], ms: float) -> Cancel:
        """Runs ``run`` on the loop after ``ms``; answers what cancels it."""
        ...


class SystemClock:
    """The system's monotonic clock, and the running loop's timers."""

    def now(self) -> float:
        """Milliseconds on the monotonic clock."""
        return time.monotonic() * 1000

    def set(self, run: Callable[[], None], ms: float) -> Cancel:
        """Runs ``run`` on the running loop after ``ms``."""
        return asyncio.get_running_loop().call_later(max(0.0, ms) / 1000, run).cancel


class LoopCaller:
    """Runs a function on one loop: at once on its thread, else handed to it.

    A loop that closed meanwhile takes nothing: what was handed to it is dropped.
    """

    __slots__ = ("loop",)

    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        self.loop = loop

    def on_loop(self) -> bool:
        """Whether this thread runs the loop now."""
        try:
            return asyncio.get_running_loop() is self.loop
        except RuntimeError:
            return False

    def __call__(self, run: Callable[[], None]) -> None:
        """Runs ``run`` on the loop."""
        if self.on_loop():
            run()
            return
        with suppress(RuntimeError):
            self.loop.call_soon_threadsafe(run)


def resolve(future: asyncio.Future[None]) -> None:
    """Resolves a future with ``None`` on its loop, from any thread; one that is done stays."""

    def run() -> None:
        if not future.done():
            future.set_result(None)

    LoopCaller(future.get_loop())(run)
