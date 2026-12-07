use serde_json::{Value, json};

use super::*;
use crate::protocol::{HelloReceipts, Mode};

/// What a fake connection was sent, and when.
#[derive(Clone, Default)]
struct Wire {
    sent: Arc<Mutex<Vec<(Instant, Value)>>>,
    failing: Arc<AtomicBool>,
    slow: Arc<Mutex<Option<Duration>>>,
}

impl Wire {
    fn sender(&self) -> Sender {
        let wire = self.clone();
        Arc::new(move |message: ClientMessage| {
            let wire = wire.clone();
            Box::pin(async move {
                let slow = *wire.slow.lock().unwrap();
                if let Some(wait) = slow {
                    tokio::time::sleep(wait).await;
                }
                if wire.failing.load(Ordering::SeqCst) {
                    return Err(Error::Log("the connection went".into()));
                }
                let value = serde_json::to_value(&message).unwrap();
                wire.sent.lock().unwrap().push((Instant::now(), value));
                Ok(())
            })
        })
    }

    fn messages(&self) -> Vec<Value> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .map(|(_, m)| m.clone())
            .collect()
    }

    fn times(&self, from: Instant) -> Vec<u128> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .map(|(at, _)| (*at - from).as_millis())
            .collect()
    }
}

/// The errors reported.
#[derive(Clone, Default)]
struct Errors(Arc<Mutex<Vec<String>>>);

impl Errors {
    fn on_error(&self) -> OnError {
        let errors = self.0.clone();
        Arc::new(move |error: &Error| errors.lock().unwrap().push(error.to_string()))
    }

    fn all(&self) -> Vec<String> {
        self.0.lock().unwrap().clone()
    }
}

fn receipt(delivery: &str) -> Receipt {
    Receipt {
        delivery: delivery.into(),
        outcome: Outcome::Done,
        duration_ms: 0,
        retry_in: None,
        error: None,
    }
}

/// Lets the outbox's task run.
async fn settle() {
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
}

fn deliveries(message: &Value) -> Vec<String> {
    let list = message
        .get("receipts")
        .or_else(|| message.get("deliveries"))
        .unwrap();
    list.as_array()
        .unwrap()
        .iter()
        .map(|each| each["delivery"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test(start_paused = true)]
async fn the_outbox_flushes_every_second() {
    let wire = Wire::default();
    let outbox = Outbox::start(Errors::default().on_error());
    outbox.attach(wire.sender());
    let start = Instant::now();
    outbox.receipt(receipt("dl_1"), false);
    outbox.receipt(receipt("dl_2"), false);
    tokio::time::sleep(Duration::from_millis(999)).await;
    assert!(wire.messages().is_empty());
    tokio::time::sleep(Duration::from_millis(2)).await;
    assert_eq!(wire.times(start), [1000]);
    assert_eq!(deliveries(&wire.messages()[0]), ["dl_1", "dl_2"]);
}

#[tokio::test(start_paused = true)]
async fn the_outbox_flushes_at_fifty_outcomes() {
    let wire = Wire::default();
    let outbox = Outbox::start(Errors::default().on_error());
    outbox.attach(wire.sender());
    for n in 0..50 {
        outbox.receipt(receipt(&format!("dl_{n}")), false);
    }
    settle().await;
    assert_eq!(wire.messages().len(), 1);
    assert_eq!(deliveries(&wire.messages()[0]).len(), 50);
}

#[tokio::test(start_paused = true)]
async fn an_urgent_failure_goes_at_once() {
    let wire = Wire::default();
    let outbox = Outbox::start(Errors::default().on_error());
    outbox.attach(wire.sender());
    outbox.receipt(receipt("dl_1"), true);
    settle().await;
    assert_eq!(wire.messages().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn what_is_owed_goes_first_on_a_connection_in_batches_of_a_hundred() {
    let wire = Wire::default();
    let outbox = Outbox::start(Errors::default().on_error());
    for n in 0..250 {
        outbox.receipt(receipt(&format!("dl_{n}")), false);
    }
    outbox.extend("dl_a".into());
    outbox.extend("dl_b".into());
    outbox.extend("dl_a".into());
    settle().await;
    assert!(wire.messages().is_empty());
    outbox.attach(wire.sender());
    outbox.flush().await;
    let sizes: Vec<usize> = wire
        .messages()
        .iter()
        .map(|m| deliveries(m).len())
        .collect();
    assert_eq!(sizes, [100, 100, 50, 2]);
    assert_eq!(deliveries(&wire.messages()[3]), ["dl_b", "dl_a"]);
    assert_eq!(wire.messages()[3]["type"], "extend");
}

#[tokio::test(start_paused = true)]
async fn the_outbox_keeps_at_most_a_thousand_dropping_the_oldest() {
    let wire = Wire::default();
    let outbox = Outbox::start(Errors::default().on_error());
    for n in 0..1001 {
        outbox.receipt(receipt(&format!("dl_{n}")), false);
    }
    outbox.attach(wire.sender());
    outbox.flush().await;
    let all: Vec<String> = wire.messages().iter().flat_map(deliveries).collect();
    assert_eq!(all.len(), 1000);
    assert_eq!(all[0], "dl_1");
}

#[tokio::test(start_paused = true)]
async fn a_failed_send_is_reported_and_kept_for_the_next_connection() {
    let wire = Wire::default();
    let errors = Errors::default();
    let outbox = Outbox::start(errors.on_error());
    wire.failing.store(true, Ordering::SeqCst);
    outbox.attach(wire.sender());
    outbox.receipt(receipt("dl_1"), true);
    settle().await;
    assert_eq!(errors.all(), ["the connection went"]);
    wire.failing.store(false, Ordering::SeqCst);
    outbox.receipt(receipt("dl_2"), true);
    settle().await;
    assert!(wire.messages().is_empty());
    outbox.attach(wire.sender());
    outbox.flush().await;
    assert_eq!(deliveries(&wire.messages()[0]), ["dl_1", "dl_2"]);
}

#[tokio::test(start_paused = true)]
async fn nothing_is_sent_after_the_connection_closed() {
    let wire = Wire::default();
    let outbox = Outbox::start(Errors::default().on_error());
    outbox.attach(wire.sender());
    outbox.detach();
    outbox.receipt(receipt("dl_1"), true);
    outbox.flush().await;
    assert!(wire.messages().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_receipt_that_comes_during_a_slow_send_waits_a_second_from_when_it_came() {
    let wire = Wire::default();
    *wire.slow.lock().unwrap() = Some(Duration::from_millis(2000));
    let outbox = Outbox::start(Errors::default().on_error());
    outbox.attach(wire.sender());
    let start = Instant::now();
    outbox.receipt(receipt("dl_1"), true);
    tokio::time::sleep(Duration::from_millis(100)).await;
    outbox.receipt(receipt("dl_2"), false);
    tokio::time::sleep(Duration::from_millis(5000)).await;
    assert_eq!(wire.times(start), [2000, 4000]);
}

#[tokio::test(start_paused = true)]
async fn the_outbox_ends_with_its_last_handle() {
    let outbox = Outbox::start(Errors::default().on_error());
    drop(outbox);
    settle().await;
}

fn event(id: &str) -> Event {
    Event::decode(&json!({
        "id": id, "tenant": "t", "project": "p", "adapter": "a", "source": "s",
        "target": "x", "event": "e", "at": "", "body": {}
    }))
    .unwrap()
}

fn delivery(id: &str, lease_ms: u64) -> Option<DeliveryInfo> {
    Some(DeliveryInfo {
        id: id.into(),
        attempt: 1,
        lease: Duration::from_millis(lease_ms),
    })
}

fn hello(timeout_ms: u64, errors: bool, retry_ms: u64) -> Hello {
    Hello {
        instance: "i_1".into(),
        subscriber: "workers".into(),
        mode: Mode::One,
        receipts: Some(HelloReceipts {
            timeout: Duration::from_millis(timeout_ms),
            errors,
            retry: Duration::from_millis(retry_ms),
        }),
        prefetch: None,
    }
}

/// A tracker on a wire.
struct Rig {
    tracker: Tracker,
    wire: Wire,
    closing: CancellationToken,
}

fn rig(redact: Option<Redact>, max_run: Option<Duration>) -> Rig {
    let wire = Wire::default();
    let outbox = Outbox::start(Errors::default().on_error());
    outbox.attach(wire.sender());
    Rig {
        tracker: Tracker::new(outbox, redact, max_run),
        wire,
        closing: CancellationToken::new(),
    }
}

impl Rig {
    fn track(&self, id: &str, delivery: Option<DeliveryInfo>) -> Option<Delivered> {
        self.tracker.track(event(id), delivery, &self.closing)
    }

    async fn sent(&self) -> Vec<Value> {
        self.tracker.outbox().flush().await;
        self.wire.messages()
    }
}

#[tokio::test(start_paused = true)]
async fn an_event_without_a_delivery_settles_nothing() {
    let rig = rig(None, None);
    let delivered = rig.track("evt_1", None).unwrap();
    delivered.ack();
    delivered.nack(Nack::new());
    assert!(!delivered.is_settled());
    assert_eq!(rig.tracker.holding(), 0);
    rig.closing.cancel();
    assert!(delivered.cancellation().is_cancelled());
    assert!(rig.sent().await.is_empty());
}

#[tokio::test(start_paused = true)]
async fn an_ack_is_a_done_receipt_once() {
    let rig = rig(None, None);
    let delivered = rig.track("evt_1", delivery("dl_1", 60_000)).unwrap();
    assert_eq!(rig.tracker.holding(), 1);
    tokio::time::sleep(Duration::from_millis(250)).await;
    delivered.ack();
    delivered.nack(Nack::new());
    assert!(delivered.is_settled());
    assert_eq!(rig.tracker.holding(), 0);
    assert_eq!(
        rig.sent().await,
        [
            json!({ "type": "receipts", "receipts": [{ "delivery": "dl_1", "outcome": "done", "durationMs": 250 }] })
        ]
    );
}

#[tokio::test(start_paused = true)]
async fn a_nack_with_retry_in_is_held_for_the_flush_in_whole_seconds() {
    let rig = rig(None, None);
    rig.tracker.greet(hello(60_000, true, 10_000));
    let start = Instant::now();
    rig.track("evt_1", delivery("dl_1", 60_000))
        .unwrap()
        .nack(Nack::retry_in(Duration::from_millis(1500)).error(HandlerError::msg("later")));
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(rig.wire.times(start), [1000]);
    assert_eq!(
        rig.wire.messages()[0]["receipts"][0],
        json!({ "delivery": "dl_1", "outcome": "failed", "durationMs": 0, "retryIn": 2, "error": { "message": "later" } })
    );
}

#[tokio::test(start_paused = true)]
async fn a_failure_retried_sooner_than_the_flush_goes_at_once() {
    let rig = rig(None, None);
    rig.tracker.greet(hello(60_000, true, 0));
    let start = Instant::now();
    rig.track("evt_1", delivery("dl_1", 60_000))
        .unwrap()
        .nack(Nack::new().error(std::io::Error::other("boom")));
    settle().await;
    assert_eq!(rig.wire.times(start), [0]);
    let error = &rig.wire.messages()[0]["receipts"][0]["error"];
    let kind = std::any::type_name::<std::io::Error>();
    assert_eq!(*error, json!({ "message": "boom", "type": kind }));
}

#[tokio::test(start_paused = true)]
async fn without_a_hello_a_failure_carries_its_error_and_goes_at_once() {
    let rig = rig(None, None);
    rig.track("evt_1", delivery("dl_1", 60_000))
        .unwrap()
        .nack(Nack::retry_now().error(HandlerError::msg("now")));
    let sent = rig.sent().await;
    assert_eq!(sent[0]["receipts"][0]["retryIn"], 0);
    assert_eq!(sent[0]["receipts"][0]["error"]["message"], "now");
}

#[tokio::test(start_paused = true)]
async fn errors_off_leaves_the_error_out() {
    let rig = rig(None, None);
    rig.tracker.greet(hello(60_000, false, 10_000));
    rig.track("evt_1", delivery("dl_1", 60_000))
        .unwrap()
        .nack(Nack::new().error(HandlerError::msg("secret")));
    let sent = rig.sent().await;
    assert!(sent[0]["receipts"][0].get("error").is_none());
}

#[tokio::test(start_paused = true)]
async fn a_redaction_replaces_the_error() {
    let redact: Redact = Arc::new(|error: &HandlerError| ReceiptError {
        message: format!("redacted {}", error.to_string().len()),
        kind: Some("Redacted".into()),
        stack: None,
    });
    let rig = rig(Some(redact), None);
    rig.track("evt_1", delivery("dl_1", 60_000))
        .unwrap()
        .nack(Nack::new().error(HandlerError::msg("secret")));
    let sent = rig.sent().await;
    assert_eq!(
        sent[0]["receipts"][0]["error"],
        json!({ "message": "redacted 6", "type": "Redacted" })
    );
}

#[tokio::test(start_paused = true)]
async fn a_redelivery_of_an_event_done_here_is_answered_done_without_the_app() {
    let rig = rig(None, None);
    rig.track("evt_1", delivery("dl_1", 60_000)).unwrap().ack();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(rig.track("evt_1", delivery("dl_2", 60_000)).is_none());
    let sent = rig.sent().await;
    let receipts: Vec<&Value> = sent
        .iter()
        .flat_map(|m| m["receipts"].as_array().unwrap())
        .collect();
    assert_eq!(
        receipts[1],
        &json!({ "delivery": "dl_2", "outcome": "done", "durationMs": 0 })
    );
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert!(rig.track("evt_1", delivery("dl_3", 60_000)).is_some());
}

#[test]
fn the_done_cache_keeps_the_newest_ten_thousand() {
    let mut state = TrackerState::default();
    let now = Instant::now();
    state.remember("evt_0", now);
    state.remember("evt_0", now);
    for n in 1..=DONE_LIMIT {
        state.remember(&format!("evt_{n}"), now);
    }
    assert_eq!(state.done.len(), DONE_LIMIT);
    assert!(!state.done.contains_key("evt_0"));
    assert!(state.done.contains_key("evt_1"));
}

#[tokio::test(start_paused = true)]
async fn a_long_job_extends_its_lease_every_half_timeout() {
    let rig = rig(None, None);
    rig.tracker.greet(hello(600, true, 10_000));
    let start = Instant::now();
    let delivered = rig.track("evt_1", delivery("dl_1", 60_000)).unwrap();
    tokio::time::sleep(Duration::from_millis(299)).await;
    assert!(rig.wire.messages().is_empty());
    tokio::time::sleep(Duration::from_millis(350)).await;
    delivered.ack();
    tokio::time::sleep(Duration::from_millis(2000)).await;
    assert_eq!(rig.wire.times(start), [300, 600, 1649]);
    assert_eq!(
        rig.wire.messages()[0],
        json!({ "type": "extend", "deliveries": [{ "delivery": "dl_1" }] })
    );
}

#[tokio::test(start_paused = true)]
async fn without_a_hello_timeout_the_lease_is_used() {
    let rig = rig(None, None);
    let start = Instant::now();
    let _held = rig.track("evt_1", delivery("dl_1", 1000)).unwrap();
    tokio::time::sleep(Duration::from_millis(501)).await;
    assert_eq!(rig.wire.times(start), [500]);
}

#[tokio::test(start_paused = true)]
async fn a_job_past_max_run_is_failed_and_cancelled() {
    let rig = rig(None, Some(Duration::from_millis(400)));
    rig.tracker.greet(hello(60_000, true, 10_000));
    let delivered = rig.track("evt_1", delivery("dl_1", 60_000)).unwrap();
    tokio::time::sleep(Duration::from_millis(401)).await;
    assert!(delivered.cancellation().is_cancelled());
    assert!(delivered.is_settled());
    let sent = rig.sent().await;
    assert_eq!(
        sent[0]["receipts"][0]["error"],
        json!({ "message": "ran longer than 400 ms" })
    );
    assert_eq!(sent[0]["receipts"][0]["durationMs"], 400);
}

#[tokio::test(start_paused = true)]
async fn max_run_is_ten_timeouts_by_default() {
    let rig = rig(None, None);
    rig.tracker.greet(hello(100, true, 10_000));
    let delivered = rig.track("evt_1", delivery("dl_1", 60_000)).unwrap();
    tokio::time::sleep(Duration::from_millis(999)).await;
    assert!(!delivered.is_settled());
    tokio::time::sleep(Duration::from_millis(2)).await;
    assert!(delivered.is_settled());
}

#[tokio::test(start_paused = true)]
async fn a_revoke_cancels_the_delivery_and_its_receipt_is_still_sent() {
    let rig = rig(None, None);
    let delivered = rig.track("evt_1", delivery("dl_1", 60_000)).unwrap();
    rig.tracker.revoke("dl_unknown");
    assert!(!delivered.cancellation().is_cancelled());
    rig.tracker.revoke("dl_1");
    assert!(delivered.cancellation().is_cancelled());
    delivered.ack();
    assert_eq!(rig.sent().await.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn drained_waits_for_the_held_deliveries_or_its_time() {
    let rig = rig(None, None);
    rig.tracker.drained(Duration::from_secs(10)).await;
    let delivered = rig.track("evt_1", delivery("dl_1", 60_000)).unwrap();
    let start = Instant::now();
    let settle_later = async {
        tokio::time::sleep(Duration::from_millis(300)).await;
        delivered.ack();
    };
    tokio::join!(rig.tracker.drained(Duration::from_secs(10)), settle_later);
    assert_eq!((Instant::now() - start).as_millis(), 300);
    let _held = rig.track("evt_2", delivery("dl_2", 60_000)).unwrap();
    let start = Instant::now();
    rig.tracker.drained(Duration::from_millis(500)).await;
    assert_eq!((Instant::now() - start).as_millis(), 500);
}

#[tokio::test(start_paused = true)]
async fn close_stops_every_heartbeat() {
    let rig = rig(None, None);
    rig.tracker.greet(hello(600, true, 10_000));
    let _held = rig.track("evt_1", delivery("dl_1", 60_000)).unwrap();
    rig.tracker.close();
    assert_eq!(rig.tracker.holding(), 0);
    tokio::time::sleep(Duration::from_secs(10)).await;
    assert!(rig.wire.messages().is_empty());
    assert_eq!(format!("{:?}", rig.tracker.inner), "Tracker");
}

#[derive(Debug, thiserror::Error)]
#[error("wrapped")]
struct Wrapped(#[source] ReceiptFailure);

#[test]
fn a_receipt_failure_anywhere_in_the_chain_says_the_error() {
    let failure = ReceiptFailure {
        receipt: ReceiptError {
            message: "exit 2".into(),
            kind: Some("exit".into()),
            stack: Some("the last lines".into()),
        },
    };
    assert_eq!(
        error_of(&HandlerError::from(Wrapped(failure.clone()))),
        failure.receipt
    );
}

#[derive(Debug, thiserror::Error)]
#[error("outer")]
struct Outer(#[source] std::io::Error);

#[test]
fn an_error_is_told_by_its_message_type_and_sources() {
    let told = error_of(&HandlerError::from(Outer(std::io::Error::other("inner"))));
    assert_eq!(told.message, "outer");
    assert_eq!(
        told.kind.as_deref(),
        Some("briefkasten::receipts::tests::Outer")
    );
    assert_eq!(told.stack.as_deref(), Some("inner"));
}

#[tokio::test(start_paused = true)]
async fn the_outcome_follows_how_the_work_ended() {
    let rig = rig(None, None);
    rig.tracker.greet(hello(60_000, true, 10_000));
    let done = rig.track("evt_1", delivery("dl_1", 60_000)).unwrap();
    settle_by(&done, None);
    let running = rig.track("evt_2", delivery("dl_2", 60_000)).unwrap();
    let busy = HandlerError::from(AlreadyRunning {
        key: "evt_2".into(),
        remaining: Duration::from_millis(2500),
    });
    settle_by(&running, Some(&busy));
    let soon = rig.track("evt_3", delivery("dl_3", 60_000)).unwrap();
    let almost = HandlerError::from(AlreadyRunning {
        key: "evt_3".into(),
        remaining: Duration::from_millis(1),
    });
    settle_by(&soon, Some(&almost));
    let failed = rig.track("evt_4", delivery("dl_4", 60_000)).unwrap();
    settle_by(&failed, Some(&HandlerError::msg("boom")));
    let by_hand = rig.track("evt_5", delivery("dl_5", 60_000)).unwrap();
    by_hand.nack(Nack::retry_in(Duration::from_secs(5)));
    settle_by(&by_hand, None);
    let sent = rig.sent().await;
    let receipts = sent[0]["receipts"].as_array().unwrap();
    assert_eq!(receipts[0]["outcome"], "done");
    assert_eq!(receipts[1]["retryIn"], 3);
    assert!(receipts[1].get("error").is_none());
    assert_eq!(receipts[2]["retryIn"], 1);
    assert_eq!(receipts[3]["error"]["message"], "boom");
    assert_eq!(receipts[4]["retryIn"], 5);
    assert_eq!(receipts[4]["outcome"], "failed");
}

#[test]
fn concurrency_is_one_without_receipts_else_the_option_the_prefetch_or_ten() {
    assert_eq!(concurrency_of(false, Some(8), Some(3)), 1);
    assert_eq!(concurrency_of(true, Some(8), Some(3)), 8);
    assert_eq!(concurrency_of(true, Some(0), None), 1);
    assert_eq!(concurrency_of(true, None, Some(3)), 3);
    assert_eq!(concurrency_of(true, None, None), 10);
}

#[test]
fn waits_are_counted_in_whole_seconds_rounded_up() {
    assert_eq!(seconds(Duration::from_millis(1000)), 1);
    assert_eq!(seconds(Duration::from_millis(1001)), 2);
    assert_eq!(seconds(Duration::ZERO), 0);
    assert_eq!(millis(Duration::MAX), u64::MAX);
    assert_eq!(
        format!("{:?}", Nack::new()),
        "Nack { retry_in: None, error: None }"
    );
}

/// A close waits for the held deliveries, then flushes: a receipt settled on another thread while
/// it waits must be owed by the time the wait ends, or the flush misses it and the connection
/// closes without it. Driven many times on a multi-threaded runtime.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_receipt_is_owed_before_the_drain_ends() {
    for round in 0..2000 {
        let wire = Wire::default();
        let outbox = Outbox::start(Errors::default().on_error());
        let tracker = Tracker::new(outbox.clone(), None, None);
        let closing = CancellationToken::new();
        let delivered = tracker
            .track(event("evt_1"), delivery("dl_1", 60_000), &closing)
            .unwrap();
        let settling = tokio::spawn(async move {
            tokio::task::yield_now().await;
            delivered.ack();
        });
        tracker.drained(Duration::from_secs(10)).await;
        outbox.attach(wire.sender());
        outbox.flush().await;
        outbox.detach();
        assert_eq!(
            wire.messages().len(),
            1,
            "round {round}: the receipt was not owed"
        );
        settling.await.unwrap();
    }
}
