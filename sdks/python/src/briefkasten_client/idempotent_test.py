import pytest

from briefkasten_client.errors import AlreadyRunning
from briefkasten_client.idempotent import ClaimResult, idempotent, memory_idempotency


class Clock:
    def __init__(self) -> None:
        self.at = 1000.0

    def __call__(self) -> float:
        return self.at


async def test_runs_once_and_is_done_after() -> None:
    store = memory_idempotency(Clock())
    runs: list[str] = []

    async def run() -> str:
        runs.append("ran")
        return "result"

    assert await idempotent("evt_1", store, run) == "result"
    assert await idempotent("evt_1", store, run) is None
    assert runs == ["ran"]


async def test_a_second_run_while_the_first_holds_the_key_waits() -> None:
    clock = Clock()
    store = memory_idempotency(clock)
    assert await store.claim("evt_1", 120_000) == ClaimResult("claimed", 120_000)
    clock.at += 20_000

    async def run() -> None:
        raise AssertionError("not run")

    with pytest.raises(AlreadyRunning) as raised:
        await idempotent("evt_1", store, run, lock_ms=120_000)
    assert raised.value.key == "evt_1"
    assert raised.value.remaining_ms == 100_000


async def test_a_failed_run_frees_the_key() -> None:
    store = memory_idempotency(Clock())

    async def fail() -> None:
        raise ValueError("no")

    with pytest.raises(ValueError, match="no"):
        await idempotent("evt_1", store, fail)

    async def run() -> int:
        return 1

    assert await idempotent("evt_1", store, run) == 1


async def test_keys_expire() -> None:
    clock = Clock()
    store = memory_idempotency(clock)

    async def run() -> int:
        return 1

    assert await idempotent("evt_1", store, run, keep_ms=1000) == 1
    clock.at += 1000
    assert await idempotent("evt_1", store, run) == 1
    await store.release("unknown")


async def test_the_default_clock() -> None:
    store = memory_idempotency()
    assert (await store.claim("k", 10)).claim == "claimed"
    assert (await store.claim("k", 10)).claim == "running"
