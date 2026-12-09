//! Standard Webhooks (<https://www.standardwebhooks.com>, the spec at
//! <https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md>):
//! what a briefkasten gateway signs a push delivery to your app with, and what you verify it
//! with here.
//!
//! - The headers: `webhook-id` (the same on every attempt), `webhook-timestamp` (unix seconds)
//!   and `webhook-signature`, a space-separated list of signatures, so a key can be rotated
//!   without a gap: the delivery is signed with every active key.
//! - Symmetric (`v1`): HMAC-SHA256 over `<id>.<timestamp>.<payload>`, keyed with the bytes after
//!   `whsec_`, base64.
//! - Asymmetric (`v2a`): Ed25519 over the SHA-256 of `<endpoint id>.<id>.<timestamp>.<payload>`,
//!   verified with the `whpk_` public key and the endpoint id the producer shared. `v1a`
//!   (Ed25519 over the content itself, no endpoint id) is what the spec defined before: it is
//!   verified, never produced.
//! - The timestamp must be within five minutes of now, either way; the id is the idempotency key.
//! - Endpoint verification (the spec's extension): a `webhook-challenge` is answered with
//!   `webhook-challenge-response`, an HMAC with a key derived from the endpoint's key.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::DecodePaddingMode;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

/// The header of a delivery's id.
pub const WEBHOOK_ID: &str = "webhook-id";
/// The header of a delivery's timestamp, unix seconds.
pub const WEBHOOK_TIMESTAMP: &str = "webhook-timestamp";
/// The header of a delivery's signatures.
pub const WEBHOOK_SIGNATURE: &str = "webhook-signature";
/// The header of an endpoint verification challenge.
pub const WEBHOOK_CHALLENGE: &str = "webhook-challenge";
/// The header of the answer to an endpoint verification challenge.
pub const WEBHOOK_CHALLENGE_RESPONSE: &str = "webhook-challenge-response";

/// How far a delivery's timestamp may be from now, either way, by default.
pub const WEBHOOK_TOLERANCE: Duration = Duration::from_secs(300);

const ED25519_BYTES: usize = 32;
const MIN_WHSEC_BYTES: usize = 24;
const SECRET_PREFIX: &str = "whsec_";
const PUBLIC_PREFIX: &str = "whpk_";
const SIGNING_PREFIX: &str = "whsk_";
const WEV_LABEL: &[u8] = b"wev-v1";

/// Base64 without its padding, whatever the last character's unused bits.
const UNPADDED: GeneralPurpose = GeneralPurpose::new(
    &base64::alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::RequireNone)
        .with_decode_allow_trailing_bits(true),
);

/// Why a delivery does not verify.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum WebhookError {
    /// A header is missing or empty.
    #[error("webhook missing_headers")]
    MissingHeaders,
    /// `webhook-timestamp` is not an integer.
    #[error("webhook invalid_headers")]
    InvalidHeaders,
    /// No signature verifies with any key.
    #[error("webhook no_match")]
    NoMatch,
    /// The timestamp is further in the past than the tolerance.
    #[error("webhook too_old")]
    TooOld,
    /// The timestamp is further in the future than the tolerance.
    #[error("webhook too_new")]
    TooNew,
}

impl WebhookError {
    /// The spec's name for it: `missing_headers`, `invalid_headers`, `no_match`, `too_old` or
    /// `too_new`.
    pub fn code(self) -> &'static str {
        match self {
            WebhookError::MissingHeaders => "missing_headers",
            WebhookError::InvalidHeaders => "invalid_headers",
            WebhookError::NoMatch => "no_match",
            WebhookError::TooOld => "too_old",
            WebhookError::TooNew => "too_new",
        }
    }
}

/// Standard base64, padded or not; `None` when the text is not written in it.
fn decode_base64(text: &str) -> Option<Vec<u8>> {
    let trimmed = text.trim_end_matches('=');
    if text.len() - trimmed.len() > 2 {
        return None;
    }
    UNPADDED.decode(trimmed).ok()
}

fn encode_base64(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// The key of a symmetric secret (`whsec_` optional, base64 of at least 24 bytes); `None` when
/// it is not one.
pub fn secret_bytes(secret: &str) -> Option<Vec<u8>> {
    let key = decode_base64(secret.strip_prefix(SECRET_PREFIX).unwrap_or(secret))?;
    (key.len() >= MIN_WHSEC_BYTES).then_some(key)
}

/// The 32 bytes of a key written with its prefix; `None` when it is not one.
fn prefixed_key(key: &str, prefix: &str) -> Option<[u8; ED25519_BYTES]> {
    decode_base64(key.strip_prefix(prefix)?)?.try_into().ok()
}

/// The 32 bytes of a `whpk_` public key (the prefix required); `None` when it is not one.
pub fn public_key_bytes(public_key: &str) -> Option<[u8; 32]> {
    prefixed_key(public_key, PUBLIC_PREFIX)
}

/// The 32-byte seed of a `whsk_` secret key (the prefix required); `None` when it is not one.
pub fn secret_key_bytes(secret_key: &str) -> Option<[u8; 32]> {
    prefixed_key(secret_key, SIGNING_PREFIX)
}

/// Whether an endpoint id can be signed for: not empty, and without a `.`.
pub fn valid_endpoint_id(endpoint_id: &str) -> bool {
    !endpoint_id.is_empty() && !endpoint_id.contains('.')
}

/// What a signature covers: `[<endpoint id>.]<id>.<timestamp>.<payload>`.
fn content(endpoint_id: Option<&str>, id: &str, timestamp: i64, payload: &[u8]) -> Vec<u8> {
    let head = match endpoint_id {
        Some(endpoint) => format!("{endpoint}.{id}.{timestamp}."),
        None => format!("{id}.{timestamp}."),
    };
    [head.as_bytes(), payload].concat()
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> Vec<u8> {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("HMAC takes any key");
    mac.update(message);
    mac.finalize().into_bytes().to_vec()
}

/// A `v1` signature, `v1,<base64>`, with a `whsec_` secret; `None` when the secret is not one.
pub fn symmetric_signature(
    secret: &str,
    id: &str,
    timestamp: i64,
    payload: &[u8],
) -> Option<String> {
    let key = secret_bytes(secret)?;
    let signature = hmac_sha256(&key, &content(None, id, timestamp, payload));
    Some(format!("v1,{}", encode_base64(&signature)))
}

/// A `v2a` signature, `v2a,<base64>`, with a `whsk_` secret key, for one endpoint; `None` when
/// the secret key or the endpoint id is not one.
pub fn asymmetric_signature(
    secret_key: &str,
    endpoint_id: &str,
    id: &str,
    timestamp: i64,
    payload: &[u8],
) -> Option<String> {
    let seed = secret_key_bytes(secret_key).filter(|_| valid_endpoint_id(endpoint_id))?;
    let digest = Sha256::digest(content(Some(endpoint_id), id, timestamp, payload));
    let signature = SigningKey::from_bytes(&seed).sign(&digest);
    Some(format!("v2a,{}", encode_base64(&signature.to_bytes())))
}

/// What a delivery is verified with.
#[derive(Debug, Clone, Default)]
pub struct WebhookVerifying {
    /// `whsec_` secrets (the prefix optional): a `v1` signature by any of them verifies.
    pub secrets: Vec<String>,
    /// Trusted `whpk_` public keys: a `v2a` (or `v1a`) signature by any of them verifies.
    pub public_keys: Vec<String>,
    /// The endpoint id the producer shared with the public key: `v2a` signs it too.
    pub endpoint_id: Option<String>,
    /// How far the timestamp may be from now, either way (`None`: [`WEBHOOK_TOLERANCE`]).
    pub tolerance: Option<Duration>,
    /// Checks no tolerance at all.
    pub skip_timestamp_check: bool,
    /// The time to check the timestamp against (`None`: the clock).
    pub now: Option<SystemTime>,
}

/// A delivery that verified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedWebhook {
    /// The delivery's `webhook-id`, its idempotency key.
    pub id: String,
    /// When it was sent, unix seconds.
    pub timestamp: i64,
    /// The secret that verified it; `None` for a public key.
    pub secret: Option<String>,
}

/// The signatures of a header under one version: entries without a comma, and those under
/// another version, are skipped.
fn signatures_of<'a>(header: &'a str, version: &'a str) -> impl Iterator<Item = &'a str> {
    header.split(' ').filter_map(move |entry| {
        entry
            .strip_prefix(version)
            .and_then(|rest| rest.strip_prefix(','))
    })
}

/// Whether a `v2a` (or `v1a`) signature verifies with one of the public keys.
fn verifies_asymmetric(
    verifying: &WebhookVerifying,
    id: &str,
    timestamp: i64,
    signature: &str,
    payload: &[u8],
) -> bool {
    let mut candidates: Vec<(&str, Vec<u8>)> = Vec::new();
    if let Some(endpoint) = verifying
        .endpoint_id
        .as_deref()
        .filter(|endpoint| valid_endpoint_id(endpoint))
    {
        let digest = Sha256::digest(content(Some(endpoint), id, timestamp, payload)).to_vec();
        candidates.extend(signatures_of(signature, "v2a").map(|value| (value, digest.clone())));
    }
    let plain = content(None, id, timestamp, payload);
    candidates.extend(signatures_of(signature, "v1a").map(|value| (value, plain.clone())));
    let decoded: Vec<(Signature, Vec<u8>)> = candidates
        .into_iter()
        .filter_map(|(value, signed)| {
            let bytes = decode_base64(value)?;
            Some((Signature::from_slice(&bytes).ok()?, signed))
        })
        .collect();
    verifying
        .public_keys
        .iter()
        .filter_map(|key| VerifyingKey::from_bytes(&public_key_bytes(key)?).ok())
        .any(|key| {
            decoded
                .iter()
                .any(|(signature, signed)| key.verify(signed, signature).is_ok())
        })
}

/// Verifies a Standard Webhooks delivery: its headers (name and value pairs, any case), and the
/// raw body exactly as it came (never JSON parsed and written again). The headers are checked,
/// then the timestamp, then every signature against every key, in constant time for `v1`.
///
/// ```
/// use briefkasten::{WebhookVerifying, symmetric_signature, verify_webhook};
///
/// let secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
/// let body = br#"{"type":"github.push"}"#;
/// let signature = symmetric_signature(secret, "msg_1", 1_700_000_000, body).unwrap();
/// let headers = [
///     ("webhook-id", "msg_1"),
///     ("webhook-timestamp", "1700000000"),
///     ("webhook-signature", signature.as_str()),
/// ];
/// let verifying = WebhookVerifying {
///     secrets: vec![secret.to_owned()],
///     skip_timestamp_check: true,
///     ..WebhookVerifying::default()
/// };
/// let verified = verify_webhook(headers, body, &verifying).unwrap();
/// assert_eq!(verified.id, "msg_1");
/// ```
pub fn verify_webhook<I, K, V>(
    headers: I,
    payload: &[u8],
    verifying: &WebhookVerifying,
) -> Result<VerifiedWebhook, WebhookError>
where
    I: IntoIterator<Item = (K, V)>,
    K: AsRef<str>,
    V: AsRef<str>,
{
    let mut found = Found::default();
    for (name, value) in headers {
        found.take(name.as_ref(), value.as_ref());
    }
    verify_found(found, payload, verifying)
}

/// The three headers of a delivery, as they were found.
#[derive(Default)]
struct Found {
    id: Option<String>,
    timestamp: Option<String>,
    signature: Option<String>,
}

impl Found {
    /// Takes a header when it is one of the three and the first of its name.
    fn take(&mut self, name: &str, value: &str) {
        let slot = match name.to_ascii_lowercase().as_str() {
            WEBHOOK_ID => &mut self.id,
            WEBHOOK_TIMESTAMP => &mut self.timestamp,
            WEBHOOK_SIGNATURE => &mut self.signature,
            _ => return,
        };
        slot.get_or_insert_with(|| value.to_owned());
    }
}

/// [`verify_webhook`], once the headers are found.
fn verify_found(
    found: Found,
    payload: &[u8],
    verifying: &WebhookVerifying,
) -> Result<VerifiedWebhook, WebhookError> {
    let present = |value: Option<String>| value.filter(|value| !value.is_empty());
    let (Some(id), Some(stamp), Some(signature)) = (
        present(found.id),
        present(found.timestamp),
        present(found.signature),
    ) else {
        return Err(WebhookError::MissingHeaders);
    };
    if !stamp.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(WebhookError::InvalidHeaders);
    }
    let timestamp: i64 = stamp.parse().map_err(|_| WebhookError::InvalidHeaders)?;
    if !verifying.skip_timestamp_check {
        let tolerance = verifying.tolerance.unwrap_or(WEBHOOK_TOLERANCE).as_secs();
        let tolerance = i64::try_from(tolerance).unwrap_or(i64::MAX);
        let now = verifying.now.unwrap_or_else(SystemTime::now);
        let now = now.duration_since(UNIX_EPOCH).map_or(0, |since| {
            i64::try_from(since.as_secs()).unwrap_or(i64::MAX)
        });
        if now.saturating_sub(timestamp) > tolerance {
            return Err(WebhookError::TooOld);
        }
        if timestamp.saturating_sub(now) > tolerance {
            return Err(WebhookError::TooNew);
        }
    }
    let given: Vec<&str> = signatures_of(&signature, "v1").collect();
    for secret in &verifying.secrets {
        let Some(key) = secret_bytes(secret) else {
            continue;
        };
        let expected = encode_base64(&hmac_sha256(&key, &content(None, &id, timestamp, payload)));
        // Every signature is compared, none skipped, so the time says nothing about which matched.
        let found = given.iter().fold(subtle::Choice::from(0), |found, value| {
            found | expected.as_bytes().ct_eq(value.as_bytes())
        });
        if bool::from(found) {
            return Ok(VerifiedWebhook {
                id,
                timestamp,
                secret: Some(secret.clone()),
            });
        }
    }
    if verifies_asymmetric(verifying, &id, timestamp, &signature, payload) {
        return Ok(VerifiedWebhook {
            id,
            timestamp,
            secret: None,
        });
    }
    Err(WebhookError::NoMatch)
}

/// An endpoint's key for endpoint verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EndpointKey {
    /// A symmetric endpoint's `whsec_` secret.
    Secret(String),
    /// An asymmetric endpoint's `whpk_` public key, and the endpoint id it signs for.
    PublicKey {
        /// The `whpk_` public key.
        public_key: String,
        /// The endpoint id.
        endpoint_id: String,
    },
}

impl EndpointKey {
    /// The key bytes and the signature version; `None` when it does not read.
    fn read(&self) -> Option<(Vec<u8>, &'static str)> {
        match self {
            EndpointKey::Secret(secret) => Some((secret_bytes(secret)?, "v1")),
            EndpointKey::PublicKey {
                public_key,
                endpoint_id,
            } => {
                let bytes =
                    public_key_bytes(public_key).filter(|_| valid_endpoint_id(endpoint_id))?;
                Some(([&bytes[..], b".", endpoint_id.as_bytes()].concat(), "v2a"))
            }
        }
    }
}

/// The answer to an endpoint verification challenge: the `webhook-challenge-response` header
/// for a `webhook-challenge`, `<version>,base64(HMAC(HMAC(key, "wev-v1"), challenge))`; `None`
/// when the key does not read.
pub fn challenge_response(key: &EndpointKey, challenge: &str) -> Option<String> {
    let (bytes, version) = key.read()?;
    let verification = hmac_sha256(&bytes, WEV_LABEL);
    let signature = hmac_sha256(&verification, challenge.as_bytes());
    Some(format!("{version},{}", encode_base64(&signature)))
}

/// Whether a `webhook-challenge-response` header answers a challenge with one of the endpoint's
/// keys: the whole header, compared in constant time.
pub fn verify_challenge_response(keys: &[EndpointKey], challenge: &str, header: &str) -> bool {
    let matched = keys
        .iter()
        .filter_map(|key| challenge_response(key, challenge))
        .fold(subtle::Choice::from(0), |matched, expected| {
            matched | expected.as_bytes().ct_eq(header.as_bytes())
        });
    bool::from(matched)
}

#[cfg(test)]
#[path = "standard_webhooks_test.rs"]
mod tests;
