use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::json;
use tokio::io::AsyncWriteExt;

use super::*;
use crate::fake::{Errors, Fake, closed_port, config, event, frame, hello};
use crate::protocol::Extension;
use crate::receipts::Outbox;

fn stream(config: StreamConfig) -> Stream {
    let outbox = Outbox::start(config.on_error.clone());
    Stream::new(config, outbox)
}

#[test]
fn a_reconnect_waits_from_half_the_delay_to_all_of_it() {
    let delay = Duration::from_millis(1000);
    assert_eq!(jittered(delay, 0.0), Duration::from_millis(500));
    assert_eq!(jittered(delay, 0.5), Duration::from_millis(750));
    assert_eq!(jittered(delay, 1.0), Duration::from_millis(1000));
}

#[test]
fn a_refused_token_or_receipts_required_is_final() {
    let unavailable = Error::api(ErrorCode::BadRequest, "x");
    assert!(is_final(401, &unavailable));
    assert!(is_final(403, &unavailable));
    assert!(!is_final(503, &unavailable));
    assert!(is_final(400, &Error::api(ErrorCode::ReceiptsRequired, "x")));
}

#[tokio::test]
async fn the_stream_url_carries_the_delivery_parameters() {
    let errors = Errors::default();
    let mut config = config("http://127.0.0.1:1", Transport::Sse, &errors);
    let mut plain = stream(config);
    assert_eq!(
        plain.stream_url().as_str(),
        "http://127.0.0.1:1/api/v1/stream"
    );
    config = crate::fake::config("http://127.0.0.1:1", Transport::Sse, &errors);
    config.url.set_query(Some("filter=x"));
    config.receipts = true;
    config.prefetch = Some(3);
    config.instance = Some("i_1".into());
    let full = stream(config);
    assert_eq!(
        full.stream_url().as_str(),
        "http://127.0.0.1:1/api/v1/stream?filter=x&instance=i_1&receipts=1&prefetch=3"
    );
    plain.last = Some("evt_1".into());
    let request = plain.request().build().unwrap();
    assert_eq!(request.headers()["last-event-id"], "evt_1");
    assert_eq!(request.headers()["accept"], "text/event-stream");
    plain.last = Some("bad\nid".into());
    let request = plain.request().build().unwrap();
    assert!(request.headers().get("last-event-id").is_none());
}

#[tokio::test]
async fn a_refusals_body_is_read_up_to_64_kib() {
    let mut fake = Fake::start().await;
    let http = reqwest::Client::new();
    let url = format!("{}/x", fake.url);
    let answer = tokio::spawn(async move { refusal_of(http.get(url).send().await.unwrap()).await });
    let long = format!(
        r#"{{"error":{{"code":"not_found","message":"{}"}}}}"#,
        "x".repeat(70_000)
    );
    fake.next().await.respond(404, &long).await;
    let refusal = answer.await.unwrap();
    assert!(
        matches!(refusal, Error::Api { code: ErrorCode::NotFound, ref message, .. } if message == "HTTP 404")
    );
}

#[tokio::test]
async fn receipts_are_posted_with_the_instance_one_message_each() {
    let mut fake = Fake::start().await;
    let errors = Errors::default();
    let mut config = config(&fake.url, Transport::Sse, &errors);
    config.url.set_query(Some("filter=x"));
    let stream = stream(config);
    let send = stream.post("i_1");
    let message = ClientMessage::Extend {
        deliveries: vec![Extension {
            delivery: "dl_1".into(),
        }],
    };
    let sent = tokio::spawn(send(message.clone()));
    let mut request = fake.next().await;
    assert_eq!(
        (request.method.as_str(), request.target.as_str()),
        ("POST", "/api/v1/stream/receipts")
    );
    assert_eq!(request.header("authorization"), Some("Bearer bk_sub_test"));
    assert_eq!(request.header("content-type"), Some("application/json"));
    let body: serde_json::Value = serde_json::from_str(&request.body().await).unwrap();
    assert_eq!(
        body,
        json!({ "instance": "i_1", "messages": [{ "type": "extend", "deliveries": [{ "delivery": "dl_1" }] }] })
    );
    request.respond(204, "").await;
    assert!(sent.await.unwrap().is_ok());

    let refused = tokio::spawn(send(message.clone()));
    fake.next()
        .await
        .respond(401, r#"{"error":{"code":"unauthorized","message":"no"}}"#)
        .await;
    assert_eq!(
        refused.await.unwrap().unwrap_err().code(),
        Some(ErrorCode::Unauthorized)
    );

    let gone = stream_to(&closed_port().await, &errors).post("i_1");
    assert!(matches!(gone(message).await, Err(Error::Transport(_))));
}

fn stream_to(base: &str, errors: &Errors) -> Stream {
    stream(config(base, Transport::Sse, errors))
}

#[tokio::test]
async fn the_stream_resumes_after_a_drop_with_its_last_event_and_backs_off() {
    let mut fake = Fake::start().await;
    let errors = Errors::default();
    let opened = Arc::new(AtomicUsize::new(0));
    let mut config = config(&fake.url, Transport::Sse, &errors);
    let count = opened.clone();
    config.on_open = Some(Arc::new(move || {
        count.fetch_add(1, Ordering::SeqCst);
    }));
    let mut stream = stream(config);
    let server = tokio::spawn(async move {
        let first = fake.next().await;
        assert_eq!(first.header("last-event-id"), None);
        let mut body = first.sse().await;
        frame(&mut body, "event", &event("evt_1")).await;
        body.shutdown().await.unwrap();
        drop(body);
        fake.next().await.respond(503, "{}").await;
        let third = fake.next().await;
        assert_eq!(third.header("last-event-id"), Some("evt_1"));
        let mut body = third.sse().await;
        frame(&mut body, "event", &event("evt_2")).await;
        body.shutdown().await.unwrap();
        drop(body);
        fake.next()
            .await
            .respond(401, r#"{"error":{"code":"unauthorized","message":"no"}}"#)
            .await;
    });
    assert!(matches!(stream.next().await, Ok(Item::Event(event, None)) if event.id == "evt_1"));
    assert!(matches!(stream.next().await, Ok(Item::Event(event, None)) if event.id == "evt_2"));
    assert_eq!(stream.wait, Duration::from_millis(10));
    let refusal = stream.next().await.unwrap_err();
    server.await.unwrap();
    assert_eq!(refusal.code(), Some(ErrorCode::Unauthorized));
    assert_eq!(errors.codes(), [Some(ErrorCode::BadRequest)]);
    assert_eq!(opened.load(Ordering::SeqCst), 2);
    assert_eq!(stream.wait, Duration::from_millis(20));
}

#[tokio::test]
async fn a_hello_names_the_instance_and_starts_the_receipts_posts() {
    let mut fake = Fake::start().await;
    let errors = Errors::default();
    let mut config = config(&fake.url, Transport::Sse, &errors);
    config.receipts = true;
    let mut stream = stream(config);
    let posted = Arc::new(Mutex::new(None));
    let seen = posted.clone();
    let server = tokio::spawn(async move {
        let mut body = fake.next().await.sse().await;
        frame(&mut body, "hello", &hello("i_named")).await;
        frame(&mut body, "hello", &hello("i_other")).await;
        let mut post = fake.next().await;
        *seen.lock().unwrap() = Some(post.body().await);
        post.respond(204, "").await;
        body
    });
    assert!(matches!(stream.next().await, Ok(Item::Hello(_))));
    assert!(matches!(stream.next().await, Ok(Item::Hello(_))));
    assert_eq!(stream.instance.as_deref(), Some("i_named"));
    stream.outbox.receipt(
        crate::protocol::Receipt {
            delivery: "dl_1".into(),
            outcome: crate::protocol::Outcome::Done,
            duration_ms: 1,
            retry_in: None,
            error: None,
        },
        true,
    );
    let _body = server.await.unwrap();
    let posted = posted.lock().unwrap().clone().unwrap();
    assert!(posted.contains(r#""instance":"i_named""#));
    assert!(stream.stream_url().as_str().contains("instance=i_named"));
    stream.close().await;
    stream.close().await;
}
