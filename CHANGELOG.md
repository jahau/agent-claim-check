# Changelog

All notable changes are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). The claims file and the JSON report have their own
schema versions; see [docs/claims-format.md](docs/claims-format.md).

## [Unreleased]

## [0.1.0] - 2026-12-02

### Added

- `check` command: evaluates a claims file and classifies each criterion as `verified`,
  `missing` or `unverified`, with a reason and evidence lines.
- Check types `file-exists`, `file-changed` (with `any`, `added`, `modified`, `deleted`),
  `file-unchanged`, `junit-testcase`, `junit-report` (with `minTests`) and `manual`.
- Git comparison of the working tree (committed, staged, unstaged and untracked changes) with
  `HEAD`, a base ref or the merge base, including repositories without commits and project roots
  in subdirectories.
- Read-only JUnit XML reading for Surefire, Gradle, pytest, jest-junit, Node.js and similar
  reports, with flaky-rerun, skipped, declared-failure and stale committed-report handling.
- Deterministic text and JSON reports (report schema 1.0) and `--fail-on missing|unverified`
  for CI.
- Claims schema 1.0 and report schema 1.0 as JSON Schema, printed by `schema claims|report`.
- Security measures: no command execution, side-effect-free Git invocation, an XML parser without
  DTD or entity support, path containment, terminal escaping and no copying of test failure
  output.
- Synthetic demo (`examples/rate-limit-task`), synthetic Git repositories and JUnit fixtures in
  tests, and CI on Linux, macOS and Windows with Node.js 22 and 24.

[Unreleased]: https://github.com/jahau/agent-claim-check/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/jahau/agent-claim-check/releases/tag/v0.1.0
