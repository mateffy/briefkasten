# Changelog

The notable changes to `github.com/mateffy/briefkasten/sdks/go`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.4.0] - 2026-12-07

### Added

- The first release: the briefkasten client for Go, protocol 1.1. `Connect` and the inbox, the
  low-level `Client.Listen`, delivery receipts, `Idempotent` with a memory and a `database/sql`
  store. It passes every conformance scenario of protocol 1.1 over both transports.
