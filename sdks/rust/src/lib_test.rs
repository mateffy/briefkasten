use super::*;

#[test]
fn the_user_agent_names_the_library_its_version_and_protocol() {
    assert_eq!(
        USER_AGENT,
        format!("briefkasten-rust/{VERSION} (protocol {PROTOCOL_VERSION})")
    );
}

#[test]
fn the_version_is_0_dot_the_protocols_minor() {
    let (_, minor) = PROTOCOL_VERSION.split_once('.').unwrap();
    let mut parts = VERSION.split('.');
    assert_eq!(parts.next(), Some("0"));
    assert_eq!(parts.next(), Some(minor));
}
