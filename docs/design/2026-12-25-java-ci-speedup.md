# Java Managed Agent Gate and `sdk-java.yml` CI Speedup

[English](2026-12-25-java-ci-speedup.md) | [简体中文](2026-12-25-java-ci-speedup.zh-CN.md)

Status: implemented on branch `perf/java-ci-speedup`.

## Problem

A full `Managed Agent gate` run (triggered on the first maintainer approval of a scoped PR, as well as nightly, `workflow_dispatch`, and release invocations of `.github/workflows/sdk-java.yml`) currently launches 11 parallel Linux jobs consuming ~400 runner-minutes with a 55–56 minute critical path:

| Current Job                                                                                            | Measured Wall Time        | Bottleneck                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Managed Agent unit and H2 tests / Java 21`                                                            | 49–55m                    | Single monolithic Surefire job running 494 concrete unit/H2 test classes with `reuseForks=false` and JaCoCo bytecode agent on every cold JVM fork |
| `Hosted process fault gates` (`workspace`, `runtime-relay`, `workflow-extensions`, `public-workspace`) | 42–56m each (~190m total) | All 4 shards run unconditionally on every approved PR, even for strictly CLI-only SDK or isolated sub-module PRs                                  |
| `Runtime Broker and Managed Agent MySQL` / `Managed Agent persistence MySQL`                           | 35m / 33m                 | Serial 15-module reactor compilation + unused JaCoCo agent instrumentation                                                                        |
| `Hosted failover E2E`                                                                                  | 36m                       | Runs unconditionally even for CLI-only SDK or test-only PRs; serial 15-module packaging                                                           |
| `EventTransport broker gates` + `EventTransport multi-node gates`                                      | ~12m + 30m (~42m total)   | Both RocketMQ 5.5.1 lanes run even when a PR touches zero EventTransport, RocketMQ, persistence, or shared-core paths                             |
| `SDK Java (full) / ubuntu-latest / Java 21`                                                            | 26m                       | 137 Runtime Broker test classes run serially (`forkCount=1`, `reuseForks=false`) with JaCoCo agent and serial 15-module Checkstyle/Javadoc        |

## Goals

1. Cut the monolithic `Managed Agent unit and H2 tests` critical path in half (from 49–55m to ~20–26m) without dropping a single test class or weakening historical release-tag compatibility.
2. Add strictly fail-closed sub-module path scoping for approval-triggered full runs (`pull_request_review`), skipping provably unaffected RocketMQ EventTransport lanes, irrelevant Hosted process fault-gate shards, and Hosted failover E2E while keeping `main` pushes, `merge_group`, nightly `schedule`, `workflow_dispatch`, `release-sdk-java.yml`, and any shared-core / POM / migration / unclassified change 100% full.
3. Eliminate redundant serial Maven compilation and unused JaCoCo instrumentation overhead across `sdk-java.yml` (both `fast` and `full` tiers) using ECS-pool-safe bounded parallelism (`-T 2`, `-Djacoco.skip=true`, and `-DforkCount=2` for the isolated Runtime Broker suite).
4. Keep all existing workflow contracts, security/runner-routing guards, SpotBugs/Checkstyle/Javadoc gates, `.size-baseline`, `.ci-budget`, and meta-tests green.

## Non-goals

- Modifying `.github/workflows/ci.yml`, TypeScript packages, or Maven `pom.xml` files.
- Skipping `flyway-migrations` or `Verify Managed Agent Server Javadoc` on `pull_request_review` (a review event evaluates a fresh merge commit against latest `main` and must catch merge-time migration collisions and central-release doclint regressions).
- Disabling SpotBugs (`spotbugs.skip` remains strictly forbidden across the workflow).
- Changing `reuseForks=false` in `packages/managed-agent-server/verification/pom.xml` (required for H2 in-memory catalog isolation).

## Proposed Solution

### 1. Balanced 2-Shard Split of `Managed Agent unit and H2 tests`

- Expand `mysql-integration.strategy.matrix.suite` in `.github/workflows/sdk-java.yml` from `['unit', 'integration', 'persistence']` to `['unit-1', 'unit-2', 'integration', 'persistence']`, keeping all existing ECS runner routing, workspace hygiene, job-local Maven cache seeding, and host-locked write-back intact without duplicating job definitions.
- Add `.github/scripts/managed-agent-gate-unit-shards.mjs` (zero-dependency ESM):
  - Discovers all concrete Surefire test classes under `packages/managed-agent-server/verification/src/test/java` outside `com/alibaba/qwen/code/runtimebroker/**` (excluding abstract base classes such as `ToolPublicationRetentionStoreTest`, interfaces/enums/records, and class-level `@Disabled` / `@Tag("fault-gate")` types).
  - Partitions discovered classes deterministically across 2 shards using weighted longest-processing-time-first (LPT) bin packing based on cold JVM fork baseline, `@SpringBootTest` context cost, H2/JDBC fixture presence, test count, and source size, plus a base load offset on shard 1 for the 2 `broker-native-producer-tests` classes (`HttpRuntimeTransportTest`, `ExternalWorkspaceBootContractTest`). Every shard is guaranteed non-empty, disjoint, and exhaustive (union = 100% of discovered classes; current split is ~246 vs ~246 classes and 37 vs 37 `@SpringBootTest` classes).
  - Invokes `clean test-compile surefire:test@default-test` with `-Dqwen.ci.deduplicate-broker-tests=true` (retaining `<forkCount>2</forkCount>` and `-XX:MaxRAMPercentage=25` per shard = 4 total forks across 2 runners) and `-Dtest="${unit_selector}"`. Using `surefire:test@default-test` avoids Maven Surefire's double-execution pitfall where `-Dtest` would otherwise override `<includes>` on the second `broker-native-producer-tests` execution. Shard 1 runs `test-compile surefire:test@broker-native-producer-tests` immediately after `default-test`.
  - Runs a post-test verification step (`Check that every Managed Agent unit shard test class ran`) invoking `managed-agent-gate-unit-shards.mjs verify` to fail closed if any assigned class produced no Surefire report, an unexpected class ran, or any test failed/errored.
  - Preserves backward compatibility with immutable historical release checkouts in `managed_validation`: refs predating `.github/scripts/managed-agent-gate-unit-shards.mjs` run unsharded `clean test` on `unit-1` and skip `unit-2`; refs predating `ci-mysql-integration-only` skip both unit legs and run `combined` on `integration`.

### 2. Fail-Closed Sub-Module Path Scoping (`managed-agent-gate-scope.mjs` → `managed-agent-gate.yml` → `sdk-java.yml`)

- Preserve `managedAgentCoverage(paths)` and the default stdin CLI output of `.github/scripts/managed-agent-gate-scope.mjs` byte-for-byte for backward compatibility (including `qwen-triage-workflow.test.js`).
- Add `managedAgentFullScope(paths)` and the `--full-scope` CLI mode emitting three fail-closed outputs: `event_transport` (`full` | `skip`), `hosted_shards` (JSON array subset of `["workspace","runtime-relay","workflow-extensions","public-workspace"]`), and `hosted_failover` (`full` | `skip`).
- **Allowlist-only narrowing (fail-closed by construction)**: every non-markdown changed path in a PR must match a proven disjoint isolated scope to narrow any lane; the final selection is the union across all changed paths, and **any** shared core file, `pom.xml`, SQL migration, `contracts/`, `persistence/`, `control-plane/(event|session|security)/`, `adapters/(event|harness)/`, `server/src/main/.../managedagent/`, `packages/sdk-java/qwencode/src/main/.../daemon/`, `packages/serve/`, `packages/acp-*`, `packages/core/`, `packages/cli/`, workflow, script, resource, missing/invalid shard manifest, or unclassified path immediately fails closed to the full suite.

| Strictly Isolated PR Scope (all non-`.md` files in allowlist)                                                                                                                                       | `event_transport` | `hosted_shards`                                       | `hosted_failover` | Est. Runner-Min Saved |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ----------------------------------------------------- | ----------------- | --------------------- |
| CLI-only SDK (`sdk-java/qwencode/.../cli/`), daemon unit tests (`.../test/.../daemon/`), `sdk-java/client/`, `managed-kubernetes-archive/`, `example/`, `distribution/`, `spring-boot-starter/src/` | `skip`            | `[]`                                                  | `skip`            | ~268m                 |
| `runtime-ssh/src/` or `runtime-static/src/`                                                                                                                                                         | `skip`            | `["runtime-relay"]`                                   | `full`            | ~187m                 |
| `runtime-external/src/`                                                                                                                                                                             | `skip`            | `["runtime-relay","workflow-extensions"]`             | `full`            | ~137m                 |
| `runtime-(broker\|local\|host\|http)/src/`, `adapters/.../runtimebroker/`, `server/.../runtimebroker/`                                                                                              | `skip`            | all 4 shards                                          | `full`            | ~42m                  |
| `control-plane/.../(channel\|extensions\|memory)/`, `adapters/.../(adapter/memory\|adapters/extensions)/`, `packages/channels/github/src/managed-`                                                  | `skip`            | `["workflow-extensions","public-workspace"]`          | `full`            | ~140m                 |
| `control-plane/.../automation/`                                                                                                                                                                     | `skip`            | `["workspace","runtime-relay","workflow-extensions"]` | `full`            | ~84m                  |
| `control-plane/.../(workspace\|artifact\|catalog)/`, `adapters/.../adapters/(workspace\|artifact)/`                                                                                                 | `skip`            | all 4 shards                                          | `full`            | ~42m                  |
| `Hosted*IT.java` listed in `scripts/hosted-failsafe-shards.json` (test-only)                                                                                                                        | `skip`            | `[owningShard]`                                       | `skip`            | ~223m                 |
| `EventTransport(Broker\|MultiNode)Gate.java`, `event-transport-multi-node-includes.txt`, `scripts/rocketmq-lite-broker.sh`                                                                          | `full`            | `[]`                                                  | `skip`            | ~226m                 |
| `verification/.../runtimebroker/*Test.java` (test-only)                                                                                                                                             | `skip`            | `["runtime-relay"]`                                   | `skip`            | ~223m                 |
| Any other file (`pom.xml`, migrations, `contracts/`, `persistence/`, `session/`, `event/`, `server/`, `daemon` main, TS runtime, workflows, unknown)                                                | `full`            | all 4 shards                                          | `full`            | 0m (fail-closed)      |

- **GitHub Actions trigger safety (string inputs, not booleans)**: on `schedule` and `workflow_dispatch` triggers, GitHub Actions evaluates unpopulated `workflow_call` inputs as empty string `''`, which loosely coerces to `false` in boolean comparisons (`'' == false` is `true`). Declaring `event_transport`, `hosted_shards`, and `hosted_failover` as `type: 'string'` and guarding with `inputs.event_transport != 'skip'`, `inputs.hosted_shards != '[]'`, `fromJSON(inputs.hosted_shards || '["workspace","runtime-relay","workflow-extensions","public-workspace"]')`, and `inputs.hosted_failover != 'skip'` guarantees that nightly `schedule`, `workflow_dispatch`, and `release-sdk-java.yml` runs always fail closed to the full matrix.
- In `managed-agent-gate.yml`, `--full-scope` is only invoked when `EVENT_NAME == 'pull_request_review'`; `push`, `merge_group`, `pull_request`, and all-zero `PUSH_BEFORE` unconditionally emit full-suite outputs.

### 3. Bounded Maven Parallelism and JaCoCo Skip

- Use `-T 2` (fixed 2-thread reactor build rather than `-T 1C`) across `packages/managed-agent-server` Maven commands so 15-module compilation, Checkstyle, SpotBugs, and Javadoc parallelize safely without over-subscribing CPU or JVM heap on multi-tenant shared ECS runner hosts where multiple runner instances share one physical machine.
- Pass `-Djacoco.skip=true` on `managed-agent-server` test/package commands where no JaCoCo coverage report is generated or uploaded (`test`, `mysql-integration`, `fault-gates`, `o4-mysql-gates`, `hosted-failover-e2e` package, `event-transport-multi-node`), matching the existing `event-transport-broker-gates` profile (`verification/pom.xml` already sets `<argLine></argLine>` so `@{argLine}` resolves cleanly). `Verify Hosted Java, Spring and MySQL processes` omits `-Djacoco.skip=true` to preserve `hosted-process-ci.test.js`'s `not.toContain('skip')` guard, and `Verify Hosted admission gates` stays verbatim.
- Pass `-DforkCount=2` on the 137-class Runtime Broker suite in `jobs.test` (`tier != 'fast'`). Static audit confirmed every `HttpServer`/`ServerSocket` in `verification/src/test/java/com/alibaba/qwen/code/runtimebroker/` binds ephemeral port `0`, there are zero `@SpringBootTest` classes in that package, and `H2ForkIsolation{First,Second}Test` use JVM-local in-memory H2 catalogs (`reuseForks=false` remains active).

## Design Decisions and Rationale

- **Sharding inside `mysql-integration` vs. a new top-level job**: Reusing `mysql-integration`'s matrix avoids duplicating ~250 lines of pre-checkout hygiene, runner routing, disk-floor gating, lock-cache restoration, Maven cache seeding, and host-locked write-back, and preserves all global invariants (locked write-back site count = 2, seed count = 6, SpotBugs staging count = 5, `setup-java` pool count = 7).
- **Fixed `-T 2` vs. `-T 1C`**: Shared ECS hosts run multiple concurrent runner instances on high-core VMs; `-T 1C` would multiply threads per job by physical host cores and risk heap pressure during parallel SpotBugs executions. `-T 2` gives substantial 15-module DAG speedup with bounded memory.
- **Why `flyway-migrations` and `Verify Managed Agent Server Javadoc` are not skipped on `pull_request_review`**: An approval event checks out a fresh merge commit against current `main`; skipping either would miss merge-time Flyway version collisions or break the `managed-runtime-release.test.js` contract pinning the Javadoc step condition.

## Constraints and Risks

- **Risk: New shared test helper added under an allowlisted path**: Mitigated by excluding shared test helpers (`VerificationFixtures`, `*Support*`, non-`Hosted*IT` classes outside `runtimebroker/*Test.java`) from narrow rules so they fail closed to full.
- **Risk: `surefire:test@default-test` on reactor modules without `src/test`**: Mitigated because non-verification reactor modules have no `src/test` directory (Surefire skips before test resolution when `target/test-classes` is absent), `-Dsurefire.failIfNoSpecifiedTests=false` is passed for safety, and the post-run `managed-agent-gate-unit-shards.mjs verify` step fails closed if any expected class in `verification` did not run.
- **Risk: Shard drift over time as new unit tests are added**: Mitigated by dynamic source-tree discovery and weighted LPT partitioning in `managed-agent-gate-unit-shards.mjs` (no static unit class list to go stale).
- **Risk: `hosted-harness-mysql` `fromJSON` with malformed caller input**: GitHub Actions fails the workflow run visibly on invalid JSON rather than silently skipping shards (fail-closed).

## Validation Plan

1. Pure-Node unit tests:
   - `node --test .github/scripts/managed-agent-gate-unit-shards.test.mjs .github/scripts/managed-agent-gate-scope.test.mjs`
2. Syntax, YAML, size ratchet, and CI budget checks:
   - `node --check .github/scripts/managed-agent-gate-scope.mjs .github/scripts/managed-agent-gate-unit-shards.mjs`
   - `bash -n .github/scripts/managed-agent-gate-tier.sh`
   - YAML parse check of `.github/workflows/sdk-java.yml` and `.github/workflows/managed-agent-gate.yml`
   - `node .github/scripts/check-ci-budget.mjs`
   - `WORKFLOW_SIZE_BASE_SHA=$(git rev-parse origin/main) bash .github/scripts/check-workflow-size.sh`
   - Prettier formatting check on all touched files.
3. CI contract test verification (run in PR CI):
   - `scripts/tests/managed-agent-gate-workflow.test.js`
   - `scripts/tests/sdk-java-workflow.test.js`
   - `scripts/tests/sdk-java-workflow.mysql-shards.test.js`
   - `scripts/tests/hosted-process-ci.test.js`
   - `scripts/tests/event-transport-broker-ci.test.js`
   - `scripts/tests/event-transport-multi-node-ci.test.js`
   - `scripts/tests/spotbugs-gate.test.js`
   - `scripts/tests/managed-runtime-release.test.js`
   - `scripts/tests/qwen-triage-workflow.test.js`
   - `.github/scripts/ci-runner-routing.test.mjs`

## Acceptance Criteria

- `Managed Agent unit and H2 tests` runs as 2 balanced parallel shards (`unit-1`, `unit-2`) covering 100% of concrete non-broker unit classes plus both `broker-native-producer-tests` classes, verified by `managed-agent-gate-unit-shards.mjs verify`.
- Approval-triggered full runs narrow EventTransport, Hosted shards, and Hosted failover strictly when all non-markdown changed files fall inside proven disjoint allowlists, and fail closed to full on all shared-core, POM, migration, workflow, script, unknown, `push`, `merge_group`, `schedule`, `workflow_dispatch`, and `release-sdk-java.yml` runs.
- Workflow size ratchet (`.size-baseline`), PR-stage CI budget (`.ci-budget`), YAML validity, shell syntax, Prettier formatting, and all workflow contract tests pass.
- No regressions in SpotBugs, Checkstyle, Javadoc, or runner-routing security invariants.

## Open Questions

- After collecting 1–2 weeks of CI timing data on `unit-1` / `unit-2`, evaluate whether splitting `unit` into 3 shards (if it ever exceeds ~30m again) or sharing a prebuilt CLI artifact across `mysql-integration` / `hosted-harness-mysql` / `hosted-failover-e2e` / `event-transport-multi-node` yields further runner-minute reduction.
