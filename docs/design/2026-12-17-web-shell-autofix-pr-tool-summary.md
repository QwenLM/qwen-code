# Web Shell Watch and Fix Conversation Polish S2: Dedicated Compact `autofix_pr` Tool Summary

[English](2026-12-17-web-shell-autofix-pr-tool-summary.md) | [简体中文](2026-12-17-web-shell-autofix-pr-tool-summary.zh-CN.md)

Status: implemented (2026-12-17), integrated with S1 and S3 in PR #21015.

This design covers **Slice 2** of the Web Shell Watch and Fix conversation
presentation work: a dedicated compact summary for `autofix_pr` tool calls in
the Web Shell message stream. It builds on the existing tool rendering
pipeline in `packages/web-shell/client/components/messages/` and stays strictly
inside the tool presentation layer.

## 1. Problem

During Watch and Fix loops, each round appears in Web Shell as a sequence of
`autofix_pr` tool calls (`prepare`, `schedule`, `round-begin`, `round-finish`,
`status`, `push`, `sync`, `reply`, `ci-log`, `rerun`, `cleanup`, `fix-end`,
`unattended`, `attended`). Today those calls render with generic tool chrome:

- The header description comes from the call title or `args.command`, so a
  round row repeats machine-style flags such as
  `autofix-pr prepare 20820 --repo QwenLM/qwen-code --host github.com --auto-workspace --watch --autonomous`
  instead of naming the action and PR.
- The collapsed result summary is the first line of `rawOutput`, which for
  helper commands is one long JSON document
  (`{"worktreePath":"/…","branch":"…",…}`) truncated mid-key. It says nothing
  grounded about what the round actually decided or did.
- A standalone failed call can leave the refusal reason buried behind the raw
  first line if it is not surfaced explicitly.

The normal Watch and Fix case should be quiet and scannable: show the real
action, the PR, and a result grounded in the recorded payload, while keeping
arguments and raw output collapsed but expandable on demand. Errors, pending
approvals, and unknown shapes must remain visible rather than being swallowed
by the compact presentation.

## 2. Verified ACP and Historical Payloads

The parser was written against both live ACP and historical transcript shapes,
checked in the code and against real local session transcripts.

### Live ACP frames

- Tool call creation (`packages/cli/src/acp-integration/session/emitters/tool-call-emitter.ts`)
  sends `_meta.toolName = "autofix_pr"`, a title of
  `"AutofixPr: autofix-pr <command> …"`, and `rawInput` equal to the tool
  arguments object (for example
  `{ "command": "round-begin", "pr": 20820, "task": "c2716426818c" }`).
- Tool result updates send the helper output as a text content block and as
  string `rawOutput`. For helper commands that string is one compact JSON
  document (`prepare`, `schedule`, `round-begin`, `round-finish`, `status`,
  `push`, `sync`, `reply`, `ci-log`, `rerun`, `cleanup`, `fix-end`). For the
  tool-native commands `unattended` and `attended`, it is a plain English
  message from the core tool. On failure it is a refusal or error text, for
  example:
  `autofix-pr round-finish refused: {"refused":"failed","next":"needs_human","message":"…"}`
  followed by stderr/stack lines.
- Web Shell maps the tool status to `pending` / `in_progress` / `completed` /
  `failed` (plus `wasCancelled`).

### Historical transcript blocks

- Persisted chat records store the model-level `functionCall` as
  `tool_call` with nested `arguments`; the daemon transcript adapter
  (`daemonToolBlockToToolCall` / `getToolArgs`) unwraps it into
  `toolName: "autofix_pr"` and direct argument objects before Web Shell sees
  the tool call.
- Large `resultDisplay` values can be stored compressed in
  `$qwenDisplayEnvelope` form in raw session files; transcript validation
  restores them before consumers read the block, so the browser receives the
  JSON string (or refusal text) as `rawOutput`. The renderer still treats an
  un-restored envelope or other non-string object conservatively as unknown.
- Historical `round-begin` and `round-finish` records carry the same JSON field
  names as live frames (for example `action: "fix"`, `eventCount: 13`,
  `phase: "done"`, `pushed`, `replied`, `reply`, `sync`, `push`).

## 3. Goals and Non-Goals

### Goals

1. Show a dedicated compact summary for recognized `autofix_pr` commands:
   the real action label plus PR number, followed by a result derived only
   from recorded arguments and payload fields.
2. Keep parameters and raw output collapsed by default and expandable through
   the existing row/group expansion and `GenericToolDetails` payload card.
3. Keep failures, cancellations/failed output, destructive discards, and
   pending approvals visible: a transcript `wasCancelled` flag always renders
   as cancelled even when the normalized status is `completed`; never claim a
   completed action before the tool completes, and never change the approval
   UI path.
4. Fall back conservatively to the existing generic tool presentation for
   unknown commands, missing arguments, malformed JSON, unknown enum values, or
   non-string output objects.
5. Keep all new user-visible copy in an independent five-language module
   (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) without touching shared i18n catalogs.

### Non-Goals

- S2 itself does not modify backend routes/tools, `MessageList`, or shared
  i18n catalog files (`i18n*.ts`). In integrated PR #21015, `MessageList` and
  catalog files are changed by sibling S3, and `UserMessage` by sibling S1.
- Do not add a persistent watch card, cross-round merging (S3), event summary
  (S4), or intervention highlighting (S5); those are separate slices.
- Do not rewrite historical tool calls from current PR state, hide real write
  actions, suppress failures/approval requests, or change model context/storage.
- The integrated PR #21015 carries repository-wide verification and joint
  E2E; the resident daemon is not restarted.

## 4. Proposed Solution

### 4.1 Pure view model: `autofix-pr-tool.ts`

`packages/web-shell/client/components/messages/autofix-pr-tool.ts` exports:

- `AUTOFIX_PR_TOOL_COMMANDS`: the fifteen recognized command names (drift-tested
  against `AUTOFIX_PR_COMMANDS` in `packages/core/src/tools/autofix-pr.ts`).
- `getAutofixPrToolView(tool)`: returns `{ command, pr, result }` for
  recognized `autofix_pr` calls, or `undefined` when the call should use the
  existing generic path.

`pr` comes only from a positive integer `args.pr`. `result` is a discriminated
union; when a known command's output does not match the expected shape it is
`null` (the header still shows action + PR, while the result falls back to the
existing generic summary).

### 4.2 Result mapping (grounded fields only)

| Command                       | Grounded fields used                                                                                                                                                                                                                                                                                    | Compact result examples                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `prepare`                     | `resumed`, `tookOver`, `resolvedWorkspaceMode` (`worktree` / `in_place`), `autonomous`                                                                                                                                                                                                                  | `resumed · worktree · autonomous`                                                               |
| `schedule`                    | `every`, `reply === false`                                                                                                                                                                                                                                                                              | `every 2 min`, `every 2 min · replies off`                                                      |
| `round-begin`, `snapshot`     | `action` (`fix` / `wait` / `stop` / `resync` / `blocked` / `budget` / `skip`), `eventCount`, numeric `events` or `events.length`, `reason` (for `blocked`/`budget`/`skip`), `autoDiscarded`, `dropped`, `unpushed`, `abandonedFix`, `moved`, `resyncAttempts`, `syncAction`, `timedOut`                 | `needs fix · 13 events`, `waiting · 1 event`                                                    |
| `round-finish`                | `phase` (`done` / `sync` / `push` / `discard` / `reply_failed` / `budget`), `pushed`, `adopted`, `sha`, `replied`, `reason`, `replyError.{refused,message}`, nested `sync.discardedChanges`, nested `sync.dropped`, `reachedMaxPushes`, `resolveRetryError`, nested `sync.abandonedFix`/`sync.timedOut` | `pushed 685bd95 · replied`, `stopped at push: …`, `reply refused (failed): …`                   |
| `push`                        | `pushed`, `action` (`resync` / `stop` / `budget`), `sha`, `reason`                                                                                                                                                                                                                                      | `pushed 685bd95`, `needs resync`, `nothing to push`                                             |
| `sync`                        | `synced`, `moved`, `unpushed`, `dropped`, `action` (`merge`), `reason`, `discardedChanges`, `abandonedFix`, `timedOut`                                                                                                                                                                                  | `synced · head moved · 47 unpushed`, `needs merge: …`, `synced · discarded uncommitted changes` |
| `reply`                       | `posted.length`, `skipped`, `resolvedThreads.length`, `resolveSkipped.length`                                                                                                                                                                                                                           | `posted 1 reply · resolved 2 threads`                                                           |
| `ci-log`                      | `jobs.length`                                                                                                                                                                                                                                                                                           | `2 jobs`                                                                                        |
| `rerun`                       | `rerun`, `deferred`, `checks.length`, `action` (`resync`), `reason`                                                                                                                                                                                                                                     | `rerun requested (2 checks)`, `rerun deferred`, `not rerun: …`                                  |
| `cleanup`                     | `removed`                                                                                                                                                                                                                                                                                               | `removed`, `kept`                                                                               |
| `fix-end`                     | `agent.status` (`completed` / `failed` / `cancelled`), `lostSnapshot`                                                                                                                                                                                                                                   | `fix claimed · completed`, `snapshot lost`                                                      |
| `status`                      | `watches.length`, matched PR watch state (`needsHuman`, `ended`, `stopped: merged/closed`, `fix.fresh`, `watch`, `unreadable`)                                                                                                                                                                          | `needs human: 2`, `watching`, `PR merged`, `no watch`                                           |
| `unattended` / `attended`     | Exact native success message prefixes from core                                                                                                                                                                                                                                                         | `unattended fixes allowed`, `already allowed`, `fixes require approval`                         |
| cancelled (`wasCancelled`)    | Transcript cancellation flag, even when normalized tool status is `completed`; known cancellation refusal messages also normalize to `cancelled`                                                                                                                                                        | `cancelled`                                                                                     |
| failure (`status === failed`) | Coded refusal line `{refused, message}` or first non-empty error line                                                                                                                                                                                                                                   | `refused (failed): Command failed: gh pr view …`                                                |

SHAs are shortened to seven characters in summaries; long detail/message text
is flattened to one line and clipped to 120 characters. Structured rules:
`status.failed` results are always rendered as error summaries; pending or
in-progress calls return `result: null` so no action outcome is invented.

### 4.3 Independent five-language copy module

`packages/web-shell/client/components/messages/autofix-pr-tool-messages.ts`
defines `AUTOFIX_PR_TOOL_MESSAGES: Record<WebShellLanguage, AutofixPrToolCopy>`
covering `en`, `zh-CN`, `zh-TW`, `ru`, and `ar`, plus
`formatAutofixPrToolView(view, language)`. It does not edit any shared i18n
catalog or translation directory. The module is typed against one interface so
missing keys fail compilation; tests verify five-language shape parity and
that `zh-TW` output contains no Simplified-only glyphs.

### 4.4 Rendering integration in `ToolGroup.tsx`

`packages/web-shell/client/components/messages/ToolGroup.tsx` is the only
existing file changed by S2 itself (other existing files belong to sibling
slices S1/S3 in the integrated PR):

- `ToolLine` asks `getAutofixPrToolView` and `formatAutofixPrToolView` for the
  active language. For recognized calls it replaces the generic header
  description with `action PR #n · result`, uses the grounded result for the
  collapsed output line, and uses the compact summary as the expanded card
  detail.
- `getSingleToolSummaryInfo` and `formatSingleToolSummary` use the same
  compact summary (and accept an optional `WebShellLanguage`, defaulting to
  `en` for non-UI callers). This drives the standalone call header. Completed
  multi-tool groups keep their aggregate counts in the group header and show
  the compact summary on each row after expansion.
- Raw arguments and raw output remain in the existing `GenericToolDetails`
  payload sections inside the existing expansion card; nothing is expanded by
  default. For multi-tool groups, row summaries are compact and raw details
  render only after the row is opened.
- Errors stay visible in the compact summary (`refused (failed): …` / raw first
  line fallback) and the full refusal/stack remains available on expansion.
- Pending approval handling is untouched: `ToolGroup` still takes the
  `hasApprovalTool` path that renders rows directly and leaves the approval
  dialog to `MessageList`. While pending, the compact header shows action + PR
  and no fabricated completion result.

### 4.5 Conservative fallback rules

- Unknown `command`, missing `command`, or missing object arguments:
  `getAutofixPrToolView` returns `undefined`; the generic description/result
  path is used unchanged.
- Known command with malformed JSON, missing required fields, unknown
  `action`/`phase` values, or non-string output objects (including a
  not-yet-restored display envelope): the header still shows the recognized
  action + PR, and the result falls back to the existing generic result summary
  (compact raw first line) and raw payload expansion.
- Failure with no readable text still shows the localized `failed` summary.

## 5. Design Decisions and Rationale

1. **Parse only from actual recorded fields.** Payload shapes were taken from
   helpers in `packages/cli/src/commands/autofix-pr/` and the core tool, not
   guessed from display text. Generic English messages from helpers are never
   parsed except for the tool-native `unattended` / `attended` exact prefixes
   that core itself owns.
2. **Keep the summary at the row/group-summary layer, not in the tool
   backend.** The change stays in the client tool rendering path, so model
   context, stored transcripts, ACP frames, and backend routes are unchanged.
3. **One compact string for both collapsed and expanded states.** Watch and
   Fix rounds appear as standalone single-tool groups in the transcript; the
   group summary button only displays `SingleToolSummary` text. Combining the
   action/PR header and grounded result in that summary makes the collapsed
   state informative without introducing new custom CSS or components.
4. **Dedicated local copy module instead of shared catalog edits.** This keeps
   the slice isolated from the shared five-locale catalogs while still meeting
   the five-language requirement, and mirrors existing local message modules
   in Web Shell.
5. **Fail loud on errors, fail safe on unknown shapes.** Failed calls produce
   an explicit error summary; unknown/partial output only suppresses derived
   interpretation, never hides the raw payload.

## 6. Constraints and Risks

- The web-shell client cannot import `@qwen-code/qwen-code-core` runtime code
  for the tool command list; a unit test reads the core source and protects the
  command list from drift.
- `zh-TW` copy must avoid Simplified-only glyphs; the message test uses the
  repository's `SIMPLIFIED_ONLY_GLYPHS` corpus.
- Standalone static transcript exports skip the S2 compact summary through
  transcript-mode gating in `ToolGroup.tsx` to preserve the export bundle
  budget; no transcript stub or Vite entry change is required for S2 itself.
- Because the compact header now includes a clipped result, very long failure
  messages are intentionally truncated in the header; the complete text stays
  in the expanded raw payload sections.
- `formatToolGroupSummary` and `formatSingleToolSummary` accept an optional
  trailing `language` argument (default `en`) so standalone rows and
  active-agent group summaries use localized autofix labels without breaking
  existing callers; completed multi-tool groups still aggregate counts.

## 7. Validation Plan

Targeted checks run for this slice:

- `packages/web-shell/client/components/messages/autofix-pr-tool.test.ts`:
  live ACP and historical `rawOutput` shapes, every recognized command,
  status watch states, refusal parsing, running/pending behavior, drift guard
  against core `AUTOFIX_PR_COMMANDS`, and conservative fallbacks.
- `packages/web-shell/client/components/messages/autofix-pr-tool-messages.test.ts`:
  five-language structural parity, translated action labels, zh-TW glyph
  check across both static strings and formatted sample views, SHA shortening,
  clipping, and key localized formatting examples.
- `packages/web-shell/client/components/messages/autofix-pr-tool.ui.test.tsx`:
  jsdom ToolGroup rendering — compact standalone summary without raw flags,
  expansion revealing raw args/output, multi-tool row summaries and raw detail
  expansion, failure summary + full refusal on expansion, pending approval row
  visibility and no premature result, Chinese localization via dedicated copy,
  and generic fallback for unknown input.
- Regression: existing `ToolGroup.test.tsx`, `LiveCommandSummary.test.tsx`,
  `ShellHistory.test.tsx`, `toolFormatting.test.ts` suites.
- Formatting, ESLint, Oxlint, and package `tsc --noEmit` (the two known
  baseline TS2307 daemon-status fixture errors remain unrelated to this slice).

Repository-wide build, typecheck, lint, and joint Chromium E2E are run for the
integrated PR #21015 change.

## 8. Acceptance Criteria

1. Recognized `autofix_pr` calls show a compact action + PR header and a
   grounded result derived from the recorded arguments/payload.
2. Arguments and raw output are collapsed by default and available through the
   existing expansion interaction.
3. Failed calls surface their refusal/error in the compact summary; full raw
   error remains expandable; pending approvals remain rendered through the
   existing approval path without a fabricated completed result.
4. Unknown commands, malformed payloads, unknown enum values, and non-string
   outputs fall back conservatively without hiding raw details.
5. All S2 copy exists in `en`, `zh-CN`, `zh-TW`, `ru`, `ar` in an independent
   module; S2 itself modifies no shared catalog, backend, or shared translation
   files. In integrated PR #21015, `UserMessage`, `MessageList`, and catalogs
   are changed only by sibling slices S1/S3.
6. Targeted tests and checks above pass as part of the integrated PR #21015
   validation.

## 9. Open Questions / Follow-Ups

- S3 (cross-round collapsing of unchanged watch ticks), S4 (event summaries),
  and S5 (needs-human/intervention emphasis) remain separate slices and may
  reuse the same view-model/copy patterns.
- If a future `autofix_pr` command is added, core's command-list drift test
  will fail until the view model and five-language copy are extended.
