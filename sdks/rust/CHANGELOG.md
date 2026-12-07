# Changelog

The notable changes to `briefkasten`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.4.0] - 2026-12-07

### Changed

- The version moves from 0.1.0 to 0.4.0: every briefkasten package, in every language, now shares
  one version.

## [0.1.0] - 2026-12-07

### Added

- The first release: the briefkasten client for Rust, protocol 1.1. `Inbox` with its handlers, the low-level `Client::listen` stream, delivery receipts, `idempotent` with a memory store and a Redis store (feature `redis`). It passes every conformance scenario of protocol 1.1 over both transports.
