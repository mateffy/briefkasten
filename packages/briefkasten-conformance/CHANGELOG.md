# Changelog

The notable changes to `@briefkasten/conformance`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.6.0] - 2026-12-10

### Fixed

- A scripted drop ends the socket at once, after what was already written, so a client sees the
  frames before the drop.

## [0.5.0] - 2026-12-09

### Added

- `vectors/standard-webhooks.json`: the spec's test vectors, passed by the TypeScript core, the
  Node gateway, the Cloudflare tenant object and the Go, Python and Rust SDKs.
- The push delivery scenario.

## [0.4.0] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.
