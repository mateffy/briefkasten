# Changelog

The notable changes to `@briefkasten/presets`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.6.0] - 2026-12-10

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.5.0] - 2026-12-09

### Changed

- The Standard Webhooks, Clerk, OpenAI, Render and Resend presets verify with the spec's
  `standard-webhooks` scheme: `v1` with the source's `whsec_` secrets (several during a
  rotation), the five-minute tolerance, each `webhook-id` published once.

### Added

- The `standard-webhooks` preset takes the provider's `whpk_` public key(s) and its endpoint id,
  for `v2a` signatures.

## [0.4.0] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.2] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.1] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.0] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.2.0] - 2026-12-06

### Added

- The first release: the built-in adapters' presets, as data.
