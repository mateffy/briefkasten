use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::json;
use tokio::io::AsyncWriteExt;

use super::*;
use crate::fake::{Fake, event, frame, hello};

fn bad_request(result: Result<Client, Error>) -> String {
    match result {
        Err(Error::Api {
            code: ErrorCode::BadRequest,
            message,
            ..
        }) => message,
        _ => panic!("a bad_request"),
    }
}

#[test]
fn an_invalid_instance_url_or_token_is_refused_at_once() {
    let instance = bad_request(
        Client::builder("http://gateway")
            .instance("not valid!")
            .build(),
    );
    assert!(instance.contains("not an instance"));
    for url in ["ftp://gateway", "not a url", "unix:/run/socket"] {
        assert!(bad_request(Client::builder(url).build()).contains("an http or https URL"));
    }
    let token = bad_request(
        Client::builder("http://gateway")
            .token(Some("bad\ntoken"))
            .build(),
    );
    assert_eq!(token, "the token is not a header value");
    assert!(
        Client::builder("https://gateway/t/acme/")
            .token(None::<String>)
            .build()
            .is_ok()
    );
}

#[test]
fn the_backoffs_randomness_is_between_zero_and_one() {
    for _ in 0..100 {
        assert!((0.0..1.0).contains(&random()));
    }
}

fn client(fake: &Fake) -> ClientBuilder {
    Client::builder(format!("{}/", fake.url))
        .token(Some("bk_sub_test"))
        .reconnect_delay(Duration::from_millis(10))
        .random(Arc::new(|| 0.0))
}

#[tokio::test]
async fn listen_hands_on_the_events_its_filters_match_and_says_the_rest() {
    let mut fake = Fake::start().await;
    let gaps = Arc::new(Mutex::new(Vec::new()));
    let hellos = Arc::new(AtomicUsize::new(0));
    let opens = Arc::new(AtomicUsize::new(0));
    let (g, h, o) = (gaps.clone(), hellos.clone(), opens.clone());
    let client = client(&fake)
        .project("shop")
        .since("evt_0")
        .ping(Duration::from_secs(5))
        .prefetch(0)
        .on_gap(move |since| g.lock().unwrap().push(since.to_owned()))
        .on_hello(move |_| {
            h.fetch_add(1, Ordering::SeqCst);
        })
        .on_open(move || {
            o.fetch_add(1, Ordering::SeqCst);
        })
        .build()
        .unwrap();
    let mut listen = client.listen(["ci:deploy.*"]);
    let server = tokio::spawn(async move {
        let request = fake.next().await;
        assert_eq!(
            request.target,
            "/api/v1/stream?filter=*%3A*%3Aci%3A**%3Adeploy.*&project=shop"
        );
        assert_eq!(request.header("last-event-id"), Some("evt_0"));
        let mut body = request.sse().await;
        frame(&mut body, "hello", &hello("i_1")).await;
        frame(&mut body, "gap", &json!({ "since": "evt_0" })).await;
        frame(
            &mut body,
            "revoke",
            &json!({ "delivery": "dl_x", "reason": "expired" }),
        )
        .await;
        let mut other = event("evt_1");
        other["source"] = json!("gh");
        frame(&mut body, "event", &other).await;
        frame(&mut body, "event", &event("evt_2")).await;
        body
    });
    let delivered = listen.next().await.unwrap().unwrap();
    assert_eq!(delivered.event.id, "evt_2");
    assert_eq!(*gaps.lock().unwrap(), ["evt_0"]);
    assert_eq!(hellos.load(Ordering::SeqCst), 1);
    assert_eq!(opens.load(Ordering::SeqCst), 1);
    let _body = server.await.unwrap();
    listen.close().await;
}

#[tokio::test]
async fn an_unmatched_delivery_is_acked_and_a_final_refusal_ends_the_stream_once() {
    let mut fake = Fake::start().await;
    let errors = Arc::new(Mutex::new(Vec::new()));
    let seen = errors.clone();
    let client = client(&fake)
        .receipts(true)
        .instance("i_1")
        .max_run(Duration::from_secs(5))
        .drain(Duration::from_millis(50))
        .redact_error(|_| ReceiptError::default())
        .on_error(move |error| seen.lock().unwrap().push(error.to_string()))
        .build()
        .unwrap();
    let mut listen = client.listen(["ci:deploy.finished"]);
    let server = tokio::spawn(async move {
        let mut body = fake.next().await.sse().await;
        frame(&mut body, "hello", &hello("i_1")).await;
        let delivered = json!({ "event": event("evt_1"), "delivery": { "id": "dl_1", "attempt": 1, "leaseMs": 60000 } });
        frame(&mut body, "delivery", &delivered).await;
        let again = json!({ "event": event("evt_1"), "delivery": { "id": "dl_2", "attempt": 2, "leaseMs": 60000 } });
        frame(&mut body, "delivery", &again).await;
        let mut post = fake.next().await;
        let posted = post.body().await;
        post.respond(204, "").await;
        body.shutdown().await.unwrap();
        drop(body);
        fake.next()
            .await
            .respond(403, r#"{"error":{"code":"forbidden","message":"no"}}"#)
            .await;
        posted
    });
    let refusal = listen.next().await.unwrap().unwrap_err();
    assert_eq!(refusal.code(), Some(ErrorCode::Forbidden));
    assert!(listen.next().await.is_none());
    let posted = server.await.unwrap();
    assert!(posted.contains(r#""delivery":"dl_1","outcome":"done""#));
    assert!(posted.contains(r#""delivery":"dl_2","outcome":"done","durationMs":0"#));
    assert!(errors.lock().unwrap().is_empty());
}

#[tokio::test]
async fn close_lets_the_handed_on_deliveries_settle_then_sends_their_receipts() {
    let mut fake = Fake::start().await;
    let client = client(&fake)
        .transport(Transport::WebSocket)
        .receipts(true)
        .build()
        .unwrap();
    let mut listen = client.listen(Vec::<String>::new());
    // The stream connects when it is first polled.
    let accepting = tokio::spawn(async move { fake.next().await.websocket().await });
    let first = tokio::spawn(async move {
        let delivered = listen.next().await.unwrap().unwrap();
        (listen, delivered)
    });
    let mut server = accepting.await.unwrap();
    let delivered = json!({ "type": "event", "event": event("evt_1"), "delivery": { "id": "dl_1", "attempt": 1, "leaseMs": 60000 } });
    server
        .send(tokio_tungstenite::tungstenite::Message::Text(
            delivered.to_string().into(),
        ))
        .await
        .unwrap();
    let (listen, delivered) = first.await.unwrap();
    let cancellation = delivered.cancellation().clone();
    let settling = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        delivered.ack();
    });
    listen.close().await;
    settling.await.unwrap();
    assert!(cancellation.is_cancelled());
    let mut texts = Vec::new();
    while let Some(Ok(message)) = server.next().await {
        if let tokio_tungstenite::tungstenite::Message::Text(text) = message {
            texts.push(text.to_string());
        }
    }
    assert!(texts[0].contains(r#""outcome":"done""#));
}

#[tokio::test]
async fn a_dropped_listen_closes_in_the_background() {
    let mut fake = Fake::start().await;
    let client = client(&fake).build().unwrap();
    let mut listen = client.listen(Vec::<String>::new());
    let server = tokio::spawn(async move {
        let mut body = fake.next().await.sse().await;
        frame(&mut body, "gap", &json!({ "since": "evt_0" })).await;
        frame(&mut body, "event", &event("evt_1")).await;
        let mut buffer = [0u8; 1];
        // The client closes the connection: the write fails or the read ends.
        tokio::io::AsyncReadExt::read(&mut body, &mut buffer)
            .await
            .unwrap_or(0)
    });
    assert!(listen.next().await.unwrap().is_ok());
    drop(listen);
    assert_eq!(server.await.unwrap(), 0);
}

#[test]
fn a_listen_dropped_outside_a_runtime_is_let_go() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let listen = runtime.block_on(async {
        Client::builder("http://127.0.0.1:1")
            .build()
            .unwrap()
            .listen(Vec::<String>::new())
    });
    drop(runtime);
    drop(listen);
}

use futures_util::SinkExt;

#[tokio::test]
async fn a_client_without_an_error_handler_lets_its_errors_go() {
    let client = Client::builder(crate::fake::closed_port().await)
        .reconnect_delay(Duration::from_secs(60))
        .build()
        .unwrap();
    let mut listen = client.listen(Vec::<String>::new());
    assert!(
        tokio::time::timeout(Duration::from_millis(300), listen.next())
            .await
            .is_err()
    );
}
