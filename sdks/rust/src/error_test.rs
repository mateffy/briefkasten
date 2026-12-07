use super::*;

#[test]
fn every_code_has_its_name_and_status() {
    for (code, name, status) in CODES {
        assert_eq!(code.as_str(), name);
        assert_eq!(code.status(), status);
        assert_eq!(code.to_string(), name);
        assert_eq!(ErrorCode::from_name(name), Some(code));
    }
    assert_eq!(ErrorCode::from_name("nope"), None);
}

#[test]
fn a_status_names_its_first_code_else_bad_request() {
    assert_eq!(ErrorCode::of_status(400), ErrorCode::BadRequest);
    assert_eq!(ErrorCode::of_status(401), ErrorCode::Unauthorized);
    assert_eq!(ErrorCode::of_status(403), ErrorCode::Forbidden);
    assert_eq!(ErrorCode::of_status(404), ErrorCode::NotFound);
    assert_eq!(ErrorCode::of_status(409), ErrorCode::Conflict);
    assert_eq!(ErrorCode::of_status(413), ErrorCode::TooLarge);
    assert_eq!(ErrorCode::of_status(429), ErrorCode::RateLimited);
    assert_eq!(ErrorCode::of_status(501), ErrorCode::Unavailable);
    assert_eq!(ErrorCode::of_status(503), ErrorCode::BadRequest);
}

#[test]
fn an_error_body_names_its_code_message_and_details() {
    let error = api_error_of(
        403,
        br#"{"error":{"code":"tenant_suspended","message":"suspended","details":{"at":1}}}"#,
    );
    let Error::Api {
        code,
        message,
        status,
        details,
    } = &error
    else {
        panic!("an api error")
    };
    assert_eq!(*code, ErrorCode::TenantSuspended);
    assert_eq!(message, "suspended");
    assert_eq!(*status, 403);
    assert_eq!(details, &Some(serde_json::json!({ "at": 1 })));
    assert_eq!(error.code(), Some(ErrorCode::TenantSuspended));
    assert_eq!(
        error.to_string(),
        "briefkasten: tenant_suspended: suspended"
    );
}

#[test]
fn a_body_without_a_known_code_takes_its_status() {
    let error = api_error_of(503, br#"{"error":{"code":"teapot"}}"#);
    assert!(matches!(
        error,
        Error::Api { code: ErrorCode::BadRequest, status: 503, ref message, details: None } if message == "HTTP 503"
    ));
    let error = api_error_of(401, b"not json");
    assert_eq!(error.code(), Some(ErrorCode::Unauthorized));
}

#[test]
fn errors_say_what_they_are() {
    let transport = Error::transport(std::io::Error::other("refused"));
    assert_eq!(transport.to_string(), "briefkasten: refused");
    assert_eq!(transport.code(), None);
    assert!(std::error::Error::source(&transport).is_some());
    assert_eq!(
        Error::Handler(HandlerError::msg("boom")).to_string(),
        "boom"
    );
    assert_eq!(Error::Log("a line".into()).to_string(), "a line");
    let api = Error::api(ErrorCode::NotFound, "gone");
    assert!(matches!(api, Error::Api { status: 404, .. }));
}

#[derive(Debug, thiserror::Error)]
#[error("outer")]
struct Outer(#[source] std::io::Error);

#[test]
fn a_handler_error_keeps_its_type_name_and_chain() {
    let error = HandlerError::from(Outer(std::io::Error::other("inner")));
    assert_eq!(error.type_name(), Some("briefkasten::error::tests::Outer"));
    assert_eq!(error.to_string(), "outer");
    assert_eq!(
        format!("{error:?}"),
        "Outer(Custom { kind: Other, error: \"inner\" })"
    );
    assert_eq!(error.chain(), "inner");
    assert!(error.find::<std::io::Error>().is_some());
    assert!(error.find::<AlreadyRunning>().is_none());
    assert_eq!(error.get_ref().to_string(), "outer");
}

#[test]
fn a_message_or_a_boxed_error_has_no_type_until_one_is_given() {
    let message = HandlerError::msg("plain");
    assert_eq!(message.type_name(), None);
    assert_eq!(message.chain(), "");
    assert_eq!(format!("{message:?}"), "Message(\"plain\")");
    let boxed = HandlerError::from_boxed("boxed".into());
    assert_eq!(boxed.type_name(), None);
    assert_eq!(boxed.with_type("Named").type_name(), Some("Named"));
}

#[test]
fn already_running_and_receipt_failure_say_what_they_are() {
    let running = AlreadyRunning {
        key: "evt_1".into(),
        remaining: Duration::from_secs(1),
    };
    assert_eq!(running.to_string(), "evt_1 is running elsewhere");
    let failure = ReceiptFailure {
        receipt: ReceiptError {
            message: "exit 2".into(),
            kind: None,
            stack: None,
        },
    };
    assert_eq!(failure.to_string(), "exit 2");
}
