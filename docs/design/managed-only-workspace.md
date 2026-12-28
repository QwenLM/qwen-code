# Explicit workspaces in Managed-only mode

[English](managed-only-workspace.md) | [简体中文](managed-only-workspace.zh-CN.md)

## Problem and scope

Previously both `qwen serve` and `qwen daemon start` rejected `--workspace` with `--managed --managed-only`, forcing manual registration. Support repeatable existing absolute directories without starting the legacy daemon or importing cwd or history.

## Design and constraints

Reject paths whose filesystem resolution differs from the canonical CLI target. Workspace IDs are reused by idempotency key, not by matching another caller's display name or relative directory.

- In `packages/serve/src/managed-local-frontdoor-options.ts`, preserve explicit inputs only. In `managed-local-serve.ts`, validate all paths before stack startup, deduplicate canonical paths and reject nesting. Dual-track validation stays unchanged.
- Keep default workspace bootstrap and channel configuration independent. Share signed `workspaces/create` admission with `managed-local-channels.ts` so Java retains directory policy and path reuse. Admit sequentially before gateway startup. A rejection aborts startup without fallback; earlier admissions persist and can be retried safely.

## Background start and restart

`support/commands/daemon.ts` validates explicit paths like foreground serve and forwards them without changing the caller's cwd or selecting a primary. `managed-local-gateway.ts` writes canonical paths separately as `managedOnlyWorkspaces` in `daemon-discovery.ts`. `daemon-managed.ts` replays only that list: older records lack it and their `startupWorkspaces` names internal storage. Validate again before stopping; Java admission still runs after replacement starts. Verify restart from another directory, missing directories leaving the original process alive, and old records replaying nothing.

## Acceptance and open questions

Check CLI parsing, invalid input before spawn, two paths plus a repeat across launches, omission, no legacy listener and unchanged channel defaults. No open questions for foreground startup.
