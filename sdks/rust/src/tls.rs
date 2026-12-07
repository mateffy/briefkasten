//! The HTTP client and the WebSocket's TLS, made from one configuration so both trust the same
//! roots: rustls with the webpki roots (feature `rustls`) and/or the platform's (feature
//! `rustls-native-roots`), else the platform's own TLS (feature `native-tls`), else none (only
//! `http://` gateways).

use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::handshake::client::Request;
use tokio_tungstenite::{Connector, MaybeTlsStream, WebSocketStream, tungstenite};

/// A WebSocket to the gateway.
pub(crate) type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// What the stream's requests and WebSockets travel with.
#[derive(Clone)]
pub(crate) struct Transports {
    /// The stream over SSE, the probe and the receipts POSTs. No timeout: a stream is
    /// long-lived.
    pub http: reqwest::Client,
    /// The WebSocket's TLS; `None` is tokio-tungstenite's own (plain, or native-tls).
    #[cfg_attr(
        not(any(
            feature = "rustls",
            feature = "rustls-native-roots",
            feature = "native-tls"
        )),
        allow(dead_code, reason = "without TLS a WebSocket is plain")
    )]
    pub websocket: Option<Connector>,
}

impl Transports {
    pub(crate) fn new() -> Self {
        let builder = reqwest::Client::builder();
        #[cfg(any(feature = "rustls", feature = "rustls-native-roots"))]
        let (builder, websocket) = {
            let config = rustls_config();
            (
                builder.tls_backend_preconfigured((*config).clone()),
                Some(Connector::Rustls(config)),
            )
        };
        #[cfg(not(any(feature = "rustls", feature = "rustls-native-roots")))]
        let websocket = None;
        Transports {
            http: builder.build().expect("the HTTP client builds"),
            websocket,
        }
    }
}

impl Transports {
    /// Opens a WebSocket, with the TLS the HTTP client has.
    pub(crate) async fn open(&self, request: Request) -> Result<Socket, tungstenite::Error> {
        #[cfg(any(
            feature = "rustls",
            feature = "rustls-native-roots",
            feature = "native-tls"
        ))]
        let opened = tokio_tungstenite::connect_async_tls_with_config(
            request,
            None,
            false,
            self.websocket.clone(),
        )
        .await;
        #[cfg(not(any(
            feature = "rustls",
            feature = "rustls-native-roots",
            feature = "native-tls"
        )))]
        let opened = tokio_tungstenite::connect_async_with_config(request, None, false).await;
        opened.map(|(socket, _)| socket)
    }
}

/// Whether this build can reach a gateway over this scheme.
pub(crate) fn supports(scheme: &str) -> bool {
    scheme == "http"
        || (cfg!(any(
            feature = "rustls",
            feature = "rustls-native-roots",
            feature = "native-tls"
        )) && scheme == "https")
}

/// rustls with aws-lc-rs (its default provider), trusting the roots the features name.
#[cfg(any(feature = "rustls", feature = "rustls-native-roots"))]
fn rustls_config() -> std::sync::Arc<rustls::ClientConfig> {
    let mut roots = rustls::RootCertStore::empty();
    #[cfg(feature = "rustls")]
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    #[cfg(feature = "rustls-native-roots")]
    for cert in rustls_native_certs::load_native_certs().certs {
        // A certificate rustls cannot read is not trusted.
        let _ = roots.add(cert);
    }
    let provider = std::sync::Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    std::sync::Arc::new(
        rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("aws-lc-rs supports the default protocol versions")
            .with_root_certificates(roots)
            .with_no_client_auth(),
    )
}

#[cfg(test)]
#[path = "tls_test.rs"]
mod tests;
