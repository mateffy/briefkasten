use super::*;

#[test]
fn the_user_agent_names_the_library_its_version_and_protocol() {
    assert_eq!(
        USER_AGENT,
        format!("briefkasten-rust/{VERSION} (protocol {PROTOCOL_VERSION})")
    );
}
