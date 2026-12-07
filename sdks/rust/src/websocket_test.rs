use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use super::*;
use crate::fake::{Errors, Fake, config, event};
use crate::receipts::Outbox;

fn stream(config: crate::stream::StreamConfig) -> Stream {
    let outbox = Outbox::start(config.on_error.clone());
    Stream::new(config, outbox)
}

#[test]
fn the_close_codes_that_end_a_stream() {
    assert_eq!(
        closed_for_good(4400).unwrap().code(),
        Some(ErrorCode::ReceiptsRequired)
    );
    assert_eq!(
        closed_for_good(4403).unwrap().code(),
        Some(ErrorCode::TenantSuspended)
    );
    assert_eq!(
        closed_for_good(4404).unwrap().code(),
        Some(ErrorCode::NotFound)
    );
    assert!(closed_for_good(1000).is_none());
}

#[tokio::test]
async fn the_websocket_url_resumes_with_since() {
    let errors = Errors::default();
    let mut secure = stream(config(
        "https://gateway.example",
        Transport::WebSocket,
        &errors,
    ));
    assert_eq!(
        secure.websocket_url(),
        "wss://gateway.example/api/v1/stream"
    );
    secure.last = Some("evt_1".into());
    assert_eq!(
        secure.websocket_url(),
        "wss://gateway.example/api/v1/stream?since=evt_1"
    );
    let plain = stream(config(
        "http://gateway.example",
        Transport::WebSocket,
        &errors,
    ));
    assert_eq!(plain.websocket_url(), "ws://gateway.example/api/v1/stream");
}

async fn open(
    fake: &mut Fake,
    mut stream: Stream,
) -> (WebSocketConnection, WebSocketStream<TcpStream>, Stream) {
    let opening = tokio::spawn(async move {
        let connection = stream.open_websocket().await.unwrap().unwrap();
        let Connection::WebSocket(websocket) = connection else {
            panic!("a websocket")
        };
        (websocket, stream)
    });
    let request = fake.next().await;
    assert_eq!(
        request.header("sec-websocket-protocol"),
        Some("briefkasten.v1")
    );
    assert_eq!(request.header("authorization"), Some("Bearer bk_sub_test"));
    assert!(
        request
            .header("user-agent")
            .unwrap()
            .starts_with("briefkasten-rust/")
    );
    let server = request.websocket().await;
    let (websocket, stream) = opening.await.unwrap();
    (websocket, server, stream)
}

#[tokio::test]
async fn messages_are_read_and_pongs_binary_and_garbage_skipped() {
    let mut fake = Fake::start().await;
    let url = fake.url.clone();
    let errors = Errors::default();
    let (mut websocket, mut server, _stream) = open(
        &mut fake,
        stream(config(&url, Transport::WebSocket, &errors)),
    )
    .await;
    server.send(Message::Text("pong".into())).await.unwrap();
    server.send(Message::Binary(vec![1].into())).await.unwrap();
    server.send(Message::Text("garbage".into())).await.unwrap();
    let message = serde_json::json!({ "type": "event", "event": event("evt_1") }).to_string();
    server.send(Message::Text(message.into())).await.unwrap();
    assert!(
        matches!(websocket.next().await, Ok(Some(Item::Event(event, None))) if event.id == "evt_1")
    );
    server
        .close(Some(CloseFrame {
            code: CloseCode::from(4403),
            reason: "".into(),
        }))
        .await
        .unwrap();
    assert_eq!(
        websocket.next().await.unwrap_err().code(),
        Some(ErrorCode::TenantSuspended)
    );
}

#[tokio::test]
async fn a_normal_close_or_a_drop_ends_the_connection() {
    let mut fake = Fake::start().await;
    let url = fake.url.clone();
    let errors = Errors::default();
    let (mut websocket, mut server, _stream) = open(
        &mut fake,
        stream(config(&url, Transport::WebSocket, &errors)),
    )
    .await;
    server.close(None).await.unwrap();
    assert!(matches!(websocket.next().await, Ok(None)));
    let (mut websocket, server, _stream) = open(
        &mut fake,
        stream(config(&url, Transport::WebSocket, &errors)),
    )
    .await;
    drop(server);
    assert!(matches!(websocket.next().await, Ok(None)));
    let (mut websocket, mut server, _stream) = open(
        &mut fake,
        stream(config(&url, Transport::WebSocket, &errors)),
    )
    .await;
    server
        .close(Some(CloseFrame {
            code: CloseCode::Normal,
            reason: "".into(),
        }))
        .await
        .unwrap();
    assert!(matches!(websocket.next().await, Ok(None)));
}

#[tokio::test]
async fn it_says_ping_sends_receipts_on_the_socket_and_closes() {
    let mut fake = Fake::start().await;
    let url = fake.url.clone();
    let errors = Errors::default();
    let mut config = config(&url, Transport::WebSocket, &errors);
    config.ping = Duration::from_millis(20);
    config.receipts = true;
    let (websocket, mut server, stream) = open(&mut fake, stream(config)).await;
    assert_eq!(
        server.next().await.unwrap().unwrap(),
        Message::Text("ping".into())
    );
    stream.outbox.extend("dl_1".into());
    let mut extend = None;
    while extend.is_none() {
        let Message::Text(text) = server.next().await.unwrap().unwrap() else {
            continue;
        };
        if text.as_str() != "ping" {
            extend = Some(text.to_string());
        }
    }
    assert_eq!(
        extend.unwrap(),
        r#"{"type":"extend","deliveries":[{"delivery":"dl_1"}]}"#
    );
    websocket.close().await;
    loop {
        match server.next().await {
            Some(Ok(Message::Close(_))) | None => break,
            _ => {}
        }
    }
}

#[tokio::test]
async fn a_websocket_refused_for_good_ends_the_stream_after_the_probe() {
    let mut fake = Fake::start().await;
    let url = fake.url.clone();
    let errors = Errors::default();
    let mut stream = stream(config(&url, Transport::WebSocket, &errors));
    let opening = tokio::spawn(async move { stream.open_websocket().await.err() });
    let refusal = r#"{"error":{"code":"unauthorized","message":"no"}}"#;
    fake.next().await.respond(401, refusal).await;
    let probe = fake.next().await;
    assert_eq!(probe.header("accept"), Some("text/event-stream"));
    probe.respond(401, refusal).await;
    assert_eq!(
        opening.await.unwrap().unwrap().code(),
        Some(ErrorCode::Unauthorized)
    );
}

#[tokio::test]
async fn a_websocket_that_does_not_open_is_reported_and_retried() {
    let mut fake = Fake::start().await;
    let url = fake.url.clone();
    let errors = Errors::default();
    let mut stream = stream(config(&url, Transport::WebSocket, &errors));
    let opening = tokio::spawn(async move {
        let refused = stream.open_websocket().await.unwrap().is_none();
        let plain = stream.open_websocket().await.unwrap().is_none();
        let unanswered = stream.open_websocket().await.unwrap().is_none();
        (refused && plain && unanswered, stream.using)
    });
    fake.next().await.respond(503, "{}").await;
    fake.next().await.respond(503, "{}").await;
    fake.next().await.respond(200, "").await;
    fake.next().await.respond(200, "").await;
    fake.next().await.respond(500, "{}").await;
    drop(fake.next().await);
    let (retried, using) = opening.await.unwrap();
    assert!(retried);
    assert_eq!(using, Transport::WebSocket);
    let errors = errors.0.lock().unwrap();
    assert!(matches!(errors[0], Error::Api { status: 503, .. }));
    assert!(matches!(errors[1], Error::Transport(_)));
    assert!(matches!(errors[2], Error::Transport(_)));
    assert_eq!(errors.len(), 3);
}

#[tokio::test]
async fn auto_falls_back_to_sse_when_the_gateway_answers_over_http() {
    let mut fake = Fake::start().await;
    let url = fake.url.clone();
    let errors = Errors::default();
    let mut stream = stream(config(&url, Transport::Auto, &errors));
    let opening = tokio::spawn(async move {
        let fell_back = stream.open_websocket().await.unwrap().is_none();
        (fell_back, stream.using)
    });
    fake.next().await.respond(200, "").await;
    fake.next().await.respond(200, "").await;
    assert_eq!(opening.await.unwrap(), (true, Transport::Sse));
    assert!(errors.0.lock().unwrap().is_empty());
}
