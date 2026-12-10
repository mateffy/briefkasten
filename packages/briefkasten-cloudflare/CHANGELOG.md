# Changelog

The notable changes to `@briefkasten/cloudflare`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.6.0] - 2026-12-10

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.5.0] - 2026-12-09

### Added

- Push endpoints, as on the Node gateway: the tenant object POSTs a subscriber's events through
  the Worker's `fetch`, signed per Standard Webhooks; `ENDPOINT_SIGNING_KEY` (a `whsk_` key) adds
  `v2a` signatures.
- The `standard-webhooks` verify scheme for sources.

### Changed

- The desired config is `schema: 4`.

## [0.4.0] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.2] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.1] - 2026-12-07

### Fixed

- Every stream is at `<base>/api/v1/stream`, a multi-tenant gateway's too.

## [0.3.0] - 2026-12-07

### Added

- Delivery modes and receipts: the dispatcher in the Worker.

## [0.2.0] - 2026-12-06

### Added

- De-duplication, and the adapters endpoint.

### Changed

- A source's secrets are a list; stored sources are migrated.

## [0.1.1] - 2026-12-06

### Changed

- Its repository is github.com/mateffy/briefkasten, the packages' public home.

## [0.1.0] - 2026-12-05

### Added

- The first release on npm.
