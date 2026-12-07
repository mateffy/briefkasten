import asyncio
import threading

import pytest

from briefkasten_client.cancellation import Cancellation


async def test_wait_returns_once_cancelled() -> None:
    cancellation = Cancellation()
    assert not cancellation.is_set()
    assert repr(cancellation) == "Cancellation()"
    waiting = asyncio.ensure_future(cancellation.wait())
    await asyncio.sleep(0)
    assert not waiting.done()
    cancellation.cancel("revoked")
    await asyncio.wait_for(waiting, 1)
    assert cancellation.is_set()
    assert cancellation.reason == "revoked"
    assert repr(cancellation) == "Cancellation(reason='revoked')"
    cancellation.cancel("again")
    assert cancellation.reason == "revoked"
    await cancellation.wait()


async def test_a_wait_that_is_given_up_leaves_nothing_behind() -> None:
    cancellation = Cancellation()
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(cancellation.wait(), 0.01)
    cancellation.cancel("later")


async def test_cancelled_from_a_thread() -> None:
    cancellation = Cancellation()
    waiting = asyncio.ensure_future(cancellation.wait())
    await asyncio.sleep(0)
    await asyncio.to_thread(cancellation.cancel, "from a thread")
    await asyncio.wait_for(waiting, 1)


def test_wait_sync_blocks_a_thread() -> None:
    cancellation = Cancellation()
    assert not cancellation.wait_sync(0.001)
    timer = threading.Timer(0.01, cancellation.cancel, ["closing"])
    timer.start()
    assert cancellation.wait_sync(1)
    timer.join()


def test_children_follow_their_parent() -> None:
    parent = Cancellation()
    child = parent.child()
    forgotten = parent.child()
    parent.forget(forgotten)
    parent.forget(forgotten)
    parent.cancel("closing")
    assert child.is_set()
    assert child.reason == "closing"
    assert not forgotten.is_set()
    late = parent.child()
    assert late.is_set()
    assert late.reason == "closing"
