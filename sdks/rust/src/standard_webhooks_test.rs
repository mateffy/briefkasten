//! The Standard Webhooks vectors every briefkasten runtime and SDK is checked against
//! (packages/briefkasten-conformance/vectors/standard-webhooks.json), and the rest of the module.

use std::path::PathBuf;

use serde_json::Value;

use super::*;

const SECRET: &str = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const SECRET_KEY: &str = "whsk_4uKPjji/dhB8w6GW3YYDnIMYvXcdHrvH6lidTr4Z+EY=";
const PUBLIC_KEY: &str = "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=";

/// Finds packages/briefkasten-conformance: BRIEFKASTEN_CONFORMANCE, else walking up, as the
/// conformance runner does.
fn suite_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("BRIEFKASTEN_CONFORMANCE") {
        return PathBuf::from(dir);
    }
    let manifest = std::env::var_os("CARGO_MANIFEST_DIR")
        .map_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")), PathBuf::from);
    manifest
        .ancestors()
        .map(|dir| dir.join("packages").join("briefkasten-conformance"))
        .find(|candidate| candidate.join("scenarios").is_dir())
        .expect("no packages/briefkasten-conformance above this crate; set BRIEFKASTEN_CONFORMANCE")
}

fn vectors() -> Value {
    let path = suite_dir().join("vectors").join("standard-webhooks.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

fn texts(value: &Value) -> Vec<String> {
    value.as_array().map_or_else(Vec::new, |values| {
        values.iter().map(|value| text(value).to_owned()).collect()
    })
}

fn cases<'a>(vectors: &'a Value, name: &str) -> &'a Vec<Value> {
    vectors[name].as_array().unwrap()
}

#[test]
fn the_tolerance_is_the_vectors() {
    assert_eq!(
        vectors()["toleranceSeconds"].as_u64(),
        Some(WEBHOOK_TOLERANCE.as_secs())
    );
}

#[test]
fn the_sign_vectors() {
    let vectors = vectors();
    for case in cases(&vectors, "sign") {
        let (id, timestamp) = (text(&case["id"]), case["timestamp"].as_i64().unwrap());
        let payload = text(&case["payload"]).as_bytes();
        let signed = if case["kind"] == "symmetric" {
            symmetric_signature(text(&case["secret"]), id, timestamp, payload)
        } else {
            let seed = secret_key_bytes(text(&case["secretKey"])).unwrap();
            assert_eq!(
                Some(SigningKey::from_bytes(&seed).verifying_key().to_bytes()),
                public_key_bytes(text(&case["publicKey"])),
                "{}",
                case["title"]
            );
            let verifying = WebhookVerifying {
                public_keys: vec![text(&case["publicKey"]).to_owned()],
                endpoint_id: Some(text(&case["endpointId"]).to_owned()),
                skip_timestamp_check: true,
                ..WebhookVerifying::default()
            };
            let headers = [
                (WEBHOOK_ID, id.to_owned()),
                (WEBHOOK_TIMESTAMP, timestamp.to_string()),
                (WEBHOOK_SIGNATURE, text(&case["signature"]).to_owned()),
            ];
            assert_eq!(
                verify_webhook(headers, payload, &verifying).map(|verified| verified.secret),
                Ok(None)
            );
            asymmetric_signature(
                text(&case["secretKey"]),
                text(&case["endpointId"]),
                id,
                timestamp,
                payload,
            )
        };
        assert_eq!(
            signed.as_deref(),
            Some(text(&case["signature"])),
            "{}",
            case["title"]
        );
    }
}

#[test]
fn the_verify_vectors() {
    let vectors = vectors();
    for case in cases(&vectors, "verify") {
        let headers: Vec<(&String, &str)> = case["headers"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(name, value)| (name, text(value)))
            .collect();
        let verifying = WebhookVerifying {
            secrets: texts(&case["secrets"]),
            public_keys: texts(&case["publicKeys"]),
            endpoint_id: case["endpointId"].as_str().map(str::to_owned),
            now: Some(UNIX_EPOCH + Duration::from_secs(case["now"].as_u64().unwrap())),
            ..WebhookVerifying::default()
        };
        let verified = verify_webhook(headers, text(&case["payload"]).as_bytes(), &verifying);
        let title = &case["title"];
        if case["valid"] == true {
            let verified = verified.unwrap_or_else(|error| panic!("{title}: {error}"));
            assert_eq!(verified.id, text(&case["headers"]["webhook-id"]), "{title}");
            assert_eq!(
                verified.timestamp.to_string(),
                text(&case["headers"]["webhook-timestamp"])
            );
            assert_eq!(
                verified.secret.is_some(),
                !verifying.secrets.is_empty(),
                "{title}"
            );
        } else {
            let error = verified.unwrap_err();
            assert_eq!(error.code(), text(&case["error"]), "{title}");
            assert_eq!(error.to_string(), format!("webhook {}", error.code()));
        }
    }
}

#[test]
fn the_key_vectors() {
    let vectors = vectors();
    for case in cases(&vectors, "keys") {
        let key = text(&case["key"]);
        let valid = match text(&case["kind"]) {
            "whsec" => secret_bytes(key).is_some(),
            "whpk" => public_key_bytes(key).is_some(),
            _ => secret_key_bytes(key).is_some(),
        };
        assert_eq!(Value::from(valid), case["valid"], "{}", case["title"]);
    }
}

#[test]
fn the_endpoint_id_vectors() {
    let vectors = vectors();
    for case in cases(&vectors, "endpointIds") {
        let valid = valid_endpoint_id(text(&case["endpointId"]));
        assert_eq!(Value::from(valid), case["valid"], "{}", case["endpointId"]);
    }
}

#[test]
fn the_challenge_vectors() {
    let vectors = vectors();
    for case in cases(&vectors, "challenge") {
        let key = if case["kind"] == "symmetric" {
            EndpointKey::Secret(text(&case["secret"]).to_owned())
        } else {
            EndpointKey::PublicKey {
                public_key: text(&case["publicKey"]).to_owned(),
                endpoint_id: text(&case["endpointId"]).to_owned(),
            }
        };
        let (challenge, response) = (text(&case["challenge"]), text(&case["response"]));
        assert_eq!(
            challenge_response(&key, challenge).as_deref(),
            Some(response),
            "{}",
            case["title"]
        );
        assert!(verify_challenge_response(&[key], challenge, response));
    }
    for case in cases(&vectors, "challengeChecks") {
        let keys = [EndpointKey::Secret(text(&case["secret"]).to_owned())];
        let valid =
            verify_challenge_response(&keys, text(&case["challenge"]), text(&case["header"]));
        assert_eq!(Value::from(valid), case["valid"], "{}", case["title"]);
    }
}

#[test]
fn signing_refuses_what_it_cannot_sign_with() {
    assert_eq!(symmetric_signature("whsec_", "msg_1", 1, b""), None);
    assert_eq!(
        asymmetric_signature(SECRET_KEY, "ep.1", "msg_1", 1, b""),
        None
    );
    assert_eq!(
        asymmetric_signature(PUBLIC_KEY, "ep_1", "msg_1", 1, b""),
        None
    );
}

#[test]
fn base64_is_read_padded_or_not_and_nothing_else() {
    assert!(public_key_bytes(PUBLIC_KEY.trim_end_matches('=')).is_some());
    assert!(public_key_bytes(&format!("{PUBLIC_KEY}==")).is_none());
    assert!(public_key_bytes("whpk_uWKK13PfwqyOgrqT0OrWKcS2\nuVD7e89+oUKnkoPjx7w=").is_none());
    assert!(secret_bytes("whsec_not base64!").is_none());
}

/// The headers of a delivery signed with SECRET at a time, with a header of another kind.
fn signed(timestamp: i64) -> Vec<(&'static str, String)> {
    vec![
        ("Content-Type", "application/json".to_owned()),
        ("Webhook-Id", "msg_1".to_owned()),
        (WEBHOOK_TIMESTAMP, timestamp.to_string()),
        (
            WEBHOOK_SIGNATURE,
            symmetric_signature(SECRET, "msg_1", timestamp, b"{}").unwrap(),
        ),
    ]
}

fn with_secret() -> WebhookVerifying {
    WebhookVerifying {
        secrets: vec![SECRET.to_owned()],
        ..WebhookVerifying::default()
    }
}

#[test]
fn verifying_checks_the_clock_and_the_tolerance() {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let fresh = verify_webhook(signed(now as i64), b"{}", &with_secret()).unwrap();
    assert_eq!(fresh.secret.as_deref(), Some(SECRET));
    assert_eq!(
        verify_webhook(signed(1000), b"{}", &with_secret()),
        Err(WebhookError::TooOld)
    );
    let unchecked = WebhookVerifying {
        skip_timestamp_check: true,
        ..with_secret()
    };
    assert!(verify_webhook(signed(1000), b"{}", &unchecked).is_ok());
    let tight = WebhookVerifying {
        tolerance: Some(Duration::from_secs(10)),
        now: Some(UNIX_EPOCH + Duration::from_secs(1011)),
        ..with_secret()
    };
    assert_eq!(
        verify_webhook(signed(1000), b"{}", &tight),
        Err(WebhookError::TooOld)
    );
    // A clock before the epoch counts as the epoch.
    let early = WebhookVerifying {
        now: UNIX_EPOCH.checked_sub(Duration::from_secs(1)),
        ..with_secret()
    };
    assert_eq!(
        verify_webhook(signed(1000), b"{}", &early),
        Err(WebhookError::TooNew)
    );
}

#[test]
fn verifying_refuses_what_it_cannot_read() {
    let mut headers = signed(1000);
    headers[2].1 = "99999999999999999999".to_owned();
    assert_eq!(
        verify_webhook(headers, b"{}", &with_secret()),
        Err(WebhookError::InvalidHeaders)
    );
    let mut headers = signed(1000);
    headers[1].1 = String::new();
    assert_eq!(
        verify_webhook(headers, b"{}", &with_secret()),
        Err(WebhookError::MissingHeaders)
    );
}

#[test]
fn keys_that_do_not_read_are_skipped_and_v2a_needs_an_endpoint_id() {
    let signature = asymmetric_signature(SECRET_KEY, "ep_1", "msg_1", 1000, b"{}").unwrap();
    let headers = [
        (WEBHOOK_ID, "msg_1"),
        (WEBHOOK_TIMESTAMP, "1000"),
        (WEBHOOK_SIGNATURE, signature.as_str()),
    ];
    let mut verifying = WebhookVerifying {
        secrets: vec!["whsec_".to_owned()],
        public_keys: vec!["whpk_".to_owned(), PUBLIC_KEY.to_owned()],
        skip_timestamp_check: true,
        ..WebhookVerifying::default()
    };
    assert_eq!(
        verify_webhook(headers, b"{}", &verifying),
        Err(WebhookError::NoMatch)
    );
    verifying.endpoint_id = Some("ep_1".to_owned());
    assert_eq!(
        verify_webhook(headers, b"{}", &verifying).map(|verified| verified.secret),
        Ok(None)
    );
}

#[test]
fn a_challenge_needs_a_key_that_reads() {
    for key in [
        EndpointKey::Secret("whsec_".to_owned()),
        EndpointKey::PublicKey {
            public_key: "whpk_".to_owned(),
            endpoint_id: "ep_1".to_owned(),
        },
        EndpointKey::PublicKey {
            public_key: PUBLIC_KEY.to_owned(),
            endpoint_id: "ep.1".to_owned(),
        },
    ] {
        assert_eq!(challenge_response(&key, "challenge"), None, "{key:?}");
    }
    let response =
        challenge_response(&EndpointKey::Secret(SECRET.to_owned()), "challenge").unwrap();
    let keys = [
        EndpointKey::Secret("whsec_".to_owned()),
        EndpointKey::Secret(SECRET.to_owned()),
    ];
    assert!(verify_challenge_response(&keys, "challenge", &response));
}
