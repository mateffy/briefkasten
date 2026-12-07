use futures_util::stream;

use super::*;
use crate::Transport;
use crate::fake::{Errors, Fake, closed_port, config, event};
use crate::receipts::Outbox;

fn reader(chunks: Vec<Result<&'static str, ()>>) -> SseReader {
    SseReader::new(
        stream::iter(
            chunks
                .into_iter()
                .map(|chunk| chunk.map(|text| text.as_bytes().to_vec())),
        )
        .boxed(),
    )
}

#[tokio::test]
async fn frames_are_read_across_chunks_and_line_endings() {
    let data = event("evt_1").to_string();
    let (head, tail) = data.split_at(20);
    let first: &'static str =
        Box::leak(format!(": hi\n\nevent: event\r\ndata: {head}").into_boxed_str());
    let second: &'static str = Box::leak(format!("{tail}\r\n\r\n").into_boxed_str());
    let mut sse = reader(vec![
        Ok(first),
        Ok(second),
        Ok("data: not json\n\n"),
        Ok("event: gap\n"),
    ]);
    assert!(matches!(sse.next().await, Some(Item::Event(event, None)) if event.id == "evt_1"));
    assert_eq!(sse.next().await, None);
}

#[tokio::test]
async fn a_body_that_fails_ends_the_frames() {
    let mut sse = reader(vec![Ok("event: gap\n"), Err(())]);
    assert_eq!(sse.next().await, None);
    let mut sse = reader(vec![Ok("event: gap\ndata: {\"since\":\"evt_1\"}\n\n")]);
    assert_eq!(sse.next().await, Some(Item::Gap("evt_1".into())));
}

fn stream(config: crate::stream::StreamConfig) -> Stream {
    let outbox = Outbox::start(config.on_error.clone());
    Stream::new(config, outbox)
}

#[tokio::test]
async fn a_connection_that_fails_is_reported() {
    let errors = Errors::default();
    let mut stream = stream(config(&closed_port().await, Transport::Sse, &errors));
    assert!(matches!(stream.open_sse().await, Ok(None)));
    assert!(matches!(errors.0.lock().unwrap()[0], Error::Transport(_)));
}

#[tokio::test]
async fn a_refusal_is_reported_or_final() {
    let mut fake = Fake::start().await;
    let errors = Errors::default();
    let mut stream = stream(config(&fake.url, Transport::Sse, &errors));
    let opened = tokio::spawn(async move {
        let first = stream.open_sse().await;
        let second = stream.open_sse().await;
        (
            first.unwrap().is_none(),
            second.err().and_then(|e| e.code()),
        )
    });
    fake.next()
        .await
        .respond(429, r#"{"error":{"code":"rate_limited","message":"slow"}}"#)
        .await;
    fake.next()
        .await
        .respond(
            400,
            r#"{"error":{"code":"receipts_required","message":"no"}}"#,
        )
        .await;
    let (reported, final_code) = opened.await.unwrap();
    assert!(reported);
    assert_eq!(final_code, Some(crate::ErrorCode::ReceiptsRequired));
    assert_eq!(errors.codes(), [Some(crate::ErrorCode::RateLimited)]);
}

#[tokio::test]
async fn a_known_instance_posts_receipts_from_the_start() {
    let mut fake = Fake::start().await;
    let errors = Errors::default();
    let mut config = config(&fake.url, Transport::Sse, &errors);
    config.instance = Some("i_given".into());
    let mut stream = stream(config);
    let opened = tokio::spawn(async move {
        let connection = stream.open_sse().await.unwrap().unwrap();
        let Connection::Sse(mut sse) = connection else {
            panic!("sse")
        };
        (sse.posting, sse.next().await.unwrap())
    });
    let request = fake.next().await;
    assert!(request.target.contains("instance=i_given"));
    drop(request.sse().await);
    let (posting, item) = opened.await.unwrap();
    assert!(posting);
    assert_eq!(item, None);
}
