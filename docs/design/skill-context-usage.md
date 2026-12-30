# Confirmed skill usage in Web Shell

[English](skill-context-usage.md) | [简体中文](skill-context-usage.zh-CN.md)

## Problem and scope

The Skills category bills tool definitions, listings and bodies for a request. Its `loaded` flag can describe a previous prompt, not current residency. S7 adds a separate observation in the existing context detail panel. It changes neither Core loading, reload and compression nor cards and management.

## Design and limits

On detail reads only, CLI `contextCommand` intersects Core's current loaded names and tracked bodies with complete skill responses in the session's current curated chat. Require an unambiguous body per name. Count each once with the local estimator. A query, reuse receipt, invocation record or old snapshot alone cannot establish residency. After compression or resume rely only on surviving or restored evidence. Omit ambiguous versions, path-like names and unconfirmed carriers (including slash text and nested execution). This is a confirmed subset, not proof that nothing else is resident.

ACP `acpAgent`, context status, daemon SDK and Web Shell reading types carry optional `residentSkills` (name and estimated body tokens only). No body, path, persistence, extra request or model call. `ContextUsageMessage` shows estimates separately from request accounting without adding to totals. Missing evidence or old servers produce no new rows. Scope panel readings to their session.

## Acceptance and open questions

Test body matching, deduplication, stale snapshots, compression, restored tracking and session switches. Verify desktop and narrow Chromium layouts and unchanged summary requests. Broader carrier attribution needs independent Core evidence and is deferred.
