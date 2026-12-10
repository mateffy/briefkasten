# Changelog

The notable changes to `@briefkasten/cli`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.6.0] - 2026-12-10

### Added

- `briefkasten listen --cursor <file>` keeps the last handled event's id in a file and resumes after
  it when the listener starts again, so a restarted listener in mode `all` misses nothing without
  `--since`.
- `briefkasten listen --forward-to <url>`: a proxy mode. Each event is POSTed to your own server
  instead of printed, as the delivery a push endpoint gets, signed per Standard Webhooks with a
  `whsec_` secret (`--sign`, `BRIEFKASTEN_FORWARD_SECRET`, or one the listener makes and prints
  once); `--as raw` posts the event itself, unsigned. `briefkasten.forward.json` (or
  `--forwards-file <path>`; `--no-forwards` leaves it out) adds targets with their own `match`
  globs, secrets, headers and timeouts, and is read again when it changes. Delivery receipts are on
  while forwarding, so a 2xx from every target is the event's `done` and the gateway redelivers a
  failure; `--no-ack` retries in the listener (5 s, 5 min, 30 min) and then drops the event.
  Targets are on the loopback unless `--allow-private`; `--forward-timeout`, `--verbose` and
  `--quiet` shape the rest, and the run ends with a `summary` line.

### Changed

- `briefkasten commands` lists a switch by its negation too when the switch says what the negation
  means (`--no-ack`), not only when it is on by default. The skill's recipes that handed events to
  a local server with `--exec` and `curl` use `--forward-to` now.

## [0.5.0] - 2026-12-09

### Added

- Push endpoints: `briefkasten token create --endpoint <url>` makes a subscriber the gateway
  POSTs to, and prints its `whsec_` secret once; `briefkasten token update` takes `--endpoint`,
  `--remove-endpoint`, `--rotate-secret` and `--grace`; `briefkasten subscriber enable` sends to
  an endpoint again after a `410 Gone`, `briefkasten subscriber verify` runs the spec's endpoint
  verification, and `subscriber status` shows the endpoint.
- The agent skill knows push endpoints.

## [0.4.0] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.2] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.1] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.0] - 2026-12-07

### Added

- Receipts: `listen --exec` acknowledges a delivery when its command ends.

### Changed

- `listen --exec` follows the delivery mode.

## [0.2.0] - 2026-12-06

### Added

- `briefkasten adapters`; `send` for every preset; `source rotate --grace`.

## [0.1.3] - 2026-12-06

### Added

- `briefkasten skill` prints the agent skill; `--install` saves it.

## [0.1.2] - 2026-12-06

### Added

- A two-step sign-in for agents; `listen --since`, `--count` and `--timeout`, with a ready line.

### Changed

- A filter means the same everywhere: `source:event`.

## [0.1.1] - 2026-12-05

### Changed

- The hosted service, briefkasten.fabrik.computer, is the default target.

## [0.1.0] - 2026-12-05

### Added

- The first release on npm.
