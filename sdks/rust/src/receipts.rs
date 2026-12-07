//! The client side of delivery receipts: what an instance owes the gateway (the outbox), and
//! what each delivery it holds can do (ack, nack, keep its lease, be revoked).
//!
//! Receipts travel in batches, so a busy instance sends about one message a second however many
//! events it handles: the outbox flushes every second, or at 50 outcomes, whichever comes first,
//! and at once for a failure only when the gateway retries sooner than the next flush. A long
//! job keeps its lease with a heartbeat, but only once it ran half the timeout, and then every
//! half timeout: a job shorter than that costs no message at all.

use std::collections::{HashMap, VecDeque};
use std::pin::pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::BoxFuture;
use tokio::sync::{Notify, mpsc, oneshot};
use tokio::time::{Instant, sleep_until};
use tokio_util::sync::CancellationToken;

use crate::error::{AlreadyRunning, Error, HandlerError, ReceiptFailure};
use crate::events::Event;
use crate::protocol::{
    ClientMessage, DeliveryInfo, Extension, Hello, MAX_BATCH, Outcome, Receipt, ReceiptError,
    trim_error,
};

/// How often the outbox flushes while it holds something.
pub(crate) const FLUSH_EVERY: Duration = Duration::from_secs(1);
/// How many outcomes make it flush at once.
const FLUSH_COUNT: usize = 50;
/// The most it holds; past it the oldest goes (and times out on the gateway).
const OUTBOX_LIMIT: usize = 1000;
/// How long an event id handled done is remembered, and how many are.
const DONE_KEEP: Duration = Duration::from_secs(600);
const DONE_LIMIT: usize = 10_000;
/// How many timeouts a delivery runs before it is failed (unless `max_run` says).
const MAX_RUN_TIMEOUTS: u32 = 10;
/// How many events run at once with receipts and no prefetch.
const DEFAULT_CONCURRENCY: usize = 10;

/// A callback for the errors the client goes on after.
pub(crate) type OnError = Arc<dyn Fn(&Error) + Send + Sync>;
/// How a failure's error is told in its receipt, when the app says.
pub(crate) type Redact = Arc<dyn Fn(&HandlerError) -> ReceiptError + Send + Sync>;
/// Sends one message on the connection that is open.
pub(crate) type Sender =
    Arc<dyn Fn(ClientMessage) -> BoxFuture<'static, Result<(), Error>> + Send + Sync>;

enum Command {
    /// An outcome, and when it came; urgent sends it now (a failure the gateway retries soon).
    Receipt(Receipt, bool, Instant),
    /// A lease to keep, sent at once.
    Extend(String),
    /// A connection opened: what is owed goes first.
    Attach(Sender),
    /// The connection closed.
    Detach,
    /// Send what is owed now, and say when it is done.
    Flush(oneshot::Sender<()>),
}

/// The receipts and extends an instance owes, sent in batches on whichever connection is open.
/// A task owns them; this is its handle.
#[derive(Clone)]
pub(crate) struct Outbox {
    commands: mpsc::UnboundedSender<Command>,
}

impl Outbox {
    /// Starts the outbox's task; it ends when every handle is gone.
    pub(crate) fn start(on_error: OnError) -> Self {
        let (commands, received) = mpsc::unbounded_channel();
        tokio::spawn(OutboxState::new(on_error).run(received));
        Outbox { commands }
    }

    fn command(&self, command: Command) {
        // The task ends only when every handle is gone, so it is there.
        let _ = self.commands.send(command);
    }

    pub(crate) fn receipt(&self, receipt: Receipt, urgent: bool) {
        self.command(Command::Receipt(receipt, urgent, Instant::now()));
    }

    pub(crate) fn extend(&self, delivery: String) {
        self.command(Command::Extend(delivery));
    }

    pub(crate) fn attach(&self, send: Sender) {
        self.command(Command::Attach(send));
    }

    pub(crate) fn detach(&self) {
        self.command(Command::Detach);
    }

    /// Sends what is owed on the connection that is open, and waits for it.
    pub(crate) async fn flush(&self) {
        let (done, flushed) = oneshot::channel();
        self.command(Command::Flush(done));
        let _ = flushed.await;
    }
}

struct OutboxState {
    on_error: OnError,
    receipts: VecDeque<Receipt>,
    extensions: Vec<Extension>,
    send: Option<Sender>,
    /// When the next flush is due, while something waits for one.
    due: Option<Instant>,
}

impl OutboxState {
    fn new(on_error: OnError) -> Self {
        OutboxState {
            on_error,
            receipts: VecDeque::new(),
            extensions: Vec::new(),
            send: None,
            due: None,
        }
    }

    async fn run(mut self, mut commands: mpsc::UnboundedReceiver<Command>) {
        loop {
            let command = match self.due {
                Some(due) => tokio::select! {
                    command = commands.recv() => command,
                    () = sleep_until(due) => {
                        self.flush().await;
                        continue;
                    }
                },
                None => commands.recv().await,
            };
            let Some(command) = command else { return };
            match command {
                Command::Receipt(receipt, urgent, at) => {
                    self.receipts.push_back(receipt);
                    if self.receipts.len() > OUTBOX_LIMIT {
                        self.receipts.pop_front();
                    }
                    if urgent || self.receipts.len() >= FLUSH_COUNT {
                        self.flush().await;
                    } else {
                        // A second after it came, even when a slow send kept it waiting.
                        self.due.get_or_insert(at + FLUSH_EVERY);
                    }
                }
                Command::Extend(delivery) => {
                    // Extends of the same delivery are one.
                    self.extensions.retain(|each| each.delivery != delivery);
                    self.extensions.push(Extension { delivery });
                    self.flush().await;
                }
                Command::Attach(send) => {
                    self.send = Some(send);
                    self.flush().await;
                }
                Command::Detach => self.send = None,
                Command::Flush(done) => {
                    self.flush().await;
                    let _ = done.send(());
                }
            }
        }
    }

    /// Sends what is owed when it starts, at most 100 receipts or extends per message, receipts
    /// first. A send that fails keeps them for the next connection.
    async fn flush(&mut self) {
        self.due = None;
        let mut receipts = self.receipts.len();
        let mut extensions = self.extensions.len();
        while let Some(send) = self.send.clone() {
            let (message, taken) = if receipts > 0 {
                let taken = receipts.min(MAX_BATCH);
                receipts -= taken;
                let batch = self.receipts.iter().take(taken).cloned().collect();
                (ClientMessage::Receipts { receipts: batch }, taken)
            } else if extensions > 0 {
                let taken = extensions.min(MAX_BATCH);
                extensions -= taken;
                let batch = self.extensions[..taken].to_vec();
                (ClientMessage::Extend { deliveries: batch }, taken)
            } else {
                return;
            };
            let receipts_sent = matches!(message, ClientMessage::Receipts { .. });
            if let Err(error) = send(message).await {
                // The connection went, or refused it: it is sent again on the next one.
                self.send = None;
                (self.on_error)(&error);
                return;
            }
            if receipts_sent {
                self.receipts.drain(..taken);
            } else {
                self.extensions.drain(..taken);
            }
        }
    }
}

/// How a delivery failed: when to retry, and the error its receipt reports.
///
/// ```
/// use std::time::Duration;
/// use briefkasten::{HandlerError, Nack};
///
/// let later = Nack::retry_in(Duration::from_secs(60)).error(HandlerError::msg("deploys are frozen"));
/// let now = Nack::retry_now();
/// let by_policy = Nack::new().error(std::io::Error::other("the disk is full"));
/// # let _ = (later, now, by_policy);
/// ```
#[derive(Debug, Default)]
pub struct Nack {
    retry_in: Option<Duration>,
    error: Option<HandlerError>,
}

impl Nack {
    /// A failure the subscriber's policy retries.
    pub fn new() -> Self {
        Nack::default()
    }

    /// A failure retried this long from now: whole seconds (rounded up), capped at the
    /// subscriber's backoff maximum.
    pub fn retry_in(wait: Duration) -> Self {
        Nack {
            retry_in: Some(wait),
            error: None,
        }
    }

    /// A failure retried at once.
    pub fn retry_now() -> Self {
        Nack::retry_in(Duration::ZERO)
    }

    /// The failure's error, reported in the receipt (unless the subscriber turned errors off).
    pub fn error(mut self, error: impl Into<HandlerError>) -> Self {
        self.error = Some(error.into());
        self
    }
}

/// Whole seconds, rounded up.
fn seconds(wait: Duration) -> u64 {
    wait.as_secs() + u64::from(wait.subsec_nanos() > 0)
}

/// Whole milliseconds, as the wire counts them.
fn millis(wait: Duration) -> u64 {
    u64::try_from(wait.as_millis()).unwrap_or(u64::MAX)
}

/// One event as a [`Client`](crate::Client) hands it on, with what settles it.
///
/// Dropping one unsettled settles nothing: the gateway redelivers it after its lease.
#[derive(Debug)]
pub struct Delivered {
    /// The event.
    pub event: Event,
    /// Its delivery (id, attempt, lease); `None` without receipts, where `ack` and `nack` do
    /// nothing.
    pub delivery: Option<DeliveryInfo>,
    cancellation: CancellationToken,
    held: Option<Arc<Held>>,
}

impl Delivered {
    /// Cancelled when the gateway takes the delivery back (its lease ran out, another instance
    /// settled it), when it runs past `max_run`, and when the client closes (after its drain).
    /// Cancelling is a request: the work decides when to stop.
    pub fn cancellation(&self) -> &CancellationToken {
        &self.cancellation
    }

    /// Says it is handled: a done receipt.
    pub fn ack(&self) {
        if let Some(held) = &self.held {
            held.settle(None);
        }
    }

    /// Says it failed: a failed receipt, retried by the gateway's policy.
    pub fn nack(&self, nack: Nack) {
        if let Some(held) = &self.held {
            held.settle(Some(nack));
        }
    }

    /// Whether it was acked or nacked.
    pub fn is_settled(&self) -> bool {
        self.held
            .as_ref()
            .is_some_and(|held| held.settled.load(Ordering::SeqCst))
    }
}

/// One delivery an instance holds.
#[derive(Debug)]
struct Held {
    tracker: Arc<TrackerInner>,
    event: String,
    delivery: String,
    started: Instant,
    cancellation: CancellationToken,
    /// Ends its heartbeat and its run limit.
    stop: CancellationToken,
    settled: AtomicBool,
}

impl Held {
    /// Answers the delivery, once: its receipt goes into the outbox before the delivery is let
    /// go, so a close waiting for the held deliveries finds the receipt owed and sends it.
    fn settle(&self, failed: Option<Nack>) {
        if self.settled.swap(true, Ordering::SeqCst) {
            return;
        }
        // No extend and no run limit after the outcome.
        self.stop.cancel();
        let (receipt, urgent) = self.receipt(failed);
        self.tracker.outbox.receipt(receipt, urgent);
        self.tracker.release(self);
    }

    /// The outcome's receipt, and whether it goes at once.
    fn receipt(&self, failed: Option<Nack>) -> (Receipt, bool) {
        let now = Instant::now();
        let mut receipt = Receipt {
            delivery: self.delivery.clone(),
            outcome: Outcome::Done,
            duration_ms: millis(now - self.started),
            retry_in: None,
            error: None,
        };
        let mut state = self.tracker.state.lock().expect("the tracker's lock");
        let Some(nack) = failed else {
            state.remember(&self.event, now);
            return (receipt, false);
        };
        let policy = state.hello.as_ref().and_then(|hello| hello.receipts);
        drop(state);
        receipt.outcome = Outcome::Failed;
        let mut retry = policy.map_or(Duration::ZERO, |policy| policy.retry);
        if let Some(wait) = nack.retry_in {
            let whole = seconds(wait);
            receipt.retry_in = Some(whole);
            retry = Duration::from_secs(whole);
        }
        if policy.is_none_or(|policy| policy.errors) {
            receipt.error = nack.error.map(|error| self.tracker.error_of(&error));
        }
        (receipt, retry < FLUSH_EVERY)
    }
}

#[derive(Debug, Default)]
struct TrackerState {
    hello: Option<Hello>,
    held: HashMap<String, Arc<Held>>,
    done: HashMap<String, Instant>,
    done_order: VecDeque<String>,
}

impl TrackerState {
    /// Keeps an event id handled done; the oldest go past the limit.
    fn remember(&mut self, id: &str, at: Instant) {
        if self.done.insert(id.to_owned(), at).is_none() {
            self.done_order.push_back(id.to_owned());
        }
        while self.done.len() > DONE_LIMIT {
            let oldest = self.done_order.pop_front().expect("one per id");
            self.done.remove(&oldest);
        }
    }

    /// Lets go of the done ids older than the keep.
    fn forget_old(&mut self, now: Instant) {
        while let Some(oldest) = self.done_order.front() {
            if now - self.done[oldest] < DONE_KEEP {
                return;
            }
            self.done.remove(oldest);
            self.done_order.pop_front();
        }
    }
}

struct TrackerInner {
    outbox: Outbox,
    redact: Option<Redact>,
    max_run: Option<Duration>,
    state: Mutex<TrackerState>,
    /// Woken when it holds no delivery any more.
    idle: Notify,
}

impl std::fmt::Debug for TrackerInner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Tracker")
    }
}

impl TrackerInner {
    /// Lets a delivery go: once nothing is held, a close waiting in `drained` goes on.
    fn release(&self, held: &Held) {
        let mut state = self.state.lock().expect("the tracker's lock");
        state.held.remove(&held.delivery);
        if state.held.is_empty() {
            self.idle.notify_waiters();
        }
    }

    /// How a failure is told: redacted when the app says so, trimmed to the limits.
    fn error_of(&self, error: &HandlerError) -> ReceiptError {
        match &self.redact {
            Some(redact) => trim_error(redact(error)),
            None => error_of(error),
        }
    }
}

/// The deliveries an instance holds: each one's heartbeat, its cancellation, and its receipt
/// into the outbox.
#[derive(Clone)]
pub(crate) struct Tracker {
    inner: Arc<TrackerInner>,
}

impl Tracker {
    pub(crate) fn new(outbox: Outbox, redact: Option<Redact>, max_run: Option<Duration>) -> Self {
        Tracker {
            inner: Arc::new(TrackerInner {
                outbox,
                redact,
                max_run,
                state: Mutex::new(TrackerState::default()),
                idle: Notify::new(),
            }),
        }
    }

    pub(crate) fn outbox(&self) -> &Outbox {
        &self.inner.outbox
    }

    fn state(&self) -> std::sync::MutexGuard<'_, TrackerState> {
        self.inner.state.lock().expect("the tracker's lock")
    }

    /// Keeps the gateway's hello: the timeout and the retry wait the receipts keep to.
    pub(crate) fn greet(&self, hello: Hello) {
        self.state().hello = Some(hello);
    }

    /// Cancels a delivery the gateway took back.
    pub(crate) fn revoke(&self, delivery: &str) {
        if let Some(held) = self.state().held.get(delivery) {
            held.cancellation.cancel();
        }
    }

    /// How many deliveries it holds.
    pub(crate) fn holding(&self) -> usize {
        self.state().held.len()
    }

    /// Waits until it holds no delivery, or `wait` passed.
    pub(crate) async fn drained(&self, wait: Duration) {
        let idle = async {
            loop {
                let mut notified = pin!(self.inner.idle.notified());
                notified.as_mut().enable();
                if self.holding() == 0 {
                    return;
                }
                notified.await;
            }
        };
        let _ = tokio::time::timeout(wait, idle).await;
    }

    /// One event to hand on. Without a delivery it is as it always was. An event already
    /// handled done here is answered done at once (`None`): a redelivery the instance finished.
    pub(crate) fn track(
        &self,
        event: Event,
        delivery: Option<DeliveryInfo>,
        closing: &CancellationToken,
    ) -> Option<Delivered> {
        let cancellation = closing.child_token();
        let Some(info) = delivery else {
            return Some(Delivered {
                event,
                delivery: None,
                cancellation,
                held: None,
            });
        };
        let started = Instant::now();
        let mut state = self.state();
        state.forget_old(started);
        if state.done.contains_key(&event.id) {
            drop(state);
            self.inner.outbox.receipt(
                Receipt {
                    delivery: info.id,
                    outcome: Outcome::Done,
                    duration_ms: 0,
                    retry_in: None,
                    error: None,
                },
                false,
            );
            return None;
        }
        let timeout = state
            .hello
            .as_ref()
            .and_then(|hello| hello.receipts)
            .map_or(info.lease, |policy| policy.timeout);
        let max_run = self.inner.max_run.unwrap_or(timeout * MAX_RUN_TIMEOUTS);
        let held = Arc::new(Held {
            tracker: self.inner.clone(),
            event: event.id.clone(),
            delivery: info.id.clone(),
            started,
            cancellation: cancellation.clone(),
            stop: CancellationToken::new(),
            settled: AtomicBool::new(false),
        });
        state.held.insert(info.id.clone(), held.clone());
        drop(state);
        tokio::spawn(timers(held.clone(), timeout / 2, max_run));
        Some(Delivered {
            event,
            delivery: Some(info),
            cancellation,
            held: Some(held),
        })
    }

    /// Stops every heartbeat: the client closes.
    pub(crate) fn close(&self) {
        let held: Vec<Arc<Held>> = self.state().held.drain().map(|(_, held)| held).collect();
        for each in held {
            each.stop.cancel();
        }
        self.inner.idle.notify_waiters();
    }
}

/// A held delivery's heartbeat (an extend every half timeout, from half the timeout on) and its
/// run limit (failed with "ran longer than N ms", its cancellation cancelled).
async fn timers(held: Arc<Held>, beat: Duration, max_run: Duration) {
    let mut next = held.started + beat;
    let limit = held.started + max_run;
    loop {
        tokio::select! {
            biased;
            () = held.stop.cancelled() => return,
            () = sleep_until(limit) => {
                let ran = format!("ran longer than {} ms", millis(max_run));
                held.settle(Some(Nack::new().error(HandlerError::msg(ran))));
                held.cancellation.cancel();
                return;
            }
            () = sleep_until(next) => {
                held.tracker.outbox.extend(held.delivery.clone());
                next += beat;
            }
        }
    }
}

/// How a handler's failure is told: a [`ReceiptFailure`]'s own receipt, else the error's
/// message, its type name and its source chain, trimmed.
pub(crate) fn error_of(error: &HandlerError) -> ReceiptError {
    if let Some(failure) = error.find::<ReceiptFailure>() {
        return trim_error(failure.receipt.clone());
    }
    trim_error(ReceiptError {
        message: error.to_string(),
        kind: error.type_name().map(str::to_owned),
        stack: Some(error.chain()),
    })
}

/// Settles a delivery by how its work ended, unless it was settled by hand: no failure is done;
/// an [`AlreadyRunning`] waits for the lock; anything else is failed with the error.
pub(crate) fn settle_by(delivered: &Delivered, failure: Option<&HandlerError>) {
    if delivered.is_settled() {
        return;
    }
    match failure {
        None => delivered.ack(),
        Some(error) => match error.find::<AlreadyRunning>() {
            Some(running) => delivered.nack(Nack::retry_in(Duration::from_secs(
                seconds(running.remaining).max(1),
            ))),
            None => delivered.nack(Nack::new().error(error.clone())),
        },
    }
}

/// How many events run at once: one after another without receipts; with them the
/// concurrency, else the prefetch, else 10.
pub(crate) fn concurrency_of(
    receipts: bool,
    concurrency: Option<usize>,
    prefetch: Option<u32>,
) -> usize {
    match (receipts, concurrency, prefetch) {
        (false, _, _) => 1,
        (true, Some(concurrency), _) => concurrency.max(1),
        (true, None, Some(prefetch)) => usize::try_from(prefetch).unwrap_or(usize::MAX),
        (true, None, None) => DEFAULT_CONCURRENCY,
    }
}

#[cfg(test)]
#[path = "receipts_test.rs"]
mod tests;
