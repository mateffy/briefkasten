//! A scripted gateway for the unit tests: it hands each request to the test, which answers it
//! over plain HTTP, as an SSE stream, or by opening a WebSocket.

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::Role;

/// A gateway on a local port.
pub(crate) struct Fake {
    pub(crate) url: String,
    requests: mpsc::UnboundedReceiver<Request>,
}

/// One request, read up to its head.
pub(crate) struct Request {
    pub(crate) method: String,
    pub(crate) target: String,
    headers: Vec<(String, String)>,
    stream: TcpStream,
    rest: Vec<u8>,
}

impl Fake {
    pub(crate) async fn start() -> Fake {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (sender, requests) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let sender = sender.clone();
                tokio::spawn(async move {
                    if let Some(request) = Request::read(stream).await {
                        let _ = sender.send(request);
                    }
                });
            }
        });
        Fake { url, requests }
    }

    /// The next request, within five seconds.
    pub(crate) async fn next(&mut self) -> Request {
        tokio::time::timeout(Duration::from_secs(5), self.requests.recv())
            .await
            .expect("a request within five seconds")
            .unwrap()
    }
}

impl Request {
    async fn read(mut stream: TcpStream) -> Option<Request> {
        let mut buffer = Vec::new();
        let end = loop {
            let mut chunk = [0u8; 4096];
            let read = stream.read(&mut chunk).await.ok()?;
            if read == 0 {
                return None;
            }
            buffer.extend_from_slice(&chunk[..read]);
            if let Some(end) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                break end;
            }
        };
        let head = String::from_utf8_lossy(&buffer[..end]).into_owned();
        let rest = buffer[end + 4..].to_vec();
        let mut lines = head.lines();
        let mut first = lines.next()?.split(' ');
        let method = first.next()?.to_owned();
        let target = first.next()?.to_owned();
        let headers = lines
            .filter_map(|line| line.split_once(": "))
            .map(|(name, value)| (name.to_ascii_lowercase(), value.to_owned()))
            .collect();
        Some(Request {
            method,
            target,
            headers,
            stream,
            rest,
        })
    }

    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(each, _)| each == name)
            .map(|(_, value)| value.as_str())
    }

    /// The body, by its content length.
    pub(crate) async fn body(&mut self) -> String {
        let length: usize = self.header("content-length").unwrap().parse().unwrap();
        while self.rest.len() < length {
            let mut chunk = [0u8; 4096];
            let read = self.stream.read(&mut chunk).await.unwrap();
            self.rest.extend_from_slice(&chunk[..read]);
        }
        String::from_utf8(self.rest.clone()).unwrap()
    }

    /// Answers with a status and a body, and closes.
    pub(crate) async fn respond(mut self, status: u16, body: &str) {
        let answer = format!(
            "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = self.stream.write_all(answer.as_bytes()).await;
        let _ = self.stream.shutdown().await;
    }

    /// Answers 200 as an event stream; what the test writes then is the body.
    pub(crate) async fn sse(mut self) -> TcpStream {
        self.stream
            .write_all(
                b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n",
            )
            .await
            .unwrap();
        self.stream
    }

    /// Opens a WebSocket with the briefkasten subprotocol.
    pub(crate) async fn websocket(mut self) -> WebSocketStream<TcpStream> {
        let key = derive_accept_key(self.header("sec-websocket-key").unwrap().as_bytes());
        let answer = format!(
            "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: {key}\r\nsec-websocket-protocol: briefkasten.v1\r\n\r\n"
        );
        self.stream.write_all(answer.as_bytes()).await.unwrap();
        WebSocketStream::from_raw_socket(self.stream, Role::Server, None).await
    }
}

/// The errors a client reported.
#[derive(Clone, Default)]
pub(crate) struct Errors(pub(crate) std::sync::Arc<std::sync::Mutex<Vec<crate::Error>>>);

impl Errors {
    pub(crate) fn on_error(&self) -> crate::receipts::OnError {
        let errors = self.0.clone();
        std::sync::Arc::new(move |error: &crate::Error| errors.lock().unwrap().push(error.clone()))
    }

    pub(crate) fn codes(&self) -> Vec<Option<crate::ErrorCode>> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .map(crate::Error::code)
            .collect()
    }
}

/// A stream's configuration for the gateway at `base`: no waits to speak of, a test token.
pub(crate) fn config(
    base: &str,
    transport: crate::Transport,
    errors: &Errors,
) -> crate::stream::StreamConfig {
    use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue, USER_AGENT};
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static(crate::USER_AGENT));
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_static("Bearer bk_sub_test"),
    );
    crate::stream::StreamConfig {
        url: url::Url::parse(&format!("{base}/api/v1/stream")).unwrap(),
        headers,
        transport,
        since: None,
        instance: None,
        delay: Duration::from_millis(10),
        random: std::sync::Arc::new(|| 0.0),
        ping: Duration::from_secs(30),
        transports: crate::tls::Transports::new(),
        receipts: false,
        prefetch: None,
        on_error: errors.on_error(),
        on_open: None,
    }
}

/// An event's JSON.
pub(crate) fn event(id: &str) -> serde_json::Value {
    serde_json::json!({
        "id": id, "tenant": "t", "project": "shop", "adapter": "ci", "source": "ci",
        "target": "acme/shop", "event": "deploy.started", "at": "", "body": {}
    })
}

/// A hello with receipts.
pub(crate) fn hello(instance: &str) -> serde_json::Value {
    serde_json::json!({
        "type": "hello", "instance": instance, "subscriber": "workers", "mode": "one",
        "receipts": { "timeoutMs": 60000, "errors": true, "retryMs": 10000 }, "prefetch": null
    })
}

/// Writes one SSE frame.
pub(crate) async fn frame(stream: &mut TcpStream, name: &str, data: &serde_json::Value) {
    stream
        .write_all(format!("event: {name}\ndata: {data}\n\n").as_bytes())
        .await
        .unwrap();
}

/// A port nothing listens on.
pub(crate) async fn closed_port() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    url
}
