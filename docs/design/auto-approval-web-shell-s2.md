# AUTO approval Web Shell S2

[English](auto-approval-web-shell-s2.md) | [简体中文](auto-approval-web-shell-s2.zh-CN.md)

## Problem and scope

S1 now carries an optional `autoApproval` snapshot on daemon tool transcript blocks. Web Shell currently projects the same blocks into `DaemonMessageToolCall` without that field, so users cannot see whether an Auto review is still running, which classifier stage ran, or what final Auto decision was applied. The existing `ToolApproval` component is for a live manual permission request and must not be reused to infer an Auto result from execution status.

This slice covers the Web Shell client projection, tool-card progress/detail rendering, Auto mode notice dispatch, localized user-facing naming, and collocated tests. It does not change core, `sdk-protocol`, CLI, persistence, approval-mode semantics, statistics, tool arguments, model reasoning, or raw classifier errors.

## Goals

- Preserve and render optional S1 snapshots on the existing tool card.
- Show a stable `reviewing` progress state only after roughly 500 ms, with recognizable `fast`, `thinking`, and `main` stages.
- Show terminal `approved`, `blocked`, `fallback`, and `cancelled` results from the snapshot itself; never derive them from execution status.
- Show `durationMs`, stage model, and token counts only when the snapshot contains those values. Missing usage remains unknown and is never rendered as zero.
- Replace an incremental snapshot for the same tool call instead of creating a second card; a terminal cancellation remains visible.
- Keep old transcripts without `autoApproval` unchanged.
- Dispatch `mode.auto.notice` once per Auto entry, without dispatching on re-render or while Auto was already announced; selecting Auto inside Plan defers that first notice until leaving Plan.
- Call the mode `Auto` in user-facing Web Shell labels and describe it as automatic approval rather than naming the classifier.

## Current state

`packages/sdk-protocol` already parses and stores bounded `autoApproval` snapshots on `DaemonToolTranscriptBlock`. `packages/web-shell/client/adapters/transcriptToMessages.ts` copies the other tool fields but not this snapshot. `ToolGroup.tsx` renders manual approval and tool execution details, but has no Auto review presentation. `mode.auto.notice` exists in the catalogs but has no call site; `App.tsx` and `ChatPane.tsx` each own a separate approval-mode transition path.

## Proposed solution

### 1. Projection

- Add an optional `autoApproval` field to `DaemonMessageToolCall`, typed from the existing `@qwen-code/sdk-protocol/ui/normalizer` export.
- Copy `block.autoApproval` in `daemonToolBlockToToolCall`.
- In `mergeToolCall`, replace the field when an incoming projected tool carries a new snapshot. Missing fields in older frames leave the last known snapshot untouched.
- Include the snapshot identity/reference in `ToolLine` memo equality so a progress or terminal frame re-renders the existing row.

### 2. Tool-card presentation

- Add a small client-only Auto approval view used by `ToolLine`.
- The inline summary remains absent for the first 500 ms of `reviewing`; after that it stays mounted while the snapshot changes, avoiding a reviewing-to-terminal layout flicker. It names the current stage without exposing prompts, arguments, reasoning, or raw errors.
- In a collapsed group with exactly one foreground active tool, show that call's Auto badge in the summary and keep it mounted through terminal snapshots; groups with zero or multiple foreground active tools do not summarize a badge. Expanding the group moves the badge to that tool. A parallel agent awaiting manual launch approval keeps its read-only badge on the disabled row.
- Expanded tool details include one Auto approval section with the mapped result, all observed stages, stage status, model when non-empty, and optional duration/token values. The component reads only `autoApproval` and does not use `tool.status` to select an approval result.
- Unknown/missing optional token values are omitted; explicit zero is rendered as zero. `cancelled` is a terminal mapped result, not a failed execution fallback.
- The existing tool-specific detail renderers remain intact; the Auto section is additive and is also available for shell/read/edit/workflow cards.

### 3. Auto mode notice

- Track whether Auto has been announced for the current session instead of comparing the previous mode.
- After a successful transition into `auto` outside Plan mode, dispatch one local status entry using `t('mode.auto.notice')` if Auto has not been announced yet.
- Do not dispatch from render/effect and do not repeat an announcement on re-renders or repeated observations. Selecting Auto inside Plan defers the first notice until leaving Plan to that Auto execution mode; leaving Plan back to an already-announced Auto does not repeat it.

### 4. Localization

- Rename the user-facing `mode.auto`, `mode.label.auto`, and `mode.listLabel.auto` values to `Auto` (with the locale's surrounding punctuation where appropriate).
- Rewrite the mode description and notice to describe automatic approval, not “classifier approval”.
- Add the Auto status/result/stage/detail labels to the English and existing lazy catalogs, preserving English fallback behavior where a catalog has no dedicated translation.

## Key decisions

| Decision                                        | Rationale                                                                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Keep `autoApproval` optional end-to-end         | Old transcript records and older peers must render exactly as before.                                                                |
| Treat the snapshot as the only approval truth   | Execution completion/failure says nothing about whether Auto approved, blocked, fell back, or was cancelled.                         |
| Delay only `reviewing`, not terminal snapshots  | Short reviews do not flash; terminal evidence is shown immediately and does not inherit a stale delay.                               |
| Render one additive detail section              | Specialized tool details stay stable while Auto evidence is available for every tool kind.                                           |
| Use a local status dispatch for the mode notice | This matches existing mode-switch feedback and works for both App and split `ChatPane` paths without changing persistence semantics. |

## Constraints and risks

- The protocol parser currently bounds stages and validates result values. The Web Shell must still tolerate a missing optional snapshot and must not expose untrusted fields beyond the validated snapshot.
- The 500 ms delay is a presentation delay only; it must not delay execution or approval decisions.
- Tool rows are memoized and some group content is kept mounted but hidden, so both snapshot equality and delayed timer cleanup must be correct.
- The notice is local transcript feedback, not a persistent setting or daemon event.
- The `serve` hosted harness calls `classifyAction` without a `review` for tool calls and loop wakeups, so those AUTO decisions produce no snapshot and cannot render in Web Shell.
- The VS Code companion skips metadata-only `_meta.autoApproval` updates and does not display AUTO review progress or decisions.

## Validation plan

- Unit tests for projection, replacement, old-transcript compatibility, result/stage mapping, delayed reviewing, cancellation, explicit zero versus missing token values, and mode-notice de-duplication.
- Run the Web Shell focused tests, package typecheck/build, and the repository build/typecheck commands required by the root instructions.
- Compare the Web Shell served by global `qwen serve` and the local `node dist/cli.js serve` after bundling. In a browser, switch from default to Auto, reselect Auto, and ask the model to list files via the shell. Check for one notice and a single updating tool card. Reopen a transcript without snapshots and verify that no approval label appears.

## Acceptance criteria

- A tool with an S1 snapshot shows no approval label before the reviewing delay, then shows a stable reviewing label and stage if it remains pending.
- Incremental snapshots for one call update the same rendered tool and terminal results show the snapshot result with optional real metadata only.
- A cancelled snapshot remains cancelled; no execution status is used as a substitute.
- A tool without `autoApproval` has the pre-S2 output and interaction behavior.
- Entering Auto dispatches the localized `mode.auto.notice` exactly once; selecting Auto while already Auto, selecting it first inside Plan, and component re-renders do not duplicate it, while leaving Plan after selecting Auto inside Plan shows the one deferred notice.
- The user-facing Auto labels no longer call the mode “Classifier Approval”.
- Focused tests, build, and typecheck pass; a local Conventional Commit checkpoint is created without push or PR.

## Open questions

- A later slice may add richer aggregate/session-level Auto health. This slice deliberately keeps the evidence attached to the individual tool call and does not invent aggregate status.
