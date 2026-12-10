# Changelog

The notable changes to `github.com/mateffy/briefkasten/sdks/go`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.6.0] - 2026-12-10

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.5.0] - 2026-12-09

### Added

- `VerifyWebhook` verifies a push delivery signed per
  [Standard Webhooks](https://www.standardwebhooks.com) 1.0.0: `v1` (HMAC-SHA256, `whsec_`
  secrets, several for rotation), `v2a` (Ed25519 with a `whpk_` public key and the endpoint id) and
  the deprecated `v1a`, the timestamp within a tolerance (five minutes by default). Its refusals
  are a `WebhookError` (`ErrWebhookMissingHeaders`, `ErrWebhookInvalidHeaders`,
  `ErrWebhookNoMatch`, `ErrWebhookTooOld`, `ErrWebhookTooNew`). `ChallengeResponse` and
  `VerifyChallengeResponse` do the spec's endpoint verification; `SymmetricSignature` and
  `AsymmetricSignature` sign. Checked against the shared vectors of the conformance suite.

## [0.4.0] - 2026-12-07

### Added

- The first release: the briefkasten client for Go, protocol 1.1. `Connect` and the inbox, the
  low-level `Client.Listen`, delivery receipts, `Idempotent` with a memory and a `database/sql`
  store. It passes every conformance scenario of protocol 1.1 over both transports.
