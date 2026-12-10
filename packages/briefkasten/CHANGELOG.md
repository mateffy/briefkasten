# Changelog

The notable changes to `briefkasten`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.6.0] - 2026-12-10

### Added

- `deliveryAnswer` reads the answer to a POSTed delivery the one way a push endpoint and a
  listener's forward both use: a 2xx is delivered, `410 Gone` asks not to be sent to again, a
  redirect is a failure, 429, 502 and 504 give their `Retry-After` (`retryAfterSeconds`, now
  exported here), and a failed answer keeps at most the first 1 KB of its body.
- Forwarding, the pieces a listener that proxies its events needs: `parseForwards` reads a
  `briefkasten.forward.json` (its forwards, each with a `to` URL, `match` globs, `as`
  (`standard-webhooks` or `raw`), `secret`, `timeoutSeconds` and `headers`), `forwardsThatMatch`
  picks the forwards that take an event, and `forwardRequestOf` builds the request one sends: the
  same delivery a push endpoint gets, signed with the same `signWebhook`, or the event itself,
  unsigned. `forwardTargetRefusal`, `resolvedTargetRefusal`, `targetHostName` and
  `loopbackAddress` say which targets are allowed: loopback or public, and private ones only when
  asked.

## [0.5.0] - 2026-12-09

### Added

- Standard Webhooks (https://www.standardwebhooks.com), one implementation on WebCrypto, in
  `briefkasten` and `briefkasten/spec`: `signWebhook`, `verifyWebhook` and `verifyWebhookValues`
  (`v1` HMAC-SHA256 with `whsec_` secrets, several for rotation; `v2a` Ed25519 with a `whpk_`
  public key and the endpoint id; the deprecated `v1a` verified, never sent; a five-minute
  tolerance), `symmetricSignature`, `asymmetricSignature`, `newWebhookSecret`,
  `newWebhookKeyPair`, `publicKeyOf`, and the spec's endpoint verification (`newChallenge`,
  `challengeResponse`, `verifyChallengeResponse`).
- The declarative engine's `standard-webhooks` verify scheme: `webhook-*`, `svix-*` or either
  headers, the provider's public keys and endpoint id from the source's inputs, each
  `webhook-id` published once, a `webhook-challenge` answered.
- Push endpoints: a subscriber may have an `endpoint` the gateway POSTs its events to, signed per
  Standard Webhooks, as `{ type, timestamp, data }` (`webhookPayload`, `webhookType`). With one,
  its delivery is mode `one` with receipts (`PUSH_DELIVERY`: ten attempts on the spec's schedule,
  `PUSH_SCHEDULE_SECONDS`, ±10%). `tokens.create` and `tokens.update` take `endpoint`,
  `rotateSecret` and `graceSeconds`; `subscribers.enableEndpoint` and
  `subscribers.verifyEndpoint` are new operations; `delivery.status` reports the endpoint.
  `endpointUrlRefusal` and `privateAddress` say which URLs an endpoint may have.
- A delivery backoff may be a schedule: `{ kind: "schedule", seconds, jitter }`.

### Changed

- The desired config a control plane pushes is `schema: 4`: every subscriber has an `endpoint`
  (or `null`). A gateway refuses a schema 3 push.
- The `hmac` scheme's `list` signature format is gone: every Standard Webhooks sender uses the
  `standard-webhooks` scheme; a stored custom source that used `list` is migrated.

## [0.4.0] - 2026-12-07

### Fixed

- A receipt sent while the WebSocket is closing is no longer lost: it stays owed, goes out on the
  next connection, and `onError` hears of it (not as a final error).

## [0.3.2] - 2026-12-07

### Fixed

- A receipts flush sends the receipts that were owed when it started, so a receipt settled during
  a flush waits for a flush of its own instead of riding on an answer it was not part of.
- A plain event adds no listener of its own.

## [0.3.1] - 2026-12-07

### Added

- The protocol has a version, `PROTOCOL_VERSION` (1.1).
- `connect()` takes `pingMs`, `onHello` and `onGap`, and says what it ended on.

### Fixed

- Every stream is at `<base>/api/v1/stream`, a multi-tenant gateway's too.

## [0.3.0] - 2026-12-07

### Added

- Delivery modes and receipts, in the model, the wire protocol and the client.
- Idempotent handlers.
- `connect()` reads `BRIEFKASTEN_INSTANCE`.

### Changed

- `run()` follows the delivery mode; reconnects are jittered.

### Fixed

- `close()` keeps the receipts of handlers still running.
- `app.on()` reads a short pattern as `source:event`, as the stream does.

## [0.2.0] - 2026-12-06

### Added

- The declarative webhook engine.

### Changed

- A source's secrets are a list.

### Fixed

- A browser bundle needs no Node built-in.

## [0.1.2] - 2026-12-06

### Changed

- A two-part filter is `source:event` everywhere.
- Its repository is github.com/mateffy/briefkasten, the packages' public home.

## [0.1.1] - 2026-12-05

### Added

- `briefkasten/match`: the routing rules, with no Node dependency.

## [0.1.0] - 2026-12-05

### Added

- The first release on npm.
