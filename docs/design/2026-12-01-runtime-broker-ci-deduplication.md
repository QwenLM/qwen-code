# Deduplicate Runtime Broker tests in Java CI

[English](2026-12-01-runtime-broker-ci-deduplication.md) | [简体中文](2026-12-01-runtime-broker-ci-deduplication.zh-CN.md)

## Duplicate execution

The full Java workflow runs the Runtime Broker Surefire suite in the Linux
Java 21 SDK job. The MySQL job also runs those unit tests when Maven executes
`verify` before reaching the integration tests. In a recent full run,
114 classes appeared in both jobs. Of those, 112 had matching case and skip
counts, with 1,175 executed cases and 14 minutes of reported test time in the
MySQL job. The other two classes ran four additional cases after the MySQL job
built the Node producers. [Baseline run](https://github.com/QwenLM/qwen-code/actions/runs/46597954861)

## Test ownership

Keep the existing Runtime Broker suite in the SDK matrix, including its
macOS and Windows jobs. Exclude its duplicate Surefire classes from the MySQL
workflow invocation. Keep `HttpRuntimeTransportTest` and
`ExternalWorkspaceBootContractTest` there so the native producer cases still
run. Keep the default exclusion of inner classes.

The MySQL command activates a CI-only Maven profile. It narrows Surefire's
default execution and runs the two producer-dependent classes in a separate
Surefire execution. The local Maven profiles, Failsafe integration selection,
packaging test, report coverage check, and Hosted jobs retain their coverage.

## Verification

Check that the Linux Java 21 SDK job still runs the Runtime Broker suite.
Verify that the MySQL job runs both producer-dependent classes and the
complete non-Hosted integration roster, with no duplicate Broker unit classes.
Compare test reports on the same source revision and runners before treating
the historical 14 minutes as a measured saving. The complete workflow's
elapsed time can still be limited by the parallel Hosted job.
