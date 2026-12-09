# Reduce avoidable PR CI work

[English](2026-12-02-pr-ci-efficiency.md) | [简体中文](2026-12-02-pr-ci-efficiency.zh-CN.md)

## Problem

The Linux unit and no-AK integration matrices can consume runner time after
Lint & Static has already blocked a PR. The build cache also treats some
standalone root documentation as an input to every workspace.

## Design

- Start the PR matrices after both Lint & Static and the shared build pass.
  Keep build and lint parallel. Keep the existing aggregate checks running
  so they reject incomplete matrices. Push, merge queue, and manual runs still
  collect test results when lint fails.
- Exclude only the contributing guide, security policy, and hosted-shell
  acceptance notes from the root inputs hashed for every workspace. Keep
  package inputs, build scripts, and dependency propagation intact. Existing
  cache entries may rebuild once as the workspace hashes change.
- Log build subcommand durations alongside the cached rebuild count, so future
  changes can target compile, restore, and bundle time separately.

## Validation

Confirm that successful PRs still run both matrices and that an unsuccessful
lint or build skips their PR jobs without producing green aggregate checks.
Compare successful-run timing to see how often lint finishes after the build,
since that difference can extend the critical path. Confirm that the three
documentation inputs preserve workspace hashes and that shared build inputs
still invalidate them.
