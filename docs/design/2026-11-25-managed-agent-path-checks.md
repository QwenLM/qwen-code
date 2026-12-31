# Managed Agent checks by changed path

[English](2026-11-25-managed-agent-path-checks.md) | [简体中文](2026-11-25-managed-agent-path-checks.zh-CN.md)

## Problem

The fast tier in the [original gate design](2026-10-16-managed-agent-gate.md)
ran both Java and daemon checks for every matched change. A legacy GitHub
channel change in #18281 triggered both. The PR merged before the advisory
gate finished. In #18307 the Java daemon tests on main all failed at session
creation because the daemon rejected new sessions under the runner's load.

## Routing

The workflow reports `Managed Agent gate` on every PR to main, main push, and
merge group. It selects fast-tier jobs inside the workflow using the changed
paths.

| Change                                                                                   | Fast checks (`Managed Agent gate`) | Full suite (`sdk-java.yml`)               |
| ---------------------------------------------------------------------------------------- | ---------------------------------- | ----------------------------------------- |
| SDK or Managed Agent Server Java packages and Java CI helpers                            | Java                               | Nightly, `release-sdk-java.yml`, dispatch |
| Daemon and CLI serve code, ACP bridge, managed runtime, or daemon E2E fixtures           | None                               | Nightly, `release-sdk-java.yml`, dispatch |
| Java daemon SDK client, shared gate or SDK Java workflows, or both Java and daemon paths | Java                               | Nightly, `release-sdk-java.yml`, dispatch |
| Managed channel adapters or Hosted integration fixtures                                  | None                               | Nightly, `release-sdk-java.yml`, dispatch |
| Documentation and unrelated paths, including the legacy GitHub adapter                   | None                               | Nightly, `release-sdk-java.yml`, dispatch |

Java runs the Linux Java 21 SDK unit tests, compiles the server reactor through
verification, and checks the class-size ratchet, SDK and server Checkstyle,
and Flyway migration versions. The full suite retains the complete server,
MySQL, RocketMQ, and Hosted coverage across Linux, macOS, and Windows.

PR approvals (`pull_request_review`) no longer start the ~60-minute advisory
`SDK Java (full)` suite: approved PRs routinely merge within minutes while the
background full run continues burning shared ECS runners, and automated
collaborator approvals (`qwen-code-dev-bot`) also triggered it. Full-suite
coverage instead runs on the daily `sdk-java.yml` nightly schedule, in
`release-sdk-java.yml` before Java SDK releases, and on demand via
`workflow_dispatch`.

## Rollout and acceptance

- Verify that a documentation or legacy GitHub adapter change reports the gate
  without starting the SDK Java workflow.
- Verify that Java and shared changes run the fast-tier checks and report
  failures through `Managed Agent gate`.
- Verify that `pull_request_review` events do not trigger `managed-agent-gate.yml`
  or start advisory `SDK Java (full)` runs on PR approvals.
- Observe representative fast runs on GitHub Actions before requiring
  `Managed Agent gate` in the main ruleset. Scope-check failures and cancellations
  must fail the gate. Nightly, manual dispatch, and `release-sdk-java.yml`
  coverage remain the backstop for full integration and cross-module regressions.
