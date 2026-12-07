"""The client side of delivery receipts: what an instance owes the gateway (the outbox), and
what each delivery it holds can do (ack, nack, keep its lease, be revoked).

Receipts travel in batches, so a busy instance sends about one message a second however many
events it handles: the outbox flushes every second, or at 50 outcomes, whichever comes first,
and at once for a failure only when the gateway retries sooner than the next flush. A long job
keeps its lease with a heartbeat, but only once it ran half the timeout, and then every half
timeout: a job shorter than that costs no message at all.

Everything here runs on the client's loop, except settling: a sync handler acks or nacks from
its thread. A settled delivery's receipt is queued before the delivery is let go, so a close
that waits for the held deliveries always finds their receipts owed when it flushes.
"""

from __future__ import annotations

import asyncio
import math
import threading
import traceback
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING

from briefkasten_client.clock import Cancel, Clock, LoopCaller, resolve
from briefkasten_client.errors import AlreadyRunning, ReceiptFailure
from briefkasten_client.protocol import (
    MAX_BATCH,
    ClientMessage,
    DeliveryInfo,
    ExtendMessage,
    Extension,
    Hello,
    Receipt,
    ReceiptError,
    ReceiptsMessage,
    trim_error,
)

if TYPE_CHECKING:
    from briefkasten_client.cancellation import Cancellation
    from briefkasten_client.events import Event

__all__ = [
    "CONCURRENCY",
    "FLUSH_COUNT",
    "FLUSH_MS",
    "Delivered",
    "Outbox",
    "Sender",
    "Tracker",
    "concurrency_of",
    "error_of",
    "settle_by",
]

#: The outbox flushes at least this often while it holds something.
FLUSH_MS = 1000
#: ... and at once when it holds this many outcomes.
FLUSH_COUNT = 50
#: It holds at most this many; past it the oldest goes (and times out on the gateway).
OUTBOX_LIMIT = 1000
#: Event ids handled done are remembered this long, and at most this many.
DONE_MS = 10 * 60 * 1000
DONE_LIMIT = 10_000
#: A delivery runs at most this many timeouts before it is failed (unless ``max_run_ms`` says).
MAX_RUN_TIMEOUTS = 10
#: With receipts and no prefetch given, this many events run at once.
CONCURRENCY = 10

#: Sends one message on the connection that is open; raises when it cannot.
Sender = Callable[[ClientMessage], Awaitable[None]]
#: Hears an error the client goes on after.
OnError = Callable[[BaseException], None]
#: Says how a failure's error is told in its receipt.
Redact = Callable[[BaseException], ReceiptError]


class Outbox:
    """The receipts and extends an instance owes, sent in batches on whichever connection is
    open. ``receipt`` and ``extend`` may be called from any thread; the rest on the loop."""

    def __init__(self, call: LoopCaller, clock: Clock, on_error: OnError) -> None:
        self._call = call
        self._clock = clock
        self._on_error = on_error
        self._lock = threading.Lock()
        self._receipts: list[Receipt] = []
        self._extensions: list[Extension] = []
        self._sender: Sender | None = None
        self._timer: Cancel | None = None
        self._sending = asyncio.Lock()
        self._tasks: set[asyncio.Task[None]] = set()
        #: A flush asked for and not started yet: it will send what is owed when it starts, so
        #: another one asked for meanwhile is that one.
        self._waiting: asyncio.Task[None] | None = None
        #: How many messages it sent: the cost on the gateway's side.
        self.sent = 0

    def attach(self, sender: Sender) -> None:
        """A connection opened: what is owed goes first."""
        self._sender = sender
        self.flush()

    def detach(self) -> None:
        """The connection closed: what comes is owed until the next one."""
        self._sender = None

    def receipt(self, receipt: Receipt, urgent: bool = False) -> None:
        """Queues an outcome; ``urgent`` sends it now (a failure the gateway retries soon)."""
        with self._lock:
            self._receipts.append(receipt)
            if len(self._receipts) > OUTBOX_LIMIT:
                del self._receipts[0]
            now = urgent or len(self._receipts) >= FLUSH_COUNT
        self._call(self._flush_now if now else self._later)

    def extend(self, delivery: str) -> None:
        """Keeps a lease: sent at once, with whatever receipts are owed. Extends of the same
        delivery are one."""
        with self._lock:
            self._extensions = [
                *(each for each in self._extensions if each.delivery != delivery),
                Extension(delivery),
            ]
        self._call(self._flush_now)

    def pending(self) -> int:
        """How many receipts wait to be sent."""
        with self._lock:
            return len(self._receipts)

    def close(self) -> None:
        """Stops the flush timer: the client closed."""
        if self._timer is not None:
            self._timer()
            self._timer = None

    def _later(self) -> None:
        if self._timer is None:
            self._timer = self._clock.set(self._on_timer, FLUSH_MS)

    def _on_timer(self) -> None:
        self._timer = None
        self.flush()

    def _flush_now(self) -> None:
        self.flush()

    def flush(self) -> asyncio.Task[None]:
        """Sends what is owed, in order after any flush before it; awaitable. A flush that has
        not started yet is the one asked for: it sends what is owed when it starts."""
        if self._waiting is not None:
            return self._waiting
        task = self._call.loop.create_task(self._flush())
        self._waiting = task
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def _flush(self) -> None:
        async with self._sending:
            self._waiting = None
            await self._send_owed()

    async def _send_owed(self) -> None:
        """Sends what was owed when the flush started, and only that, at most 100 per message,
        receipts first: what is queued while a send is on its way (a slow receipts POST) waits
        for its own flush, so a slow connection does not turn batching off."""
        self.close()
        with self._lock:
            # The snapshot keeps them alive, so their ids stay theirs during the flush.
            receipts = list(self._receipts)
            extensions = list(self._extensions)
        owed = {id(each) for each in receipts}
        while True:
            with self._lock:
                batch = [each for each in self._receipts if id(each) in owed][:MAX_BATCH]
            if not batch or not await self._send(ReceiptsMessage(tuple(batch))):
                break
            sent = {id(each) for each in batch}
            owed -= sent
            with self._lock:
                self._receipts = [each for each in self._receipts if id(each) not in sent]
        owed = {id(each) for each in extensions}
        while True:
            with self._lock:
                delivery = [each for each in self._extensions if id(each) in owed][:MAX_BATCH]
            if not delivery or not await self._send(ExtendMessage(tuple(delivery))):
                return
            sent = {id(each) for each in delivery}
            owed -= sent
            with self._lock:
                self._extensions = [each for each in self._extensions if id(each) not in sent]

    async def _send(self, message: ClientMessage) -> bool:
        sender = self._sender
        if sender is None:
            return False
        try:
            await sender(message)
        except Exception as error:
            # The connection went, or refused it: it is sent again on the next one.
            if self._sender is sender:
                self._sender = None
            self._on_error(error)
            return False
        self.sent += 1
        return True


def error_of(error: BaseException) -> ReceiptError:
    """How a handler's failure is told: a :class:`ReceiptFailure`'s own receipt, else the
    error's message, its type's name and its traceback, trimmed to 2 KB."""
    if isinstance(error, ReceiptFailure):
        return trim_error(error.receipt)
    stack = "".join(traceback.format_exception(type(error), error, error.__traceback__))
    return trim_error(ReceiptError(str(error), type(error).__name__, stack))


def _nothing() -> None:
    """A timer not set yet: cancelling it does nothing."""


def _whole(ms: float) -> str:
    return str(int(ms)) if ms == int(ms) else str(ms)


class Delivered:
    """One event as the client hands it on, with what settles it."""

    __slots__ = ("_held", "cancelled", "delivery", "event")

    def __init__(
        self,
        event: Event,
        delivery: DeliveryInfo | None,
        cancelled: Cancellation,
        held: _Held | None = None,
    ) -> None:
        #: The event.
        self.event = event
        #: Its delivery (id, attempt, lease); ``None`` without receipts, where ``ack`` and
        #: ``nack`` do nothing.
        self.delivery = delivery
        #: Cancelled when the gateway takes the delivery back (its lease ran out, another
        #: instance settled it), when it runs past ``max_run_ms``, and when the client closes
        #: (after its drain). Cancelling is a request: the work decides when to stop.
        self.cancelled = cancelled
        self._held = held

    def __repr__(self) -> str:
        return f"Delivered(event={self.event.id!r}, delivery={self.delivery!r})"

    def ack(self) -> None:
        """Says it is handled: a ``done`` receipt. From any thread; only the first settles."""
        if self._held is not None:
            self._held.settle(failed=False)

    def nack(self, *, retry_in: float | None = None, error: BaseException | None = None) -> None:
        """Says it failed: a ``failed`` receipt, retried by the gateway's policy.

        ``retry_in`` asks for the retry this many seconds from now (whole seconds, rounded up;
        capped at the subscriber's backoff maximum); ``error`` goes in the receipt, unless the
        subscriber turned errors off. From any thread; only the first settles.
        """
        if self._held is not None:
            self._held.settle(failed=True, retry_in=retry_in, error=error)

    @property
    def settled(self) -> bool:
        """Whether it was acked or nacked."""
        return self._held is not None and self._held.settled


class _Held:
    """One delivery an instance holds: its heartbeat, its run limit, its receipt."""

    def __init__(
        self,
        tracker: Tracker,
        *,
        event: str,
        delivery: str,
        started: float,
        cancelled: Cancellation,
        closing: Cancellation,
    ) -> None:
        self.tracker = tracker
        self.event = event
        self.delivery = delivery
        self.started = started
        self.cancelled = cancelled
        self.closing = closing
        self.settled = False
        self._beat_ms = 0.0
        self._max_run_ms = 0.0
        self._beat: Cancel = _nothing
        self._limit: Cancel = _nothing

    def start(self, beat_ms: float, max_run_ms: float) -> None:
        """Starts the heartbeat (an extend every half timeout, from half the timeout on) and the
        run limit."""
        self._beat_ms = beat_ms
        self._max_run_ms = max_run_ms
        self._beat = self.tracker.clock.set(self._heartbeat, beat_ms)
        self._limit = self.tracker.clock.set(self._ran_too_long, max_run_ms)

    def stop(self) -> None:
        """Ends the heartbeat and the run limit (on the loop)."""
        self._beat()
        self._limit()

    def _heartbeat(self) -> None:
        if self.settled:
            return
        self.tracker.outbox.extend(self.delivery)
        self._beat = self.tracker.clock.set(self._heartbeat, self._beat_ms)

    def _ran_too_long(self) -> None:
        ran = f"ran longer than {_whole(self._max_run_ms)} ms"
        self.settle(failed=True, error=TimeoutError(ran))
        self.cancelled.cancel(ran)

    def settle(
        self,
        *,
        failed: bool,
        retry_in: float | None = None,
        error: BaseException | None = None,
    ) -> None:
        """Answers the delivery, once. Its receipt goes into the outbox before the delivery is
        let go: letting it go wakes a close waiting for the held deliveries, which then flushes,
        and must find the receipt owed."""
        tracker = self.tracker
        with tracker.lock:
            if self.settled:
                return
            self.settled = True
        tracker.call(self.stop)
        receipt, urgent = tracker.receipt_of(self, failed=failed, retry_in=retry_in, error=error)
        tracker.outbox.receipt(receipt, urgent)
        tracker.release(self)


class Tracker:
    """The deliveries an instance holds: each one's heartbeat, its cancellation, and its
    receipt into the outbox."""

    def __init__(
        self,
        call: LoopCaller,
        clock: Clock,
        outbox: Outbox,
        *,
        redact: Redact | None = None,
        max_run_ms: float | None = None,
    ) -> None:
        self.call = call
        self.clock = clock
        self.outbox = outbox
        self.lock = threading.Lock()
        self._redact = redact
        self._max_run_ms = max_run_ms
        self._hello: Hello | None = None
        self._held: dict[str, _Held] = {}
        self._done: OrderedDict[str, float] = OrderedDict()
        self._idle: list[asyncio.Future[None]] = []

    def greet(self, hello: Hello) -> None:
        """Keeps the gateway's hello: the timeout and the retry wait the receipts keep to."""
        with self.lock:
            self._hello = hello

    def revoke(self, delivery: str) -> None:
        """The gateway took a delivery back: its cancellation is set."""
        with self.lock:
            held = self._held.get(delivery)
        if held is not None:
            held.cancelled.cancel(f"the gateway took delivery {delivery} back")

    def holding(self) -> int:
        """How many deliveries it holds."""
        with self.lock:
            return len(self._held)

    async def drained(self, ms: float) -> None:
        """Waits until it holds no delivery (each settled), or ``ms`` passed."""
        idle: asyncio.Future[None] = self.call.loop.create_future()
        with self.lock:
            if not self._held:
                return
            self._idle.append(idle)
        timer = self.clock.set(lambda: resolve(idle), ms)
        try:
            await idle
        finally:
            timer()
            with self.lock:
                if idle in self._idle:
                    self._idle.remove(idle)

    def track(
        self,
        event: Event,
        delivery: DeliveryInfo | None,
        closing: Cancellation,
    ) -> Delivered | None:
        """One event to hand on. Without a delivery it is as it always was. An event already
        handled done here is answered done at once (``None``): a redelivery the instance
        finished."""
        if delivery is None:
            # Nothing to revoke or time out: the client's closing is its cancellation.
            return Delivered(event, None, closing)
        now = self.clock.now()
        with self.lock:
            self._forget_old(now)
            done = event.id in self._done
            hello = self._hello
        if done:
            self.outbox.receipt(Receipt(delivery.id, "done", 0))
            return None
        policy = None if hello is None else hello.receipts
        timeout = delivery.lease_ms if policy is None else policy.timeout_ms
        max_run = MAX_RUN_TIMEOUTS * timeout if self._max_run_ms is None else self._max_run_ms
        held = _Held(
            self,
            event=event.id,
            delivery=delivery.id,
            started=now,
            cancelled=closing.child(),
            closing=closing,
        )
        with self.lock:
            self._held[delivery.id] = held
        held.start(timeout / 2, max_run)
        return Delivered(event, delivery, held.cancelled, held)

    def receipt_of(
        self,
        held: _Held,
        *,
        failed: bool,
        retry_in: float | None,
        error: BaseException | None,
    ) -> tuple[Receipt, bool]:
        """A settled delivery's receipt, and whether it goes at once."""
        now = self.clock.now()
        duration = max(0, round(now - held.started))
        if not failed:
            with self.lock:
                self._done[held.event] = now
                while len(self._done) > DONE_LIMIT:
                    self._done.popitem(last=False)
            return Receipt(held.delivery, "done", duration), False
        with self.lock:
            policy = None if self._hello is None else self._hello.receipts
        retry_ms = 0 if policy is None else policy.retry_ms
        seconds = None
        if retry_in is not None:
            seconds = max(0, math.ceil(retry_in))
            retry_ms = seconds * 1000
        told = None
        if error is not None and (policy is None or policy.errors):
            told = trim_error(self._redact(error)) if self._redact else error_of(error)
        return Receipt(held.delivery, "failed", duration, seconds, told), retry_ms < FLUSH_MS

    def release(self, held: _Held) -> None:
        """Lets a delivery go: once nothing is held, a close waiting in ``drained`` goes on."""
        with self.lock:
            if self._held.get(held.delivery) is held:
                del self._held[held.delivery]
            idle: list[asyncio.Future[None]] = []
            if not self._held:
                idle, self._idle = self._idle, []
        held.closing.forget(held.cancelled)
        for each in idle:
            resolve(each)

    def close(self) -> None:
        """Stops every heartbeat and run limit, and lets the deliveries go: the client closed."""
        with self.lock:
            held = list(self._held.values())
        for each in held:
            each.stop()
            self.release(each)

    def _forget_old(self, now: float) -> None:
        while self._done:
            oldest, at = next(iter(self._done.items()))
            if now - at < DONE_MS:
                return
            del self._done[oldest]


def settle_by(delivered: Delivered, failure: BaseException | None) -> None:
    """Settles a delivery by how its work ended, unless it was settled by hand.

    No failure is ``done``; :class:`AlreadyRunning` waits for the lock (a retry after its
    remaining time, at least a second, without an error); anything else is ``failed`` with it.
    """
    if delivered.settled:
        return
    if failure is None:
        delivered.ack()
    elif isinstance(failure, AlreadyRunning):
        delivered.nack(retry_in=max(1, math.ceil(failure.remaining_ms / 1000)))
    else:
        delivered.nack(error=failure)


def concurrency_of(receipts: bool, concurrency: int | None, prefetch: int | None) -> int:
    """How many events run at once: one after another without receipts; with them the
    concurrency, else the prefetch, else 10."""
    if not receipts:
        return 1
    if concurrency is not None:
        return max(1, concurrency)
    return CONCURRENCY if prefetch is None else prefetch
