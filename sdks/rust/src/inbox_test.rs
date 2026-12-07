use std::sync::Mutex;

use serde_json::json;

use super::*;
use crate::fake::{Fake, event, frame, hello};

fn unauthorized(result: Result<Inbox, Error>) -> bool {
    matches!(result, Err(Error::Api { code: ErrorCode::Unauthorized, ref message, .. }) if message.contains("is its environment variable set?"))
}

#[test]
fn connect_refuses_a_missing_or_empty_token_at_once() {
    assert!(unauthorized(Inbox::builder("http://gateway").connect()));
    assert!(unauthorized(
        Inbox::builder("http://gateway").token(Some("")).connect()
    ));
    let invalid = Inbox::builder("http://gateway")
        .token(Some("bk_sub_test"))
        .instance("not valid!")
        .connect();
    assert!(matches!(
        invalid,
        Err(Error::Api {
            code: ErrorCode::BadRequest,
            ..
        })
    ));
}

/// What the handlers and callbacks saw, in order.
#[derive(Clone, Default)]
struct Seen(Arc<Mutex<Vec<String>>>);

impl Seen {
    fn add(&self, what: impl Into<String>) {
        self.0.lock().unwrap().push(what.into());
    }

    fn all(&self) -> Vec<String> {
        self.0.lock().unwrap().clone()
    }
}

fn delivery(id: &str, delivery: &str) -> serde_json::Value {
    json!({ "event": event(id), "delivery": { "id": delivery, "attempt": 2, "leaseMs": 60000 } })
}

#[tokio::test]
async fn every_matching_handler_runs_in_order_and_the_first_failure_is_the_outcome() {
    let mut fake = Fake::start().await;
    let seen = Seen::default();
    let (a, b, c, d, e, f, g) = (
        seen.clone(),
        seen.clone(),
        seen.clone(),
        seen.clone(),
        seen.clone(),
        seen.clone(),
        seen.clone(),
    );
    let inbox = Inbox::builder(fake.url.clone())
        .token(Some("bk_sub_test"))
        .transport(Transport::Sse)
        .filters(["ci:*"])
        .project("shop")
        .since("evt_0")
        .reconnect_delay(Duration::from_millis(10))
        .receipts(true)
        .instance("i_1")
        .prefetch(4)
        .concurrency(1)
        .max_run(Duration::from_secs(5))
        .drain(Duration::from_secs(1))
        .ping(Duration::from_secs(5))
        .redact_error(|error| ReceiptError {
            message: format!("redacted: {error}"),
            kind: None,
            stack: None,
        })
        .on_hello(move |hello| a.add(format!("hello {}", hello.instance)))
        .on_gap(move |since| b.add(format!("gap {since}")))
        .on_event(move |event| c.add(format!("handled {}", event.id)))
        .on("ci:deploy.started", move |event: Event, ctx: Context| {
            let d = d.clone();
            async move {
                d.add(format!(
                    "first {} attempt {}",
                    event.id,
                    ctx.delivery().unwrap().attempt
                ));
                assert!(!ctx.cancellation().is_cancelled());
                assert!(format!("{ctx:?}").starts_with("Context { delivery: Some("));
                ctx.log("a line");
                if event.id == "evt_2" {
                    return Err(HandlerError::msg("boom"));
                }
                if event.id == "evt_3" {
                    ctx.nack(Nack::retry_in(Duration::from_secs(5)));
                }
                Ok(())
            }
        })
        .on_any(
            ["ci:deploy.*", "never:this"],
            move |event: Event, ctx: Context| {
                let e = e.clone();
                async move {
                    e.add(format!("second {}", event.id));
                    if event.id == "evt_2" {
                        return Err(HandlerError::msg("second boom"));
                    }
                    if event.id == "evt_4" {
                        ctx.ack();
                        panic!("after the ack");
                    }
                    Ok(())
                }
            },
        )
        .on("gh:*", move |_event: Event, _ctx: Context| {
            let f = f.clone();
            async move {
                f.add("never");
                Ok(())
            }
        })
        .on_error(move |error| g.add(format!("error {error}")))
        .connect()
        .unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let running = tokio::spawn(inbox.run_until(stopped));
    let request = fake.next().await;
    assert!(request.target.contains("instance=i_1"));
    assert!(request.target.contains("prefetch=4"));
    let mut body = request.sse().await;
    frame(&mut body, "hello", &hello("i_1")).await;
    frame(&mut body, "gap", &json!({ "since": "evt_0" })).await;
    for (id, dl) in [
        ("evt_1", "dl_1"),
        ("evt_2", "dl_2"),
        ("evt_3", "dl_3"),
        ("evt_4", "dl_4"),
    ] {
        frame(&mut body, "delivery", &delivery(id, dl)).await;
    }
    let mut post = fake.next().await;
    let posted = post.body().await;
    post.respond(204, "").await;
    stop.send(()).unwrap();
    assert!(running.await.unwrap().is_ok());
    let posted: serde_json::Value = serde_json::from_str(&posted).unwrap();
    let receipts = posted["messages"][0]["receipts"].as_array().unwrap();
    assert_eq!(receipts.len(), 4);
    assert_eq!(receipts[1]["error"]["message"], "redacted: boom");
    assert_eq!(receipts[2]["retryIn"], 5);
    assert_eq!(receipts[3]["outcome"], "done");
    let log = "error ci:deploy.started evt_1: a line";
    assert_eq!(
        seen.all(),
        [
            "hello i_1",
            "gap evt_0",
            "first evt_1 attempt 2",
            log,
            "second evt_1",
            "handled evt_1",
            "first evt_2 attempt 2",
            "error ci:deploy.started evt_2: a line",
            "error boom",
            "second evt_2",
            "error second boom",
            "handled evt_2",
            "first evt_3 attempt 2",
            "error ci:deploy.started evt_3: a line",
            "second evt_3",
            "handled evt_3",
            "first evt_4 attempt 2",
            "error ci:deploy.started evt_4: a line",
            "second evt_4",
            "error panic: after the ack",
            "handled evt_4",
        ]
    );
}

#[test]
fn a_panic_says_its_message() {
    assert_eq!(panic_message(&"text"), "panic: text");
    assert_eq!(panic_message(&String::from("owned")), "panic: owned");
    assert_eq!(panic_message(&42), "panic: a panic");
}

#[tokio::test]
async fn run_ends_on_a_final_refusal_and_tells_the_logger_without_error_handlers() {
    let mut fake = Fake::start().await;
    let inbox = Inbox::builder(fake.url.clone())
        .token(Some("bk_sub_test"))
        .transport(Transport::Sse)
        .connect()
        .unwrap();
    let running = tokio::spawn(inbox.run());
    fake.next()
        .await
        .respond(401, r#"{"error":{"code":"unauthorized","message":"no"}}"#)
        .await;
    let ended = running.await.unwrap().unwrap_err();
    assert_eq!(ended.code(), Some(ErrorCode::Unauthorized));
}

#[tokio::test]
async fn a_shutdown_while_the_slots_are_full_closes_without_reading_more() {
    let mut fake = Fake::start().await;
    let inbox = Inbox::builder(fake.url.clone())
        .token(Some("bk_sub_test"))
        .transport(Transport::Sse)
        .drain(Duration::ZERO)
        .on("ci:*", |_event: Event, ctx: Context| async move {
            ctx.cancellation().cancelled().await;
            Ok(())
        })
        .connect()
        .unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let running = tokio::spawn(inbox.run_until(stopped));
    let mut body = fake.next().await.sse().await;
    frame(&mut body, "event", &event("evt_1")).await;
    frame(&mut body, "event", &event("evt_2")).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    stop.send(()).unwrap();
    assert!(running.await.unwrap().is_ok());
}

/// A subscriber that takes every event, so the logger's line is written.
struct Everything;

impl tracing::Subscriber for Everything {
    fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
        true
    }
    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }
    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn event(&self, event: &tracing::Event<'_>) {
        assert_eq!(event.metadata().level(), &tracing::Level::WARN);
    }
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}
}

#[test]
fn without_error_handlers_errors_go_to_tracing() {
    let reporter = Reporter {
        handlers: Vec::new(),
    };
    tracing::subscriber::with_default(Everything, || {
        reporter.report(&Error::Log("a line".into()));
    });
}
