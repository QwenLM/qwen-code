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
macOS and Windows jobs. The Managed Agent unit job uses the CI deduplication
profile. It excludes the duplicate Broker classes and runs
`HttpRuntimeTransportTest` and `ExternalWorkspaceBootContractTest` in their
own Surefire execution after building the Node producers. It keeps the default
exclusion of inner classes.

## Parallel CI phases

On the [successful baseline](https://github.com/QwenLM/qwen-code/actions/runs/47022279235/job/143966697946),
default Surefire took 63 minutes and Failsafe took 44 minutes in the same job.
The full Java workflow runs these phases on two independent matrix runners.
Both build the Node prerequisites and resolve dependencies in job-local Maven
repositories. The unit job runs Maven through `test` and needs no MySQL.

In the CI deduplication profile, only Surefire's `default-test` runs up to
two classes concurrently. Each class gets a fresh JVM with a maximum heap of
25% of available memory. H2 databases stay isolated, and the two native
producer classes keep their separate serial execution.

The MySQL job activates a CI-only profile that skips the `default-test`
Surefire execution in the verification module. The profile leaves the separate
`artifact-packaging` Surefire execution enabled. The MySQL job retains the full
non-Hosted Failsafe roster, both isolated MySQL instances, the report coverage
check, Checkstyle, SpotBugs, packaging, and both embedding checks. The default
Maven invocation and the Hosted profiles retain their original coverage.

The matrix preserves the existing full-tier trigger and cache write-back
locking. Each failed job publishes its own reports. Both jobs must succeed
for the full Java workflow to pass. An immutable release ref that predates the
new profile runs the original combined invocation on the MySQL job.

## Verification

Check that the Linux Java 21 SDK job still runs the Runtime Broker suite.
Verify that the unit job runs the original unit and H2 cases and both
producer-dependent classes. Verify that the MySQL job runs the complete
non-Hosted integration roster and the packaging and embedding checks. Compare
the combined test and skip identities with the combined suite on the same
source revision, and record elapsed time, queue time, and runner minutes.
