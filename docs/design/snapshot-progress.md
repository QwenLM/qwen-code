# Retained worktree restore progress (S2.2)

[English](snapshot-progress.md) | [简体中文](snapshot-progress.zh-CN.md)

## Problem and scope

S1 hides idle prompts, but `RetainedWorktreeBanner` immediately shows a generic busy message. The restore POST returns only the final session; a cold session has no live event stream. This proposal covers retained snapshot restores, not file/Git triggers, reconstruction without snapshots, overview or batch UI.

## Design and constraints

- In `worktree-snapshot-service.ts`, reuse the archive scan and count actual extraction work via an optional observer. Count regular-file bytes at the next file header, against the pre-scanned positive total. Report 100% only after extraction succeeds. A single file has no intermediate sample; a zero-byte archive has no percentage. Avoid consuming the stream or serializing extraction. Never weight stages by elapsed time. Git checkout, scanning, verification and loading have no reliable overall denominator.
- Keep `POST /session/:id/worktree-restore` and its status, authorization and JSON unchanged for existing callers. In `worktree-ownership-routes.ts` expose only the latest stage and optional percentage via authenticated read polling for an opt-in operation. Require explicit workspace, matching runtime generation, session and operation; no primary fallback, paths or durable state. Remove on completion or failure. This is daemon-only, independent of the ACP child.
- In the TypeScript SDK, observe only when requested. Stop polling on settlement. Missing or invalid progress must not fail or repeat the mutation. In `use-retained-worktree.ts`, bind updates to the current visit and attempt. Delay the status by 800 ms, not the write lock. Show failure immediately; hide progress on success or navigation. Revisiting a still-locked session shows only a generic delayed status, never the previous visit's samples. A fresh load for the same client, workspace and session waits for the old attempt to release its registration before loading. The original handoff bypasses this wait; navigation never reuses the old send. Preserve #23711: only `retryable` offers the 44px coarse-pointer retry. `snapshot-missing` blocks writes; `permanent` uses `failureMessageKey`; `open` survives `loadSession` → `connecting` until connection or navigation. The portal announces stages and failures, not percentage ticks.

## Risks and acceptance

Check fast completion without a visible frame, slow stage changes, extraction counts, unavailable progress, failed retry, concurrent operations and workspace/session switches. Verify unchanged POST results, cleanup and isolation with focused tests and inspect real desktop/light and narrow/dark browser captures. Polling can miss short stages; never interpolate missing samples. No open decisions.
