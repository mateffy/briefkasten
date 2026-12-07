//! The client side of the event stream, over either transport. It reconnects with a jittered,
//! doubling backoff when the connection drops or is refused, and resumes after the last event
//! it handed on (`Last-Event-ID` on SSE, `?since=` on a WebSocket). A refused token (401, 403)
//! or receipts required ends it with an [`Error::Api`]; so does a WebSocket the gateway closes
//! because its tenant was suspended or deleted. Every other failure goes to `on_error` and is
//! retried.

use std::sync::Arc;
use std::time::Duration;

use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderValue};
use url::Url;

use crate::Transport;
use crate::error::{Error, ErrorCode, api_error_of};
use crate::protocol::{ClientMessage, Item, RECEIPTS_SUFFIX, ReceiptsPost};
use crate::receipts::{OnError, Outbox, Sender};
use crate::sse::SseConnection;
use crate::tls::Transports;
use crate::websocket::WebSocketConnection;

/// The longest wait between two attempts.
pub(crate) const MAX_RECONNECT_DELAY: Duration = Duration::from_secs(30);
/// How much of a refusal's body is read for its error.
const MAX_REFUSAL_BYTES: usize = 64 << 10;

/// A random number in [0, 1).
pub(crate) type Random = Arc<dyn Fn() -> f64 + Send + Sync>;

/// What a stream needs: the URL and what goes on it, how it travels, and its callbacks.
pub(crate) struct StreamConfig {
    /// The stream URL with its filters and project, without the delivery parameters.
    pub url: Url,
    /// What every request carries: the User-Agent and the token.
    pub headers: HeaderMap,
    pub transport: Transport,
    pub since: Option<String>,
    pub instance: Option<String>,
    pub delay: Duration,
    pub random: Random,
    pub ping: Duration,
    pub transports: Transports,
    pub receipts: bool,
    pub prefetch: Option<u32>,
    pub on_error: OnError,
    pub on_open: Option<Arc<dyn Fn() + Send + Sync>>,
}

/// What a stream carries next: an item, or the refusal that ends it.
pub(crate) type Next = Result<Item, Error>;

/// The connection that is open.
pub(crate) enum Connection {
    WebSocket(WebSocketConnection),
    Sse(SseConnection),
}

/// One stream's state across its connections.
pub(crate) struct Stream {
    pub(crate) config: Arc<StreamConfig>,
    pub(crate) outbox: Outbox,
    /// The last event handed on: where the next connection resumes.
    pub(crate) last: Option<String>,
    /// The instance, given or named by the gateway's hello: kept by every later connection.
    pub(crate) instance: Option<String>,
    /// The next pause before an attempt.
    pub(crate) wait: Duration,
    /// The transport in use: `auto` falls back to SSE for good.
    pub(crate) using: Transport,
    connection: Option<Connection>,
    /// Whether the next attempt waits first: every one but the first.
    retrying: bool,
}

/// A reconnect's pause: a random part of the backoff, from half of it to all of it, so instances
/// that lost the gateway at once do not come back at once.
pub(crate) fn jittered(delay: Duration, random: f64) -> Duration {
    delay / 2 + (delay / 2).mul_f64(random)
}

impl Stream {
    pub(crate) fn new(config: StreamConfig, outbox: Outbox) -> Self {
        Stream {
            last: config.since.clone(),
            instance: config.instance.clone(),
            wait: config.delay,
            using: config.transport,
            config: Arc::new(config),
            outbox,
            connection: None,
            retrying: false,
        }
    }

    /// The next item, connection after connection, or the refusal that ends the stream.
    pub(crate) async fn next(&mut self) -> Next {
        loop {
            if let Some(connection) = &mut self.connection {
                let read = match connection {
                    Connection::WebSocket(websocket) => websocket.next().await,
                    Connection::Sse(sse) => sse.next().await,
                };
                match read {
                    Ok(Some(item)) => {
                        self.note(&item);
                        return Ok(item);
                    }
                    Ok(None) => self.close().await,
                    Err(refusal) => {
                        self.close().await;
                        return Err(refusal);
                    }
                }
                continue;
            }
            if self.retrying {
                tokio::time::sleep(jittered(self.wait, (self.config.random)())).await;
                self.wait = (self.wait * 2).min(MAX_RECONNECT_DELAY);
            }
            self.retrying = true;
            let opened = match self.using {
                Transport::Sse => self.open_sse().await,
                _ => self.open_websocket().await,
            };
            match opened {
                Ok(connection) => self.connection = connection,
                Err(refusal) => return Err(refusal),
            }
        }
    }

    /// Keeps what an item says about the next connections: the last event, the instance the
    /// gateway named, and (on SSE) where the receipts go.
    fn note(&mut self, item: &Item) {
        match item {
            Item::Event(event, _) => self.last = Some(event.id.clone()),
            Item::Hello(hello) => {
                self.instance.get_or_insert_with(|| hello.instance.clone());
                if let Some(Connection::Sse(sse)) = &mut self.connection
                    && !sse.posting
                    && self.config.receipts
                {
                    sse.posting = true;
                    self.outbox.attach(self.post(&hello.instance));
                }
            }
            _ => {}
        }
    }

    /// A connection opened: the backoff starts again.
    pub(crate) fn opened(&mut self) {
        self.wait = self.config.delay;
        if let Some(on_open) = &self.config.on_open {
            on_open();
        }
    }

    /// Closes the connection that is open, if one is.
    pub(crate) async fn close(&mut self) {
        match self.connection.take() {
            Some(Connection::WebSocket(websocket)) => websocket.close().await,
            Some(Connection::Sse(sse)) => drop(sse),
            None => return,
        }
        self.outbox.detach();
    }

    /// Reports an error the stream goes on after.
    pub(crate) fn report(&self, error: &Error) {
        (self.config.on_error)(error);
    }

    /// The stream URL with its delivery parameters: the instance, receipts declared, a
    /// prefetch.
    pub(crate) fn stream_url(&self) -> Url {
        let mut url = self.config.url.clone();
        {
            let mut query = url.query_pairs_mut();
            if let Some(instance) = &self.instance {
                query.append_pair("instance", instance);
            }
            if self.config.receipts {
                query.append_pair("receipts", "1");
            }
            if let Some(prefetch) = self.config.prefetch {
                query.append_pair("prefetch", &prefetch.to_string());
            }
        }
        if url.query() == Some("") {
            url.set_query(None);
        }
        url
    }

    /// The stream's request over HTTP (SSE, and the probe of a WebSocket that did not open),
    /// resuming after the last event.
    pub(crate) fn request(&self) -> reqwest::RequestBuilder {
        let mut headers = self.config.headers.clone();
        headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
        if let Some(last) = &self.last
            && let Ok(last) = HeaderValue::from_str(last)
        {
            headers.insert("last-event-id", last);
        }
        self.config
            .transports
            .http
            .get(self.stream_url())
            .headers(headers)
    }

    /// Sends receipts over SSE: a POST to the stream's `/receipts`, with the instance, one
    /// message each.
    pub(crate) fn post(&self, instance: &str) -> Sender {
        let mut url = self.config.url.clone();
        url.set_query(None);
        url.set_path(&format!(
            "{}{RECEIPTS_SUFFIX}",
            url.path().trim_end_matches('/')
        ));
        let instance = instance.to_owned();
        let http = self.config.transports.http.clone();
        let mut headers = self.config.headers.clone();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        Arc::new(move |message: ClientMessage| {
            let body = serde_json::to_vec(&ReceiptsPost {
                instance: &instance,
                messages: [&message],
            })
            .expect("a receipts POST is JSON");
            let request = http.post(url.clone()).headers(headers.clone()).body(body);
            Box::pin(async move {
                let response = request.send().await.map_err(Error::transport)?;
                if !response.status().is_success() {
                    return Err(refusal_of(response).await);
                }
                let _ = response.bytes().await;
                Ok(())
            })
        })
    }
}

/// The error a refused answer names: its body's code, else its status's.
pub(crate) async fn refusal_of(mut response: reqwest::Response) -> Error {
    let status = response.status().as_u16();
    let mut body = Vec::new();
    while body.len() < MAX_REFUSAL_BYTES {
        match response.chunk().await {
            Ok(Some(chunk)) => body.extend_from_slice(&chunk),
            _ => break,
        }
    }
    body.truncate(MAX_REFUSAL_BYTES);
    api_error_of(status, &body)
}

/// Whether a refusal ends the stream for good: a refused token, or receipts not declared.
pub(crate) fn is_final(status: u16, refusal: &Error) -> bool {
    status == 401 || status == 403 || refusal.code() == Some(ErrorCode::ReceiptsRequired)
}

#[cfg(test)]
#[path = "stream_test.rs"]
mod tests;
