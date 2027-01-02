# Warn when Qwen Next cannot save chat messages

[English](qwen-recording-failure-warning.md) | [简体中文](qwen-recording-failure-warning.zh-CN.md)

## Problem

The 0.x ACP child warns the daemon when recording fails. Qwen Next can fail
to save a turn without sending that warning. Users may close the session
before copying messages they cannot recover from history.

## Design and scope

- In `packages/qwen/src/acp/qwen-acp-server.ts`, observe the main transcript
  writer when a daemon session opens. Harness exposes a commit observer
  for successful writes only. Wrap the session's writer acquisition and
  message writes locally so even a disk-full error without a path can be
  attributed to the right session. Keep the original result or error.
- On the first failed message write, send the existing
  `qwen/notify/session/recording-degraded` notification with only `v: 1`,
  `sessionId` and `reason: write_failed`. Ignore stale sessions and other
  transcripts. A notification failure must not mask a write failure.
- The bridge already remembers the warning for reconnecting clients.
  Update the shared warning in `packages/sdk-protocol/src/ui/normalizer.ts`
  to advise copying important messages and checking disk space and
  permissions. Later writes can succeed in Next, but a successful write
  does not prove that earlier messages were saved.
- Leave Harness, 0.x recording behavior, standalone clients, automatic
  retries and recovery unchanged. Remove the unsupported entry in
  `packages/qwen/e2e/conformance-child.ts`.

## Verification

Run the recording conformance case against the built child. Replace a
test transcript with a directory between two turns. Expect the warning for
that session. Check successful writes, repeated failures, session reopening,
notification errors and the Web Shell warning on live events and reconnect.
