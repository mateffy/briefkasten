"""Running a handler's work once per key, across every instance that shares a store.

At-least-once delivery means a handler can run twice: a lease that ran out during a network
partition, a crash after the work but before the receipt. :func:`idempotent` makes that
harmless: the first run takes the key, a second one while it runs raises
:class:`AlreadyRunning` (which the inbox turns into a retry after the lock's time), and one after
it is done returns at once. The lock must hold at least as long as the lease (the subscriber's
timeout), or a redelivery after a timeout could take a key the first run still holds::

    await idempotent(event.id, store, lambda: charge_customer(event.body))
"""

from __future__ import annotations

import threading
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal, Protocol, TypeVar

from briefkasten_client.errors import AlreadyRunning

__all__ = [
    "Claim",
    "ClaimResult",
    "IdempotencyStore",
    "MemoryIdempotency",
    "idempotent",
    "memory_idempotency",
]

T = TypeVar("T")

#: A key's state: taken now by this run, held by another, or done.
Claim = Literal["claimed", "running", "done"]

#: How long a run holds its key by default: 5 minutes.
LOCK_MS = 5 * 60 * 1000
#: How long a done key is remembered by default: 24 hours.
KEEP_MS = 24 * 60 * 60 * 1000


@dataclass(frozen=True, slots=True)
class ClaimResult:
    """What a claim found: the key's state, and how long it still holds, in milliseconds."""

    claim: Claim
    remaining_ms: float


class IdempotencyStore(Protocol):
    """Where the keys are kept: one process's memory, or a store every instance shares."""

    async def claim(self, key: str, ttl_ms: float) -> ClaimResult:
        """Takes the key for ``ttl_ms``; ``running`` when another holds it, ``done`` when it
        finished."""
        ...

    async def complete(self, key: str, ttl_ms: float) -> None:
        """The key is done: remembered for ``ttl_ms``."""
        ...

    async def release(self, key: str) -> None:
        """The run failed: the key is free again."""
        ...


async def idempotent(
    key: str,
    store: IdempotencyStore,
    run: Callable[[], Awaitable[T]],
    *,
    lock_ms: float = LOCK_MS,
    keep_ms: float = KEEP_MS,
) -> T | None:
    """Runs ``run`` once per key across every instance that shares the store.

    Answers what it answered, or ``None`` when the key was done before. Raises
    :class:`AlreadyRunning` while another run holds the key. A run that raises frees the key and
    raises on. ``lock_ms`` is how long a run holds its key (at least the subscriber's timeout;
    5 minutes by default), ``keep_ms`` how long a done key is remembered (24 hours).
    """
    found = await store.claim(key, lock_ms)
    if found.claim == "done":
        return None
    if found.claim == "running":
        raise AlreadyRunning(key, found.remaining_ms)
    try:
        result = await run()
    except BaseException:
        await store.release(key)
        raise
    await store.complete(key, keep_ms)
    return result


def _now_ms() -> float:
    return time.monotonic() * 1000


class MemoryIdempotency:
    """The store in this process's memory: for one instance, and for tests."""

    def __init__(self, now: Callable[[], float] = _now_ms) -> None:
        self._now = now
        self._lock = threading.Lock()
        self._keys: dict[str, tuple[Claim, float]] = {}

    async def claim(self, key: str, ttl_ms: float) -> ClaimResult:
        """Takes the key, unless another holds it or it is done."""
        at = self._now()
        with self._lock:
            held = self._keys.get(key)
            if held is not None and held[1] > at:
                return ClaimResult(held[0], held[1] - at)
            self._keys[key] = ("running", at + ttl_ms)
        return ClaimResult("claimed", ttl_ms)

    async def complete(self, key: str, ttl_ms: float) -> None:
        """Remembers the key done."""
        with self._lock:
            self._keys[key] = ("done", self._now() + ttl_ms)

    async def release(self, key: str) -> None:
        """Frees the key."""
        with self._lock:
            self._keys.pop(key, None)


def memory_idempotency(now: Callable[[], float] = _now_ms) -> MemoryIdempotency:
    """The store in this process's memory; ``now`` is the clock in milliseconds."""
    return MemoryIdempotency(now)
