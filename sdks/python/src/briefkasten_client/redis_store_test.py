from fakeredis import FakeAsyncRedis

from briefkasten_client.idempotent import ClaimResult, idempotent
from briefkasten_client.redis_store import redis_idempotency


async def test_claims_completes_and_releases_in_redis() -> None:
    redis = FakeAsyncRedis()
    store = redis_idempotency(redis)
    assert await store.claim("evt_1", 60_000) == ClaimResult("claimed", 60_000)
    running = await store.claim("evt_1", 60_000)
    assert running.claim == "running"
    assert 0 < running.remaining_ms <= 60_000
    await store.release("evt_1")
    assert await redis.get("briefkasten:idempotent:evt_1") is None
    await store.complete("evt_1", 60_000)
    assert (await store.claim("evt_1", 60_000)).claim == "done"


async def test_text_answers_and_a_key_without_an_expiry() -> None:
    redis = FakeAsyncRedis(decode_responses=True)
    store = redis_idempotency(redis, prefix="p:")
    await redis.set("p:evt_1", "done")
    assert await store.claim("evt_1", 1000) == ClaimResult("done", 0)


async def test_idempotent_over_redis() -> None:
    store = redis_idempotency(FakeAsyncRedis())

    async def run() -> str:
        return "once"

    assert await idempotent("evt_1", store, run) == "once"
    assert await idempotent("evt_1", store, run) is None


async def test_a_vanished_key_counts_as_running_with_no_time_left() -> None:
    class Gone:
        async def set(
            self, name: str, value: str, *, px: int | None = None, nx: bool = False
        ) -> None:
            return None

        async def get(self, name: str) -> None:
            return None

        async def pttl(self, name: str) -> str:
            return "?"

        async def delete(self, *names: str) -> int:
            return 0

    assert await redis_idempotency(Gone()).claim("k", 10) == ClaimResult("running", 0)
