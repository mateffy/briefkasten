//! The stream over a WebSocket: subprotocol `briefkasten.v1`, the token in the `Authorization`
//! header, `?since=` to resume, the text `ping` as its keep-alive (never a ping frame: on
//! Cloudflare the text is answered without waking the gateway's Durable Object, a frame wakes
//! it), and receipts sent on the socket.

use std::sync::Arc;
use std::time::Duration;

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use reqwest::header::{HeaderValue, SEC_WEBSOCKET_PROTOCOL};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use crate::Transport;
use crate::error::{Error, ErrorCode};
use crate::protocol::{
    CLOSE_DELETED, CLOSE_RECEIPTS_REQUIRED, CLOSE_SUSPENDED, ClientMessage, Item, WS_PING, WS_PONG,
    WS_PROTOCOL, decode_ws,
};
use crate::receipts::Sender;
use crate::stream::{Connection, Stream, is_final, refusal_of};
use crate::tls::Socket;

type Sink = Arc<Mutex<SplitSink<Socket, Message>>>;

/// One connection over a WebSocket.
pub(crate) struct WebSocketConnection {
    read: SplitStream<Socket>,
    sink: Sink,
    pings: JoinHandle<()>,
}

/// The refusal a close code means, for those that end the stream.
fn closed_for_good(code: u16) -> Option<Error> {
    match code {
        CLOSE_RECEIPTS_REQUIRED => Some(Error::api(
            ErrorCode::ReceiptsRequired,
            "the gateway refused the stream: the subscriber uses delivery receipts",
        )),
        CLOSE_SUSPENDED => Some(Error::api(
            ErrorCode::TenantSuspended,
            "the gateway ended the stream: the tenant was suspended",
        )),
        CLOSE_DELETED => Some(Error::api(
            ErrorCode::NotFound,
            "the gateway ended the stream: the tenant was deleted",
        )),
        _ => None,
    }
}

impl WebSocketConnection {
    /// The next item; `None` when the connection ended, or the refusal a close code means.
    pub(crate) async fn next(&mut self) -> Result<Option<Item>, Error> {
        while let Some(Ok(message)) = self.read.next().await {
            match message {
                Message::Text(text) if text.as_str() != WS_PONG => {
                    if let Some(item) = decode_ws(text.as_str()) {
                        return Ok(Some(item));
                    }
                }
                // The connection is over at its close frame: no wait for the server to drop it.
                Message::Close(frame) => {
                    let code = frame.map(|frame| u16::from(frame.code));
                    return code.and_then(closed_for_good).map_or(Ok(None), Err);
                }
                _ => {}
            }
        }
        Ok(None)
    }

    /// Sends a message on the socket, for the outbox.
    fn sender(&self) -> Sender {
        let sink = self.sink.clone();
        Arc::new(move |message: ClientMessage| {
            let sink = sink.clone();
            let text = serde_json::to_string(&message).expect("a client message is JSON");
            Box::pin(async move {
                sink.lock()
                    .await
                    .send(Message::Text(text.into()))
                    .await
                    .map_err(Error::transport)
            })
        })
    }

    /// Stops the pings and closes the socket.
    pub(crate) async fn close(self) {
        self.pings.abort();
        let _ = self.sink.lock().await.close().await;
    }
}

impl Drop for WebSocketConnection {
    fn drop(&mut self) {
        self.pings.abort();
    }
}

/// Says the text `ping` every `every`, until aborted.
async fn pings(sink: Sink, every: Duration) {
    loop {
        tokio::time::sleep(every).await;
        let _ = sink.lock().await.send(Message::Text(WS_PING.into())).await;
    }
}

impl Stream {
    /// The stream's WebSocket URL, resuming after the last event.
    fn websocket_url(&self) -> String {
        let mut url = self.stream_url();
        let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
        url.set_scheme(scheme)
            .expect("ws and wss replace http and https");
        if let Some(last) = &self.last {
            url.query_pairs_mut().append_pair("since", last);
        }
        url.into()
    }

    /// Opens the stream over a WebSocket: the connection, `None` after a failure (reported),
    /// or the refusal that ends the stream. A WebSocket that does not open is followed by the
    /// probe.
    pub(crate) async fn open_websocket(&mut self) -> Result<Option<Connection>, Error> {
        let mut request = self
            .websocket_url()
            .into_client_request()
            .expect("the stream's URL is a WebSocket request");
        request.headers_mut().extend(self.config.headers.clone());
        request.headers_mut().insert(
            SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static(WS_PROTOCOL),
        );
        let socket = match self.config.transports.open(request).await {
            Ok(socket) => socket,
            Err(failure) => return self.probe(Error::transport(failure)).await,
        };
        self.opened();
        let (sink, read) = socket.split();
        let sink = Arc::new(Mutex::new(sink));
        let connection = WebSocketConnection {
            read,
            pings: tokio::spawn(pings(sink.clone(), self.config.ping)),
            sink,
        };
        if self.config.receipts {
            self.outbox.attach(connection.sender());
        }
        Ok(Some(Connection::WebSocket(connection)))
    }

    /// Asks over HTTP why a WebSocket did not open: a refusal for good ends the stream, another
    /// refusal is reported. With `auto`, a gateway that serves the stream over HTTP is read over
    /// SSE from then on; otherwise the WebSocket's failure is reported.
    async fn probe(&mut self, failure: Error) -> Result<Option<Connection>, Error> {
        if let Ok(response) = self.request().send().await {
            let status = response.status().as_u16();
            if !response.status().is_success() {
                let refusal = refusal_of(response).await;
                if is_final(status, &refusal) {
                    return Err(refusal);
                }
                self.report(&refusal);
                return Ok(None);
            }
            if self.config.transport == Transport::Auto {
                self.using = Transport::Sse;
                return Ok(None);
            }
        }
        self.report(&failure);
        Ok(None)
    }
}

#[cfg(test)]
#[path = "websocket_test.rs"]
mod tests;
