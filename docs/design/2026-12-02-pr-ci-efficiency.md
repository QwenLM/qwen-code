# Reduce avoidable PR CI work

[English](2026-12-02-pr-ci-efficiency.md) | [简体中文](2026-12-02-pr-ci-efficiency.zh-CN.md)

## Problem

The Linux unit and no-AK integration matrices can consume runner time after
Lint & Static has already blocked a PR. On lightweight PRs the build and
four shards can each check out the tree and skip all their main work. The
build cache also treats some standalone root documentation as an input to
every workspace.

## Design

- Skip the shared build before runner allocation when the trusted base
  classifies a regular PR as `docs_only`, `github_ci_only`, or `java_only`.
  Both matrices already require a successful PR build, so neither starts.
  Keep the existing release-sync and draft policies. Missing or unknown
  profiles fall back to the full build.
- Keep both required checks on their existing triggers. Accept a planned
  skip only when Lint & Static passes and both the build and the corresponding
  matrix report `skipped`. This preserves the checkout and head verification
  in the lint job.
- Start the full PR matrices after both Lint & Static and the shared build pass.
  Keep build and lint parallel. Keep the existing aggregate checks running
  so they reject incomplete matrices. Push, merge queue, and manual runs still
  collect test results when lint fails.
- Hash for every workspace only the explicit global build inputs — the root
  manifests, lockfile, compiler and bundler configs, `tsconfig*.json`,
  `patches/`, and the named build scripts — instead of every root file and
  every `scripts/` helper. Keep package inputs, build scripts, and dependency
  propagation intact; a parity test keeps the allowlist in sync with the build
  graph. Existing cache entries may rebuild once as the workspace hashes
  change.
- Log build subcommand durations alongside the cached rebuild count, so future
  changes can target compile, restore, and bundle time separately.

## Validation

Verify that each lightweight profile avoids all five jobs on a ready PR.
Reject mixed results, unexpected skips and planned skips after lint failure.
Confirm that successful full PRs still run both matrices and that an unsuccessful
lint or build skips their PR jobs without producing green aggregate checks.
Compare successful-run timing to see how often lint finishes after the build,
since that difference can extend the critical path. Confirm that non-build root
docs and helper scripts preserve workspace hashes and that allowlisted build
inputs still invalidate them.
