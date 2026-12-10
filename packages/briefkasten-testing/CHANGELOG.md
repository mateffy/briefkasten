# Changelog

The notable changes to `@briefkasten/testing`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.6.0] - 2026-12-10

### Added

- `forwardDeliveryProblems` in `@briefkasten/testing/push-delivery` holds a listener's forwarded
  request to the push delivery's checks (the request, its `v1` signatures, the payload), plus the
  `x-briefkasten-*` headers a forward adds.

## [0.5.0] - 2026-12-09

### Added

- `@briefkasten/testing/standard-webhooks`: the spec's vectors against any implementation.
- The push delivery kit: an offline endpoint for a gateway's push tests.

## [0.4.0] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.
