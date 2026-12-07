//! The low-level stream: [`Client::listen`] yields each event with what settles it.

use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use std::time::Duration;

use futures_util::stream::{BoxStream, Stream as FuturesStream};
use futures_util::{StreamExt, stream};
use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue, USER_AGENT as USER_AGENT_HEADER};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::error::{Error, ErrorCode, HandlerError};
use crate::patterns::{Patterns, address_pattern};
use crate::protocol::{Hello, Item, ReceiptError, STREAM_PATH, is_instance_id};
use crate::receipts::{Delivered, OnError, Outbox, Redact, Tracker};
use crate::stream::{Random, Stream, StreamConfig};
use crate::tls::{Transports, supports};
use crate::{Transport, USER_AGENT};

/// The first wait before a reconnect.
const DEFAULT_RECONNECT_DELAY: Duration = Duration::from_secs(1);
/// How often a WebSocket says the text `ping`.
const DEFAULT_PING: Duration = Duration::from_secs(30);
/// How long a closing client lets the deliveries it handed on be settled.
const DEFAULT_DRAIN: Duration = Duration::from_secs(10);

type OnGap = Arc<dyn Fn(&str) + Send + Sync>;
type OnHello = Arc<dyn Fn(&Hello) + Send + Sync>;
type OnOpen = Arc<dyn Fn() + Send + Sync>;

/// Configures a [`Client`]: [`Client::builder`], the options, then [`ClientBuilder::build`].
#[must_use]
pub struct ClientBuilder {
    url: String,
    token: Option<String>,
    project: Option<String>,
    transport: Option<Transport>,
    since: Option<String>,
    reconnect_delay: Option<Duration>,
    receipts: bool,
    instance: Option<String>,
    prefetch: Option<u32>,
    max_run: Option<Duration>,
    drain: Option<Duration>,
    ping: Option<Duration>,
    redact_error: Option<Redact>,
    on_gap: Option<OnGap>,
    on_hello: Option<OnHello>,
    on_error: Option<OnError>,
    on_open: Option<OnOpen>,
    random: Option<Random>,
}

impl ClientBuilder {
    /// A subscriber (or manage) token, sent as `Authorization: Bearer`; `None` (or empty) for a
    /// gateway that streams without one.
    pub fn token<T: Into<String>>(mut self, token: Option<T>) -> Self {
        self.token = token.map(Into::into);
        self
    }

    /// Only this project's events.
    pub fn project(mut self, project: impl Into<String>) -> Self {
        self.project = Some(project.into());
        self
    }

    /// How the stream travels: [`Transport::Sse`] by default.
    pub fn transport(mut self, transport: Transport) -> Self {
        self.transport = Some(transport);
        self
    }

    /// Resumes after this event id on the first connection; later ones resume after the last
    /// event handed on. A subscriber in mode `one` ignores it: the gateway keeps its place.
    pub fn since(mut self, since: impl Into<String>) -> Self {
        self.since = Some(since.into());
        self
    }

    /// The first pause before a reconnect (one second by default), doubled after each failure
    /// up to 30 seconds, each pause a random time from half of it to all of it.
    pub fn reconnect_delay(mut self, delay: Duration) -> Self {
        self.reconnect_delay = Some(delay);
        self
    }

    /// Takes part in delivery receipts: every delivery is answered done
    /// ([`Delivered::ack`]) or failed ([`Delivered::nack`]).
    pub fn receipts(mut self, receipts: bool) -> Self {
        self.receipts = receipts;
        self
    }

    /// This instance's id (1 to 64 of `A-Z a-z 0-9 . _ -`), stable across restarts for sticky
    /// keys. By default the gateway names one, kept across reconnects.
    pub fn instance(mut self, instance: impl Into<String>) -> Self {
        self.instance = Some(instance.into());
        self
    }

    /// A lower prefetch for this instance than the subscriber's.
    pub fn prefetch(mut self, prefetch: u32) -> Self {
        self.prefetch = Some(prefetch).filter(|prefetch| *prefetch > 0);
        self
    }

    /// Fails a delivery that runs longer ("ran longer than N ms") and cancels its token. By
    /// default ten times the receipts timeout.
    pub fn max_run(mut self, max_run: Duration) -> Self {
        self.max_run = Some(max_run);
        self
    }

    /// How long, on close, the deliveries handed on may still be settled before their tokens
    /// are cancelled and the connection closes: 10 seconds by default; zero does not wait.
    pub fn drain(mut self, drain: Duration) -> Self {
        self.drain = Some(drain);
        self
    }

    /// How often a WebSocket says the text `ping`: 30 seconds by default.
    pub fn ping(mut self, ping: Duration) -> Self {
        self.ping = Some(ping);
        self
    }

    /// Replaces how a failure's error is told in its receipt.
    pub fn redact_error<F>(mut self, redact: F) -> Self
    where
        F: Fn(&HandlerError) -> ReceiptError + Send + Sync + 'static,
    {
        self.redact_error = Some(Arc::new(redact));
        self
    }

    /// Hears that events after `since` were missed: the gateway no longer had them.
    pub fn on_gap<F: Fn(&str) + Send + Sync + 'static>(mut self, on_gap: F) -> Self {
        self.on_gap = Some(Arc::new(on_gap));
        self
    }

    /// Hears what the gateway expects (a subscriber in mode `one` or with receipts).
    pub fn on_hello<F: Fn(&Hello) + Send + Sync + 'static>(mut self, on_hello: F) -> Self {
        self.on_hello = Some(Arc::new(on_hello));
        self
    }

    /// Hears every failure the client goes on after: a connection that failed or was refused
    /// (it tries again), a receipt that could not be sent (it stays owed).
    pub fn on_error<F: Fn(&Error) + Send + Sync + 'static>(mut self, on_error: F) -> Self {
        self.on_error = Some(Arc::new(on_error));
        self
    }

    /// Hears that a connection opened, on every (re)connect.
    pub fn on_open<F: Fn() + Send + Sync + 'static>(mut self, on_open: F) -> Self {
        self.on_open = Some(Arc::new(on_open));
        self
    }

    /// The randomness of the backoff, for tests.
    #[cfg(test)]
    pub(crate) fn random(mut self, random: Random) -> Self {
        self.random = Some(random);
        self
    }

    /// Checks the options and makes the client; it does not connect. An invalid instance, URL
    /// or token is a `bad_request` [`Error::Api`].
    pub fn build(self) -> Result<Client, Error> {
        if let Some(instance) = self.instance.as_deref().filter(|id| !is_instance_id(id)) {
            return Err(Error::api(
                ErrorCode::BadRequest,
                format!("{instance:?} is not an instance: 1–64 of A-Z a-z 0-9 . _ -"),
            ));
        }
        let base = format!("{}{STREAM_PATH}", self.url.trim_end_matches('/'));
        let base = Url::parse(&base)
            .ok()
            .filter(|url| supports(url.scheme()) && url.has_host())
            .ok_or_else(|| {
                Error::api(
                    ErrorCode::BadRequest,
                    format!(
                        "url {:?}: an http or https URL (https needs a TLS feature)",
                        self.url
                    ),
                )
            })?;
        let mut headers = HeaderMap::new();
        headers.insert(USER_AGENT_HEADER, HeaderValue::from_static(USER_AGENT));
        if let Some(token) = self.token.filter(|token| !token.is_empty()) {
            let bearer = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| {
                Error::api(ErrorCode::BadRequest, "the token is not a header value")
            })?;
            headers.insert(AUTHORIZATION, bearer);
        }
        Ok(Client {
            inner: Arc::new(ClientInner {
                base,
                headers,
                transport: self.transport.unwrap_or(Transport::Sse),
                since: self.since,
                project: self.project,
                delay: self.reconnect_delay.unwrap_or(DEFAULT_RECONNECT_DELAY),
                ping: self.ping.unwrap_or(DEFAULT_PING),
                drain: self.drain.unwrap_or(DEFAULT_DRAIN),
                receipts: self.receipts,
                instance: self.instance,
                prefetch: self.prefetch,
                max_run: self.max_run,
                redact_error: self.redact_error,
                on_gap: self.on_gap,
                on_hello: self.on_hello,
                on_error: self.on_error.unwrap_or_else(|| Arc::new(|_| {})),
                on_open: self.on_open,
                random: self.random.unwrap_or_else(|| Arc::new(random)),
                transports: Transports::new(),
            }),
        })
    }
}

/// A random number in [0, 1), from the standard library's random hash keys.
fn random() -> f64 {
    use std::hash::{BuildHasher, Hasher};
    let bits = std::collections::hash_map::RandomState::new()
        .build_hasher()
        .finish();
    (bits >> 11) as f64 / (1u64 << 53) as f64
}

struct ClientInner {
    base: Url,
    headers: HeaderMap,
    transport: Transport,
    since: Option<String>,
    project: Option<String>,
    delay: Duration,
    ping: Duration,
    drain: Duration,
    receipts: bool,
    instance: Option<String>,
    prefetch: Option<u32>,
    max_run: Option<Duration>,
    redact_error: Option<Redact>,
    on_gap: Option<OnGap>,
    on_hello: Option<OnHello>,
    on_error: OnError,
    on_open: Option<OnOpen>,
    random: Random,
    transports: Transports,
}

/// The low-level stream of a gateway: [`Client::listen`] yields each event with what settles
/// it. Most apps use an [`Inbox`](crate::Inbox) instead.
///
/// ```no_run
/// use std::time::Duration;
/// use briefkasten::{Client, Nack};
/// use futures_util::StreamExt;
///
/// # async fn deploy(_: &serde_json::Map<String, serde_json::Value>) -> std::io::Result<()> { Ok(()) }
/// # async fn run() -> Result<(), briefkasten::Error> {
/// let client = Client::builder("https://briefkasten.example")
///     .token(std::env::var("BRIEFKASTEN_TOKEN").ok())
///     .receipts(true)
///     .on_gap(|since| eprintln!("missed events after {since}"))
///     .build()?;
/// let mut stream = client.listen(["ci:deploy.*"]);
/// while let Some(item) = stream.next().await {
///     let delivered = item?; // a final refusal; the others go to on_error
///     match deploy(&delivered.event.body).await {
///         Ok(()) => delivered.ack(),
///         Err(error) => delivered.nack(Nack::retry_in(Duration::from_secs(30)).error(error)),
///     }
/// }
/// # Ok(())
/// # }
/// ```
#[derive(Clone)]
pub struct Client {
    inner: Arc<ClientInner>,
}

impl Client {
    /// A client of the gateway at `url`, e.g. `https://briefkasten.example`, or a tenant's base
    /// on a multi-tenant gateway (`https://briefkasten.example/t/acme`). The stream is
    /// `<url>/api/v1/stream`.
    pub fn builder(url: impl Into<String>) -> ClientBuilder {
        ClientBuilder {
            url: url.into(),
            token: None,
            project: None,
            transport: None,
            since: None,
            reconnect_delay: None,
            receipts: false,
            instance: None,
            prefetch: None,
            max_run: None,
            drain: None,
            ping: None,
            redact_error: None,
            on_gap: None,
            on_hello: None,
            on_error: None,
            on_open: None,
            random: None,
        }
    }

    /// The events that match any filter (all without one), connection after connection, until
    /// the stream is closed or dropped, or the gateway refuses it for good: then that
    /// [`Error::Api`] is yielded once and the stream ends. Every other failure goes to
    /// `on_error`. A filter is a short `source:event` pattern or a full address glob
    /// ([`address_pattern`](crate::address_pattern)).
    ///
    /// With receipts, each delivery is settled with [`Delivered::ack`] or [`Delivered::nack`].
    /// [`Listen::close`] (or a drop) hands nothing more on, gives the deliveries handed on the
    /// drain to be settled, cancels the rest, sends what is owed, and only then closes the
    /// connection.
    ///
    /// Call it within a Tokio runtime: the receipts are sent by a task of their own.
    pub fn listen<I, S>(&self, filters: I) -> Listen
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let inner = &self.inner;
        let filters: Vec<String> = filters
            .into_iter()
            .map(|filter| address_pattern(filter.as_ref()))
            .collect();
        let mut url = inner.base.clone();
        {
            let mut query = url.query_pairs_mut();
            for filter in &filters {
                // Sent as full addresses, so every gateway reads them alike.
                query.append_pair("filter", filter);
            }
            if let Some(project) = &inner.project {
                query.append_pair("project", project);
            }
        }
        let outbox = Outbox::start(inner.on_error.clone());
        let tracker = Tracker::new(outbox.clone(), inner.redact_error.clone(), inner.max_run);
        let stream = Stream::new(
            StreamConfig {
                url,
                headers: inner.headers.clone(),
                transport: inner.transport,
                since: inner.since.clone(),
                instance: inner.instance.clone(),
                delay: inner.delay,
                random: inner.random.clone(),
                ping: inner.ping,
                transports: inner.transports.clone(),
                receipts: inner.receipts,
                prefetch: inner.prefetch,
                on_error: inner.on_error.clone(),
                on_open: inner.on_open.clone(),
            },
            outbox,
        );
        Listen::new(Listener {
            stream,
            tracker,
            closing: CancellationToken::new(),
            filters: Patterns::new(&filters),
            drain: inner.drain,
            on_gap: inner.on_gap.clone(),
            on_hello: inner.on_hello.clone(),
            ended: false,
        })
    }
}

/// The state of one [`Listen`].
struct Listener {
    stream: Stream,
    tracker: Tracker,
    /// Cancelled once the close's drain is over: every delivery's token is its child.
    closing: CancellationToken,
    filters: Patterns,
    drain: Duration,
    on_gap: Option<OnGap>,
    on_hello: Option<OnHello>,
    ended: bool,
}

impl Listener {
    /// The next delivery to hand on, or the refusal that ends the stream (once).
    async fn next(&mut self) -> Option<Result<Delivered, Error>> {
        if self.ended {
            return None;
        }
        loop {
            let item = match self.stream.next().await {
                Ok(item) => item,
                Err(refusal) => {
                    self.shutdown().await;
                    return Some(Err(refusal));
                }
            };
            match item {
                Item::Gap(since) => {
                    if let Some(on_gap) = &self.on_gap {
                        on_gap(&since);
                    }
                }
                Item::Hello(hello) => {
                    if let Some(on_hello) = &self.on_hello {
                        on_hello(&hello);
                    }
                    self.tracker.greet(hello);
                }
                Item::Revoke(delivery) => self.tracker.revoke(&delivery),
                Item::Event(event, delivery) => {
                    let Some(delivered) = self.tracker.track(event, delivery, &self.closing) else {
                        continue;
                    };
                    // The gateway filters too; one that does not is filtered here, so a filter
                    // means the same everywhere. What is not for this client is done with.
                    if !self.filters.is_empty() && !self.filters.matches(&delivered.event) {
                        delivered.ack();
                        continue;
                    }
                    return Some(Ok(delivered));
                }
            }
        }
    }

    /// Closes, once: lets the deliveries handed on be settled (at most the drain), cancels the
    /// rest, sends what is owed, and only then closes the connection, so no receipt is lost to
    /// the close.
    async fn shutdown(&mut self) {
        if self.ended {
            return;
        }
        self.ended = true;
        self.tracker.drained(self.drain).await;
        self.closing.cancel();
        self.tracker.outbox().flush().await;
        self.stream.close().await;
        self.tracker.close();
    }
}

/// The deliveries of [`Client::listen`]: a [`Stream`](futures_util::Stream) of
/// `Result<Delivered, Error>`. Close it with [`Listen::close`]; dropping it closes it the same
/// way in the background.
#[must_use = "a stream does nothing unless polled"]
pub struct Listen {
    state: Arc<Mutex<Listener>>,
    items: Option<BoxStream<'static, Result<Delivered, Error>>>,
}

impl Listen {
    fn new(listener: Listener) -> Self {
        let state = Arc::new(Mutex::new(listener));
        let items = stream::unfold(state.clone(), |state| async move {
            let item = state.lock().await.next().await;
            item.map(|item| (item, state))
        })
        .boxed();
        Listen {
            state,
            items: Some(items),
        }
    }

    /// Closes gracefully: hands nothing more on, gives the deliveries handed on the drain to be
    /// settled, cancels their tokens, sends what is owed, and closes the connection.
    pub async fn close(mut self) {
        self.items = None;
        self.state.lock().await.shutdown().await;
    }
}

impl FuturesStream for Listen {
    type Item = Result<Delivered, Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Option<Self::Item>> {
        // Only a close takes the items, and it takes the whole Listen.
        self.items
            .as_mut()
            .map_or(Poll::Ready(None), |items| items.poll_next_unpin(cx))
    }
}

impl Drop for Listen {
    fn drop(&mut self) {
        if self.items.take().is_none() {
            return;
        }
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let state = self.state.clone();
            runtime.spawn(async move { state.lock().await.shutdown().await });
        }
    }
}

#[cfg(test)]
#[path = "client_test.rs"]
mod tests;
