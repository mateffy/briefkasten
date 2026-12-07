import asyncio
import threading

from briefkasten_client.clock import LoopCaller, SystemClock, resolve


async def test_the_system_clock_runs_timers_on_the_loop() -> None:
    clock = SystemClock()
    before = clock.now()
    ran = asyncio.Event()
    clock.set(ran.set, 5)
    await asyncio.wait_for(ran.wait(), 1)
    assert clock.now() - before >= 4
    cancelled: list[int] = []
    cancel = clock.set(lambda: cancelled.append(1), 1)
    cancel()
    clock.set(lambda: cancelled.append(2), -5)
    await asyncio.sleep(0.02)
    assert cancelled == [2]


async def test_the_loop_caller_runs_at_once_on_the_loop() -> None:
    call = LoopCaller(asyncio.get_running_loop())
    ran: list[str] = []
    call(lambda: ran.append("now"))
    assert ran == ["now"]
    assert call.on_loop()


async def test_the_loop_caller_hands_over_from_a_thread() -> None:
    call = LoopCaller(asyncio.get_running_loop())
    on: list[bool] = []
    thread = threading.Thread(target=lambda: call(lambda: on.append(call.on_loop())))
    thread.start()
    thread.join()
    assert on == []
    await asyncio.sleep(0)
    assert on == [True]
    assert not await asyncio.to_thread(call.on_loop)


def test_a_closed_loop_takes_nothing() -> None:
    loop = asyncio.new_event_loop()
    loop.close()
    LoopCaller(loop)(lambda: None)


async def test_resolve_from_any_thread() -> None:
    loop = asyncio.get_running_loop()
    future: asyncio.Future[None] = loop.create_future()
    await asyncio.to_thread(resolve, future)
    await asyncio.wait_for(future, 1)
    resolve(future)
    cancelled: asyncio.Future[None] = loop.create_future()
    cancelled.cancel()
    resolve(cancelled)
