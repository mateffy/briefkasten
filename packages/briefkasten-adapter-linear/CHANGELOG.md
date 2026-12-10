# Changelog

The notable changes to `@briefkasten/adapter-linear`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Every briefkasten package, in every
language, shares one version: a release of one is a release of all.

## [0.6.0] - 2026-12-10

### Added

- Linear's `Comment`, `Attachment` and `IssueRelation` deliveries become `comment`, `attachment`
  and `issue_relation` events keyed on the issue they belong to (read off the delivery's issue
  page), so a listener hears when an issue gets a comment, a link or a relation.

## [0.5.0] - 2026-12-09

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.4.0] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.2] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.1] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.3.0] - 2026-12-07

Nothing changed. This release keeps the version in step with the other briefkasten packages.

## [0.2.0] - 2026-12-06

### Changed

- The adapter is a preset on the declarative webhook engine.

## [0.1.1] - 2026-12-06

### Changed

- Its repository is github.com/mateffy/briefkasten, the packages' public home.

## [0.1.0] - 2026-12-05

### Added

- The first release on npm.
