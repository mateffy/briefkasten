# @briefkasten/conformance

The conformance suite of briefkasten's client libraries. Every client (the TypeScript one, which is
the reference, and the Python, Go and Rust SDKs) runs the same scenarios against the same
**conformance gateway**, so "the SDKs behave like the TypeScript client" is checked, not claimed.

Private: it is not published. It holds:

- `scenarios/<area>/<name>.json`: one exchange between a client and a gateway each, and
  `scenarios/events.json`, the envelopes they send. `scenario.schema.json` is their JSON Schema.
- the conformance gateway (`src/`, built to `dist/gateway.mjs`): a Node process that plays a
  scenario's script for a client and checks the wire. It is made of the real protocol code
  (`encodeSse`, `encodeWs`, `decodeClientMessage`, `ReceiptsPost`, `bearerOf`, `acceptWebSocket`,
  `rejectUpgrade`), so the bytes it speaks are the gateway's. Its `live` scenarios run against a
  real gateway (`createGateway` over memory stores, served by `serveNode`).
- the TypeScript runner (`src/harness.ts`) and the reference test (`src/reference.test.ts`).

- `vectors/standard-webhooks.json`: the [Standard Webhooks](https://www.standardwebhooks.com)
  test vectors (the spec's examples, its reference libraries' cases at a fixed time, and the
  endpoint verification extension's examples). The core (`briefkasten/spec`), the Go, Python and
  Rust SDKs' `verify`, and the runtimes (the Node gateway here, `src/standard-webhooks.test.ts`;
  the Cloudflare tenant object in `@briefkasten/cloudflare`) are each checked against every case;
  `@briefkasten/testing/standard-webhooks` turns them into deliveries for a runtime.
- the push delivery scenario (`@briefkasten/testing/push-delivery`): a runtime with a push
  subscriber POSTs to a fake endpoint, and the scenario checks each request's headers, its `v1`
  signatures with every live secret and `v2a` with the gateway's key, the `{ type, timestamp,
data }` payload, a retry with the same `webhook-id`, and `410 Gone` disabling the endpoint
  until it is enabled. The Node gateway (`src/push-delivery.test.ts`) and the Cloudflare tenant
  object (`@briefkasten/cloudflare`) each pass it.

## Running it

```sh
pnpm --filter "@briefkasten/conformance..." run build   # the gateway: dist/gateway.mjs
pnpm --filter @briefkasten/conformance run test         # unit tests and the reference, in process
pnpm --filter @briefkasten/conformance run reference    # the reference against dist/gateway.mjs
scripts/sdk-check.sh ts                                 # the same, building the gateway when stale
pnpm --filter @briefkasten/conformance run generate     # scenario.schema.json from dist, after a schema change
```

The gateway bundles its workspace dependencies from their `dist`, so build them first (the first
line, then this package); `pnpm gen` builds each generator and runs its `generate` (the gate's
`gen` uses the dist it built), and `pnpm gen:check` fails on a stale
`scenario.schema.json`.

`BRIEFKASTEN_CONFORMANCE_TRACE=1` makes the gateway write each session's transcript to stderr as
it happens.

## The gateway

```
node dist/gateway.mjs [--port 0] [--host 127.0.0.1] [--scenarios <dir>] [--stdin]
→ stdout, first line: {"url":"http://127.0.0.1:41873","protocol":"1.1"}
```

It runs until SIGINT or SIGTERM, or with `--stdin` until its standard input closes (so a test
process that dies takes it along). `node dist/gateway.mjs --schema` prints the scenario schema.
One gateway serves a whole test run; each scenario run is a **session** with its own base URL
(`<url>/s/<id>`), and sessions run in parallel.

### The control API

All bodies are JSON.

| Request                                                                         | Answer                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /_conformance/scenarios`                                                   | `[{ name, protocol, transports, live, serial, about }]`                                                                                                                                                                                                                                          |
| `POST /_conformance/sessions` `{ name, transport, sdk }`                        | `201 { id, url, token, client }`: `url` and `token` are what the client connects with; `client` is the scenario's client with them filled in. `sdk` is how the SDK names itself (`python`, `go`, `rust`; `ts` for the reference). A scenario may be given whole as `scenario` instead of `name`. |
| `GET /_conformance/sessions/<id>/script?waitMs=…`                               | `{ ended }`: waits until the gateway's script ran to its end, at most `waitMs` (default 30 s).                                                                                                                                                                                                   |
| `POST /_conformance/sessions/<id>/result` `{ observations, summary?, waitMs? }` | `{ ok, failures: [{ step, expected, got }], transcript }`, once the script ended. The session ends.                                                                                                                                                                                              |
| `DELETE /_conformance/sessions/<id>`                                            | `204`: ends a session early.                                                                                                                                                                                                                                                                     |

A refused request answers `{ error: { code, message } }` with 400 or 404. In `failures`, a value
that is not there is the string `"(absent)"`. `step` names where it failed: a step of the script
(`3 receive`, `5.12.0 send` inside a repeat), `observe[2].event`, `summary.maxConcurrent`, or one
of the checks every request gets (`receipts POST instance`, `websocket`).

## The runner contract

A runner is test code in the SDK's own language and test tool: pytest for Python, `go test` for Go,
`cargo test` (with `libtest-mimic`) for Rust. It is about 300 to 400 lines and does exactly this.

### 1. Find the suite and start the gateway

- Find `packages/briefkasten-conformance` by walking up from the runner's folder (it is
  `packages/briefkasten-conformance` in the monorepo and in the public repository), or take the
  folder from `BRIEFKASTEN_CONFORMANCE`.
- If `dist/gateway.mjs` is missing, **fail** with the command that builds it
  (`pnpm install && pnpm --filter "@briefkasten/conformance..." run build`). Never skip.
- Start `node dist/gateway.mjs --port 0 --stdin` once for the whole run, read the first line of its
  output, and close its standard input at the end.

### 2. Choose the runs

- Read every `scenarios/**/*.json` but `events.json`. Each one runs once per transport in its
  `transports` (`websocket`, `sse`): one test case per scenario and transport, named
  `<name> over <transport>`, so the test tool's filter selects by area (`receipts/`).
- Run a scenario only when its `protocol` has the SDK's major and a minor at most the SDK's
  `PROTOCOL_VERSION`.
- A scenario with `pending` is skipped, and the skip says its `pending` text: what it expects is
  decided, and the reference does not do it yet. (None is pending today.)
- Run them in parallel: `BRIEFKASTEN_CONFORMANCE_JOBS` at once, else the runner's default: 8 is
  the contract's default; a runner whose client keeps the windows at more raises its own (the
  TypeScript, Go and Rust runners default to 32; Python, one event loop, stays at 8). The runs
  wait on timers and the network, not the CPU: on a 4-CPU machine 32 at once take the suite from
  about 40 s to about 22 s (the longest scenarios bound it), and all 132 at once flake. Don't let
  the test tool's own limit (Go's `-parallel`, libtest's `--test-threads` default) bound it below.
- A scenario with `"serial": true` (a burst of hundreds of events: `receipts/batch-100`,
  `receipts/outbox-cap`) never shares the machine with the others: run the serial scenarios
  first, together, with no other run, then the rest. Its bursts would delay the others' timing
  windows, and a busy machine delays its own. (The TS runner's `Lanes`, in `src/jobs.ts`, keeps
  the two apart whatever the order; Go runs the two groups one after the other; Rust's runner
  keeps them apart with a lock.)

### 3. Run one

1. `POST /_conformance/sessions { name, transport, sdk }`. Use the `client` of the answer, never
   the file's: its URL, token and transport are filled in.
2. Set the variables of `client.env` (if any) while the client is made, and put them back after.
3. Make the client from `client.options` (the table below) and `client.api`, register the
   handlers, and start it.
4. Record observations (below) from the moment the client is made.
5. Stop as `client.stopAfter` says, then close the client. Observations made after the close
   returned are not recorded.
6. `POST /_conformance/sessions/<id>/result { observations, summary: { maxConcurrent } }`, and
   assert `ok`. On a failure, print `failures` and `transcript`: they say what the gateway
   expected and saw on the wire, line by line.

The gateway checks the wire: what the client sent, when, over which connection, with which
headers. The comparison of what the app saw is the gateway's too: the runner only reports.

### The client: `client.api` and `client.options`

`api` is `inbox` (the default: `connect()` and its handlers) or `stream` (the low-level
`listen()`, which yields deliveries one at a time). The options use the TypeScript names; each SDK
maps them to its own (§2 of the SDK plan).

| Option                                                                                                                      | Meaning                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `url`, `token`                                                                                                              | Always given. `token: null` is no token (an unset environment variable).                                                |
| `transport`                                                                                                                 | `websocket`, `sse` or `auto`; when absent, the SDK's default for that API (`auto` for the inbox, `sse` for the stream). |
| `filters`, `project`, `since`, `instance`, `prefetch`, `concurrency`, `maxRunMs`, `drainMs`, `reconnectDelayMs`, `receipts` | As the TypeScript client's.                                                                                             |
| `redactError`                                                                                                               | A `{ message, type?, stack? }`: pass a redaction that returns it for every error.                                       |
| `onEvent`                                                                                                                   | `true`: pass an `onEvent` that records `{ "onEvent": <event id> }`.                                                     |
| `onHello`, `onGap`                                                                                                          | `true`: pass callbacks that record `{ "hello": <instance> }` and `{ "gap": <since> }`.                                  |
| `pingMs`                                                                                                                    | How often the WebSocket says the text `ping` (an option of the API, default 30 000).                                    |

A native SDK sends `Authorization: Bearer <token>` and offers only the `briefkasten.v1`
subprotocol, and every request carries `User-Agent: briefkasten-<lang>/<version> (protocol
<major.minor>)`; the gateway checks both (the TypeScript client, which runs in browsers too, offers
`bearer.<token>` as a second subprotocol and sends the platform's User-Agent).

### Handlers and their actions

`client.handlers` is a list of `{ pattern, do, onAttempt? }`, in registration order. `pattern` is
a pattern or a list of them. For a delivery whose `attempt` (1 without a delivery) is a key of
`onAttempt`, the handler does those actions instead of `do`.

- **inbox**: register each handler with `on(pattern, …)`. Every matching handler runs, in order, as
  the SDK runs them.
- **stream**: for each delivery, the first handler whose pattern matches does its actions, before
  the next delivery is read. What it throws is the app's own: ignore it. Nothing is settled unless
  an action says so.

The actions, one after another:

| Action                                                  | What the handler does                                                                                                                                                                                          |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ "return": "ok" }`                                    | Returns (the rest of the list is not done).                                                                                                                                                                    |
| `{ "throw": { message, type? } }`                       | Throws an error with this message, whose type (class) name is `type` (the language's plain error when absent).                                                                                                 |
| `{ "throwAlreadyRunning": { remainingMs } }`            | Throws the SDK's `AlreadyRunning` for the event's id, with that much of the lock left.                                                                                                                         |
| `{ "throwReceiptFailure": { message, type?, stack? } }` | Throws the SDK's `ReceiptFailure` whose receipt error is exactly these fields.                                                                                                                                 |
| `{ "ack": true }`                                       | Acks the delivery.                                                                                                                                                                                             |
| `{ "nack": { retryIn?, error? } }`                      | Nacks it, with `retryIn` seconds and an error made as for `throw`.                                                                                                                                             |
| `{ "sleep": ms }`                                       | Waits, not cancellably.                                                                                                                                                                                        |
| `{ "waitCancelled": { maxMs } }`                        | Waits for the delivery's cancellation (signal, context, token), at most `maxMs`. Records `{ "cancelled": <delivery id, else event id>, "afterMs": <ms waited> }`, or `{ "notCancelled": <id> }`.               |
| `{ "record": tag }`                                     | Records `{ "record": tag }`.                                                                                                                                                                                   |
| `{ "recordEvent": true }`                               | Records `{ "envelope": {…} }`: the event as the SDK parsed it, its fields in the TypeScript names (`id, tenant, project, adapter, source, target, event, at, body`, and `test` only when the envelope had it). |

### Observations

An ordered list of what the app saw, each a JSON object:

| Observation                                               | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ "event": id, "attempt": n }`                           | A delivery reached the app (`attempt` only when it has a delivery). Inbox: when the first handler whose pattern matches starts. Stream: when it is yielded.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `{ "gap": since }`                                        | The gap callback, when the options ask for it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `{ "hello": instance }`                                   | The hello callback, when the options ask for it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `{ "error": { "code": c, "final": f } }`                  | `code` only for the SDK's `BriefkastenError` (its error code). `final: false` for every error the client reports and goes on after: the inbox's error handlers (connection failures, refused receipts POSTs and handlers that threw alike) and the stream's error callback. `final: true` for the error the client ends on: `connect()` refusing at once (no token, an invalid instance), the inbox's `closed` (or the SDK's equivalent) resolving with it, or the stream's iteration throwing it. An error the error handlers got and the client then ended on is **one** observation, final: record each error object once. |
| `{ "onEvent": id }`                                       | The `onEvent` callback, when the options ask for it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `{ "cancelled" … }`, `{ "record" … }`, `{ "envelope" … }` | The actions above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

`summary.maxConcurrent` is the most events whose handlers ran at once: count an event from the
start of its first matching handler to the end of its last (stream: around its actions).

### Stopping

| `stopAfter`          | The runner                                                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `{ "script": true }` | Waits for `GET …/script` to say `ended`, then closes the client.                                                                                             |
| `{ "final": true }`  | Waits until the client ended on a final error (the inbox's `closed`, the stream's iteration), or the script ended and 2 more seconds passed, then closes it. |
| `{ "ms": n }`        | Closes the client `n` ms after it was made.                                                                                                                  |

Closing is the SDK's graceful close (`close()`, cancelling the run's context, `run_until`), and
the runner waits for it: `close/close-flush` checks that it waits for running handlers and sends
their receipts before the connection closes. Give up waiting after about 15 seconds and report
anyway: a client stuck on a connection the script left unanswered is released when the session
ends.

## The scenario format

```json
{
  "protocol": "1.1",
  "name": "receipts/flush-every-second",
  "about": "Quick acks travel together: one receipts message about a second after the first outcome.",
  "transports": ["websocket", "sse"],
  "client": {
    "options": { "transport": "$transport", "receipts": true },
    "handlers": [{ "pattern": "*:*:*:**:*", "do": [{ "return": "ok" }] }],
    "stopAfter": { "script": true }
  },
  "script": [
    { "accept": { "expect": { "query": { "receipts": "1" } } } },
    { "send": { "type": "hello", "instance": "i_conformance01", "subscriber": "workers", "mode": "one",
                "receipts": { "timeoutMs": 60000, "errors": true, "retryMs": 10000 }, "prefetch": null } },
    { "send": { "type": "event", "event": { "$event": "evt_0001" }, "delivery": { "id": "dl_1", "attempt": 1, "leaseMs": 60000 } } },
    { "receive": { "type": "receipts", "receipts": [ … ] }, "within": [850, 2500] }
  ],
  "observe": [{ "event": "evt_0001", "attempt": 1 }]
}
```

Besides: `summary` (`{ "maxConcurrent": n }`), `timeoutMs` (the script's limit, default 60 s),
`stepMs` (how long a step without a bound of its own waits, default 5 s), `pending`, and
`serial`.

**Placeholders.** In `client`, a string starting with `$url`, and the strings `$token` and
`$transport`, are filled in by the gateway. `{ "$repeat": ["€", 200] }` anywhere is the text 200
times (long inputs and expected values). In a `repeat` step, `{n}` in a string is the count, from 1.
`{ "$event": "evt_0001", "id": "evt_r{n}" }` is a shared event with fields overridden.

### Steps

Each step waits for what it expects. A step that does not get it fails and stops the script; a
part of an attempt that differs from `expect` is a failure too, and the script goes on. Times are
in milliseconds; `within: [min, max]` is measured from the end of the step before.

| Step                                                        | The gateway                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ "accept": { "expect"?, "after"? } }`                     | Takes the next connection attempt and opens it. `expect` checks `transport` (default: the session's), `path` (below the session's base), `query` (a repeated parameter as an array; unlisted ones fail), `headers` (only those listed) and `bearer` (by either form; default: the session's token); `websocket: {…}` and `sse: {…}` add what one transport expects (`since` is a query parameter on a WebSocket and `Last-Event-ID` on SSE). `after: { minMs, maxMs }` bounds the wait since the last connection or attempt ended (a reconnect's backoff). |
| `{ "refuse": { status, code, message?, expect?, after? } }` | Answers the attempt with `{ error: { code, message } }` and the status. A refused WebSocket upgrade is followed by the client's HTTP probe of the same URL, which gets the same refusal (a library that retries the handshake first gets it again).                                                                                                                                                                                                                                                                                                        |
| `{ "refuseUpgrade": { expect?, after? } }`                  | Answers a WebSocket upgrade with a plain `200 text/event-stream`, as a proxy that drops upgrades does. The probe that follows is an `accept`.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `{ "send": message }`                                       | Sends on the open connection: `{ "type": "hello" \| "event" \| "gap" \| "revoke", … }` as the protocol's, `{ "raw": text }` as it is (a WebSocket message, or an SSE `data:` line), `{ "heartbeat": true }` an SSE comment (nothing on a WebSocket).                                                                                                                                                                                                                                                                                                       |
| `{ "receive": matcher, "within"?, "allow"?: ["extend"] }`   | Takes the next message the client sent (a WebSocket message, or one message of a receipts POST) and matches it. With `allow`, an `extend` that does not match is skipped.                                                                                                                                                                                                                                                                                                                                                                                  |
| `{ "silence": ms }`                                         | Fails on any message or connection attempt in that time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `{ "close": { "code"? } }`, `{ "drop": true }`              | Closes the WebSocket with the code or ends the SSE body; drops the TCP connection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `{ "closed": { "within"? } }`                               | Waits for the client to close the connection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `{ "pinged": { "within" } }`                                | Waits for the text `ping` (always answered `pong`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `{ "closeFrame": { "code"?, "holdMs" } }`                   | Sends a WebSocket close frame and keeps the TCP connection `holdMs` without reading the client's answer: the client knows the socket is closing and cannot send on it, for that long.                                                                                                                                                                                                                                                                                                                                                                      |
| `{ "refuseReceipts": { status, code } }`                    | The next receipts POST is refused so.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `{ "slowReceipts": ms }`                                    | The next receipts POST is answered `ms` late (its messages count when it arrives): a slow connection, during which a client keeps queueing.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `{ "wait": ms }`, `{ "repeat": { "times", "steps" } }`      | Pauses; repeats steps.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

On every request the gateway also checks: the session's token; on a WebSocket the
`briefkasten.v1` subprotocol and nothing but `bearer.<token>` beside it; on SSE
`Accept: text/event-stream`; no WebSocket **ping frame** (the keep-alive is the text `ping`); a
receipts POST's body (`{ instance, messages }`) and that its `instance` is the connection's (its
URL's, else its hello's); and a native SDK's User-Agent. A message the script did not take by its
end is a failure.

### Matchers

`receive`, `expect` and `observe` are JSON where a value matches itself. Objects match their
listed keys and fail on unlisted ones; arrays match in order and must be as long. And:
`{ "$any": true }` (anything, there or not), `{ "$absent": true }`, `{ "$range": [a, b] }`,
`{ "$len": n }` (an array or a string; with `"$head": [...]` its first items), `{ "$unordered":
[...] }` (in any order: the outcomes of handlers that ran at once), `{ "$oneOf": [a, b] }`
(whatever matches one of them: a behaviour with two right forms), and a string ending in `…`
(a prefix).

### Live scenarios

`scenarios/live/*.json` have `"live": true`, `gateway: { delivery }` (the subscriber's policy) and
a script of their own, played against a real gateway with a `generic` source `ci`:

| Step                                                    |                                                                                                                |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `{ "connected": n }`                                    | Waits until the client opened n stream connections.                                                            |
| `{ "post": { event, target, body?, headers? }, "as"? }` | Posts a webhook; `as` names the event it made, `"$id:<as>"` in later steps and in `observe`.                   |
| `{ "api": { call, input, expect?, untilMs? } }`         | Calls the management API (`delivery.status`, `deadLetters.list`, `tokens.update`, …) until its answer matches. |
| `{ "wait": ms }`                                        |                                                                                                                |

## Timing

The scenarios check timing behaviour (batching, heartbeats, backoff) on whatever machine runs
them, so their windows are wide enough for a loaded CI runner and still tell the right behaviour
from the wrong one. Each SDK's own unit tests check the exact numbers with a fake clock.

| What                                                                          | Window                                    |
| ----------------------------------------------------------------------------- | ----------------------------------------- |
| A receipt that waits for the flush (1 s)                                      | 850–3000 ms after the event               |
| A receipt sent at once (a failure retried sooner than the flush, 50 outcomes) | 0–800 ms                                  |
| Heartbeats (timeout 1200 ms: extends every 600 ms)                            | 500–1400 ms, then 400–1400 ms apart       |
| Backoff (delay 400 ms, jittered): 2nd, 3rd, 4th attempt, and after a reset    | 190–1200, 390–1700, 790–2800, 190–1200 ms |
| A reconnect after a drop (delay 200 ms)                                       | 90–1500 ms                                |
| The text `ping` (`pingMs` 300)                                                | 250–2500 ms                               |
| Receipts owed at a reconnect, message after message                           | 0–3000 ms each                            |
| A step without a bound of its own                                             | 5 s (`stepMs`)                            |

A drop waits until what was sent left the socket, so a slow client still reads every frame
before its connection goes. The windows hold at 32 runs at once (`BRIEFKASTEN_CONFORMANCE_JOBS`) on
a 4-CPU machine; past that the CPU bursts of the big scenarios (1001 and 250 events) delay the
others.

## Versions

The protocol has a version, `PROTOCOL_VERSION` in `briefkasten`'s `protocol.ts` (and
`docs/briefkasten-protocol.md`): `1.0` is the stream, gaps and resume; `1.1` adds delivery modes
and receipts. The minor rises with every additive change; the major follows the WebSocket
subprotocol (`briefkasten.v1`). Every scenario names the version that introduced it.

Each SDK states the version it claims once, in its sources (`PROTOCOL_VERSION = "1.1"` in Python
and Rust, `ProtocolVersion = "1.1"` in Go), and runs every scenario of that major up to it.
`src/versions.test.ts` fails while an SDK in the tree (`packages/briefkasten-sdk-<lang>`, or
`sdks/<lang>` in the public repository) claims a version below the current one, so an SDK that is
behind blocks the tree.

**A protocol change starts here.** In one change: the protocol document, `protocol.ts`, the
gateway, the new or changed scenarios with the new version, and the TypeScript client passing
them. The SDKs follow before the next release. A changed scenario keeps its name.
