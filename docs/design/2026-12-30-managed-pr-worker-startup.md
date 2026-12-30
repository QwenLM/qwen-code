# Managed PR worker startup

[English](2026-12-30-managed-pr-worker-startup.md) | [简体中文](2026-12-30-managed-pr-worker-startup.zh-CN.md)

## Problem and decision

A fresh GitHub worker loads the HTTP routes and PR watch dependencies before its first Git probe. Token-backed `preview` and `listVerified` use neither the local gh selector nor the legacy error formatter. Defer both imports until their respective callers need them. Deferring just one leaves the other path to the heavy dependencies open.

## Constraints and validation

Keep the same host checks and error redaction, including batch errors. A missing module could now surface later, so exercise local gh and error paths as well as successful reads. Do not change authorization, identity probes, queries, pagination, CI, deadlines or caching. Compare repeated cold reads and manual refreshes with identical synthetic gh latency. Accept only if median latency falls for both endpoints, check tail latency and verify unchanged process counts and results.
