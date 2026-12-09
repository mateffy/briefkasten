# briefkasten for Python

[![PyPI](https://img.shields.io/badge/pypi-briefkasten--client-ffcc00?style=flat-square&labelColor=000000)](https://pypi.org/project/briefkasten-client/)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The briefkasten client for Python: receive verified webhook events from a briefkasten gateway.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Docs](https://briefkasten.fabrik.computer/docs) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

A briefkasten gateway (briefkasten cloud, or one you host) receives your providers' webhooks,
checks their signatures and turns each into an event. This package connects your Python app out
to the gateway and runs your handlers for the events it subscribed to. Your server needs no
public URL. It does what the TypeScript client (`connect()` in `briefkasten`) does on that path:
WebSocket first with SSE as the fallback, reconnects with backoff, resume, delivery receipts and
`idempotent`. The verification, the adapters and the routing stay in the gateway.

```bash
pip install briefkasten-client            # or: uv add briefkasten-client
pip install "briefkasten-client[redis]"   # with the Redis idempotency store
```

Python 3.10 or newer, on asyncio (httpx and websockets). The import name is `briefkasten_client`:
the PyPI name `briefkasten` belongs to another project.

## Inbox

```python
import os

from briefkasten_client import Context, Event, Inbox

inbox = Inbox(
    os.environ["BRIEFKASTEN_GATEWAY"],  # the gateway's URL
    os.environ.get("BRIEFKASTEN_TOKEN"),  # a subscriber token, bk_sub_…
    filters=["github:pull_request.*"],  # only these events travel
)


@inbox.on("github:pull_request.opened")
async def opened(event: Event, ctx: Context) -> None:
    print(f"#{event.body['number']} opened")


@inbox.on("github:pull_request.closed")
def closed(event: Event, ctx: Context) -> None:  # a plain function runs in a thread
    print(f"#{event.body['number']} closed")


@inbox.on_error
def report(error: BaseException) -> None:
    print("briefkasten:", error)


if __name__ == "__main__":
    inbox.run_sync()  # until SIGINT or SIGTERM; raises BriefkastenError on a final refusal
```

`Inbox(...)` checks its options and returns at once (a missing token raises an `unauthorized`
`BriefkastenError`: "is its environment variable set?"). `await inbox.run()` connects and runs
until `await inbox.close()`; `run_sync()` is the same for code that is not async, and
`async with inbox:` runs it in the background for the block. Every handler whose pattern matches
runs, in registration order (`on` takes one pattern or a list). A handler gets the event and a
`Context`; returning is done, raising is failed. A coroutine function runs on the loop, a plain
function in a thread. After a drop the inbox reconnects with backoff (a random wait from half of
the delay to all of it, doubled after each failure up to 30 s) and resumes after the last event
it handled (for a subscriber in mode `one`, the gateway keeps the group's place instead).

| Option               | What it does                                                                 |
| -------------------- | ---------------------------------------------------------------------------- |
| `token`              | A subscriber token (`briefkasten token create`)                              |
| `filters`            | Patterns; the gateway sends only the events that match one                   |
| `project`            | Only this project's events                                                   |
| `since`              | Start after this event id, for example the last one you stored in `on_event` |
| `on_event`           | Runs after each handled event (a function or a coroutine function)           |
| `transport`          | `"auto"` (the default: a WebSocket, else SSE), `"websocket"`, `"sse"`        |
| `reconnect_delay_ms` | The first wait before a reconnect (1000 by default)                          |
| `on_gap`             | Events after this id were missed: the gateway no longer had them             |
| `on_hello`           | The gateway's hello (a subscriber in mode `one` or with receipts)            |
| `ping_ms`            | How often a WebSocket says the text `ping` (30 000 by default)               |

Every stream is `<url>/api/v1/stream`. The token goes in the `Authorization` header, and every
request says `User-Agent: briefkasten-python/<version> (protocol 1.1)`. A WebSocket keeps itself
alive with the text `ping`, never a ping frame. With `"auto"`, a WebSocket that does not open is
followed by a plain HTTP request to the same URL: a gateway that answers it is read over SSE
from then on (a proxy that does not pass upgrades).

A refused token, receipts required, or a tenant that was suspended or deleted ends `run()` with a
`BriefkastenError` (`unauthorized`, `forbidden`, `receipts_required`, `tenant_suspended`,
`not_found`), which the `on_error` handlers hear first. Every other failure goes to them and is
retried; without an error handler they go to the `briefkasten` logger. `await inbox.close()`
closes gracefully: it takes no more events, waits for the running handlers (at most `drain_ms`,
10 s by default, then sets their cancellation), sends their receipts, and closes the connection.

## Delivery modes and receipts

By default every connection of a subscriber gets every event (mode `all`). A subscriber's
**delivery policy** can change that: in mode `one` each event goes to one of the subscriber's
connected instances; with **receipts** each event comes as a delivery with a lease, answered
`done` or `failed`, and retried by the policy's backoff until it is a dead letter.

```python
inbox = Inbox(
    "https://briefkasten.example",
    os.environ.get("BRIEFKASTEN_TOKEN"),
    receipts=True,  # needed for a subscriber with receipts
    concurrency=8,
    # instance defaults to BRIEFKASTEN_INSTANCE, else the gateway names one
)


@inbox.on("orders:order.created")
async def created(event: Event, ctx: Context) -> None:
    if not ready():
        ctx.nack(retry_in=30)  # settled by hand: how the handler ends is then ignored
        return
    await fulfil(event)  # returning is done, raising is failed (with the error)
```

`ctx.cancelled` is set when the gateway takes the delivery back, when it runs past
`max_run_ms`, and when the inbox closes; it is a request, the handler decides when to stop
(`ctx.cancelled.is_set()`, `await ctx.cancelled.wait()`, or `ctx.cancelled.wait_sync(timeout)` in
a plain function). `ctx.delivery` has the delivery's id, attempt and lease.

| Option         | What it does                                                                     |
| -------------- | -------------------------------------------------------------------------------- |
| `receipts`     | Answer each delivery; a subscriber with receipts refuses a client without        |
| `instance`     | This instance's id, 1–64 of `A-Z a-z 0-9 . _ -` (default `BRIEFKASTEN_INSTANCE`) |
| `prefetch`     | A lower number of events in flight for this instance                             |
| `concurrency`  | How many events run at once (default: the prefetch, else 10; 1 without receipts) |
| `max_run_ms`   | A handler that runs longer is failed (default 10 × the timeout)                  |
| `redact_error` | Replaces how an error is told in its receipt (it answers a `ReceiptError`)       |
| `drain_ms`     | On close, how long running handlers may still finish (10 000; 0 does not wait)   |

Receipts travel in batches (one message a second, or per 50 outcomes; a failure the gateway
retries within a second goes at once) and a lease is extended only for a job that runs longer
than half its timeout. A failed receipt carries the error's message, its type's name and its
traceback, trimmed to 2 KB; a `ReceiptFailure` says the receipt's error exactly. `retry_in` is
sent in whole seconds, rounded up; `retry_in=0` asks for the retry at once.

Delivery with receipts is at least once, so make a handler that must not run twice idempotent:

```python
from redis.asyncio import Redis

from briefkasten_client import idempotent, redis_idempotency

store = redis_idempotency(Redis.from_url(os.environ["REDIS_URL"]))


@inbox.on("stripe:invoice.paid")
async def paid(event: Event, ctx: Context) -> None:
    # AlreadyRunning while another run holds the key: retried after the lock's time.
    await idempotent(event.id, store, lambda: charge_customer(event.body), lock_ms=120_000)
```

`idempotent` answers what the run answered, or `None` when the key was done before. A second run
while the first holds the key raises `AlreadyRunning`, which the inbox turns into a retry after
the lock's remaining time. `memory_idempotency()` keeps the keys in one process;
`redis_idempotency(...)` (the `redis` extra) in a Redis every instance shares, over
`redis.asyncio.Redis` or any client with `set`, `get`, `pttl` and `delete`; `IdempotencyStore`
is the protocol for another store.

## The low-level stream

```python
from briefkasten_client import listen


async def main() -> None:
    async with listen(
        "https://briefkasten.example",
        os.environ["BRIEFKASTEN_TOKEN"],
        filters=["ci:deploy.*"],
        receipts=True,
        on_gap=lambda since: print("missed events after", since),
    ) as stream:
        async for delivered in stream:  # raises a final refusal; the others go to on_error
            try:
                await deploy(delivered.event.body)
                delivered.ack()
            except Exception as error:
                delivered.nack(retry_in=30, error=error)
```

`listen` yields one `Delivered` at a time, connecting at the first read and settling nothing by
itself. Its default transport is SSE. Leaving the `async with` (or `await stream.close()`)
closes it gracefully, as the inbox does.

## Patterns

`on`, `filters` and `listen` take a glob over `source:event`, or over the full address
`project:adapter:source:target:event`. `*` matches within one part, `**` across parts:
`github:push`, `github:pull_request.*`, `*:issue.created`, `acme-shop:github:*:acme/shop:**`. A
pattern of exactly two parts is `source:event` (`address_pattern` says what one means,
`matches_pattern` matches, `event.address` is what they match against).

## Verifying a push delivery

A gateway that pushes deliveries to your app's URL signs each one per
[Standard Webhooks](https://www.standardwebhooks.com). Verify it on the raw body, exactly as it
came (here with Starlette; any framework's headers mapping works):

```python
import os

from briefkasten_client import WebhookError, verify_webhook
from starlette.requests import Request
from starlette.responses import Response


async def receive(request: Request) -> Response:
    try:
        verified = verify_webhook(
            request.headers,
            await request.body(),
            secrets=[os.environ["BRIEFKASTEN_ENDPOINT_SECRET"]],
        )
    except WebhookError as refused:
        return Response(refused.code, status_code=401)
    print(verified.id)  # the idempotency key: the same on every attempt
    return Response(status_code=204)
```

`secrets` takes several `whsec_` secrets, so a rotation has no gap. For asymmetric signing give
`public_keys` (`whpk_…`) and the `endpoint_id` the gateway shared. The timestamp must be within
`WEBHOOK_TOLERANCE_SECONDS` (five minutes) of now, either way. A refusal raises `WebhookError`;
its `code` is `missing_headers`, `invalid_headers`, `no_match`, `too_old` or `too_new`. An
endpoint verification challenge (`webhook-challenge`) is answered with `challenge_response`.

## Errors

Refusals are a `BriefkastenError` with a `code` (`"unauthorized"`, `"not_found"`,
`"rate_limited"`, …), its `message`, the HTTP `status` and the body's `details`. The catalog is at
<https://briefkasten.fabrik.computer/docs/errors>.

## Conformance

This package speaks protocol `1.1` (`briefkasten_client.PROTOCOL_VERSION`). Its test suite runs
every scenario of the
[conformance suite](https://github.com/mateffy/briefkasten/tree/main/packages/briefkasten-conformance)
over both transports against the conformance gateway, as the TypeScript client does
(`uv run pytest src/briefkasten_client/conformance_test.py`; it needs Node and the built gateway).

## License

MIT
