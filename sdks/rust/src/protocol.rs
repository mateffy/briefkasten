//! The stream's wire protocol (`docs/briefkasten-protocol.md`): its path, the WebSocket's
//! subprotocol and keep-alive, the close codes that end a stream, the messages both ways, and
//! the receipts' limits.

use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use crate::events::Event;

/// The stream, below the gateway's base URL.
pub(crate) const STREAM_PATH: &str = "/api/v1/stream";
/// Where a client on SSE posts its receipts, below the stream.
pub(crate) const RECEIPTS_SUFFIX: &str = "/receipts";
/// The WebSocket's subprotocol.
pub(crate) const WS_PROTOCOL: &str = "briefkasten.v1";
/// The WebSocket's keep-alive, a text message (never a ping frame), and its answer.
pub(crate) const WS_PING: &str = "ping";
pub(crate) const WS_PONG: &str = "pong";
/// A stream refused in place because the subscriber uses receipts.
pub(crate) const CLOSE_RECEIPTS_REQUIRED: u16 = 4400;
/// A stream ended because its tenant was suspended, or deleted.
pub(crate) const CLOSE_SUSPENDED: u16 = 4403;
pub(crate) const CLOSE_DELETED: u16 = 4404;
/// The most receipts or extends in one message.
pub(crate) const MAX_BATCH: usize = 100;
/// The limits of a receipt's error, in UTF-8 bytes: all of it, its message, its type.
const MAX_ERROR_BYTES: usize = 2048;
const MAX_MESSAGE_BYTES: usize = 512;
const MAX_TYPE_BYTES: usize = 128;
/// The environment variable that names this process's instance of a subscriber.
pub(crate) const INSTANCE_ENV: &str = "BRIEFKASTEN_INSTANCE";

/// Whether an instance id is one: 1 to 64 of `A-Z a-z 0-9 . _ -`.
pub(crate) fn is_instance_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// One event's delivery, with receipts: its id (the receipt names it), its attempt and its
/// lease.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveryInfo {
    /// The delivery's id.
    pub id: String,
    /// Which attempt this is, from 1.
    pub attempt: u32,
    /// How long the delivery is this instance's without an extend.
    pub lease: Duration,
}

/// How a subscriber's events are spread over its connections.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Every connection gets every event.
    All,
    /// Each event goes to one of the subscriber's connected instances.
    One,
}

/// What the gateway expects of a connection: sent first to a subscriber in mode `one` or with
/// receipts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hello {
    /// The connection's instance id: the one given, or the one the gateway named.
    pub instance: String,
    /// The subscriber's name.
    pub subscriber: String,
    /// How the subscriber's events are spread.
    pub mode: Mode,
    /// The subscriber's receipts policy; `None` without receipts.
    pub receipts: Option<HelloReceipts>,
    /// How many events an instance holds at once, when the subscriber sets it.
    pub prefetch: Option<u32>,
}

/// A subscriber's receipts policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HelloReceipts {
    /// How long a delivery's lease lasts without an extend.
    pub timeout: Duration,
    /// Whether a failed receipt may carry its error.
    pub errors: bool,
    /// The wait before a failed event's first retry.
    pub retry: Duration,
}

/// What a failed receipt reports, trimmed to 2048 UTF-8 bytes: the message to 512, the type to
/// 128, the stack to what is left.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ReceiptError {
    /// What went wrong.
    pub message: String,
    /// The error's type.
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Where it happened, or what caused it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
}

/// How a delivery ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Outcome {
    Done,
    Failed,
}

/// One event's outcome.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct Receipt {
    pub delivery: String,
    pub outcome: Outcome,
    #[serde(rename = "durationMs")]
    pub duration_ms: u64,
    #[serde(rename = "retryIn", skip_serializing_if = "Option::is_none")]
    pub retry_in: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ReceiptError>,
}

/// A lease to keep.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct Extension {
    pub delivery: String,
}

/// What a client sends: receipts in one message, extends in another.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub(crate) enum ClientMessage {
    Receipts { receipts: Vec<Receipt> },
    Extend { deliveries: Vec<Extension> },
}

/// The body of a receipts POST, for a client on SSE: one message each.
#[derive(Serialize)]
pub(crate) struct ReceiptsPost<'a> {
    pub instance: &'a str,
    pub messages: [&'a ClientMessage; 1],
}

/// Cuts text to at most `max` UTF-8 bytes, never inside a character.
pub(crate) fn truncate_bytes(text: &str, max: usize) -> &str {
    let mut cut = max.min(text.len());
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    &text[..cut]
}

/// Cuts an error to the protocol's limits; an empty type or stack is left out.
pub(crate) fn trim_error(error: ReceiptError) -> ReceiptError {
    let message = truncate_bytes(&error.message, MAX_MESSAGE_BYTES).to_owned();
    let kind = error
        .kind
        .map(|kind| truncate_bytes(&kind, MAX_TYPE_BYTES).to_owned())
        .filter(|kind| !kind.is_empty());
    let room = MAX_ERROR_BYTES - message.len() - kind.as_ref().map_or(0, String::len);
    let stack = error
        .stack
        .map(|stack| truncate_bytes(&stack, room).to_owned())
        .filter(|stack| !stack.is_empty());
    ReceiptError {
        message,
        kind,
        stack,
    }
}

/// One thing a stream carries.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Item {
    /// An event, with its delivery when the client takes part in receipts.
    Event(Event, Option<DeliveryInfo>),
    /// Events after this id were missed.
    Gap(String),
    Hello(Hello),
    /// The gateway took this delivery back.
    Revoke(String),
}

/// A whole number of at least `min`.
fn whole(value: &Value, min: u64) -> Option<u64> {
    value.as_u64().filter(|n| *n >= min)
}

fn decode_delivery(value: &Value) -> Option<DeliveryInfo> {
    let id = value["id"]
        .as_str()
        .filter(|id| (1..=64).contains(&id.len()))?;
    Some(DeliveryInfo {
        id: id.to_owned(),
        attempt: u32::try_from(whole(&value["attempt"], 1)?).ok()?,
        lease: Duration::from_millis(whole(&value["leaseMs"], 1)?),
    })
}

fn decode_hello(value: &Value) -> Option<Item> {
    let instance = value["instance"].as_str().filter(|id| is_instance_id(id))?;
    let mode = match value["mode"].as_str()? {
        "all" => Mode::All,
        "one" => Mode::One,
        _ => return None,
    };
    let receipts = match value.get("receipts")? {
        Value::Null => None,
        policy => Some(HelloReceipts {
            timeout: Duration::from_millis(whole(&policy["timeoutMs"], 1)?),
            errors: policy["errors"].as_bool()?,
            retry: Duration::from_millis(whole(&policy["retryMs"], 0)?),
        }),
    };
    let prefetch = match value.get("prefetch")? {
        Value::Null => None,
        prefetch => Some(u32::try_from(whole(prefetch, 1)?).ok()?),
    };
    Some(Item::Hello(Hello {
        instance: instance.to_owned(),
        subscriber: value["subscriber"].as_str()?.to_owned(),
        mode,
        receipts,
        prefetch,
    }))
}

fn decode_gap(value: &Value) -> Option<Item> {
    Some(Item::Gap(value["since"].as_str()?.to_owned()))
}

fn decode_revoke(value: &Value) -> Option<Item> {
    match value["reason"].as_str()? {
        "expired" | "settled" => Some(Item::Revoke(value["delivery"].as_str()?.to_owned())),
        _ => None,
    }
}

/// An event with its delivery: `None` for an absent one, unless it must be there.
fn decode_event(event: &Value, delivery: Option<&Value>, needs_delivery: bool) -> Option<Item> {
    let event = Event::decode(event)?;
    match delivery {
        None if !needs_delivery => Some(Item::Event(event, None)),
        delivery => Some(Item::Event(event, Some(decode_delivery(delivery?)?))),
    }
}

/// Reads one WebSocket message; `None` for anything else (an unknown or unreadable one).
pub(crate) fn decode_ws(text: &str) -> Option<Item> {
    let value: Value = serde_json::from_str(text).ok()?;
    match value["type"].as_str()? {
        "event" => decode_event(&value["event"], value.get("delivery"), false),
        "gap" => decode_gap(&value),
        "hello" => decode_hello(&value),
        "revoke" => decode_revoke(&value),
        _ => None,
    }
}

/// Reads one SSE frame (its lines, without the blank one); `None` for a comment and for
/// anything unreadable. Data lines are joined with a line break.
pub(crate) fn decode_sse(lines: &[String]) -> Option<Item> {
    let data: Vec<&str> = lines
        .iter()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(str::trim_start)
        .collect();
    let value: Value = serde_json::from_str(&data.join("\n")).ok()?;
    let named = |name: &str| lines.iter().any(|line| line == &format!("event: {name}"));
    if named("gap") {
        decode_gap(&value)
    } else if named("hello") {
        decode_hello(&value)
    } else if named("revoke") {
        decode_revoke(&value)
    } else if named("delivery") {
        decode_event(&value["event"], value.get("delivery"), true)
    } else {
        decode_event(&value, None, false)
    }
}

#[cfg(test)]
#[path = "protocol_test.rs"]
mod tests;
