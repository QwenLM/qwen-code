# S5.4c — Runtime Broker execution evidence

[English](managed-tenant-broker.md) | [简体中文](managed-tenant-broker.zh-CN.md)

## Scope and decision

The S5.1 admission retry and mandatory drain acknowledgement cases run outside the [unit shards](managed-tenant-surefire.md). In the [Java 21 test job](../../.github/workflows/sdk-java.yml), both runner paths already run Broker `clean test` outside fast. Check `verification/target/surefire-reports` once after success, before another build. Freshness depends on that clean run. Reuse the [same parser](../../.github/scripts/managed-agent-gate-unit-shards.mjs), not another Maven invocation. Keep selection, approval deduplication, permissions and fast unchanged. This proves fixture execution, not deployment readiness.

## Historical releases

Only the [main release preflight](../../.github/workflows/release-sdk-java.yml) can attest a resumed annotated `sdk-java-v0.1.0-alpha` commit in both main history and the history ending at `df604f8edcbbf71ad1bfbf0f954ff793282433ea`. Never advance this cutoff. Require the upstream main release dispatch, a non-current SHA matching both the input and checkout, and warn that Broker evidence is unverified. Original checks still apply. Unknown provenance takes the strict path.

## Acceptance

Run [workflow tests](../../scripts/tests/sdk-java-workflow.broker.test.js) and replay both real reports with `node .github/scripts/managed-agent-gate-unit-shards.mjs verify-broker packages/managed-agent-server`. Require one successful exact class and method per canonical report. Missing scripts, unsupported commands, missing or filtered cases, duplicates, skips, failures and errors must fail outside the historical exception.
