use super::*;

#[test]
fn http_is_always_supported_and_https_with_a_tls_feature() {
    assert!(supports("http"));
    let tls = cfg!(any(
        feature = "rustls",
        feature = "rustls-native-roots",
        feature = "native-tls"
    ));
    assert_eq!(supports("https"), tls);
    assert!(!supports("ftp"));
}

#[cfg(any(feature = "rustls", feature = "rustls-native-roots"))]
#[test]
fn the_websocket_shares_the_rustls_configuration() {
    let transports = Transports::new();
    assert!(matches!(transports.websocket, Some(Connector::Rustls(_))));
}

#[cfg(not(any(feature = "rustls", feature = "rustls-native-roots")))]
#[test]
fn without_rustls_the_websocket_uses_its_own_tls() {
    assert!(Transports::new().websocket.is_none());
}
