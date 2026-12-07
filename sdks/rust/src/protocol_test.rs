use serde_json::json;

use super::*;

fn event() -> Value {
    json!({
        "id": "evt_1", "tenant": "t", "project": "p", "adapter": "a", "source": "s",
        "target": "x", "event": "e", "at": "", "body": {}
    })
}

fn hello() -> Value {
    json!({
        "type": "hello", "instance": "i_1", "subscriber": "workers", "mode": "one",
        "receipts": { "timeoutMs": 600, "errors": true, "retryMs": 0 }, "prefetch": 3
    })
}

#[test]
fn an_instance_id_is_1_to_64_of_letters_digits_dot_underscore_and_dash() {
    assert!(is_instance_id("i_conformance.01-A"));
    assert!(is_instance_id(&"a".repeat(64)));
    assert!(!is_instance_id(&"a".repeat(65)));
    assert!(!is_instance_id(""));
    assert!(!is_instance_id("not valid!"));
}

#[test]
fn text_is_cut_at_a_character_boundary() {
    assert_eq!(truncate_bytes("€€", 4), "€");
    assert_eq!(truncate_bytes("€€", 6), "€€");
    assert_eq!(truncate_bytes("abc", 10), "abc");
    assert_eq!(truncate_bytes("€", 2), "");
}

#[test]
fn an_error_is_trimmed_to_the_limits_and_empty_parts_left_out() {
    let trimmed = trim_error(ReceiptError {
        message: "€".repeat(200),
        kind: Some("T".repeat(200)),
        stack: Some("s".repeat(3000)),
    });
    assert_eq!(trimmed.message, "€".repeat(170));
    assert_eq!(trimmed.kind, Some("T".repeat(128)));
    assert_eq!(trimmed.stack, Some("s".repeat(2048 - 510 - 128)));
    let bare = trim_error(ReceiptError {
        message: "x".into(),
        kind: Some(String::new()),
        stack: Some(String::new()),
    });
    assert_eq!(
        bare,
        ReceiptError {
            message: "x".into(),
            kind: None,
            stack: None
        }
    );
    assert_eq!(
        serde_json::to_value(&bare).unwrap(),
        json!({ "message": "x" })
    );
}

#[test]
fn messages_to_the_gateway_are_its_json() {
    let receipts = ClientMessage::Receipts {
        receipts: vec![Receipt {
            delivery: "dl_1".into(),
            outcome: Outcome::Failed,
            duration_ms: 5,
            retry_in: Some(3),
            error: Some(ReceiptError {
                message: "boom".into(),
                kind: Some("E".into()),
                stack: None,
            }),
        }],
    };
    assert_eq!(
        serde_json::to_value(&receipts).unwrap(),
        json!({ "type": "receipts", "receipts": [{ "delivery": "dl_1", "outcome": "failed",
            "durationMs": 5, "retryIn": 3, "error": { "message": "boom", "type": "E" } }] })
    );
    let extend = ClientMessage::Extend {
        deliveries: vec![Extension {
            delivery: "dl_2".into(),
        }],
    };
    let post = ReceiptsPost {
        instance: "i_1",
        messages: [&extend],
    };
    assert_eq!(
        serde_json::to_value(&post).unwrap(),
        json!({ "instance": "i_1", "messages": [{ "type": "extend", "deliveries": [{ "delivery": "dl_2" }] }] })
    );
}

#[test]
fn a_websocket_message_is_an_event_with_or_without_its_delivery() {
    let plain = decode_ws(&json!({ "type": "event", "event": event() }).to_string());
    assert!(matches!(plain, Some(Item::Event(_, None))));
    let delivered = decode_ws(
        &json!({ "type": "event", "event": event(), "delivery": { "id": "dl_1", "attempt": 2, "leaseMs": 600 } })
            .to_string(),
    );
    let Some(Item::Event(_, Some(delivery))) = delivered else {
        panic!("a delivery")
    };
    assert_eq!(
        delivery,
        DeliveryInfo {
            id: "dl_1".into(),
            attempt: 2,
            lease: Duration::from_millis(600)
        }
    );
}

#[test]
fn an_unreadable_delivery_makes_the_message_unreadable() {
    for delivery in [
        json!(null),
        json!({ "id": "", "attempt": 1, "leaseMs": 1 }),
        json!({ "id": "x".repeat(65), "attempt": 1, "leaseMs": 1 }),
        json!({ "id": "dl", "attempt": 0, "leaseMs": 1 }),
        json!({ "id": "dl", "attempt": 1, "leaseMs": 0 }),
        json!({ "id": "dl", "attempt": 5_000_000_000u64, "leaseMs": 1 }),
    ] {
        let text = json!({ "type": "event", "event": event(), "delivery": delivery }).to_string();
        assert_eq!(decode_ws(&text), None, "{text}");
    }
    assert_eq!(
        decode_ws(&json!({ "type": "event", "event": {} }).to_string()),
        None
    );
}

#[test]
fn a_hello_is_read_with_its_policy() {
    let Some(Item::Hello(read)) = decode_ws(&hello().to_string()) else {
        panic!("a hello")
    };
    assert_eq!(
        read,
        Hello {
            instance: "i_1".into(),
            subscriber: "workers".into(),
            mode: Mode::One,
            receipts: Some(HelloReceipts {
                timeout: Duration::from_millis(600),
                errors: true,
                retry: Duration::ZERO,
            }),
            prefetch: Some(3),
        }
    );
    let mut all = hello();
    all["mode"] = json!("all");
    all["receipts"] = json!(null);
    all["prefetch"] = json!(null);
    let Some(Item::Hello(read)) = decode_ws(&all.to_string()) else {
        panic!("a hello")
    };
    assert_eq!(
        (read.mode, read.receipts, read.prefetch),
        (Mode::All, None, None)
    );
}

#[test]
fn a_hello_that_is_not_one_is_skipped() {
    let broken: [(&str, Value); 9] = [
        ("instance", json!("not valid!")),
        ("mode", json!("some")),
        ("mode", json!(1)),
        ("subscriber", json!(null)),
        (
            "receipts",
            json!({ "timeoutMs": 0, "errors": true, "retryMs": 0 }),
        ),
        (
            "receipts",
            json!({ "timeoutMs": 1, "errors": "yes", "retryMs": 0 }),
        ),
        (
            "receipts",
            json!({ "timeoutMs": 1, "errors": true, "retryMs": -1 }),
        ),
        ("prefetch", json!(0)),
        ("prefetch", json!(5_000_000_000u64)),
    ];
    for (field, value) in broken {
        let mut message = hello();
        message[field] = value;
        assert_eq!(decode_ws(&message.to_string()), None, "{message}");
    }
    for field in ["receipts", "prefetch"] {
        let mut message = hello();
        message.as_object_mut().unwrap().remove(field);
        assert_eq!(decode_ws(&message.to_string()), None, "{field}");
    }
}

#[test]
fn a_gap_and_a_revoke_are_read() {
    assert_eq!(
        decode_ws(r#"{"type":"gap","since":"evt_1"}"#),
        Some(Item::Gap("evt_1".into()))
    );
    assert_eq!(decode_ws(r#"{"type":"gap"}"#), None);
    for reason in ["expired", "settled"] {
        let text = json!({ "type": "revoke", "delivery": "dl_1", "reason": reason }).to_string();
        assert_eq!(decode_ws(&text), Some(Item::Revoke("dl_1".into())));
    }
    assert_eq!(
        decode_ws(r#"{"type":"revoke","delivery":"dl_1","reason":"bored"}"#),
        None
    );
    assert_eq!(decode_ws(r#"{"type":"revoke","reason":"expired"}"#), None);
    assert_eq!(decode_ws(r#"{"type":"revoke","delivery":"dl_1"}"#), None);
}

#[test]
fn unknown_and_unreadable_messages_are_skipped() {
    assert_eq!(decode_ws("ping"), None);
    assert_eq!(decode_ws(r#"{"type":"later"}"#), None);
    assert_eq!(decode_ws(r#"{"no":"type"}"#), None);
}

fn frame(lines: &[&str]) -> Vec<String> {
    lines.iter().map(|line| (*line).to_owned()).collect()
}

#[test]
fn an_sse_frame_is_named_by_its_event_line() {
    let data = format!("data: {}", event());
    assert!(matches!(
        decode_sse(&frame(&[&data])),
        Some(Item::Event(_, None))
    ));
    assert!(matches!(
        decode_sse(&frame(&["event: event", "id: evt_1", &data])),
        Some(Item::Event(_, None))
    ));
    let delivered = format!(
        "data: {}",
        json!({ "event": event(), "delivery": { "id": "dl_1", "attempt": 1, "leaseMs": 1 } })
    );
    assert!(matches!(
        decode_sse(&frame(&["event: delivery", &delivered])),
        Some(Item::Event(_, Some(_)))
    ));
    let without = format!("data: {}", json!({ "event": event() }));
    assert_eq!(decode_sse(&frame(&["event: delivery", &without])), None);
    assert_eq!(
        decode_sse(&frame(&["event: gap", r#"data: {"since":"evt_1"}"#])),
        Some(Item::Gap("evt_1".into()))
    );
    let hello = format!("data: {}", hello());
    assert!(matches!(
        decode_sse(&frame(&["event: hello", &hello])),
        Some(Item::Hello(_))
    ));
    assert_eq!(
        decode_sse(&frame(&[
            "event: revoke",
            r#"data: {"delivery":"dl_1","reason":"expired"}"#
        ])),
        Some(Item::Revoke("dl_1".into()))
    );
}

#[test]
fn data_lines_are_joined_and_comments_skipped() {
    assert_eq!(
        decode_sse(&frame(&[
            "event: gap",
            "data: {\"since\":",
            "data:   \"evt_2\"}"
        ])),
        Some(Item::Gap("evt_2".into()))
    );
    assert_eq!(decode_sse(&frame(&[": heartbeat"])), None);
    assert_eq!(decode_sse(&frame(&["data: not json"])), None);
}
