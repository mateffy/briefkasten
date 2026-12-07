//! The errors: a gateway's refusal ([`Error::Api`] with an [`ErrorCode`]), a connection that
//! failed, and what a handler fails with ([`HandlerError`], [`AlreadyRunning`],
//! [`ReceiptFailure`]).

use std::any::type_name;
use std::borrow::Cow;
use std::error::Error as StdError;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::protocol::ReceiptError;

/// Any error, boxed: what an [`IdempotencyStore`](crate::IdempotencyStore) fails with.
pub type BoxError = Box<dyn StdError + Send + Sync + 'static>;

/// One of the gateway API's error codes. A refusal whose body names no known code takes its
/// status's code.
#[non_exhaustive]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ErrorCode {
    /// `bad_request` (400)
    BadRequest,
    /// `bad_signature` (400)
    BadSignature,
    /// `unauthorized` (401)
    Unauthorized,
    /// `forbidden` (403)
    Forbidden,
    /// `tenant_suspended` (403)
    TenantSuspended,
    /// `terms_not_accepted` (400)
    TermsNotAccepted,
    /// `terms_version_mismatch` (400)
    TermsVersionMismatch,
    /// `not_found` (404)
    NotFound,
    /// `conflict` (409)
    Conflict,
    /// `read_only` (409)
    ReadOnly,
    /// `limit` (403)
    Limit,
    /// `too_large` (413)
    TooLarge,
    /// `rate_limited` (429)
    RateLimited,
    /// `receipts_required` (400)
    ReceiptsRequired,
    /// `unavailable` (501)
    Unavailable,
}

/// Every code with its name and status, in the API's order.
const CODES: [(ErrorCode, &str, u16); 15] = [
    (ErrorCode::BadRequest, "bad_request", 400),
    (ErrorCode::BadSignature, "bad_signature", 400),
    (ErrorCode::Unauthorized, "unauthorized", 401),
    (ErrorCode::Forbidden, "forbidden", 403),
    (ErrorCode::TenantSuspended, "tenant_suspended", 403),
    (ErrorCode::TermsNotAccepted, "terms_not_accepted", 400),
    (
        ErrorCode::TermsVersionMismatch,
        "terms_version_mismatch",
        400,
    ),
    (ErrorCode::NotFound, "not_found", 404),
    (ErrorCode::Conflict, "conflict", 409),
    (ErrorCode::ReadOnly, "read_only", 409),
    (ErrorCode::Limit, "limit", 403),
    (ErrorCode::TooLarge, "too_large", 413),
    (ErrorCode::RateLimited, "rate_limited", 429),
    (ErrorCode::ReceiptsRequired, "receipts_required", 400),
    (ErrorCode::Unavailable, "unavailable", 501),
];

impl ErrorCode {
    /// The code as the API writes it, e.g. `tenant_suspended`.
    pub fn as_str(self) -> &'static str {
        Self::entry(self).1
    }

    /// The HTTP status the API answers this code with.
    pub fn status(self) -> u16 {
        Self::entry(self).2
    }

    /// The code the API names so; `None` for one this library does not know.
    pub fn from_name(name: &str) -> Option<Self> {
        CODES
            .iter()
            .find(|entry| entry.1 == name)
            .map(|entry| entry.0)
    }

    /// The first code with that status, else `bad_request`.
    pub(crate) fn of_status(status: u16) -> Self {
        CODES
            .iter()
            .find(|entry| entry.2 == status)
            .map_or(ErrorCode::BadRequest, |entry| entry.0)
    }

    fn entry(self) -> &'static (ErrorCode, &'static str, u16) {
        CODES
            .iter()
            .find(|entry| entry.0 == self)
            .expect("every code is in CODES")
    }
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// What went wrong.
///
/// A refusal of the gateway, or of this library before it connects, is [`Error::Api`]. The
/// errors the client goes on after (a connection that failed, a refusal it retries, a handler
/// that failed) reach the `on_error` handlers; the one it ends on is returned by
/// [`Inbox::run_until`](crate::Inbox::run_until), or yielded last by
/// [`Client::listen`](crate::Client::listen).
#[non_exhaustive]
#[derive(Debug, Clone, thiserror::Error)]
pub enum Error {
    /// A refusal: an API error code, its message, the HTTP status (the code's, or the one the
    /// answer came with: a 503 without a known code is a `bad_request` with status 503), and
    /// what the error's body adds.
    #[error("briefkasten: {code}: {message}")]
    Api {
        /// The error code.
        code: ErrorCode,
        /// What the gateway (or this library) said.
        message: String,
        /// The HTTP status.
        status: u16,
        /// The error body's `details`, when it had any.
        details: Option<Value>,
    },
    /// A connection that failed: it did not open, or a receipt could not be sent on it.
    #[error("briefkasten: {0}")]
    Transport(#[source] Arc<dyn StdError + Send + Sync + 'static>),
    /// A handler of an [`Inbox`](crate::Inbox) failed (or panicked).
    #[error("{0}")]
    Handler(HandlerError),
    /// A line a handler told with [`Context::log`](crate::Context::log).
    #[error("{0}")]
    Log(String),
}

impl Error {
    /// The API error code, for a refusal.
    pub fn code(&self) -> Option<ErrorCode> {
        match self {
            Error::Api { code, .. } => Some(*code),
            _ => None,
        }
    }

    /// A refusal with its code's status.
    pub(crate) fn api(code: ErrorCode, message: impl Into<String>) -> Self {
        Error::Api {
            code,
            message: message.into(),
            status: code.status(),
            details: None,
        }
    }

    /// A connection's failure.
    pub(crate) fn transport(error: impl StdError + Send + Sync + 'static) -> Self {
        Error::Transport(Arc::new(error))
    }
}

/// The error an answer's body describes: `{ "error": { code, message, details } }`. A body
/// without a known code takes its status's code; one without a message says the status.
pub(crate) fn api_error_of(status: u16, body: &[u8]) -> Error {
    let parsed: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let inner = &parsed["error"];
    let code = inner["code"]
        .as_str()
        .and_then(ErrorCode::from_name)
        .unwrap_or_else(|| ErrorCode::of_status(status));
    let message = inner["message"]
        .as_str()
        .map_or_else(|| format!("HTTP {status}"), str::to_owned);
    let details = inner.get("details").cloned();
    Error::Api {
        code,
        message,
        status,
        details,
    }
}

/// What a handler fails with: any error, with the type name its receipt reports.
///
/// The `?` operator turns any error into one and keeps its type's name
/// (`std::any::type_name`), so a failed receipt reports the error's message, its type and its
/// source chain. [`HandlerError::msg`] makes one from a message alone.
///
/// ```
/// use briefkasten::HandlerError;
///
/// fn parse(text: &str) -> Result<u32, HandlerError> {
///     Ok(text.parse::<u32>()?) // a ParseIntError, named core::num::error::ParseIntError
/// }
/// assert_eq!(parse("x").unwrap_err().type_name(), Some("core::num::error::ParseIntError"));
/// let frozen = HandlerError::msg("deploys are frozen").with_type("Frozen");
/// assert_eq!(frozen.to_string(), "deploys are frozen");
/// ```
#[derive(Clone)]
pub struct HandlerError {
    error: Arc<dyn StdError + Send + Sync + 'static>,
    kind: Option<Cow<'static, str>>,
}

/// A failure that is only a message.
#[derive(Debug)]
struct Message(String);

impl fmt::Display for Message {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl StdError for Message {}

impl HandlerError {
    /// A failure that is a message, without a type.
    pub fn msg(message: impl Into<String>) -> Self {
        HandlerError {
            error: Arc::new(Message(message.into())),
            kind: None,
        }
    }

    /// A boxed error (whose type is no longer known).
    pub fn from_boxed(error: BoxError) -> Self {
        HandlerError {
            error: Arc::from(error),
            kind: None,
        }
    }

    /// The same failure, reported with this type name.
    pub fn with_type(mut self, kind: impl Into<Cow<'static, str>>) -> Self {
        self.kind = Some(kind.into());
        self
    }

    /// The type name its receipt reports, when it is known.
    pub fn type_name(&self) -> Option<&str> {
        self.kind.as_deref()
    }

    /// The error itself.
    pub fn get_ref(&self) -> &(dyn StdError + Send + Sync + 'static) {
        &*self.error
    }

    /// The first error of type `T` in its chain: the error, then its sources.
    pub fn find<T: StdError + 'static>(&self) -> Option<&T> {
        let mut next: Option<&(dyn StdError + 'static)> = Some(self.get_ref());
        while let Some(error) = next {
            if let Some(found) = error.downcast_ref::<T>() {
                return Some(found);
            }
            next = error.source();
        }
        None
    }

    /// Its sources' messages, one per line, the closest first.
    pub(crate) fn chain(&self) -> String {
        let mut lines = Vec::new();
        let mut next = self.error.source();
        while let Some(error) = next {
            lines.push(error.to_string());
            next = error.source();
        }
        lines.join("\n")
    }
}

impl<E: StdError + Send + Sync + 'static> From<E> for HandlerError {
    fn from(error: E) -> Self {
        HandlerError {
            error: Arc::new(error),
            kind: Some(Cow::Borrowed(type_name::<E>())),
        }
    }
}

impl fmt::Display for HandlerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(&self.error, f)
    }
}

impl fmt::Debug for HandlerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(&self.error, f)
    }
}

/// What [`idempotent`](crate::idempotent) fails with while another run holds the key. A handler
/// that fails with it (anywhere in its error's chain) is answered failed with a `retryIn` of the
/// lock's remaining time (at least a second) and no error, so the duplicate waits instead of
/// running twice.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{key} is running elsewhere")]
pub struct AlreadyRunning {
    /// The key another run holds.
    pub key: String,
    /// How long its lock still holds.
    pub remaining: Duration,
}

/// A failure that says what its receipt reports, exactly: a handler that fails with it is
/// answered failed with [`ReceiptFailure::receipt`] as the receipt's error (trimmed to the
/// protocol's limits).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{}", receipt.message)]
pub struct ReceiptFailure {
    /// The receipt's error.
    pub receipt: ReceiptError,
}

#[cfg(test)]
#[path = "error_test.rs"]
mod tests;
