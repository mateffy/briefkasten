# Changelog

The notable changes to `@briefkasten/server`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.6.0] - 2026-12-10

### Fixed

- A push endpoint that answers a failure with a large body no longer has the whole body read: the
  receipt keeps its first 1 KB, and the gateway stops reading there.

## [0.5.0] - 2026-12-09

### Added

- Push endpoints: the gateway POSTs a subscriber's events to its endpoint, signed per Standard
  Webhooks with every live secret (and `v2a` with `endpoints.signingKey`, a `whsk_` key, when
  configured), retried on the subscriber's backoff (`Retry-After` honoured for 429, 502 and
  504); a `410 Gone` disables the endpoint until `subscribers.enableEndpoint`; redirects are not
  followed; in `multi` mode only `https` URLs on the internet are accepted.
- `subscribers.verifyEndpoint`: the spec's endpoint verification.
- The `standard-webhooks` verify scheme for sources.

### Changed

- The desired config is `schema: 4`; stored tenants are migrated once (every subscriber gets
  `endpoint: null`).

## [0.4.0] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.2] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.1] - 2026-12-07

### Added

- `bearerOf` is exported.

### Fixed

- Every stream is at `<base>/api/v1/stream`, a multi-tenant gateway's too.

## [0.3.0] - 2026-12-07

### Added

- Delivery modes and receipts: the dispatcher, in the API and on the stream.

### Fixed

- Every send path meters redeliveries.

## [0.2.0] - 2026-12-06

### Added

- De-duplication, and the adapters endpoint.

### Changed

- A source's secrets are a list; stored sources are migrated.

### Fixed

- Refused deliveries are listed again.

## [0.1.2] - 2026-12-06

### Changed

- Its repository is github.com/mateffy/briefkasten, the packages' public home.

## [0.1.1] - 2026-12-05

### Changed

- Built on briefkasten 0.1.1.

## [0.1.0] - 2026-12-05

### Added

- The first release on npm.
