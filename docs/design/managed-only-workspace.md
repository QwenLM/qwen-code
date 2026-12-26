# Explicit workspaces in foreground Managed-only mode

[English](managed-only-workspace.md) | [简体中文](managed-only-workspace.zh-CN.md)

## Problem and scope

`qwen serve --managed --managed-only` rejects `--workspace`, forcing manual registration. Support repeatable existing absolute directories without starting the legacy daemon or importing cwd or history. Background `qwen daemon start/restart` is separate.

## Design and constraints

Reject paths whose filesystem resolution differs from the canonical CLI target. Workspace IDs are reused by idempotency key, not by matching another caller's display name or relative directory.

- In `packages/serve/src/managed-local-frontdoor-options.ts`, preserve explicit inputs only. In `managed-local-serve.ts`, validate all paths before stack startup, deduplicate canonical paths and reject nesting. Dual-track validation stays unchanged.
- Keep default workspace bootstrap and channel configuration independent. Share signed `workspaces/create` admission with `managed-local-channels.ts` so Java retains directory policy and path reuse. Admit sequentially before gateway startup. A rejection aborts startup without fallback; earlier admissions persist and can be retried safely.

## Acceptance and open questions

Check CLI parsing, invalid input before spawn, two paths plus a repeat across launches, omission, no legacy listener and unchanged channel defaults. No open questions for foreground startup.
