use serde_json::json;

use super::*;

fn envelope() -> Value {
    json!({
        "id": "evt_1", "tenant": "acme", "project": "shop", "adapter": "github", "source": "gh",
        "target": "acme/shop", "event": "push", "at": "2026-12-07T00:00:00Z",
        "body": { "ref": "main" }, "sizeBytes": 12, "deliveries": []
    })
}

#[test]
fn an_envelope_is_read_and_unknown_fields_are_ignored() {
    let event = Event::decode(&envelope()).unwrap();
    assert_eq!(event.id, "evt_1");
    assert_eq!(event.at, "2026-12-07T00:00:00Z");
    assert_eq!(event.body["ref"], "main");
    assert!(!event.test);
    assert_eq!(event.address(), "shop:github:gh:acme/shop:push");
}

#[test]
fn test_is_read_when_given() {
    let mut value = envelope();
    value["test"] = json!(true);
    assert!(Event::decode(&value).unwrap().test);
    value["test"] = json!(null);
    assert!(!Event::decode(&value).unwrap().test);
    value["test"] = json!("yes");
    assert!(Event::decode(&value).is_none());
}

#[test]
fn an_envelope_with_a_missing_or_empty_field_is_not_one() {
    for field in [
        "id", "tenant", "project", "adapter", "source", "target", "event", "at", "body",
    ] {
        let mut value = envelope();
        value.as_object_mut().unwrap().remove(field);
        assert!(Event::decode(&value).is_none(), "{field}");
    }
    let mut value = envelope();
    value["id"] = json!("");
    assert!(Event::decode(&value).is_none());
    value = envelope();
    value["body"] = json!([1]);
    assert!(Event::decode(&value).is_none());
}

#[test]
fn the_body_reads_into_a_type_and_test_is_serialized_only_when_true() {
    #[derive(serde::Deserialize)]
    struct Push {
        r#ref: String,
    }
    let mut event = Event::decode(&envelope()).unwrap();
    assert_eq!(event.body_as::<Push>().unwrap().r#ref, "main");
    assert!(serde_json::to_value(&event).unwrap().get("test").is_none());
    event.test = true;
    assert_eq!(serde_json::to_value(&event).unwrap()["test"], true);
}
