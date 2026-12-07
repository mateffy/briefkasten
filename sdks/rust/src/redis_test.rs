use ::redis::Value;
use redis_test::{MockCmd, MockRedisConnection};

use super::*;

fn claim(key: &str, ttl_ms: u64) -> Cmd {
    let mut command = cmd("EVAL");
    command.arg(CLAIM).arg(1).arg(key).arg(ttl_ms);
    command
}

fn answer(state: &str, ms: i64) -> Value {
    Value::Array(vec![
        Value::BulkString(state.as_bytes().to_vec()),
        Value::Int(ms),
    ])
}

#[tokio::test]
async fn a_claim_says_who_holds_the_key() {
    let key = "briefkasten:idempotency:evt_1";
    let connection = MockRedisConnection::new(vec![
        MockCmd::new(claim(key, 60_000), Ok(answer("claimed", 0))),
        MockCmd::new(claim(key, 60_000), Ok(answer("running", 2500))),
        MockCmd::new(claim(key, 60_000), Ok(answer("running", -2))),
        MockCmd::new(claim(key, 60_000), Ok(answer("done", 1000))),
        MockCmd::new(claim(key, 60_000), Ok(answer("odd", 1))),
    ]);
    let store = RedisIdempotency::new(connection);
    let ttl = Duration::from_secs(60);
    assert_eq!(store.claim("evt_1", ttl).await.unwrap(), Claim::Claimed);
    assert_eq!(
        store.claim("evt_1", ttl).await.unwrap(),
        Claim::Running(Duration::from_millis(2500))
    );
    assert_eq!(
        store.claim("evt_1", ttl).await.unwrap(),
        Claim::Running(Duration::ZERO)
    );
    assert_eq!(store.claim("evt_1", ttl).await.unwrap(), Claim::Done);
    let odd = store.claim("evt_1", ttl).await.unwrap_err();
    assert_eq!(odd.to_string(), "the idempotency key evt_1 holds \"odd\"");
}

#[tokio::test]
async fn complete_and_release_set_and_delete_the_key_under_its_prefix() {
    let connection = MockRedisConnection::new(vec![
        MockCmd::new(
            cmd("SET").arg("app:evt_1").arg("done").arg("PX").arg(1),
            Ok("OK"),
        ),
        MockCmd::new(cmd("DEL").arg("app:evt_1"), Ok(1)),
    ]);
    let store = RedisIdempotency::new(connection).with_prefix("app:");
    store.complete("evt_1", Duration::ZERO).await.unwrap();
    store.release("evt_1").await.unwrap();
    assert!(format!("{store:?}").contains("app:"));
}

#[tokio::test]
async fn a_redis_error_is_the_stores() {
    let connection = MockRedisConnection::new(vec![MockCmd::new(
        cmd("DEL").arg("briefkasten:idempotency:k"),
        Err::<i64, _>(::redis::RedisError::from((::redis::ErrorKind::Io, "gone"))),
    )]);
    let store = RedisIdempotency::new(connection);
    assert!(store.release("k").await.is_err());
}

#[test]
fn a_time_to_live_is_whole_milliseconds_at_least_one() {
    assert_eq!(millis(Duration::ZERO), 1);
    assert_eq!(millis(Duration::from_millis(1500)), 1500);
    assert_eq!(millis(Duration::MAX), u64::MAX);
}

#[tokio::test]
async fn a_claim_that_fails_is_the_stores_error() {
    let connection = MockRedisConnection::new(vec![MockCmd::new(
        claim("briefkasten:idempotency:k", 1000),
        Err::<i64, _>(::redis::RedisError::from((::redis::ErrorKind::Io, "gone"))),
    )]);
    let store = RedisIdempotency::new(connection);
    assert!(store.claim("k", Duration::from_secs(1)).await.is_err());
}
