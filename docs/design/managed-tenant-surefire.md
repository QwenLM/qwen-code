# S5.4 — Managed tenant execution evidence

[English](managed-tenant-surefire.md) | [简体中文](managed-tenant-surefire.zh-CN.md)

## Gap and scope

A sibling test or a skipped case satisfies the class count. Pin only the seven existing Java unit/H2 methods from the S5.1 inventory (`aba22792d870`): signed identity, workspace visibility, session and incident isolation, delivery retry, inline resources, writer fencing and connector registration (four invocations). This does not attest to Vitest, separate Broker or MySQL suites, pending branch tests or deployment readiness.

## Decision and acceptance

Keep [SDK Java](../../.github/workflows/sdk-java.yml) unchanged. Its full shards run `clean` before Surefire; [verify](../../.github/scripts/managed-agent-gate-unit-shards.mjs) reads only that local report directory, not historical evidence. Freshness relies on that clean run, not an SHA embedded in XML. Require discovery of all four classes, but check results only on their dynamically assigned shard. Keep fast, selection, native producers and other tests' class checks unchanged.

Match the exact report, `classname` and Surefire `name` once per expected case. Missing, filtered, duplicate, skipped or failed cases must fail with a named diagnostic. Pin invocation indices, not argument values; review the list against real XML when tests or Surefire naming change. Validate both shards with `node --test .github/scripts/managed-agent-gate-unit-shards.test.mjs` and replay focused Java reports with negative mutations.
