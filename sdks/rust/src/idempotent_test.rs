use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use futures_util::future::BoxFuture;

use super::*;

#[tokio::test(start_paused = true)]
async fn a_key_is_claimed_running_then_done_until_its_time_runs_out() {
    let store = MemoryIdempotency::new();
    let lock = Duration::from_secs(60);
    assert_eq!(store.claim("k", lock).await.unwrap(), Claim::Claimed);
    tokio::time::advance(Duration::from_secs(20)).await;
    assert_eq!(
        store.claim("k", lock).await.unwrap(),
        Claim::Running(Duration::from_secs(40))
    );
    store.complete("k", Duration::from_secs(10)).await.unwrap();
    assert_eq!(store.clone().claim("k", lock).await.unwrap(), Claim::Done);
    tokio::time::advance(Duration::from_secs(10)).await;
    assert_eq!(store.claim("k", lock).await.unwrap(), Claim::Claimed);
    store.release("k").await.unwrap();
    assert_eq!(store.claim("k", lock).await.unwrap(), Claim::Claimed);
}

/// The memory store, failing where it is told to.
#[derive(Default)]
struct Scripted {
    keys: MemoryIdempotency,
    claim_fails: AtomicBool,
    complete_fails: AtomicBool,
}

impl IdempotencyStore for Scripted {
    async fn claim(&self, key: &str, ttl: Duration) -> Result<Claim, BoxError> {
        if self.claim_fails.load(Ordering::SeqCst) {
            return Err("claim failed".into());
        }
        self.keys.claim(key, ttl).await
    }

    async fn complete(&self, key: &str, ttl: Duration) -> Result<(), BoxError> {
        if self.complete_fails.load(Ordering::SeqCst) {
            return Err("complete failed".into());
        }
        self.keys.complete(key, ttl).await
    }

    async fn release(&self, key: &str) -> Result<(), BoxError> {
        self.keys.release(key).await
    }
}

type Run = Box<dyn FnOnce() -> BoxFuture<'static, Result<u32, std::io::Error>> + Send>;

fn ok(value: u32, runs: &Arc<AtomicUsize>) -> Run {
    let runs = runs.clone();
    Box::new(move || {
        Box::pin(async move {
            runs.fetch_add(1, Ordering::SeqCst);
            Ok(value)
        })
    })
}

fn failing() -> Run {
    Box::new(|| Box::pin(async { Err(std::io::Error::other("boom")) }))
}

/// Every call is the same instantiation, so one covers every path.
async fn once(store: &Scripted, run: Run) -> Result<Option<u32>, IdempotentError<std::io::Error>> {
    idempotent("evt_1", store, run, IdempotentOptions::default()).await
}

#[tokio::test(start_paused = true)]
async fn a_run_happens_once_per_key() {
    let store = Scripted::default();
    let runs = Arc::new(AtomicUsize::new(0));
    assert_eq!(once(&store, ok(7, &runs)).await.unwrap(), Some(7));
    assert_eq!(once(&store, ok(8, &runs)).await.unwrap(), None);
    assert_eq!(runs.load(Ordering::SeqCst), 1);
    let options = IdempotentOptions::default();
    assert_eq!(options.lock, Duration::from_secs(300));
    assert_eq!(options.keep, Duration::from_secs(86_400));
}

#[tokio::test(start_paused = true)]
async fn a_second_run_while_the_first_holds_the_key_is_already_running() {
    let store = Scripted::default();
    store
        .keys
        .claim("evt_1", Duration::from_secs(90))
        .await
        .unwrap();
    let error = once(&store, failing()).await.unwrap_err();
    assert_eq!(error.to_string(), "evt_1 is running elsewhere");
    let IdempotentError::AlreadyRunning(running) = &error else {
        panic!("already running")
    };
    assert_eq!(running.remaining, Duration::from_secs(90));
    let handler = crate::HandlerError::from(error);
    assert!(handler.find::<AlreadyRunning>().is_some());
}

#[tokio::test(start_paused = true)]
async fn a_failed_run_releases_the_key() {
    let store = Scripted::default();
    let failed = once(&store, failing()).await.unwrap_err();
    assert_eq!(failed.to_string(), "boom");
    assert!(matches!(failed, IdempotentError::Run(_)));
    assert_eq!(
        store
            .keys
            .claim("evt_1", Duration::from_secs(1))
            .await
            .unwrap(),
        Claim::Claimed
    );
}

#[tokio::test(start_paused = true)]
async fn a_store_that_fails_fails_the_run() {
    let store = Scripted::default();
    let runs = Arc::new(AtomicUsize::new(0));
    store.claim_fails.store(true, Ordering::SeqCst);
    let claim = once(&store, ok(1, &runs)).await.unwrap_err();
    assert_eq!(
        claim.to_string(),
        "the idempotency store failed: claim failed"
    );
    store.claim_fails.store(false, Ordering::SeqCst);
    store.complete_fails.store(true, Ordering::SeqCst);
    let complete = once(&store, ok(1, &runs)).await.unwrap_err();
    assert_eq!(
        complete.to_string(),
        "the idempotency store failed: complete failed"
    );
}
