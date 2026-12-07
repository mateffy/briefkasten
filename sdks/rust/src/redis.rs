//! [`RedisIdempotency`]: the keys of [`idempotent`](crate::idempotent) in a Redis that every
//! instance shares (feature `redis`).

use std::time::Duration;

use ::redis::aio::ConnectionLike;
use ::redis::{Cmd, cmd};

use crate::error::BoxError;
use crate::idempotent::{Claim, IdempotencyStore};

/// Takes a key for a run (`SET NX PX`), else says who holds it and for how long, in one step.
const CLAIM: &str = "if redis.call('SET', KEYS[1], 'running', 'NX', 'PX', ARGV[1]) then \
return {'claimed', 0} end \
return {redis.call('GET', KEYS[1]), redis.call('PTTL', KEYS[1])}";

/// An [`IdempotencyStore`] in Redis, over any async connection: a `MultiplexedConnection`, a
/// `ConnectionManager`, a cluster connection. A key is `<prefix><key>`, `running` while a run
/// holds it and `done` after, each with its time to live.
///
/// ```no_run
/// # async fn store() -> Result<(), Box<dyn std::error::Error>> {
/// let redis = redis::Client::open("redis://127.0.0.1/")?
///     .get_multiplexed_async_connection()
///     .await?;
/// let store = briefkasten::RedisIdempotency::new(redis);
/// # Ok(())
/// # }
/// ```
#[derive(Clone)]
pub struct RedisIdempotency<C> {
    connection: C,
    prefix: String,
}

impl<C> std::fmt::Debug for RedisIdempotency<C> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RedisIdempotency")
            .field("prefix", &self.prefix)
            .finish_non_exhaustive()
    }
}

impl<C> RedisIdempotency<C>
where
    C: ConnectionLike + Clone + Send + Sync,
{
    /// A store whose keys start with `briefkasten:idempotency:`.
    pub fn new(connection: C) -> Self {
        RedisIdempotency {
            connection,
            prefix: "briefkasten:idempotency:".to_owned(),
        }
    }

    /// The same store with its keys under another prefix.
    pub fn with_prefix(mut self, prefix: impl Into<String>) -> Self {
        self.prefix = prefix.into();
        self
    }

    async fn query<T: ::redis::FromRedisValue>(&self, command: Cmd) -> Result<T, BoxError> {
        let mut connection = self.connection.clone();
        Ok(command.query_async(&mut connection).await?)
    }

    fn key(&self, key: &str) -> String {
        format!("{}{key}", self.prefix)
    }
}

/// Whole milliseconds, at least one: Redis refuses a time to live of zero.
fn millis(ttl: Duration) -> u64 {
    u64::try_from(ttl.as_millis()).unwrap_or(u64::MAX).max(1)
}

impl<C> IdempotencyStore for RedisIdempotency<C>
where
    C: ConnectionLike + Clone + Send + Sync,
{
    async fn claim(&self, key: &str, ttl: Duration) -> Result<Claim, BoxError> {
        let mut command = cmd("EVAL");
        command
            .arg(CLAIM)
            .arg(1)
            .arg(self.key(key))
            .arg(millis(ttl));
        let (state, remaining): (String, i64) = self.query(command).await?;
        match state.as_str() {
            "claimed" => Ok(Claim::Claimed),
            "done" => Ok(Claim::Done),
            "running" => Ok(Claim::Running(Duration::from_millis(
                u64::try_from(remaining).unwrap_or(0),
            ))),
            other => Err(format!("the idempotency key {key} holds {other:?}").into()),
        }
    }

    async fn complete(&self, key: &str, ttl: Duration) -> Result<(), BoxError> {
        let mut command = cmd("SET");
        command
            .arg(self.key(key))
            .arg("done")
            .arg("PX")
            .arg(millis(ttl));
        self.query(command).await
    }

    async fn release(&self, key: &str) -> Result<(), BoxError> {
        let mut command = cmd("DEL");
        command.arg(self.key(key));
        self.query(command).await
    }
}

#[cfg(test)]
#[path = "redis_test.rs"]
mod tests;
