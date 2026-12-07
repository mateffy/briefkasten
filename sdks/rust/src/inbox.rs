//! The inbox: a client of a gateway that runs handlers. [`Inbox::builder`], register handlers
//! with [`InboxBuilder::on`], [`connect`](InboxBuilder::connect), then
//! [`run_until`](Inbox::run_until).

use std::any::Any;
use std::fmt;
use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use futures_util::{FutureExt, StreamExt};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::Transport;
use crate::client::{Client, ClientBuilder};
use crate::error::{Error, ErrorCode, HandlerError};
use crate::events::Event;
use crate::patterns::Patterns;
use crate::protocol::{DeliveryInfo, Hello, INSTANCE_ENV, ReceiptError};
use crate::receipts::{Delivered, Nack, OnError, concurrency_of, settle_by};

/// What a handler answers: `Ok(())` is done, an error failed.
pub type HandlerResult = Result<(), HandlerError>;

type Handle = Arc<dyn Fn(Event, Context) -> BoxFuture<'static, HandlerResult> + Send + Sync>;
type OnEvent = Arc<dyn Fn(&Event) + Send + Sync>;

/// A handler with its patterns.
struct Registered {
    patterns: Patterns,
    handle: Handle,
}

/// Tells the error handlers, or `tracing` when there are none.
struct Reporter {
    handlers: Vec<OnError>,
}

impl Reporter {
    fn report(&self, error: &Error) {
        if self.handlers.is_empty() {
            tracing::warn!(%error, "briefkasten");
        }
        for handler in &self.handlers {
            handler(error);
        }
    }
}

/// What a handler gets beside the event: its delivery, its cancellation, and how to settle it
/// by hand.
#[derive(Clone)]
pub struct Context {
    delivered: Arc<Delivered>,
    reporter: Arc<Reporter>,
}

impl fmt::Debug for Context {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Context")
            .field("delivery", &self.delivered.delivery)
            .finish_non_exhaustive()
    }
}

impl Context {
    /// With receipts, the event's delivery (its attempt, its lease); `None` without.
    pub fn delivery(&self) -> Option<&DeliveryInfo> {
        self.delivered.delivery.as_ref()
    }

    /// Cancelled when the gateway takes the delivery back, when it runs past `max_run`, and
    /// when the inbox closes (after its drain). Cancelling is a request: the handler decides
    /// when to stop.
    pub fn cancellation(&self) -> &CancellationToken {
        self.delivered.cancellation()
    }

    /// Answers the event done by hand; the handler's result is then ignored. Without receipts
    /// it does nothing.
    pub fn ack(&self) {
        self.delivered.ack();
    }

    /// Answers the event failed by hand; the handler's result is then ignored. Without receipts
    /// it does nothing.
    pub fn nack(&self, nack: Nack) {
        self.delivered.nack(nack);
    }

    /// Tells the error handlers a line, naming the event.
    pub fn log(&self, message: impl fmt::Display) {
        let event = &self.delivered.event;
        self.reporter.report(&Error::Log(format!(
            "{}:{} {}: {message}",
            event.source, event.event, event.id
        )));
    }
}

/// Configures an [`Inbox`]: [`Inbox::builder`], the options and handlers, then
/// [`InboxBuilder::connect`].
#[must_use]
pub struct InboxBuilder {
    client: ClientBuilder,
    token: Option<String>,
    instance: bool,
    transport: Transport,
    filters: Vec<String>,
    receipts: bool,
    prefetch: Option<u32>,
    concurrency: Option<usize>,
    on_event: Option<OnEvent>,
    handlers: Vec<Registered>,
    errors: Vec<OnError>,
}

impl InboxBuilder {
    fn with(mut self, change: impl FnOnce(ClientBuilder) -> ClientBuilder) -> Self {
        self.client = change(self.client);
        self
    }

    /// A subscriber token (`bk_sub_…`). None or empty (an environment variable nobody set) is
    /// refused by [`connect`](InboxBuilder::connect).
    pub fn token<T: Into<String>>(mut self, token: Option<T>) -> Self {
        self.token = token.map(Into::into);
        self
    }

    /// The only patterns whose events travel over the wire.
    pub fn filters<I, S>(mut self, filters: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.filters = filters.into_iter().map(Into::into).collect();
        self
    }

    /// Only this project's events.
    pub fn project(self, project: impl Into<String>) -> Self {
        self.with(|client| client.project(project))
    }

    /// Starts after this event id (mode `all`; mode `one` keeps its group's place). By default
    /// from now on, then where the last connection stopped.
    pub fn since(self, since: impl Into<String>) -> Self {
        self.with(|client| client.since(since))
    }

    /// How the stream travels: [`Transport::Auto`] by default (a WebSocket, else SSE).
    pub fn transport(mut self, transport: Transport) -> Self {
        self.transport = transport;
        self
    }

    /// The first pause before a reconnect (one second by default), doubled after each failure
    /// up to 30 seconds, each pause a random time from half of it to all of it.
    pub fn reconnect_delay(self, delay: Duration) -> Self {
        self.with(|client| client.reconnect_delay(delay))
    }

    /// Takes part in delivery receipts: an event whose handlers succeed is answered done, one
    /// whose handler fails failed, and the gateway retries by the subscriber's policy. Needed
    /// for a subscriber with receipts.
    pub fn receipts(mut self, receipts: bool) -> Self {
        self.receipts = receipts;
        self.with(|client| client.receipts(receipts))
    }

    /// This instance's id, stable across restarts for sticky keys. By default
    /// `BRIEFKASTEN_INSTANCE`, else the gateway names one.
    pub fn instance(mut self, instance: impl Into<String>) -> Self {
        self.instance = true;
        self.with(|client| client.instance(instance))
    }

    /// A lower prefetch for this instance than the subscriber's.
    pub fn prefetch(mut self, prefetch: u32) -> Self {
        self.prefetch = Some(prefetch).filter(|prefetch| *prefetch > 0);
        self.with(|client| client.prefetch(prefetch))
    }

    /// With receipts, how many events run at once: by default the prefetch, else 10.
    pub fn concurrency(mut self, concurrency: usize) -> Self {
        self.concurrency = Some(concurrency);
        self
    }

    /// With receipts, fails an event whose handlers run longer, and cancels their token. By
    /// default ten times the receipts timeout.
    pub fn max_run(self, max_run: Duration) -> Self {
        self.with(|client| client.max_run(max_run))
    }

    /// How long, once the inbox closes, the running handlers may still finish before their
    /// token is cancelled and the connection closes: 10 seconds by default; zero does not wait.
    pub fn drain(self, drain: Duration) -> Self {
        self.with(|client| client.drain(drain))
    }

    /// How often a WebSocket says the text `ping`: 30 seconds by default.
    pub fn ping(self, ping: Duration) -> Self {
        self.with(|client| client.ping(ping))
    }

    /// Replaces how a failure's error is told in its receipt.
    pub fn redact_error<F>(self, redact: F) -> Self
    where
        F: Fn(&HandlerError) -> ReceiptError + Send + Sync + 'static,
    {
        self.with(|client| client.redact_error(redact))
    }

    /// Called after each handled event, e.g. to store its id.
    pub fn on_event<F: Fn(&Event) + Send + Sync + 'static>(mut self, on_event: F) -> Self {
        self.on_event = Some(Arc::new(on_event));
        self
    }

    /// Hears what the gateway expects (a subscriber in mode `one` or with receipts).
    pub fn on_hello<F: Fn(&Hello) + Send + Sync + 'static>(self, on_hello: F) -> Self {
        self.with(|client| client.on_hello(on_hello))
    }

    /// Hears that events after `since` were missed: the gateway no longer had them.
    pub fn on_gap<F: Fn(&str) + Send + Sync + 'static>(self, on_gap: F) -> Self {
        self.with(|client| client.on_gap(on_gap))
    }

    /// Runs `handler` for every event that matches the pattern (short or full, see
    /// [`address_pattern`](crate::address_pattern)). Every matching handler runs, in the order
    /// they were registered. A handler that panics fails its event.
    pub fn on<F, Fut>(self, pattern: &str, handler: F) -> Self
    where
        F: Fn(Event, Context) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = HandlerResult> + Send + 'static,
    {
        self.on_any([pattern], handler)
    }

    /// Runs `handler` for every event that matches any of the patterns.
    pub fn on_any<I, S, F, Fut>(mut self, patterns: I, handler: F) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
        F: Fn(Event, Context) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = HandlerResult> + Send + 'static,
    {
        self.handlers.push(Registered {
            patterns: Patterns::new(patterns),
            handle: Arc::new(move |event, context| handler(event, context).boxed()),
        });
        self
    }

    /// Hears every error the inbox goes on after (connections that failed or were refused,
    /// receipts that could not be sent, handlers that failed, [`Context::log`] lines) and the
    /// final error [`Inbox::run_until`] returns. Without one, they go to `tracing`.
    pub fn on_error<F: Fn(&Error) + Send + Sync + 'static>(mut self, on_error: F) -> Self {
        self.errors.push(Arc::new(on_error));
        self
    }

    /// Checks the options and makes the inbox; it connects when it runs. A missing token is
    /// refused with an `unauthorized` [`Error::Api`]; an invalid instance (given, or from
    /// `BRIEFKASTEN_INSTANCE`), URL or token with a `bad_request` one.
    pub fn connect(self) -> Result<Inbox, Error> {
        let Some(token) = self.token.filter(|token| !token.is_empty()) else {
            return Err(Error::api(
                ErrorCode::Unauthorized,
                "connect needs a subscriber token (bk_sub_…): is its environment variable set?",
            ));
        };
        let mut client = self.client.token(Some(token)).transport(self.transport);
        if !self.instance
            && let Ok(instance) = std::env::var(INSTANCE_ENV)
        {
            client = client.instance(instance);
        }
        let reporter = Arc::new(Reporter {
            handlers: self.errors,
        });
        let errors = reporter.clone();
        let client = client.on_error(move |error| errors.report(error)).build()?;
        Ok(Inbox {
            client,
            filters: self.filters,
            concurrency: concurrency_of(self.receipts, self.concurrency, self.prefetch),
            handlers: Arc::new(self.handlers),
            reporter,
            on_event: self.on_event,
        })
    }
}

/// A client of a gateway that runs handlers.
///
/// ```no_run
/// use briefkasten::{Event, Context, Inbox};
///
/// #[tokio::main]
/// async fn main() -> Result<(), briefkasten::Error> {
///     let inbox = Inbox::builder("https://briefkasten.example")
///         .token(std::env::var("BRIEFKASTEN_TOKEN").ok())
///         .filters(["github:pull_request.*"])
///         .on("github:pull_request.opened", |event: Event, _ctx: Context| async move {
///             #[derive(serde::Deserialize)]
///             struct Opened {
///                 number: u64,
///             }
///             let opened: Opened = event.body_as()?;
///             println!("#{} opened", opened.number);
///             Ok(())
///         })
///         .on_error(|error| eprintln!("briefkasten: {error}"))
///         .connect()?;
///     inbox.run_until(tokio::signal::ctrl_c()).await
/// }
/// ```
pub struct Inbox {
    client: Client,
    filters: Vec<String>,
    concurrency: usize,
    handlers: Arc<Vec<Registered>>,
    reporter: Arc<Reporter>,
    on_event: Option<OnEvent>,
}

impl Inbox {
    /// An inbox of the gateway at `url`, e.g. `https://briefkasten.example`, or a tenant's base
    /// on a multi-tenant gateway (`https://briefkasten.example/t/acme`).
    pub fn builder(url: impl Into<String>) -> InboxBuilder {
        InboxBuilder {
            client: Client::builder(url),
            token: None,
            instance: false,
            transport: Transport::Auto,
            filters: Vec::new(),
            receipts: false,
            prefetch: None,
            concurrency: None,
            on_event: None,
            handlers: Vec::new(),
            errors: Vec::new(),
        }
    }

    /// Runs until the gateway refuses the stream for good. See [`Inbox::run_until`].
    pub async fn run(self) -> Result<(), Error> {
        self.run_until(std::future::pending::<()>()).await
    }

    /// Connects and runs the handlers until `shutdown` resolves, then closes gracefully: it
    /// takes no more events, waits for the running handlers (at most the drain, then cancels
    /// their token and still waits for them to return), sends their receipts, and closes the
    /// connection; it answers `Ok(())`. When the gateway refuses the stream for good
    /// (`unauthorized`, `forbidden`, `tenant_suspended`, `not_found`, `receipts_required`), it
    /// tells the error handlers and answers that [`Error::Api`].
    ///
    /// Call it within a Tokio runtime.
    pub async fn run_until<F>(self, shutdown: F) -> Result<(), Error>
    where
        F: Future + Send,
    {
        self.run_boxed(Box::pin(async move {
            shutdown.await;
        }))
        .await
    }

    async fn run_boxed(self, mut shutdown: BoxFuture<'_, ()>) -> Result<(), Error> {
        let mut listen = self.client.listen(&self.filters);
        let slots = Arc::new(Semaphore::new(self.concurrency));
        let mut running = JoinSet::new();
        let mut ended = None;
        let handling = Arc::new(Handling {
            handlers: self.handlers.clone(),
            reporter: self.reporter.clone(),
            on_event: self.on_event.clone(),
        });
        loop {
            // Without room for another event, the next one is not read.
            let slot = tokio::select! {
                biased;
                _ = &mut shutdown => break,
                slot = slots.clone().acquire_owned() => slot.expect("the slots stay open"),
            };
            let item = tokio::select! {
                biased;
                _ = &mut shutdown => break,
                item = listen.next() => item,
            };
            match item {
                Some(Ok(delivered)) => {
                    running.spawn(handling.clone().handle(delivered, slot));
                }
                end => {
                    ended = end.and_then(Result::err);
                    break;
                }
            }
        }
        listen.close().await;
        while running.join_next().await.is_some() {}
        match ended {
            Some(error) => {
                self.reporter.report(&error);
                Err(error)
            }
            None => Ok(()),
        }
    }
}

/// What handling an event needs.
struct Handling {
    handlers: Arc<Vec<Registered>>,
    reporter: Arc<Reporter>,
    on_event: Option<OnEvent>,
}

/// A panic's message.
fn panic_message(panic: &(dyn Any + Send)) -> String {
    let message = panic
        .downcast_ref::<&str>()
        .map(|text| (*text).to_owned())
        .or_else(|| panic.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "a panic".to_owned());
    format!("panic: {message}")
}

impl Handling {
    /// Runs one event through every matching handler; with receipts its outcome is its
    /// receipt: the first failure, else done.
    async fn handle(self: Arc<Self>, delivered: Delivered, _slot: OwnedSemaphorePermit) {
        let delivered = Arc::new(delivered);
        let context = Context {
            delivered: delivered.clone(),
            reporter: self.reporter.clone(),
        };
        let mut failure: Option<HandlerError> = None;
        for registered in self.handlers.iter() {
            if !registered.patterns.matches(&delivered.event) {
                continue;
            }
            let run = (registered.handle)(delivered.event.clone(), context.clone());
            let result = AssertUnwindSafe(run)
                .catch_unwind()
                .await
                .unwrap_or_else(|panic| Err(HandlerError::msg(panic_message(&*panic))));
            if let Err(error) = result {
                self.reporter.report(&Error::Handler(error.clone()));
                failure.get_or_insert(error);
            }
        }
        settle_by(&delivered, failure.as_ref());
        if let Some(on_event) = &self.on_event {
            on_event(&delivered.event);
        }
    }
}

#[cfg(test)]
#[path = "inbox_test.rs"]
mod tests;
