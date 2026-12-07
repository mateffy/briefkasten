"""The idempotency store in Redis, which every instance that shares it sees.

``SET key running NX PX <lock>`` takes a key, ``SET key done PX <keep>`` finishes it, ``DEL``
frees it. Install the extra: ``pip install "briefkasten-client[redis]"``.
"""

from __future__ import annotations

from typing import Any, Protocol

from briefkasten_client.idempotent import ClaimResult

__all__ = ["RedisIdempotency", "RedisLike", "redis_idempotency"]

_RUNNING = "running"
_DONE = "done"


class RedisLike(Protocol):
    """As much of an async Redis client as the store uses: ``redis.asyncio.Redis`` fits."""

    def set(self, name: str, value: str, *, px: int | None = None, nx: bool = False) -> Any:
        """``SET``: answers a truthy value when it was set."""
        ...

    def get(self, name: str) -> Any:
        """``GET``: the value, as bytes or text."""
        ...

    def pttl(self, name: str) -> Any:
        """``PTTL``: the milliseconds left; negative without a key or an expiry."""
        ...

    def delete(self, *names: str) -> Any:
        """``DEL``."""
        ...


class RedisIdempotency:
    """The idempotency store in a Redis every instance shares."""

    def __init__(self, redis: RedisLike, prefix: str = "briefkasten:idempotent:") -> None:
        self._redis = redis
        self._prefix = prefix

    async def claim(self, key: str, ttl_ms: float) -> ClaimResult:
        """Takes the key, unless another holds it or it is done."""
        name = f"{self._prefix}{key}"
        if await self._redis.set(name, _RUNNING, nx=True, px=round(ttl_ms)):
            return ClaimResult("claimed", ttl_ms)
        state: object = await self._redis.get(name)
        remaining: object = await self._redis.pttl(name)
        done = state in (_DONE, _DONE.encode())
        left = max(0, remaining) if isinstance(remaining, int) else 0
        return ClaimResult("done" if done else "running", left)

    async def complete(self, key: str, ttl_ms: float) -> None:
        """Remembers the key done."""
        await self._redis.set(f"{self._prefix}{key}", _DONE, px=round(ttl_ms))

    async def release(self, key: str) -> None:
        """Frees the key."""
        await self._redis.delete(f"{self._prefix}{key}")


def redis_idempotency(
    redis: RedisLike, prefix: str = "briefkasten:idempotent:"
) -> RedisIdempotency:
    """The idempotency store in Redis, over an async client (``redis.asyncio.Redis``)."""
    return RedisIdempotency(redis, prefix)
