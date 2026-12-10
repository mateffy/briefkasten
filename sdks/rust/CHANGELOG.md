# Changelog

The notable changes to `briefkasten`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.6.0] - 2026-12-10

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.5.0] - 2026-12-09

### Added

- `verify_webhook` verifies a push delivery signed per
  [Standard Webhooks](https://www.standardwebhooks.com) 1.0.0: `v1` (HMAC-SHA256, `whsec_`
  secrets, several for rotation), `v2a` (Ed25519 with a `whpk_` public key and the endpoint id) and
  the deprecated `v1a`, the timestamp within a tolerance (five minutes by default). A refusal is a
  `WebhookError` (`MissingHeaders`, `InvalidHeaders`, `NoMatch`, `TooOld`, `TooNew`).
  `challenge_response` and `verify_challenge_response` do the spec's endpoint verification;
  `symmetric_signature` and `asymmetric_signature` sign. Checked against the shared vectors of the
  conformance suite. New dependencies: `base64`, `ed25519-dalek`, `hmac`, `sha2`, `subtle`.

## [0.4.0] - 2026-12-07

### Changed

- The version moves from 0.1.0 to 0.4.0: every briefkasten package, in every language, now shares
  one version.

## [0.1.0] - 2026-12-07

### Added

- The first release: the briefkasten client for Rust, protocol 1.1. `Inbox` with its handlers, the low-level `Client::listen` stream, delivery receipts, `idempotent` with a memory store and a Redis store (feature `redis`). It passes every conformance scenario of protocol 1.1 over both transports.
