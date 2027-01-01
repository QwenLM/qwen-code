# Defer the legacy front door in the Managed launcher

[English](managed-only-lazy-serve.md) | [简体中文](managed-only-lazy-serve.zh-CN.md)

## Boundary

`managed-local-serve.ts` skips legacy prewarming and startup in managed-only mode but imports `run-qwen-serve.ts` for synchronous workspace validation. This couples the launcher to the legacy module even when the separate Hosted Harness is the only process that needs it.

## Decision

Move the unchanged validator beside its error class in `serve-option-validation.ts`, already used by both callers. Keep the original named export and a type-only `RunHandle` import. Select the runtime once at launcher entry: only mixed mode awaits the legacy import, before state acquisition or spawning. Reuse that module for prewarming during Java startup and for the front door. Keep validation order, restart checks, authentication, cleanup and pure legacy behavior. No changes to argument parsing, Harness or JVM defaults.

## Verification

Exercise both modes with mocked children, workspace failures, sandbox translation, restart and shutdown. Check the split bundle graph and observe the actual CLI loader with a rejected workspace before service startup. Require the legacy implementation to disappear from the managed-only launcher's loaded chunks and remain reachable in mixed mode. Shared dependencies can remain; memory and timing effects are open questions, not acceptance criteria.
