"""A cancellation: a request to stop, which the work reads when it chooses (as an
``AbortSignal`` in TypeScript, a ``context.Context`` in Go, a ``CancellationToken`` in Rust).

It is cooperative: cancelling does not interrupt a handler; the handler asks
(:meth:`Cancellation.is_set`) or waits (:meth:`Cancellation.wait` in a coroutine,
:meth:`Cancellation.wait_sync` in a sync handler's thread).
"""

from __future__ import annotations

import asyncio
import threading

from briefkasten_client.clock import resolve

__all__ = ["Cancellation"]


class Cancellation:
    """Set when the work it belongs to should stop. Safe to use from any thread."""

    __slots__ = ("_children", "_lock", "_set", "_waiters", "reason")

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._set = threading.Event()
        self._waiters: list[asyncio.Future[None]] = []
        self._children: dict[int, Cancellation] = {}
        #: Why it was cancelled, once it was.
        self.reason: str | None = None

    def __repr__(self) -> str:
        return f"Cancellation(reason={self.reason!r})" if self.is_set() else "Cancellation()"

    def is_set(self) -> bool:
        """Whether it was cancelled."""
        return self._set.is_set()

    async def wait(self) -> None:
        """Waits until it is cancelled."""
        future: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        with self._lock:
            if self._set.is_set():
                return
            self._waiters.append(future)
        try:
            await future
        finally:
            with self._lock:
                if future in self._waiters:
                    self._waiters.remove(future)

    def wait_sync(self, timeout: float | None = None) -> bool:
        """Blocks this thread until it is cancelled, at most ``timeout`` seconds; answers whether
        it was. For a sync handler, which runs in a thread of its own."""
        return self._set.wait(timeout)

    def cancel(self, reason: str) -> None:
        """Cancels it, and every cancellation made from it; the first reason stays."""
        with self._lock:
            if self._set.is_set():
                return
            self.reason = reason
            self._set.set()
            waiters, self._waiters = self._waiters, []
            children = list(self._children.values())
            self._children.clear()
        for future in waiters:
            resolve(future)
        for child in children:
            child.cancel(reason)

    def child(self) -> Cancellation:
        """A cancellation of its own, also cancelled when this one is."""
        child = Cancellation()
        with self._lock:
            if not self._set.is_set():
                self._children[id(child)] = child
                return child
            reason = self.reason or ""
        child.cancel(reason)
        return child

    def forget(self, child: Cancellation) -> None:
        """No longer cancels the child along with it (its work ended)."""
        with self._lock:
            self._children.pop(id(child), None)
