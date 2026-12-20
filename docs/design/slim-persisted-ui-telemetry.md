# Slim persisted `ui_telemetry` and converge metadata re-anchors

[English](slim-persisted-ui-telemetry.md) | [简体中文](slim-persisted-ui-telemetry.zh-CN.md)

- Status: implemented (write-side slimming of `api_response.response_text`);
  `tool_call.function_args` retained (a read-side consumer was found, see
  [Scope adjustment after CI](#scope-adjustment-after-ci)); re-anchor convergence
  audited and deliberately kept (see [Re-anchor boundary](#re-anchor-boundary)).
- Date: 2026-12-14.
- Scope: PR 3 of the "large transcript 413 / size governance" series. Write-side
  only. No Rust source or vendored binary changes.

## Problem

After the historical `attribution_snapshot` payloads are stripped (PR 1), real
long sessions still grow from `system:ui_telemetry` records. In the measured
session `e001ca26-5f7f-4603-a71d-33652bfed8f9` they are **52,131 records /
54,994,466 bytes (52.45 MiB)**, roughly a third of the remaining transcript.
Two fields duplicate content already persisted elsewhere:

- `qwen-code.api_response.response_text` — the full reply text, already stored
  on the `assistant` message. **No read-side consumer reads it back** from the
  transcript, so this PR removes it from the persisted mirror.
- `qwen-code.tool_call.function_args` — the full tool arguments, already stored
  on the preceding `assistant` `functionCall` part. This is the larger payload
  (single records reach tens of KiB), but the checkpoint-restore acceptance
  test still asserts it on the persisted record, so it is **kept** for now
  (see [Scope adjustment after CI](#scope-adjustment-after-ci)).

The PR also audits whether the `custom_title` / `session_source` re-anchor
cadence (`METADATA_REANCHOR_BYTES = 32 * 1024`) can be reduced without breaking
the catalog's tail-window contract.

## Consumer audit

Every read-side consumer of persisted `system:ui_telemetry` was inspected,
including `integration-tests/` (the first pass scoped to `packages/` missed the
checkpoint-restore test; CI surfaced it) and the fork/branch copy, rewind and
resume-replay paths. The table lists the fields each consumer actually reads
back from the transcript.

| Consumer                                                                                                   | Fields read from persisted `uiEvent`                                                                                                                                                                                                                                                                                                                                           | Reads `function_args` / `response_text`?                                |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Rust `vendor/session-scan/src/usage.rs` (`parse_ui_event_object`, `apply_ui_telemetry_event`)              | `event.name`, `event.timestamp`, `execution_id`, `model`, `duration_ms`, `input/output/cached/thoughts/total_token_count`, `function_name`, `success`, `metadata.model_added_lines`, `metadata.model_removed_lines`; every other key is `skip_value`                                                                                                                           | No                                                                      |
| Rust `turn_projection.rs`                                                                                  | `hook_lifecycle` contract + `prompt_id`; other `ui_telemetry` is pass-through/collapsed                                                                                                                                                                                                                                                                                        | No                                                                      |
| Rust `transcript_select.rs`                                                                                | `event.name` (lifecycle detection), hook lifecycle ids, `prompt_id`                                                                                                                                                                                                                                                                                                            | No                                                                      |
| Rust `prune.rs` (`p_prune_ui_telemetry`)                                                                   | keeps only `event.name` + `prompt_id` for non-hook events; `hook_lifecycle` kept whole                                                                                                                                                                                                                                                                                         | No                                                                      |
| Rust `export.rs`                                                                                           | subtype whitelist only                                                                                                                                                                                                                                                                                                                                                         | No                                                                      |
| `services/usageHistoryService.ts` → `telemetry/uiTelemetry.ts` (`UiTelemetryService`)                      | `event.name`, `event.timestamp`, `execution_id`, `model`, `duration_ms`, token counts, `function_name`, `success`, `decision`, `duration_attributed_ms`, `duration_overlap_ms`, `metadata.model_added_lines/removed_lines`, subagent identity, `prompt_id`                                                                                                                     | No                                                                      |
| `services/session-transcript-reader.ts`                                                                    | collects non-lifecycle `uiEvent`s into `UiTelemetryService` replay (same fields as above)                                                                                                                                                                                                                                                                                      | No                                                                      |
| `services/session-turn-state.ts`                                                                           | `parseHookLifecycle` + `prompt_id`                                                                                                                                                                                                                                                                                                                                             | No                                                                      |
| `acp-bridge/src/transcript-replay.ts` (`parseTelemetryTiming`, lifecycle parsers)                          | `event.name`, `duration_ms`, `response_id`, `prompt_id`, `subagent_id`, `call_id`, `function_name`, `status`, `started_at_ms`/`started_at`, `ttft_ms`, `first_visible_offset_ms`, `model`, `event.timestamp`, `execution_id`, `permission_classifier`; `parseTelemetryTiming` explicitly leaves `response_text`/`function_args` behind (pinned by `transcript-replay.test.ts`) | No                                                                      |
| `cli/src/acp-integration/session/history-replayer.ts`                                                      | delegates to `transcript-replay.ts`                                                                                                                                                                                                                                                                                                                                            | No                                                                      |
| `utils/message-group-deletion.ts` (`telemetryRecordIdentity`)                                              | `permission_classifier`, `tool_api_overlap_adjustment`, `subagent_id`, `prompt_id`/`promptId`, `call_id`/`callId`                                                                                                                                                                                                                                                              | No                                                                      |
| `vscode-ide-companion/src/services/qwenAgentManager.ts`                                                    | `event.name`, `function_name`, `status`, `duration_ms`, `status_code`                                                                                                                                                                                                                                                                                                          | No                                                                      |
| `integration-tests/interactive/tui-checkpoint-restore.test.ts`                                             | asserts the persisted edit `tool_call` `call_id`, `execution_status`, `status`, `success` **and `function_args`** (initial and replayed edit)                                                                                                                                                                                                                                  | **Yes — `function_args`**                                               |
| `services/chat-recording-message-deletion.test.ts`                                                         | asserts the deleted prompt's telemetry is removed and the retained prompt's kept; originally used `response_text` as the content marker, **migrated to the `response_id` identity** so it no longer reads `response_text`                                                                                                                                                      | migrated (no longer reads `response_text`)                              |
| `services/session-fork-record-remap.ts` (`remapSystemPayloadForFork`)                                      | fork / `/branch` copy boundary: re-spreads the whole `uiEvent`, rewrites `prompt_id` / `promptId` / `sessionId`; this PR also applies the slim helper to the copied event and leaves the source untouched                                                                                                                                                                      | copies `response_text` (slimmed at the boundary); keeps `function_args` |
| `services/chatRecordingService.ts` (`rewindRecording`)                                                     | reads persisted `hook_lifecycle` `event.name`, `promptId`, `executionId` from active-branch records to invalidate removed hooks                                                                                                                                                                                                                                                | No                                                                      |
| `services/sessionService.ts` (`replayUiTelemetryFromConversation`, called from `core/client.ts` on resume) | replays non-lifecycle persisted `uiEvent`s into `UiTelemetryService` (same token/timing fields as the usage path)                                                                                                                                                                                                                                                              | No                                                                      |
| `integration-tests/test-helper.ts` (`_parseToolLogsFromStdout`)                                            | parses `function_args` from the **live OTel console stdout**, not the persisted mirror                                                                                                                                                                                                                                                                                         | live only, unaffected                                                   |
| `agents/agent-transcript.ts`                                                                               | producer of `tool_lifecycle` (write side)                                                                                                                                                                                                                                                                                                                                      | n/a                                                                     |
| `services/tokenUsageService.ts`                                                                            | consumes the **live** `ApiResponseEvent`, writes its own monthly ledger; does not read persisted `ui_telemetry`                                                                                                                                                                                                                                                                | n/a                                                                     |

The OTel/RUM/span paths (`telemetry/loggers.ts`, `log-to-span-processor.ts`,
`qwen-logger.ts`) read the **live in-memory** event, not the persisted mirror,
and already exclude `function_args`/`response_text` from spans/RUM. They are
unaffected because this PR never mutates the live event.

### Stripped fields (persisted copy only)

| Event                    | Field removed   | Why it is safe                                                                          |
| ------------------------ | --------------- | --------------------------------------------------------------------------------------- |
| `qwen-code.api_response` | `response_text` | Duplicates the `assistant` message text; no consumer reads it back from the transcript. |

### Kept fields (byte-for-byte)

- `tool_call.function_args` — still asserted by the checkpoint-restore
  acceptance test; retained until that consumer is migrated to the canonical
  `assistant` `functionCall` source (follow-up).
- All token counts, `duration_ms`, `duration_attributed_ms`,
  `duration_overlap_ms`, `started_at_ms`, `ttft_ms`, `generation_ms`,
  `first_visible_offset_ms`.
- Identity: `execution_id`/`executionId`, `call_id`/`callId`, `function_name`,
  `prompt_id`/`promptId`, `response_id`, `model`, `auth_type`, `status`,
  `success`, `decision`, subagent identity, `permission_classifier`,
  `tool_api_overlap_adjustment`.
- `tool_call.metadata` diff stats (small, numeric; `model_added_lines` /
  `model_removed_lines` are consumed by both the JS and Rust usage paths).
- `api_error` kept whole: `error_message` is short and display-relevant,
  `failure_reason` is a consumed display-safe code; no large redundant payload.
- The entire `request_lifecycle`, `tool_lifecycle`, `hook_lifecycle` contracts
  (strict parsers; every field is consumed). These events are already compact.

## Solution

New pure helper
`packages/core/src/services/ui-telemetry-persistence-slim.ts`:

```ts
slimUiTelemetryEventForPersistence(uiEvent): PersistableUiTelemetryEvent
```

- Returns a **new object** for `api_response` with `response_text` deleted;
  returns the input unchanged for every other event (including `tool_call`).
- **Never mutates the input**, so the live event still feeds OTel / RUM / the UI
  telemetry stream with its full payload. Only the persisted mirror is slimmed.

`ChatRecordingService.recordUiTelemetryEvent()` delegates with a one-line wrap
of the stored `systemPayload.uiEvent`; all gating/identity logic continues to
read the original event. `session-fork-record-remap.ts` applies the same helper
on the fork / `/branch` copy boundary so the invariant also holds when
pre-change records are copied into a new transcript (the source is untouched).
The edit is +2/−1 lines in a >5000-line file, within the diff-scoped TypeScript
file-size guard's +30 net-line budget (the static manifest was removed by
#20461).

## Scope adjustment after CI

The first revision stripped both `function_args` and `response_text`
(−6,903,041 bytes on the frozen corpus). CI's `tui-parity` lane then failed
`integration-tests/interactive/tui-checkpoint-restore.test.ts` (H11a, all three
runtimes) with `expected undefined to deeply equal {…}` at the assertions that
read the persisted edit `tool_call.function_args` (lines 354 and 425). That
test is a genuine read-side consumer of `function_args` that the
`packages/`-scoped audit had missed.

To honor the zero-regression mandate, this revision **keeps `function_args`**
and strips only `response_text`. Removing `function_args` (the larger win) is a
follow-up that migrates the checkpoint-restore assertions to the canonical
`assistant` `functionCall` args; it is intentionally not done here because that
real-model interactive E2E cannot be re-validated in this environment.

A second CI round (Linux unit shard 2/2) then failed
`services/chat-recording-message-deletion.test.ts`, which used the persisted
`response_text` value as the retained/deleted content marker. Because
`response_text` is no longer persisted, that unit test was **migrated to assert
deletion/retention by the stable `response_id` identity** (the
deleted/retained-telemetry intent is unchanged); it passes 20/20 locally with
the slimming active. This is the only persisted-mirror consumer of
`response_text`; all other `response_text` assertions target the live event /
OTel export or assert absence, and are unaffected.

### Review follow-ups (round 1)

- **Call-site pin (R1-1):** the deletion test additionally asserts the
  transcript contains no `"response_text"`, so reverting the recorder's slim
  wrap turns it red (verified by mutation: 4 deletion cases fail).
- **Fork / branch copy boundary (R1-3):** `remapSystemPayloadForFork` applies
  the slim helper when copying `ui_telemetry` records into a fork / branch
  (both the prompt-id-remap and pass-through paths); the source transcript is
  untouched and `function_args` is still copied. A fork test pins it (mutation:
  restoring the pre-fix remap turns the new fork test red).
- **Consumer table (R1-2):** added `session-fork-record-remap.ts`,
  `rewindRecording`, and `replayUiTelemetryFromConversation` readers.

## Re-anchor boundary

`METADATA_REANCHOR_BYTES = 32 * 1024` re-anchors `custom_title` and
`session_source` so the catalog can find them in a bounded window. The audit
established why the cadence is **kept unchanged** in this PR:

- `catalog.rs` reads `custom_title` from the **tail 64 KiB** window first, then
  falls back to the head 64 KiB window, and only then to the `.title.json`
  sidecar. `session_source` is read from the head (bounded continuation) with a
  tail fallback. For a transcript whose title/source sits outside both windows
  and has no sidecar, the periodic re-anchor is the only discovery path.
- `session_source` has **no sidecar**. `chatRecordingService.test.ts`
  ("reanchors session source after more than the tail window is appended")
  pins the re-anchor after a 65 KiB append even when the source was recorded
  early. Removing it would break that contract.
- `custom_title` does have a sidecar, and both catalog readers (Rust and the JS
  fallback `buildSessionListItemFromRecords`) fall back to a non-`prompt`
  sidecar. A sidecar-gated skip of the _periodic_ title re-anchor is therefore
  feasible in principle, **but**:
  - the sidecar truncates display names to 256 code points
    (`MAX_DISPLAY_NAME_CHARS`), so it is not authoritative for longer titles;
  - `session-writer-lease.test.ts` ("restores and re-anchors a persisted title
    outside the active UUID chain") pins the **resume-forced** re-anchor on a
    real filesystem where the sidecar already matches — the forced anchor and a
    periodic anchor are indistinguishable without new recorder state;
  - the forced-resume bypass a sidecar-gated skip needs is new recorder state;
    the source re-anchor is separately pinned by the test above even when the
    source was recorded early, so both are out of scope for this write-side
    slim PR (line budget is no longer the blocker: the diff-scoped guard allows
    up to +30 net lines on a >5000-line file).

Decision: keep re-anchoring byte-for-byte (zero regression). A follow-up may
introduce a sidecar-gated periodic skip with an explicit resume-forced bypass
(keeping source re-anchoring as pinned). This boundary is recorded rather than
silently breaking the tail-window contract.

## Validation

- `npm run build --workspace=@qwen-code/qwen-code-core` and `npm run typecheck`.
- New unit test `ui-telemetry-persistence-slim.test.ts`: `response_text`
  stripped, `function_args` kept, kept fields, immutability, lifecycle
  pass-through, `api_error` pass-through, `structured_output` args kept.
- Call-site and fork pin: `chat-recording-message-deletion.test.ts` (20/20,
  includes the no-`"response_text"` assertion), `sessionService.test.ts` fork
  test (forkSession suite 51/51) and `session-fork-record-remap.test.ts` (4/4,
  both remap paths, immutability, `function_args` kept, null-safe). Mutation
  witnesses confirmed both new assertions fail when the recorder wrap / remap
  slim is reverted and pass after restore.
- Consumer regression: `chatRecordingService.test.ts`,
  `chatRecordingService.customTitle.test.ts`,
  `chatRecordingService.autoTitle.test.ts`, `usageHistoryService.test.ts`,
  `message-group-deletion.test.ts`, `acp-bridge/transcript-replay.test.ts`,
  `cli/history-replayer` and the Rust parity tests.
- Local real-environment verification (isolated `QWEN_HOME`, fake OpenAI
  server, real CLI process): a recorded turn persisted `api_response` without
  `response_text` and kept the `read_file` `tool_call.function_args`; injecting
  a legacy `response_text` into the source transcript and running real
  `--resume <sid> --fork-session` produced a fork whose copied `api_response`
  lacks it while the source still has the marker; a subsequent real `--resume`
  exited 0 (resume replay path exercised).
- Real-corpus A/B on a **frozen snapshot** of `e001ca26-…` (160.46 MiB, sha256
  `b07ecfb41c819ec1961e2a654987f1e84ce0f5b9d27c090c408687cc0cadf906`; the source
  session is live, so it is copied once to keep the measurement reproducible):
  the "after" arm passes every persisted `uiEvent` through the production
  helper; readers run on both arms.

### Measured A/B (frozen snapshot of real session `e001ca26-…`)

| Metric                                           | Before                  | After       | Delta                      |
| ------------------------------------------------ | ----------------------- | ----------- | -------------------------- |
| Total `.jsonl` bytes                             | 168,256,249             | 167,161,080 | −1,095,169 (−0.651%)       |
| `ui_telemetry` bytes                             | 54,994,466              | 53,899,297  | −1,095,169 (−1.991%)       |
| `ui_telemetry` records                           | 52,131                  | 52,131      | 0 (record count unchanged) |
| `tool_call` / `api_response` / lifecycle records | 11,296 / 5,472 / 34,551 | same        | —                          |

Equivalence (before vs after, field-for-field):

- Round-trip fidelity: 52,131 / 52,131 `ui_telemetry` lines re-serialize
  byte-identically apart from the removed `response_text` (0 anomalies).
- Rust `summarize-usage`: identical (file-identity snapshot tokens excluded).
  Sample: 7 models, 11,296 tool calls (10,698 success / 598 fail), 34,062 lines
  added / 4,700 removed, 6,284 request execution ids.
- JS `UiTelemetryService.getMetrics()`: identical.
- ACP replay (`createTranscriptReplayMachine`, `includeTiming: true`):
  69,287 records projected, **0 emission mismatches**; 17,549 timing frames in
  each arm and hook/tool/request lifecycle updates identical (9,208 hook
  lifecycle events in each arm).

## Constraints / compatibility

- No change to Rust `packages/core/vendor/session-scan/**` or the four vendored
  binaries.
- No change to `recordToolResult` (PR 4), the compactor / `sessions` commands /
  `session-compact.ts` (PR 1), or `packages/web-shell/**` (PR 2).
- Existing transcripts are untouched; only newly persisted records are slimmed.
  Readers tolerate the absent `response_text`, so old and new records coexist.
