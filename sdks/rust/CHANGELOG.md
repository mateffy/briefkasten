# Changelog

## 0.1.0 (unreleased)

The first release: the briefkasten client for Rust, protocol 1.1. `Inbox` with its handlers, the
low-level `Client::listen` stream, delivery receipts, `idempotent` with a memory store and a Redis
store (feature `redis`). It passes every conformance scenario of protocol 1.1 over both
transports.
