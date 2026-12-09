"""The briefkasten client for Python: receive verified webhook events from a briefkasten
gateway (briefkasten cloud, or one you host).

The gateway receives your providers' webhooks, checks their signatures and turns each into an
event. This library connects your app **out** to the gateway (over a WebSocket, else SSE) and
runs your handlers for the events it subscribed to, so your server needs no public URL. With
**delivery receipts**, each event is answered done or failed, and the gateway retries it by the
subscriber's policy.

There are two layers:

- :class:`Inbox`: register handlers with :meth:`Inbox.on`, then :meth:`Inbox.run` (or
  :meth:`Inbox.run_sync`). Every handler whose pattern matches runs, in registration order;
  without receipts one event at a time, with receipts up to ``concurrency`` at once, each event
  answered by how its handlers ended.
- :func:`listen`: an async iterator of :class:`Delivered` events for the app to settle itself.

Both reconnect with a jittered, doubling backoff after any drop, resume after the last event
they handed on, and end only on a final refusal (a refused token, a suspended or deleted
tenant, receipts required), as a :class:`BriefkastenError`.
"""

from briefkasten_client.cancellation import Cancellation
from briefkasten_client.client import Listen, listen
from briefkasten_client.errors import (
    ERROR_STATUS,
    AlreadyRunning,
    BriefkastenError,
    ErrorCode,
    ReceiptFailure,
)
from briefkasten_client.events import Event, event_address
from briefkasten_client.idempotent import (
    Claim,
    ClaimResult,
    IdempotencyStore,
    MemoryIdempotency,
    idempotent,
    memory_idempotency,
)
from briefkasten_client.inbox import Context, Handler, Inbox, LogLine
from briefkasten_client.patterns import address_pattern, matches_pattern
from briefkasten_client.protocol import DeliveryInfo, Hello, HelloReceipts, ReceiptError
from briefkasten_client.receipts import Delivered
from briefkasten_client.redis_store import RedisIdempotency, RedisLike, redis_idempotency
from briefkasten_client.standard_webhooks import (
    WEBHOOK_TOLERANCE_SECONDS,
    EndpointKey,
    EndpointPublicKey,
    EndpointSecret,
    VerifiedWebhook,
    WebhookError,
    WebhookRefusal,
    asymmetric_signature,
    challenge_response,
    public_key_bytes,
    secret_bytes,
    secret_key_bytes,
    symmetric_signature,
    valid_endpoint_id,
    verify_challenge_response,
    verify_webhook,
)
from briefkasten_client.stream import Transport
from briefkasten_client.version import PROTOCOL_VERSION, VERSION

__version__ = VERSION

__all__ = [
    "ERROR_STATUS",
    "PROTOCOL_VERSION",
    "VERSION",
    "WEBHOOK_TOLERANCE_SECONDS",
    "AlreadyRunning",
    "BriefkastenError",
    "Cancellation",
    "Claim",
    "ClaimResult",
    "Context",
    "Delivered",
    "DeliveryInfo",
    "EndpointKey",
    "EndpointPublicKey",
    "EndpointSecret",
    "ErrorCode",
    "Event",
    "Handler",
    "Hello",
    "HelloReceipts",
    "IdempotencyStore",
    "Inbox",
    "Listen",
    "LogLine",
    "MemoryIdempotency",
    "ReceiptError",
    "ReceiptFailure",
    "RedisIdempotency",
    "RedisLike",
    "Transport",
    "VerifiedWebhook",
    "WebhookError",
    "WebhookRefusal",
    "__version__",
    "address_pattern",
    "asymmetric_signature",
    "challenge_response",
    "event_address",
    "idempotent",
    "listen",
    "matches_pattern",
    "memory_idempotency",
    "public_key_bytes",
    "redis_idempotency",
    "secret_bytes",
    "secret_key_bytes",
    "symmetric_signature",
    "valid_endpoint_id",
    "verify_challenge_response",
    "verify_webhook",
]
