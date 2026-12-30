# Session Auto diagnostics

[English](s11-auto-diagnostics.md) | [简体中文](s11-auto-diagnostics.zh-CN.md)

## Problem and scope

The approval picker describes Auto but cannot explain a manual fallback. Show an on-demand snapshot, not settings, stats, an approval decision or a connectivity test. No polling or persistent history.

## Design

- Core: reuse `diagnoseAutoModeConfig`. Peek at `ClassifierHealth` only for the current Config scope: the normal getter can replace state. Distinguish missing observations, closed, recent failure, cooling, eligible and probing. The deadline is the next opportunity for a real review, not automatic recovery.
- ACP and bridge: a dedicated uncached session status method reads only the live session Config. Serve handles `GET /session/:id/status?autoDiagnostics=1` before ordinary status hydration, checks owner lifetime, and never falls back to primary. Normal status is unchanged.
- SDK and Web Shell: validate a bounded projection (stage model IDs, sources, finding codes and stage, breaker and retry time). Never forward endpoints, credentials, hints, inputs, messages or raw errors. Localize advice in the approval dialog outside the listbox. Refresh explicitly; discard obsolete responses on session change. Missing or incompatible data means unavailable, not healthy.

## Protocol boundary

`DaemonClient.sessionAutoDiagnostics` requests only `{ sessionId, autoDiagnostics }`. The private `qwen/status/session/auto_diagnostics` request takes `sessionId`; unsupported children (including qwen-next) provide no diagnostics. The toolbar, split pane and `/approval-mode` share the same snapshot. S12 may touch the same ACP context-status family, conformance file, bridge, CLI dispatch and SDK barrel, but session stats and their wire fields are independent.

## Risks and acceptance

A snapshot can age; refresh after a change. Conservative model filtering may hide unusual IDs. Verify isolation across owners and configuration changes, overlapping reads, cooldown and probe without mutation, legacy responses and keyboard use in Chromium at desktop and mobile widths. No open decisions.
