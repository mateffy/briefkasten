# Changelog

The notable changes to `briefkasten`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.5.0] - 2026-12-09

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.4.0] - 2026-12-07

### Fixed

- A receipt sent while the WebSocket is closing is no longer lost: it stays owed, goes out on the
  next connection, and `onError` hears of it (not as a final error).

## [0.3.2] - 2026-12-07

### Fixed

- A receipts flush sends the receipts that were owed when it started, so a receipt settled during
  a flush waits for a flush of its own instead of riding on an answer it was not part of.
- A plain event adds no listener of its own.

## [0.3.1] - 2026-12-07

### Added

- The protocol has a version, `PROTOCOL_VERSION` (1.1).
- `connect()` takes `pingMs`, `onHello` and `onGap`, and says what it ended on.

### Fixed

- Every stream is at `<base>/api/v1/stream`, a multi-tenant gateway's too.

## [0.3.0] - 2026-12-07

### Added

- Delivery modes and receipts, in the model, the wire protocol and the client.
- Idempotent handlers.
- `connect()` reads `BRIEFKASTEN_INSTANCE`.

### Changed

- `run()` follows the delivery mode; reconnects are jittered.

### Fixed

- `close()` keeps the receipts of handlers still running.
- `app.on()` reads a short pattern as `source:event`, as the stream does.

## [0.2.0] - 2026-12-06

### Added

- The declarative webhook engine.

### Changed

- A source's secrets are a list.

### Fixed

- A browser bundle needs no Node built-in.

## [0.1.2] - 2026-12-06

### Changed

- A two-part filter is `source:event` everywhere.
- Its repository is github.com/mateffy/briefkasten, the packages' public home.

## [0.1.1] - 2026-12-05

### Added

- `briefkasten/match`: the routing rules, with no Node dependency.

## [0.1.0] - 2026-12-05

### Added

- The first release on npm.
