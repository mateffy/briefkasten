import asyncio
import random
import threading
from dataclasses import dataclass

import pytest

from briefkasten_client.cancellation import Cancellation
from briefkasten_client.clock import LoopCaller, SystemClock
from briefkasten_client.errors import AlreadyRunning, BriefkastenError, ReceiptFailure
from briefkasten_client.fakes_test import (
    Errors,
    FakeClock,
    Wire,
    delivery,
    event,
    hello,
    settle,
)
from briefkasten_client.protocol import Receipt, ReceiptError
from briefkasten_client.receipts import (
    Delivered,
    Outbox,
    Redact,
    Tracker,
    concurrency_of,
    error_of,
    settle_by,
)


@dataclass
class Rig:
    clock: FakeClock
    errors: Errors
    outbox: Outbox
    tracker: Tracker
    wire: Wire
    closing: Cancellation


def rig(*, redact: Redact | None = None, max_run_ms: float | None = None) -> Rig:
    call = LoopCaller(asyncio.get_running_loop())
    clock = FakeClock()
    errors = Errors()
    outbox = Outbox(call, clock, errors)
    tracker = Tracker(call, clock, outbox, redact=redact, max_run_ms=max_run_ms)
    return Rig(clock, errors, outbox, tracker, Wire(), Cancellation())


async def attach(r: Rig, wire: Wire | None = None) -> None:
    """Opens a connection, and lets its first flush (of what was owed) end."""
    r.outbox.attach((wire or r.wire).send)
    await settle()


def done(id_: str) -> Receipt:
    return Receipt(id_, "done", 0)


# ── the outbox ──────────────────────────────────────────────────────────────────


async def test_the_outbox_flushes_every_second() -> None:
    r = rig()
    await attach(r)
    for id_ in ("dl_1", "dl_2", "dl_3"):
        r.outbox.receipt(done(id_))
    await settle()
    assert r.wire.messages == []
    r.clock.advance(999)
    await settle()
    assert r.wire.messages == []
    r.clock.advance(1)
    await settle()
    assert r.wire.deliveries() == [["dl_1", "dl_2", "dl_3"]]
    assert r.outbox.sent == 1
    assert r.clock.pending() == 0


async def test_the_outbox_flushes_at_fifty_outcomes() -> None:
    r = rig()
    await attach(r)
    for index in range(50):
        r.outbox.receipt(done(f"dl_{index}"))
    await settle()
    assert [len(each) for each in r.wire.deliveries()] == [50]


async def test_an_urgent_failure_goes_at_once() -> None:
    r = rig()
    await attach(r)
    r.outbox.receipt(Receipt("dl_1", "failed", 3), urgent=True)
    await settle()
    assert r.wire.deliveries() == [["dl_1"]]


async def test_what_is_owed_goes_first_on_a_connection_in_batches_of_a_hundred() -> None:
    r = rig()
    for index in range(250):
        r.outbox.receipt(done(f"dl_{index}"))
    r.outbox.extend("dl_x")
    r.outbox.extend("dl_x")
    await settle()
    assert r.outbox.pending() == 250
    await attach(r)
    await settle()
    assert [len(each) for each in r.wire.deliveries()] == [100, 100, 50, 1]
    assert r.wire.messages[-1] == {"type": "extend", "deliveries": [{"delivery": "dl_x"}]}
    assert r.outbox.pending() == 0


async def test_the_outbox_keeps_at_most_a_thousand_dropping_the_oldest() -> None:
    r = rig()
    for index in range(1001):
        r.outbox.receipt(done(f"dl_{index}"))
    assert r.outbox.pending() == 1000
    await attach(r)
    await settle()
    sent = [each for batch in r.wire.deliveries() for each in batch]
    assert sent[0] == "dl_1"
    assert len(sent) == 1000


async def test_a_failed_send_is_reported_and_kept_for_the_next_connection() -> None:
    r = rig()
    refused = BriefkastenError("unauthorized", "no")
    r.wire.failing = refused
    await attach(r)
    r.outbox.receipt(done("dl_1"), urgent=True)
    await settle()
    assert r.errors.seen == [refused]
    assert r.outbox.pending() == 1
    r.wire.failing = None
    r.outbox.receipt(done("dl_2"), urgent=True)
    await settle()
    assert r.wire.messages == []
    await attach(r)
    await settle()
    assert r.wire.deliveries() == [["dl_1", "dl_2"]]


async def test_a_failed_send_keeps_a_connection_that_opened_meanwhile() -> None:
    r = rig()
    failing = Wire(failing=OSError("gone"), gate=asyncio.Event())
    r.outbox.attach(failing.send)
    r.outbox.receipt(done("dl_1"), urgent=True)
    await settle()
    await attach(r)
    failing.gate.set()  # type: ignore[union-attr]
    await settle()
    assert r.wire.deliveries() == [["dl_1"]]
    assert len(r.errors.seen) == 1


async def test_a_failed_extend_is_kept_too() -> None:
    r = rig()
    r.wire.failing = OSError("gone")
    await attach(r)
    r.outbox.extend("dl_1")
    await settle()
    assert len(r.errors.seen) == 1
    r.wire.failing = None
    await attach(r)
    await settle()
    assert r.wire.deliveries() == [["dl_1"]]


async def test_nothing_is_sent_after_the_connection_closed() -> None:
    r = rig()
    await attach(r)
    r.outbox.detach()
    r.outbox.receipt(done("dl_1"), urgent=True)
    await settle()
    assert r.wire.messages == []
    assert r.outbox.pending() == 1


async def test_a_flush_sends_what_was_owed_when_it_started() -> None:
    r = rig()
    gate = asyncio.Event()
    slow = Wire(gate=gate)
    gate.set()
    await attach(r, slow)
    gate.clear()
    r.outbox.receipt(done("dl_1"), urgent=True)
    await settle()
    # The send is on its way; what comes meanwhile waits for its own flush.
    r.outbox.receipt(done("dl_2"))
    gate.set()
    await settle()
    assert slow.deliveries() == [["dl_1"]]
    r.clock.advance(1000)
    await settle()
    assert slow.deliveries() == [["dl_1"], ["dl_2"]]


async def test_what_was_sent_goes_by_identity_though_the_cap_dropped_the_oldest() -> None:
    r = rig()
    gate = asyncio.Event()
    slow = Wire(gate=gate)
    for index in range(10):
        r.outbox.receipt(done(f"old_{index}"))
    r.outbox.attach(slow.send)
    await settle()
    for index in range(995):
        r.outbox.receipt(done(f"new_{index}"))
    gate.set()
    await settle()
    sent = [each for batch in slow.deliveries() for each in batch]
    # The first flush sent the ten old ones; the cap dropped five of them from the outbox
    # meanwhile, and what the flush removed after its send were the five left, not new ones.
    assert slow.deliveries()[0] == [f"old_{index}" for index in range(10)]
    assert len(sent) == len(set(sent)) == 1005
    assert r.outbox.pending() == 0


async def test_the_outbox_runs_on_the_system_clock() -> None:
    call = LoopCaller(asyncio.get_running_loop())
    outbox = Outbox(call, SystemClock(), Errors())
    wire = Wire()
    outbox.attach(wire.send)
    await outbox.flush()
    outbox.receipt(done("dl_1"))
    outbox.close()
    outbox.close()
    await asyncio.sleep(0.01)
    assert wire.messages == []
    await outbox.flush()
    assert wire.deliveries() == [["dl_1"]]


# ── the tracker ─────────────────────────────────────────────────────────────────


async def test_an_event_without_a_delivery_is_handed_on_as_it_is() -> None:
    r = rig()
    delivered = r.tracker.track(event(), None, r.closing)
    assert delivered is not None
    assert delivered.delivery is None
    assert delivered.cancelled is r.closing
    delivered.ack()
    delivered.nack()
    assert not delivered.settled
    assert r.outbox.pending() == 0
    assert repr(delivered) == "Delivered(event='evt_1', delivery=None)"


async def test_an_ack_is_a_done_receipt_once_with_its_duration() -> None:
    r = rig()
    await attach(r)
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    assert r.tracker.holding() == 1
    r.clock.advance(250)
    delivered.ack()
    delivered.nack()
    assert delivered.settled
    assert r.tracker.holding() == 0
    r.clock.advance(1000)
    await settle()
    assert r.wire.messages == [
        {
            "type": "receipts",
            "receipts": [{"delivery": "dl_1", "outcome": "done", "durationMs": 250}],
        }
    ]


async def test_a_redelivery_of_an_event_done_here_is_answered_done_without_the_app() -> None:
    r = rig()
    first = r.tracker.track(event(), delivery("dl_1"), r.closing)
    assert first is not None
    first.ack()
    assert r.tracker.track(event(), delivery("dl_2", attempt=2), r.closing) is None
    await attach(r)
    await settle()
    assert r.wire.messages == [
        {
            "type": "receipts",
            "receipts": [
                {"delivery": "dl_1", "outcome": "done", "durationMs": 0},
                {"delivery": "dl_2", "outcome": "done", "durationMs": 0},
            ],
        }
    ]
    # Ten minutes later it is forgotten.
    r.clock.advance(10 * 60 * 1000)
    assert r.tracker.track(event(), delivery("dl_3"), r.closing) is not None


async def test_the_done_cache_keeps_the_newest_ten_thousand() -> None:
    r = rig()
    for index in range(10_001):
        each = r.tracker.track(event(f"evt_{index}"), delivery(f"dl_{index}"), r.closing)
        assert each is not None
        each.ack()
    assert r.tracker.track(event("evt_0"), delivery("dl_a"), r.closing) is not None
    assert r.tracker.track(event("evt_1"), delivery("dl_b"), r.closing) is None
    assert r.tracker.track(event("evt_10000"), delivery("dl_c"), r.closing) is None


async def test_a_nack_with_retry_in_is_held_for_the_flush_in_whole_seconds() -> None:
    r = rig()
    r.tracker.greet(hello(retry_ms=0))
    await attach(r)
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    delivered.nack(retry_in=119.2, error=RuntimeError("frozen"))
    await settle()
    assert r.wire.messages == []
    r.clock.advance(1000)
    await settle()
    receipts = r.wire.messages[0]["receipts"]
    assert isinstance(receipts, list)
    sent = receipts[0]  # pyright: ignore[reportUnknownVariableType]
    assert isinstance(sent, dict)
    assert sent["retryIn"] == 120
    assert sent["outcome"] == "failed"
    error = sent["error"]  # pyright: ignore[reportUnknownVariableType]
    assert isinstance(error, dict)
    assert error["message"] == "frozen"
    assert error["type"] == "RuntimeError"


async def test_retry_now_goes_at_once() -> None:
    r = rig()
    r.tracker.greet(hello(retry_ms=10_000))
    await attach(r)
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    delivered.nack(retry_in=0)
    await settle()
    assert r.wire.messages == [
        {
            "type": "receipts",
            "receipts": [{"delivery": "dl_1", "outcome": "failed", "durationMs": 0, "retryIn": 0}],
        }
    ]


async def test_a_failure_retried_sooner_than_the_flush_goes_at_once() -> None:
    r = rig()
    r.tracker.greet(hello(retry_ms=500))
    await attach(r)
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    delivered.nack()
    await settle()
    assert r.wire.deliveries() == [["dl_1"]]


async def test_a_failure_that_waits_goes_with_the_flush() -> None:
    r = rig()
    r.tracker.greet(hello(retry_ms=10_000))
    await attach(r)
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    delivered.nack(error=RuntimeError("no"))
    await settle()
    assert r.wire.messages == []


async def test_without_a_hello_a_failure_carries_its_error_and_goes_at_once() -> None:
    r = rig()
    await attach(r)
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    delivered.nack(error=ValueError("bad"))
    await settle()
    assert len(r.wire.messages) == 1
    assert "ValueError" in str(r.wire.messages)


async def test_errors_off_leaves_the_error_out() -> None:
    r = rig()
    r.tracker.greet(hello(errors=False, retry_ms=0))
    await attach(r)
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    delivered.nack(error=ValueError("secret"))
    await settle()
    assert "secret" not in str(r.wire.messages)


async def test_a_redaction_replaces_the_error() -> None:
    seen: list[BaseException] = []

    def redact(error: BaseException) -> ReceiptError:
        seen.append(error)
        return ReceiptError("redacted", "Hidden", "")

    r = rig(redact=redact)
    r.tracker.greet(hello(retry_ms=0))
    await attach(r)
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    failure = ValueError("secret")
    delivered.nack(error=failure)
    await settle()
    assert seen == [failure]
    receipts = r.wire.messages[0]["receipts"]
    assert receipts == [
        {
            "delivery": "dl_1",
            "outcome": "failed",
            "durationMs": 0,
            "error": {"message": "redacted", "type": "Hidden"},
        }
    ]


async def test_a_long_job_extends_its_lease_every_half_timeout() -> None:
    r = rig()
    r.tracker.greet(hello(timeout_ms=600))
    await attach(r)
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    r.clock.advance(299)
    await settle()
    assert r.wire.messages == []
    r.clock.advance(1)
    await settle()
    r.clock.advance(300)
    await settle()
    assert r.wire.messages == [{"type": "extend", "deliveries": [{"delivery": "dl_1"}]}] * 2
    delivered.ack()
    r.clock.advance(1000)
    await settle()
    assert r.wire.messages[-1]["type"] == "receipts"
    assert len(r.wire.messages) == 3


async def test_without_a_hello_timeout_the_lease_is_used() -> None:
    r = rig()
    await attach(r)
    delivered = r.tracker.track(event(), delivery(lease_ms=1000), r.closing)
    assert delivered is not None
    r.clock.advance(500)
    await settle()
    assert r.wire.deliveries() == [["dl_1"]]
    r.tracker.greet(hello(timeout_ms=60_000))
    r.tracker.greet(hello(timeout_ms=60_000).__class__("i_1", "w", "all", None, None))
    later = r.tracker.track(event("evt_2"), delivery("dl_2", lease_ms=200), r.closing)
    assert later is not None
    r.clock.advance(100)
    await settle()
    assert r.wire.deliveries()[-1] == ["dl_2"]


async def test_a_job_past_max_run_is_failed_and_cancelled() -> None:
    r = rig(max_run_ms=400)
    r.tracker.greet(hello(timeout_ms=60_000, retry_ms=0))
    await attach(r)
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    r.clock.advance(400)
    await settle()
    assert delivered.settled
    assert delivered.cancelled.is_set()
    assert delivered.cancelled.reason == "ran longer than 400 ms"
    error = r.wire.receipts()["dl_1"]["error"]
    assert error["message"] == "ran longer than 400 ms"
    assert error["type"] == "TimeoutError"
    delivered.ack()
    await settle()
    assert len(r.wire.messages) == 1


async def test_max_run_is_ten_timeouts_by_default() -> None:
    r = rig()
    r.tracker.greet(hello(timeout_ms=100, retry_ms=0))
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    r.clock.advance(999)
    assert not delivered.settled
    r.clock.advance(1)
    assert delivered.settled


async def test_a_fractional_max_run_is_told_as_it_is() -> None:
    r = rig(max_run_ms=0.5)
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    r.clock.advance(1)
    assert delivered.cancelled.reason == "ran longer than 0.5 ms"


async def test_a_revoke_cancels_the_delivery_and_its_receipt_is_still_sent() -> None:
    r = rig()
    await attach(r)
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    r.tracker.revoke("dl_unknown")
    assert not delivered.cancelled.is_set()
    r.tracker.revoke("dl_1")
    assert delivered.cancelled.reason == "the gateway took delivery dl_1 back"
    delivered.ack()
    r.clock.advance(1000)
    await settle()
    assert r.wire.deliveries() == [["dl_1"]]


async def test_closing_cancels_what_is_held() -> None:
    r = rig()
    delivered = r.tracker.track(event(), delivery(), r.closing)
    assert delivered is not None
    r.closing.cancel("the client closes")
    assert delivered.cancelled.reason == "the client closes"


async def test_drained_waits_for_the_held_deliveries_or_its_time() -> None:
    r = rig()
    await r.tracker.drained(10)
    first = r.tracker.track(event(), delivery(), r.closing)
    assert first is not None
    waiting = asyncio.ensure_future(r.tracker.drained(10_000))
    await settle()
    assert not waiting.done()
    first.ack()
    await settle()
    assert waiting.done()
    second = r.tracker.track(event("evt_2"), delivery("dl_2"), r.closing)
    assert second is not None
    waiting = asyncio.ensure_future(r.tracker.drained(500))
    await settle()
    r.clock.advance(500)
    await settle()
    assert waiting.done()
    assert r.tracker.holding() == 1


async def test_close_stops_every_heartbeat_and_lets_go() -> None:
    r = rig()
    await attach(r)
    delivered = r.tracker.track(event(), delivery(lease_ms=200), r.closing)
    assert delivered is not None
    waiting = asyncio.ensure_future(r.tracker.drained(10_000))
    await settle()
    r.tracker.close()
    await settle()
    assert waiting.done()
    r.clock.advance(10_000)
    await settle()
    assert r.wire.messages == []
    assert r.clock.pending() == 0


async def test_a_redelivered_id_held_twice_lets_the_newer_stay() -> None:
    r = rig()
    first = r.tracker.track(event(), delivery(), r.closing)
    second = r.tracker.track(event(), delivery(), r.closing)
    assert first is not None
    assert second is not None
    first.ack()
    assert r.tracker.holding() == 1


# ── failures and outcomes ───────────────────────────────────────────────────────


def test_an_error_is_told_by_its_message_type_and_traceback() -> None:
    try:
        raise KeyError("missing")
    except KeyError as error:
        told = error_of(error)
    assert told.message == "'missing'"
    assert told.type == "KeyError"
    assert told.stack is not None
    assert told.stack.startswith("Traceback (most recent call last):")
    assert told.stack.endswith("KeyError: 'missing'\n")


def test_a_receipt_failure_says_its_error() -> None:
    failure = ReceiptFailure("exit 1", ReceiptError("exit 1", "exit", "x" * 3000))
    assert error_of(failure) == ReceiptError("exit 1", "exit", "x" * (2048 - 6 - 4))


async def test_the_outcome_follows_how_the_work_ended() -> None:
    r = rig()
    r.tracker.greet(hello(retry_ms=0))
    await attach(r)

    def track(id_: str) -> Delivered:
        delivered = r.tracker.track(event(f"evt_{id_}"), delivery(id_), r.closing)
        assert delivered is not None
        return delivered

    settle_by(track("ok"), None)
    settle_by(track("running"), AlreadyRunning("evt_running", 1500))
    settle_by(track("short"), AlreadyRunning("evt_short", 10))
    settle_by(track("failed"), RuntimeError("no"))
    by_hand = track("hand")
    by_hand.ack()
    settle_by(by_hand, RuntimeError("ignored"))
    r.clock.advance(1000)
    await settle()
    outcomes = r.wire.receipts()
    assert outcomes["ok"]["outcome"] == "done"
    assert outcomes["running"] == {
        "delivery": "running",
        "outcome": "failed",
        "durationMs": 0,
        "retryIn": 2,
    }
    assert outcomes["short"]["retryIn"] == 1
    assert outcomes["failed"]["error"]["message"] == "no"
    assert outcomes["hand"]["outcome"] == "done"


def test_concurrency_is_one_without_receipts_else_the_option_the_prefetch_or_ten() -> None:
    assert concurrency_of(False, 8, 3) == 1
    assert concurrency_of(True, 8, 3) == 8
    assert concurrency_of(True, 0, 3) == 1
    assert concurrency_of(True, None, 3) == 3
    assert concurrency_of(True, None, None) == 10


# ── the race a close must not lose ──────────────────────────────────────────────


async def drain_and_flush(r: Rig) -> list[list[str]]:
    await r.tracker.drained(10_000)
    await attach(r)
    await r.outbox.flush()
    r.outbox.detach()
    return r.wire.deliveries()


def ack_after(delivered: Delivered, pause: float) -> None:
    threading.Event().wait(pause)
    delivered.ack()


async def test_a_receipt_settled_in_a_thread_is_owed_before_the_drain_ends() -> None:
    """A close waits for the held deliveries, then flushes: a receipt settled on another thread
    while it waits must be owed by the time the wait ends, or the flush misses it and the
    connection closes without it. Driven many times, with threads."""
    for round_ in range(2000):
        r = rig()
        delivered = r.tracker.track(event(), delivery(), r.closing)
        assert delivered is not None
        pause = random.random() / 20_000
        thread = threading.Thread(target=ack_after, args=(delivered, pause))
        thread.start()
        assert await drain_and_flush(r) == [["dl_1"]], f"round {round_}: the receipt was not owed"
        thread.join()


async def test_a_receipt_settled_in_a_task_is_owed_before_the_drain_ends() -> None:
    for round_ in range(2000):
        r = rig()
        delivered = r.tracker.track(event(), delivery(), r.closing)
        assert delivered is not None

        async def ack(d: Delivered = delivered, hops: int = round_ % 4) -> None:
            for _ in range(hops):
                await asyncio.sleep(0)
            d.ack()

        task = asyncio.ensure_future(ack())
        assert await drain_and_flush(r) == [["dl_1"]], f"round {round_}: the receipt was not owed"
        await task


def test_a_nack_after_the_loop_closed_is_queued_and_nothing_more() -> None:
    loop = asyncio.new_event_loop()
    call = LoopCaller(loop)
    clock = FakeClock()
    outbox = Outbox(call, clock, Errors())
    tracker = Tracker(call, clock, outbox)
    closing = Cancellation()
    delivered = loop.run_until_complete(_track(tracker, closing))
    loop.close()
    delivered.nack()
    assert outbox.pending() == 1


async def _track(tracker: Tracker, closing: Cancellation) -> Delivered:
    delivered = tracker.track(event(), delivery(), closing)
    assert delivered is not None
    return delivered


@pytest.mark.parametrize("settled_by", ["ack", "nack"])
async def test_settling_from_a_thread_stops_the_timers_on_the_loop(settled_by: str) -> None:
    r = rig()
    delivered = r.tracker.track(event(), delivery(lease_ms=200), r.closing)
    assert delivered is not None
    await asyncio.to_thread(getattr(delivered, settled_by))
    await settle()
    # No heartbeat and no run limit: only the flush timer of a done receipt.
    assert r.clock.pending() == (1 if settled_by == "ack" else 0)
    r.clock.advance(100)
    await settle()


async def test_a_heartbeat_due_after_a_settle_elsewhere_sends_nothing() -> None:
    # The tracker's loop takes the stop later (a sync handler settled from its thread).
    elsewhere = asyncio.new_event_loop()
    clock = FakeClock()
    wire = Wire()
    outbox = Outbox(LoopCaller(asyncio.get_running_loop()), clock, Errors())
    tracker = Tracker(LoopCaller(elsewhere), clock, outbox)
    delivered = tracker.track(event(), delivery(lease_ms=200), Cancellation())
    assert delivered is not None
    delivered.ack()
    outbox.attach(wire.send)
    clock.advance(100)
    await settle()
    # The receipt went when the connection opened; no extend after the outcome.
    assert [message["type"] for message in wire.messages] == ["receipts"]
    elsewhere.close()


async def test_flushes_asked_for_before_one_starts_are_one() -> None:
    r = rig()
    await attach(r)
    first = r.outbox.flush()
    assert r.outbox.flush() is first
    for index in range(60):
        r.outbox.receipt(done(f"dl_{index}"))
    await first
    assert [len(each) for each in r.wire.deliveries()] == [60]
    assert r.outbox.flush() is not first
