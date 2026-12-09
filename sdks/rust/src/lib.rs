//! The briefkasten client for Rust: receive verified webhook events from a briefkasten gateway
//! (briefkasten cloud, or one you host).
//!
//! The gateway receives your providers' webhooks, checks their signatures and turns each into an
//! event. This crate connects your app **out** to the gateway (over a WebSocket, else SSE) and
//! runs your handlers for the events it subscribed to, so your server needs no public URL. With
//! **delivery receipts**, each event is answered done or failed, and the gateway retries it by
//! the subscriber's policy.
//!
//! It is a phone-out library, not a port of briefkasten: it does not verify webhooks, run
//! adapters or serve anything. The gateway does all of that.
//!
//! There are two layers:
//!
//! - [`Inbox`]: register handlers with [`InboxBuilder::on`], [`connect`](InboxBuilder::connect),
//!   then [`run_until`](Inbox::run_until). Every handler whose pattern matches runs, in
//!   registration order; without receipts one event at a time, with receipts up to
//!   [`concurrency`](InboxBuilder::concurrency) at once, each event answered by how its
//!   handlers ended.
//! - [`Client`]: [`Client::listen`] is a [`Stream`](futures_util::Stream) of [`Delivered`]
//!   events for the app to settle itself.
//!
//! Both reconnect with a jittered, doubling backoff after any drop, resume after the last event
//! they handed on, and end only on a final refusal (a refused token, a suspended or deleted
//! tenant, receipts required), as an [`Error::Api`].
//!
//! ```no_run
//! use std::time::Duration;
//! use briefkasten::{
//!     idempotent, Context, Event, HandlerError, Inbox, IdempotentOptions, MemoryIdempotency, Nack,
//! };
//!
//! #[tokio::main]
//! async fn main() -> Result<(), briefkasten::Error> {
//!     let store = MemoryIdempotency::new();
//!     let inbox = Inbox::builder("https://briefkasten.fabrik.computer/t/acme")
//!         .token(std::env::var("BRIEFKASTEN_TOKEN").ok())
//!         .filters(["github:pull_request.*", "stripe:invoice.paid", "github:push"])
//!         .receipts(true) // done or failed by how the handlers end
//!         .concurrency(8)
//!         .on("github:pull_request.opened", |event: Event, _ctx: Context| async move {
//!             #[derive(serde::Deserialize)]
//!             struct Opened {
//!                 number: u64,
//!             }
//!             let opened: Opened = event.body_as()?; // an Err fails the event, with its error
//!             println!("#{} opened", opened.number);
//!             Ok(())
//!         })
//!         .on("stripe:invoice.paid", move |event: Event, _ctx: Context| {
//!             let store = store.clone();
//!             async move {
//!                 let options = IdempotentOptions { lock: Duration::from_secs(120), ..Default::default() };
//!                 // A second run while the first holds the key is retried after the lock's time.
//!                 idempotent(&event.id, &store, || fulfil(&event), options).await?;
//!                 Ok(())
//!             }
//!         })
//!         .on("github:push", |_event: Event, ctx: Context| async move {
//!             ctx.nack(Nack::retry_in(Duration::from_secs(60)).error(HandlerError::msg("deploys are frozen")));
//!             Ok(()) // settled by hand: the result is ignored
//!         })
//!         .on_error(|error| eprintln!("briefkasten: {error}"))
//!         .connect()?; // Error::Api { code: Unauthorized, .. } without a token
//!
//!     // Until Ctrl-C (a graceful close) or a final refusal.
//!     inbox.run_until(tokio::signal::ctrl_c()).await
//! }
//!
//! async fn fulfil(_event: &Event) -> Result<(), std::io::Error> {
//!     Ok(())
//! }
//! ```
//!
//! # Features
//!
//! - `rustls` (default): TLS with rustls and the webpki roots.
//! - `rustls-native-roots`: rustls with the platform's roots.
//! - `native-tls`: the platform's TLS. With no TLS feature only `http://` gateways work.
//! - `redis`: [`RedisIdempotency`].
//!
//! The HTTP client and the WebSocket always share one TLS configuration.
#![cfg_attr(docsrs, feature(doc_cfg))]
#![forbid(unsafe_code)]
#![warn(missing_docs)]

mod client;
mod error;
mod events;
mod idempotent;
mod inbox;
mod patterns;
mod protocol;
mod receipts;
#[cfg(feature = "redis")]
mod redis;
mod sse;
mod standard_webhooks;
mod stream;
mod tls;
mod websocket;

pub use client::{Client, ClientBuilder, Listen};
pub use error::{AlreadyRunning, BoxError, Error, ErrorCode, HandlerError, ReceiptFailure};
pub use events::Event;
pub use idempotent::{
    Claim, IdempotencyStore, IdempotentError, IdempotentOptions, MemoryIdempotency, idempotent,
};
pub use inbox::{Context, HandlerResult, Inbox, InboxBuilder};
pub use patterns::{address_pattern, matches_pattern};
pub use protocol::{DeliveryInfo, Hello, HelloReceipts, Mode, ReceiptError};
pub use receipts::{Delivered, Nack};
#[cfg(feature = "redis")]
#[cfg_attr(docsrs, doc(cfg(feature = "redis")))]
pub use redis::RedisIdempotency;
pub use standard_webhooks::{
    EndpointKey, VerifiedWebhook, WEBHOOK_CHALLENGE, WEBHOOK_CHALLENGE_RESPONSE, WEBHOOK_ID,
    WEBHOOK_SIGNATURE, WEBHOOK_TIMESTAMP, WEBHOOK_TOLERANCE, WebhookError, WebhookVerifying,
    asymmetric_signature, challenge_response, public_key_bytes, secret_bytes, secret_key_bytes,
    symmetric_signature, valid_endpoint_id, verify_challenge_response, verify_webhook,
};
pub use tokio_util::sync::CancellationToken;

/// This library's version, which every briefkasten package shares, in every language.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// The briefkasten stream protocol this library speaks, and whose conformance scenarios it
/// passes.
pub const PROTOCOL_VERSION: &str = "1.1";

/// How this library names itself on every request.
const USER_AGENT: &str = concat!(
    "briefkasten-rust/",
    env!("CARGO_PKG_VERSION"),
    " (protocol 1.1)"
);

/// How the stream travels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    /// A WebSocket, falling back to SSE for good when the gateway serves the stream over HTTP
    /// but no WebSocket opens (a proxy that does not pass upgrades). The [`Inbox`]'s default.
    Auto,
    /// Only ever a WebSocket.
    WebSocket,
    /// Server-sent events, with receipts in POSTs. The [`Client`]'s default.
    Sse,
}

/// The README's examples, compiled as doctests.
#[cfg(doctest)]
#[doc = include_str!("../README.md")]
pub struct ReadmeDoctests;

#[cfg(test)]
#[path = "fake_test.rs"]
mod fake;

#[cfg(test)]
#[path = "lib_test.rs"]
mod tests;
