# briefkasten for Rust

[![crates.io](https://img.shields.io/badge/crates.io-briefkasten-ffcc00?style=flat-square&labelColor=000000)](https://crates.io/crates/briefkasten)
[![docs.rs](https://img.shields.io/badge/docs.rs-briefkasten-8ff0a4?style=flat-square&labelColor=000000)](https://docs.rs/briefkasten)
[![License: MIT](https://img.shields.io/badge/license-MIT-8ff0a4?style=flat-square&labelColor=000000)](LICENSE)

**The briefkasten client for Rust: receive verified webhook events from a briefkasten gateway.**

[briefkasten on GitHub](https://github.com/mateffy/briefkasten#readme) ·
[Docs](https://briefkasten.fabrik.computer/docs) ·
[All packages](https://github.com/mateffy/briefkasten#packages)

A briefkasten gateway (briefkasten cloud, or one you host) receives your providers' webhooks,
checks their signatures and turns each into an event. This crate connects your Rust app out to
the gateway and runs your handlers for the events it subscribed to. Your server needs no public
URL. It does what the TypeScript client (`connect()` in `briefkasten`) does on that path:
WebSocket first with SSE as the fallback, reconnects with backoff, resume, delivery receipts and
`idempotent`. The verification, the adapters and the routing stay in the gateway.

```bash
cargo add briefkasten
cargo add tokio --features macros,rt-multi-thread,signal
```

Rust 1.88 or newer, on Tokio.

## Inbox

```rust,no_run
use briefkasten::{Context, Event, Inbox};

#[tokio::main]
async fn main() -> Result<(), briefkasten::Error> {
    let inbox = Inbox::builder(std::env::var("BRIEFKASTEN_GATEWAY").unwrap()) // the gateway's URL
        .token(std::env::var("BRIEFKASTEN_TOKEN").ok()) // a subscriber token, bk_sub_…
        .filters(["github:pull_request.*"]) // only these events travel
        .on("github:pull_request.opened", |event: Event, _ctx: Context| async move {
            #[derive(serde::Deserialize)]
            struct Opened {
                number: u64,
            }
            let opened: Opened = event.body_as()?;
            println!("#{} opened", opened.number);
            Ok(())
        })
        .on_error(|error| eprintln!("briefkasten: {error}"))
        .connect()?; // Error::Api { code: Unauthorized, .. } without a token

    // Until Ctrl-C (a graceful close), or the gateway refuses the stream for good.
    inbox.run_until(tokio::signal::ctrl_c()).await
}
```

`connect` checks the options and returns at once; `run_until` connects, and runs until its future
resolves. Every handler whose pattern matches runs, in registration order (`on_any` takes several
patterns). A handler gets the event and a `Context`, and answers `Ok(())` or an error: `?` turns
any error into a `HandlerError` and keeps its type's name. After a drop the inbox reconnects with
backoff (a random wait from half of the delay to all of it, doubled after each failure up to 30
s) and resumes after the last event it handled (for a subscriber in mode `one`, the gateway keeps
the group's place instead).

| Option            | What it does                                                                 |
| ----------------- | ---------------------------------------------------------------------------- |
| `token`           | A subscriber token (`briefkasten token create`)                              |
| `filters`         | Patterns; the gateway sends only the events that match one                   |
| `project`         | Only this project's events                                                   |
| `since`           | Start after this event id, for example the last one you stored in `on_event` |
| `on_event`        | Runs after each handled event                                                |
| `transport`       | `Transport::Auto` (the default: a WebSocket, else SSE), `WebSocket`, `Sse`   |
| `reconnect_delay` | The first wait before a reconnect (1 s by default)                           |
| `on_gap`          | Events after this id were missed: the gateway no longer had them             |
| `on_hello`        | The gateway's hello (a subscriber in mode `one` or with receipts)            |
| `ping`            | How often a WebSocket says the text `ping` (30 s by default)                 |
| `on_error`        | Errors the inbox goes on after; without one, they go to `tracing`            |

Every stream is `<url>/api/v1/stream`. The token goes in the `Authorization` header, and every
request says `User-Agent: briefkasten-rust/<version> (protocol 1.1)`. A WebSocket keeps itself
alive with the text `ping`, never a ping frame. With `Transport::Auto`, a WebSocket that does not
open is followed by a plain HTTP request to the same URL: a gateway that answers it is read over
SSE from then on (a proxy that does not pass upgrades).

A refused token, receipts required, or a tenant that was suspended or deleted ends `run_until`
with an `Error::Api` (`unauthorized`, `forbidden`, `receipts_required`, `tenant_suspended`,
`not_found`), which the `on_error` handlers hear first. Every other failure goes to them and is
retried. When the future given to `run_until` resolves, the inbox closes gracefully: it takes no
more events, waits for the running handlers (at most `drain`, 10 s by default, then cancels their
token), sends their receipts, and closes the connection.

## Delivery modes and receipts

By default every connection of a subscriber gets every event (mode `all`). A subscriber's
**delivery policy** can change that: in mode `one` each event goes to one of the subscriber's
connected instances; with **receipts** each event comes as a delivery with a lease, answered
`done` or `failed`, and retried by the policy's backoff until it is a dead letter.

```rust,no_run
use std::time::Duration;
use briefkasten::{Context, Event, Inbox, Nack};

# async fn fulfil(_: &Event) -> Result<(), std::io::Error> { Ok(()) }
# fn ready() -> bool { true }
# fn main() -> Result<(), briefkasten::Error> {
let inbox = Inbox::builder("https://briefkasten.example")
    .token(std::env::var("BRIEFKASTEN_TOKEN").ok())
    .receipts(true) // needed for a subscriber with receipts
    .concurrency(8)
    // .instance(…) defaults to BRIEFKASTEN_INSTANCE, else the gateway names one.
    .on("orders:order.created", |event: Event, ctx: Context| async move {
        if !ready() {
            ctx.nack(Nack::retry_in(Duration::from_secs(30))); // settled by hand
            return Ok(()); // the result is then ignored
        }
        fulfil(&event).await?; // Ok is done, an error failed (with it in the receipt)
        Ok(())
    })
    .connect()?;
# Ok(())
# }
```

`ctx.cancellation()` is a `CancellationToken`, cancelled when the gateway takes the delivery back,
when it runs past `max_run`, and when the inbox closes; cancelling is a request, the handler
decides when to stop. A handler that panics fails its event.

| Option         | What it does                                                                     |
| -------------- | -------------------------------------------------------------------------------- |
| `receipts`     | Answer each delivery; a subscriber with receipts refuses a client without        |
| `instance`     | This instance's id, 1–64 of `A-Z a-z 0-9 . _ -` (default `BRIEFKASTEN_INSTANCE`) |
| `prefetch`     | A lower number of events in flight for this instance                             |
| `concurrency`  | How many events run at once (default: the prefetch, else 10; 1 without receipts) |
| `max_run`      | A handler that runs longer is failed (default 10 × the timeout)                  |
| `redact_error` | Replaces how an error is told in its receipt                                     |
| `drain`        | On close, how long running handlers may still finish (10 s; zero does not wait)  |

Receipts travel in batches (one message a second, or per 50 outcomes; a failure the gateway
retries within a second goes at once) and a lease is extended only for a job that runs longer
than half its timeout. A failed receipt carries the error's message, its type name and its source
chain; `HandlerError::msg("…").with_type("Frozen")` names the type itself, and a
`ReceiptFailure` says the receipt's error exactly. `Nack::retry_in` is sent in whole seconds,
rounded up; `Nack::retry_now()` asks for the retry at once.

Delivery with receipts is at least once, so make a handler that must not run twice idempotent:

```rust,no_run
# #[cfg(feature = "redis")]
# mod example {
use std::time::Duration;
use briefkasten::{idempotent, Context, Event, Inbox, IdempotentOptions, RedisIdempotency};

# async fn charge_customer(_: &Event) -> Result<(), std::io::Error> { Ok(()) }
# async fn run() -> Result<(), Box<dyn std::error::Error>> {
let redis = redis::Client::open("redis://127.0.0.1/")?
    .get_multiplexed_async_connection()
    .await?;
let store = RedisIdempotency::new(redis); // feature "redis"

let inbox = Inbox::builder("https://briefkasten.example")
    .token(std::env::var("BRIEFKASTEN_TOKEN").ok())
    .receipts(true)
    .on("orders:order.created", move |event: Event, _ctx: Context| {
        let store = store.clone();
        async move {
            let options = IdempotentOptions { lock: Duration::from_secs(120), ..Default::default() };
            // AlreadyRunning while another run holds the key: retried after the lock's time.
            idempotent(&event.id, &store, || charge_customer(&event), options).await?;
            Ok(())
        }
    })
    .connect()?;
# Ok(())
# }
# }
# fn main() {}
```

`idempotent` answers `Some` of the run's result, or `None` when the key was done before. A second
run while the first holds the key fails with `IdempotentError::AlreadyRunning`, which the inbox
turns into a retry after the lock's remaining time. `MemoryIdempotency` keeps the keys in one
process; `RedisIdempotency` (feature `redis`) in a Redis every instance shares, over any async
connection; `IdempotencyStore` is the trait for another store.

## The low-level stream

```rust,no_run
use std::time::Duration;
use briefkasten::{Client, Nack, Transport};
use futures_util::StreamExt;

# async fn deploy(_: &serde_json::Map<String, serde_json::Value>) -> std::io::Result<()> { Ok(()) }
# async fn run() -> Result<(), briefkasten::Error> {
let client = Client::builder("https://briefkasten.example")
    .token(std::env::var("BRIEFKASTEN_TOKEN").ok())
    .transport(Transport::Auto)
    .receipts(true)
    .on_gap(|since| eprintln!("missed events after {since}"))
    .build()?;
let mut stream = client.listen(["ci:deploy.*"]);
while let Some(item) = stream.next().await {
    let delivered = item?; // final; the others go to on_error
    match deploy(&delivered.event.body).await {
        Ok(()) => delivered.ack(),
        Err(error) => delivered.nack(Nack::retry_in(Duration::from_secs(30)).error(error)),
    }
}
# Ok(())
# }
```

`listen` is a `Stream` of `Result<Delivered, Error>`: one delivery at a time, connecting when it
is first polled, settling nothing by itself. Its default transport is SSE. `stream.close().await`
closes it gracefully; dropping it does the same in the background.

## Patterns

`on`, `filters` and `listen` take a glob over `source:event`, or over the full address
`project:adapter:source:target:event`. `*` matches within one part, `**` across parts:
`github:push`, `github:pull_request.*`, `*:issue.created`, `acme-shop:github:*:acme/shop:**`. A
pattern of exactly two parts is `source:event` (`address_pattern` says what one means,
`matches_pattern` matches, `Event::address` is what they match against).

## Verifying a push delivery

A gateway that pushes deliveries to your app's URL signs each one per
[Standard Webhooks](https://www.standardwebhooks.com). Verify it on the raw body, exactly as it
came, with the request's headers as name and value pairs:

```rust
use briefkasten::{WebhookError, WebhookVerifying, verify_webhook};

fn receive(headers: &[(String, String)], body: &[u8]) -> Result<String, WebhookError> {
    let verifying = WebhookVerifying {
        secrets: vec![std::env::var("BRIEFKASTEN_ENDPOINT_SECRET").unwrap_or_default()],
        ..WebhookVerifying::default()
    };
    let verified = verify_webhook(headers.iter().map(|(k, v)| (k, v)), body, &verifying)?;
    Ok(verified.id) // the idempotency key: the same on every attempt
}
# fn main() {}
```

`secrets` takes several `whsec_` secrets, so a rotation has no gap. For asymmetric signing give
`public_keys` (`whpk_…`) and the `endpoint_id` the gateway shared. The timestamp must be within
`WEBHOOK_TOLERANCE` (five minutes) of now, either way. A refusal is a `WebhookError`:
`MissingHeaders`, `InvalidHeaders`, `NoMatch`, `TooOld` or `TooNew` (`code()` gives the spec's
name). An endpoint verification challenge (`webhook-challenge`) is answered with
`challenge_response`.

## Errors

Refusals are an `Error::Api` with a `code` (`ErrorCode::Unauthorized`, `NotFound`, `RateLimited`,
…), its `message`, the HTTP `status` and the body's `details`. The catalog is at
<https://briefkasten.fabrik.computer/docs/errors>.

## Features

| Feature               | What it does                                                         |
| --------------------- | -------------------------------------------------------------------- |
| `rustls` (default)    | TLS with rustls and the webpki roots                                 |
| `rustls-native-roots` | rustls with the platform's roots                                     |
| `native-tls`          | The platform's TLS; with no TLS feature only `http://` gateways work |
| `redis`               | `RedisIdempotency`                                                   |

The HTTP client and the WebSocket always share one TLS configuration.

## Conformance

This crate speaks protocol `1.1` (`briefkasten::PROTOCOL_VERSION`). Its test suite runs every
scenario of the [conformance suite](https://github.com/mateffy/briefkasten/tree/main/packages/briefkasten-conformance)
over both transports against the conformance gateway, as the TypeScript client does
(`cargo test --test conformance`; it needs Node and the built gateway).

## License

MIT
