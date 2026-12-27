# Main CI Transient Maven Transfer Failure Classification

[English](2026-12-26-main-ci-maven-transfer-failures.md) | [简体中文](2026-12-26-main-ci-maven-transfer-failures.zh-CN.md)

## Problem Statement

When a watched Java workflow on `main` (`SDK Java` or `Managed Agent gate`) fails inside a `run:` step because Maven hits a transient upstream repository error (for example HTTP `503`, `429`, `502`, `504`, `Read timed out`, `Connection reset`, or a truncated response body), GitHub Actions emits only the generic runner exit-code annotation (`Process completed with exit code 1.`) and, on self-hosted `sdk-java.yml` legs, the deferred suite marker (`Maven suite '<stage>' failed with status 1`).

In `.github/workflows/main-ci-failure-issue.yml`, the `Detect infrastructure-only failures` step greps only check-run annotations against `INFRA_FAILURE_SIGNATURES` (plus a single E2E artifact-download retry check). Maven's error lines never appear in annotations, so `infra_only` stays `false` and the workflow files a bug/autofix issue against a transient network blip instead of issuing the existing one-time rerun.

## Goals and Non-Goals

### Goals

- Classify attempt-1 failed jobs whose terminal failure is exclusively a transient Maven artifact or metadata transfer error as `infra_only=true` so `main-ci-failure-issue.yml` routes them to the existing `rerun_infra` job.
- Preserve every fail-closed guarantee: attempt 2+, mixed runs (one transient transfer failure plus one real code/test failure), deterministic HTTP `400`/`401`/`403`/`404` responses, compile/test/Checkstyle/SpotBugs failures, and missing logs must still report `infra_only=false`.
- Keep `INFRA_FAILURE_SIGNATURES` byte-identical to `.github/workflows/qwen-autofix.yml` and avoid adding extra GitHub API calls or repository-code execution in `rerun_infra`.

### Non-Goals

- Widening `INFRA_FAILURE_SIGNATURES` across `main-ci-failure-issue.yml` and `qwen-autofix.yml`.
- Adding blind Maven retry loops inside Java workflow steps (which would also delay deterministic compile breaks).
- Relying on `MAVEN_ARGS` retry flags on unpinned Maven versions.

## Design Decisions and Rationale

### Reuse already-downloaded job logs (`actions/jobs/<id>/logs`)

`Download failed job logs` already writes `${RUNNER_TEMP}/failed-logs/${job_id}.log` for every failed job immediately before `Detect infrastructure-only failures`. Reusing that file avoids a redundant `gh run view --log-failed` download on every non-infra failure and avoids inheriting the classification `while` loop's stdin.

Empirically verified wire-format properties of `actions/jobs/<id>/logs` on this repository's Java jobs:

- Real logs contain no `##[section]` markers; `gh run view --job <id> --log-failed` stamps every line with `UNKNOWN STEP` and returns the full job log anyway.
- Real logs include UTF-8 BOM bytes (`\uFEFF`) both at byte 0 and at ~1 MiB chunk boundaries inside long logs.
- Multiline action `with:` inputs (such as `actions/setup-java`'s `cache-dependency-path` and `actions/upload-artifact`'s `path`) appear without a leading ISO-8601 timestamp.
- Self-hosted `sdk-java.yml` legs defer exit until after Maven cache write-back and emit `##[error]Maven suite '<stage>' failed with status <N>` immediately before `##[error]Process completed with exit code <N>.`, followed by `if: always()` upload/post steps in the same log.

### Fail-closed classifier contract (`.github/scripts/ci/maven-transfer-failure.mjs`)

The classifier is a dependency-free Node helper (`node:fs` and `node:url` only) invoked from `Detect infrastructure-only failures` after a fast `grep -aqF 'BUILD FAILURE'` pre-screen (with `</dev/null`). It returns `true` (exit `0`) only when all of the following hold:

1. `job.steps` contains at least one step with `conclusion === 'failure'` and zero steps with `conclusion === 'cancelled'` or `'timed_out'`.
2. After stripping `\r`, leading `\uFEFF`, ANSI escapes, and optional leading ISO timestamps, the count of `##[error]Process completed with exit code <N>.` markers equals the count of `conclusion === 'failure'` steps.
3. For every failed-step segment ending at one of those exit markers:
   - The segment contains `[INFO] BUILD FAILURE` preceded by `[INFO] Scanning for projects...`, with no `[INFO] BUILD SUCCESS` at or after that scan marker.
   - Inside the failed Maven invocation (`Scanning for projects...` to `BUILD FAILURE`), there are no `##[error]` lines and no `[ERROR]` lines outside transient Maven transfer errors and standard Maven footers.
   - Between `[INFO] BUILD FAILURE` and the step's exit marker, Maven's summary/footer contains at least one `[ERROR]` line matching both a Maven transfer subject (`Could not transfer artifact`, `Could not transfer metadata`, or `Transfer failed for http(s)://...`) and a transient upstream cause (`429`/`502`/`503`/`504`, `connect`/`connection`/`read`/`socket timed out`, `connection reset`, `premature end of ... message body`, `unexpected end of file from server`, `failed to respond`, or `remote host closed connection`/`terminated the handshake`), with no non-transfer `[ERROR]` lines and no `MojoFailureException` help link.
   - Maven 3.9+ (pinned as `3.9.11` in `sdk-java.yml`) splits a resolution failure into a multi-line `[ERROR]` block whose first line carries no transfer subject, so four wrapper shapes are tolerated while open — `Failed to execute goal on project <m>: Could not resolve|collect dependencies for project <gav>`, `Plugin <gav> or one of its dependencies could not be resolved:`, `dependency: <gav> (<scope>)`, and `Failed to read artifact descriptor for <gav>`. An open wrapper must still reach a transient cause line; any other line ends the block and rejects the segment, so a deterministic `Could not find artifact` item sharing a block with a `503` item, or a Surefire goal wrapper, still reports `infra_only=false`.
   - Post-Maven lines before `##[error]Process completed with exit code <N>.` are permitted only when the step closes with `sdk-java.yml`'s matching `##[error]Maven suite '<stage>' failed with status <N>` marker and every intervening line is a known cache write-back warning or lock-wait status line (never a `##[error]`, `[ERROR]`, or `[INFO]` line).

## Risks and Constraints

- **Fail-closed bias**: Unusual transient shapes (for example, a parent POM error emitted before `[INFO] BUILD FAILURE` or an unrecognized proxy error phrase) will return `false` and continue filing an issue, preserving safety against missed regressions.
- **Workflow size budget**: Adding the pre-screened `elif` branch adds ~400 bytes to `main-ci-failure-issue.yml`, well within the 4,096-byte ratchet allowance in `.github/workflows/.size-baseline`.
- **Helper test wiring**: `.github/scripts/ci/maven-transfer-failure.test.mjs` is registered in both `HELPER_TESTS_DEP_FREE` and `HELPER_TESTS` in `.github/workflows/ci.yml`.

## Validation Plan and Acceptance Criteria

- Unit tests in `.github/scripts/ci/maven-transfer-failure.test.mjs` cover transient Maven 3.x/4.x/mirror/Wagon error shapes, Maven 3.9+ multi-line resolution blocks (dependency JAR, POM descriptor, plugin resolution, repeated `-T 2` blocks) plus their unclosed-wrapper and mixed-`404` rejections, `sdk-java.yml` deferred-exit cache write-back tails, chunk BOMs, un-timestamped multiline `with:` lines, deterministic HTTP `401`/`403`/`404` rejections, compile/Surefire/mixed `-T 2` rejections, recovered-then-failed steps, and CLI exit codes.
- The same suite pins the cache write-back allowlist to the wording `.github/scripts/sdk-java-lock.sh` actually emits, so rewording that script reddens CI instead of silently retiring classification on the self-hosted legs.
- Workflow meta-tests in `scripts/tests/main-ci-failure-issue-workflow.maven-infra.test.js` execute the real `Detect infrastructure-only failures` bash step for attempt 1 (single-line and Maven 3.9 multi-line), attempt 2, mixed runs, missing logs, gate reporter exclusion, and unchanged `INFRA_FAILURE_SIGNATURES` / `rerun_infra` invariants.
- Existing `main-ci-failure-issue-workflow*.test.js` suites, `check-workflow-size.sh`, `check-test-file-size.mjs`, and real-log replay against a historical `SDK Java` job log all pass.
