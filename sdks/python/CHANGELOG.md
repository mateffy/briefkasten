# Changelog

The notable changes to `briefkasten-client`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.4.0] - 2026-12-07

### Added

- The first release: the briefkasten client for Python, protocol 1.1. `Inbox` with its handlers
  (coroutine functions on the loop, plain functions in a thread), the low-level `listen` stream,
  delivery receipts sent in coalesced flushes, `idempotent` with a memory store and a Redis store
  (extra `redis`). It passes every conformance scenario of protocol 1.1 over both transports.
