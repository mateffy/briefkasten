//! The stream over server-sent events: `GET <stream>` with `Accept: text/event-stream`, resumed
//! with `Last-Event-ID`; receipts go back in POSTs. Frames are parsed as the gateway writes them;
//! comments and unreadable frames are skipped.

use futures_util::StreamExt;
use futures_util::stream::BoxStream;

use crate::error::Error;
use crate::protocol::{Item, decode_sse};
use crate::stream::{Connection, Stream, is_final, refusal_of};

/// A body's bytes, as they come.
type Body = BoxStream<'static, Result<Vec<u8>, ()>>;

/// Reads SSE frames from a body.
pub(crate) struct SseReader {
    body: Body,
    buffer: Vec<u8>,
    frame: Vec<String>,
}

impl SseReader {
    pub(crate) fn new(body: Body) -> Self {
        SseReader {
            body,
            buffer: Vec::new(),
            frame: Vec::new(),
        }
    }

    /// The next readable frame's item; `None` when the body ended (a frame cut off by the end
    /// is not one).
    pub(crate) async fn next(&mut self) -> Option<Item> {
        loop {
            while let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = self.buffer.drain(..=end).collect();
                let line = String::from_utf8_lossy(&line[..end]);
                let line = line.strip_suffix('\r').unwrap_or(&line);
                if !line.is_empty() {
                    self.frame.push(line.to_owned());
                    continue;
                }
                let frame = std::mem::take(&mut self.frame);
                if let Some(item) = decode_sse(&frame) {
                    return Some(item);
                }
            }
            self.buffer.extend(self.body.next().await?.ok()?);
        }
    }
}

/// One connection over SSE.
pub(crate) struct SseConnection {
    reader: SseReader,
    /// Whether receipts are posted for it: from the start with a known instance, else from the
    /// hello on.
    pub(crate) posting: bool,
}

impl SseConnection {
    /// The next item; `None` when the body ended.
    pub(crate) async fn next(&mut self) -> Result<Option<Item>, Error> {
        Ok(self.reader.next().await)
    }
}

impl Stream {
    /// Opens the stream over SSE: the connection, `None` after a failure (reported), or the
    /// refusal that ends the stream.
    pub(crate) async fn open_sse(&mut self) -> Result<Option<Connection>, Error> {
        let response = match self.request().send().await {
            Ok(response) => response,
            Err(error) => {
                self.report(&Error::transport(error));
                return Ok(None);
            }
        };
        let status = response.status().as_u16();
        if !response.status().is_success() {
            let refusal = refusal_of(response).await;
            if is_final(status, &refusal) {
                return Err(refusal);
            }
            self.report(&refusal);
            return Ok(None);
        }
        self.opened();
        let posting = self.instance.is_some();
        if let Some(instance) = &self.instance {
            self.outbox.attach(self.post(instance));
        }
        let body = response
            .bytes_stream()
            .map(|chunk| chunk.map(Vec::from).map_err(drop))
            .boxed();
        Ok(Some(Connection::Sse(SseConnection {
            reader: SseReader::new(body),
            posting,
        })))
    }
}

#[cfg(test)]
#[path = "sse_test.rs"]
mod tests;
