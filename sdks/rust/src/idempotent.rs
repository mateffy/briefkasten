//! At-least-once delivery means a handler can run twice: a lease that ran out during a network
//! partition, a crash after the work but before the receipt. [`idempotent`] makes that
//! harmless: the first run takes the key, a second one while it runs waits (it fails with
//! [`AlreadyRunning`], which the inbox turns into a retry after the lock's time), and one after
//! it is done returns at once. The lock must hold at least as long as the lease (the
//! subscriber's timeout), or a redelivery after a timeout could take a key the first run still
//! holds.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::time::Instant;

use crate::error::{AlreadyRunning, BoxError};

/// What a store answers for a key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Claim {
    /// The key is this run's now.
    Claimed,
    /// Another run holds it, this much longer.
    Running(Duration),
    /// A run finished it.
    Done,
}

/// Keeps the keys of [`idempotent`], shared by every instance that runs the same work.
pub trait IdempotencyStore: Send + Sync {
    /// Takes the key for `ttl`, unless another run holds it or a run finished it.
    fn claim(
        &self,
        key: &str,
        ttl: Duration,
    ) -> impl Future<Output = Result<Claim, BoxError>> + Send;
    /// Says the key is done: remembered for `ttl`.
    fn complete(
        &self,
        key: &str,
        ttl: Duration,
    ) -> impl Future<Output = Result<(), BoxError>> + Send;
    /// Frees the key again: its run failed.
    fn release(&self, key: &str) -> impl Future<Output = Result<(), BoxError>> + Send;
}

/// How long a run holds its key and how long a done one is remembered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IdempotentOptions {
    /// How long a run holds its key: at least the subscriber's timeout. 5 minutes by default.
    pub lock: Duration,
    /// How long a done key is remembered. 24 hours by default.
    pub keep: Duration,
}

impl Default for IdempotentOptions {
    fn default() -> Self {
        IdempotentOptions {
            lock: Duration::from_secs(5 * 60),
            keep: Duration::from_secs(24 * 60 * 60),
        }
    }
}

/// What [`idempotent`] fails with.
#[derive(Debug, thiserror::Error)]
pub enum IdempotentError<E> {
    /// Another run holds the key.
    #[error("{0}")]
    AlreadyRunning(#[source] AlreadyRunning),
    /// The store failed.
    #[error("the idempotency store failed: {0}")]
    Store(#[source] BoxError),
    /// The run failed; the key was released, so a retry may take it.
    #[error(transparent)]
    Run(E),
}

/// Runs `run` once per key across every instance that shares the store: `Some` of its result,
/// or `None` when the key was done before. While another run holds the key it fails with
/// [`IdempotentError::AlreadyRunning`]. A run that fails releases the key (a release that fails
/// leaves it to its lock's end), so a retry may take it.
///
/// ```
/// use briefkasten::{idempotent, IdempotentOptions, MemoryIdempotency};
///
/// # #[tokio::main(flavor = "current_thread")]
/// # async fn main() {
/// let store = MemoryIdempotency::new();
/// let charge = || async { Ok::<_, std::io::Error>(42) };
/// let first = idempotent("evt_1", &store, charge, IdempotentOptions::default()).await;
/// let again = idempotent("evt_1", &store, charge, IdempotentOptions::default()).await;
/// assert_eq!(first.unwrap(), Some(42));
/// assert_eq!(again.unwrap(), None);
/// # }
/// ```
pub async fn idempotent<S, F, Fut, T, E>(
    key: &str,
    store: &S,
    run: F,
    options: IdempotentOptions,
) -> Result<Option<T>, IdempotentError<E>>
where
    S: IdempotencyStore + ?Sized,
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    match store
        .claim(key, options.lock)
        .await
        .map_err(IdempotentError::Store)?
    {
        Claim::Done => return Ok(None),
        Claim::Running(remaining) => {
            return Err(IdempotentError::AlreadyRunning(AlreadyRunning {
                key: key.to_owned(),
                remaining,
            }));
        }
        Claim::Claimed => {}
    }
    match run().await {
        Ok(result) => {
            store
                .complete(key, options.keep)
                .await
                .map_err(IdempotentError::Store)?;
            Ok(Some(result))
        }
        Err(error) => {
            let _ = store.release(key).await;
            Err(IdempotentError::Run(error))
        }
    }
}

/// A store in this process: for one instance, and for tests. Clones share the keys.
#[derive(Debug, Clone, Default)]
pub struct MemoryIdempotency {
    keys: Arc<Mutex<HashMap<String, (bool, Instant)>>>,
}

impl MemoryIdempotency {
    /// An empty store.
    pub fn new() -> Self {
        MemoryIdempotency::default()
    }

    fn keys(&self) -> std::sync::MutexGuard<'_, HashMap<String, (bool, Instant)>> {
        self.keys.lock().expect("the store's lock")
    }
}

impl IdempotencyStore for MemoryIdempotency {
    async fn claim(&self, key: &str, ttl: Duration) -> Result<Claim, BoxError> {
        let now = Instant::now();
        let mut keys = self.keys();
        match keys.get(key) {
            Some((true, until)) if *until > now => Ok(Claim::Done),
            Some((false, until)) if *until > now => Ok(Claim::Running(*until - now)),
            _ => {
                keys.insert(key.to_owned(), (false, now + ttl));
                Ok(Claim::Claimed)
            }
        }
    }

    async fn complete(&self, key: &str, ttl: Duration) -> Result<(), BoxError> {
        self.keys()
            .insert(key.to_owned(), (true, Instant::now() + ttl));
        Ok(())
    }

    async fn release(&self, key: &str) -> Result<(), BoxError> {
        self.keys().remove(key);
        Ok(())
    }
}

#[cfg(test)]
#[path = "idempotent_test.rs"]
mod tests;
