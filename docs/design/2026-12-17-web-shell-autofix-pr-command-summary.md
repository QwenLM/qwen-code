# Web Shell `/autofix-pr` Command Message Summary

[English](2026-12-17-web-shell-autofix-pr-command-summary.md) | [简体中文](2026-12-17-web-shell-autofix-pr-command-summary.zh-CN.md)

## Status

Implemented (2026-12-17). This is slice S1 of the Watch and Fix conversation-display changes, integrated with S2 and S3 in PR #21015.

## Problem Statement

Watch and Fix sessions start, resume, and stop watches by sending raw
`/autofix-pr` commands. In the Web Shell transcript those user messages render
verbatim, including long GitHub URLs and flags, and wrap across several lines
on mobile. When a user runs dozens of watches, the command text occupies
disproportionate space even though the meaningful content is a single action on
a single PR.

## Real Input Path

The transcript user-message text is confirmed to be the raw slash command:

1. The Web Shell composer forwards non-local slash commands as prompts through
   the normal prompt path (`client/App.tsx`), attaching the submitted text as
   `_meta['qwen.submittedPrompt']`.
2. The daemon's prompt admission forwards it as `submittedPrompt`, and the ACP
   session records the user turn with the raw `promptText` (`/autofix-pr ...`).
   Skill expansion only replaces the model-facing prompt inside the slash
   command result; it does not rewrite the recorded user message.
3. Transcript blocks replay that raw text into `UserMessage` as `content`.

Automatic rounds are distinct and must stay untouched:

- Cron/loop echoes carry an automatic trigger `source` (`cron` or `loop`), and
  scheduled-task runs use the scheduled-task wrapper header.
- The automatic watch tick prompt starts with `Run /autofix-pr tick ...`, not
  with an exact `/autofix-pr` command.

## Goals

1. Render known exact user-sent `/autofix-pr` start, resume, stop, and status
   commands as a compact single line with a localized action and the PR number.
2. Let the user expand the summary to read the original raw command text.
3. Preserve existing message interactions: copy still copies the raw command,
   the inline editor still opens and submits the raw text, and the failure
   indicator stays visible.
4. Never claim success: the summary labels the requested action in neutral
   wording (`Watch and fix`, `Resume watch`, `Stop watch`, `Check watch
status`) with no completed-tense or checkmark status.
5. Never swallow ordinary text, unknown command shapes, or automatic rounds.

## Scope Boundaries

- **In scope**:
  - Pure command parser (`autofix-pr-command.ts`).
  - Compact summary component and CSS module (`AutofixPrCommandMessage.tsx` /
    `AutofixPrCommandMessage.module.css`).
  - Five-locale component messages (`autofix-pr-command-i18n.ts`).
  - Minimal wiring and gating in `UserMessage.tsx`.
  - Targeted unit/component tests.
- **Out of scope**:
  - S2 tool-result summaries, S3 cross-round quiet-check aggregation, S4 event
    summaries, and S5 attention/ended emphasis.
  - Persisting or rewriting the stored command, model context, or transcript
    history.
  - Summarizing Web Shell-generated status updates or tool calls.
  - Changing `MessageItem` copy/edit behavior or transcript block shapes.

## Proposed Solution

### 1. Strict Command Parser

`parseAutofixPrCommand(content)` accepts only a trimmed, single-line command
whose first token is exactly `/autofix-pr`:

- `resume`, `stop`, and `status` subcommands take no extra tokens or at most
  one PR target.
- Start commands accept an optional PR target followed by only the documented
  flags: `--once`, `--watch`, `--in-place`, `--auto-workspace`, `--autonomous`,
  `--audit`, `--audit-on-start`, `--no-reply`, `--no-resolve`, `--yes`, and
  `--every` with one of the allowed watch intervals (`1`, `2`, `5`, `10`, `15`,
  `30`, `60`).
- A PR target is a bare number (`42`, `#42`) or a GitHub PR URL accepted by the
  existing `parseAutofixPrInput` helper.
- Any free-text instruction, unknown flag, duplicate PR target, invalid
  interval, internal newline, mid-sentence mention, or casing variant returns
  `null` and leaves the message as plain text.

### 2. Eligibility Gate

`UserMessage` computes a parsed command only when all of the following hold:

- Not a scheduled-task run and not an automatic trigger source (`cron`/`loop`).
- No host-provided body or composer-tag renderers are active
  (`renderUserMessageContent`, `parseUserMessageContent`, `renderComposerTag`,
  `renderComposerTagTooltip`).
- Not authored by a workspace agent (`author` absent).
- No input annotations are attached (`inputAnnotations` empty or undefined).

This keeps custom redaction/renderers authoritative and makes automatic ticks
or narration fall back to their existing presentation.

### 3. Single-Line Summary and Raw Expansion

- Interactive mode renders a compact header button containing the localized
  action, a `PR #<n>` badge when a PR target is present, and a chevron. The
  button exposes `aria-expanded` and toggles the original command below it.
- The raw section reuses the existing message text renderer, so the slash token
  highlight, links, line breaks, and selection behavior stay unchanged.
- In-app document mode renders the same summary without controls and follows
  the existing document expansion flag, matching automatic-trigger cards.
- Standalone static HTML exports built from the transcript bundle keep the
  original command raw so the export renderer stays within its JS size budget.
- When content or editing state changes, the existing expansion generation
  resets the summary to collapsed.
- Overflow measurement and the ResizeObserver are skipped for summarized
  commands so the generic `Show more` control never stacks with the summary
  toggle.

### 4. Overview of Copy, Edit, and Failure Preservation

- `MessageItem` keeps passing the raw `message.content` as `copyText`, so the
  copy button copies the exact command even while the summary is collapsed.
- The inline editor's draft is still initialized from the raw `content` and
  submits the edited raw text.
- `sendFailed` rendering and retry controls sit beside the bubble independently
  of the summary, so a failed command never appears successful.

### 5. Five-Locale Component Messages

A component-local module covers `en`, `zh-CN`, `zh-TW`, `ru`, and `ar` with
compiled `satisfies Record<WebShellLanguage, ...>` completeness, avoiding new
keys in the shared global catalog. Labels are neutral action phrases:
`Watch and fix`, `Resume watch`, `Stop watch`, `Check watch status`, plus
show/hide tooltips for the raw command. `PR #<n>` stays universal.

## Design Decisions and Rationale

- **Separate parser module rather than regex inline in the component**: known
  command grammar and rejection rules are unit-testable and keep `UserMessage`
  wiring small.
- **Strict rejection of free-text instructions**: a command such as
  `/autofix-pr 42 keep the API stable` is valid for the skill but contains
  user-authored prose. Falling back to raw text avoids summarizing something we
  cannot represent losslessly in one action + PR line; expanding the raw
  command is still one click away for exact commands.
- **Neutral action wording instead of status**: the message records what the
  user sent, not whether the daemon succeeded. Any success or failure comes
  from later messages and existing indicators.
- **Document mode parity**: in-app document transcripts must not show
  interactive buttons and should respect the document's expand/collapse
  preference. Standalone static HTML exports retain the original command.

## Constraints and Risks

- Commands with free-text instructions, flags outside the whitelist, or a
  target that cannot be parsed as a PR URL/reference remain raw. This is
  intentional to honor the "known exact commands" boundary.
- The raw command remains local to the user's own bubble and expansion; the
  summary never leaks additional state from the current watch or PR.
- Component-local messages are reachable from the transcript renderer and add a
  very small footprint to that bundle; there are no new runtime dependencies.

## Validation Plan

1. Targeted tests:
   - `autofix-pr-command.test.ts`: accepted start/resume/stop/status shapes,
     URLs, flags, whitespace, and rejection of ordinary text, automatic tick
     prompts, invalid intervals, unknown flags, extra arguments, and newlines.
   - `autofix-pr-command-i18n.test.ts`: five-locale key parity, non-English
     translations, neutral English action labels, and zh-TW Simplified-glyph
     guard.
   - `AutofixPrCommandMessage.test.tsx`: single-line action + PR rendering,
     raw expansion toggle, slash highlighting, all action variants, all five
     locales, document mode expansion, automatic/scheduled prompt exclusion,
     ordinary-text exclusion, customization/agent gates, raw edit submission,
     copy of raw command through `MessageItem`, and skipped overflow
     measurement.
2. Formatting check with Prettier on all changed files.
3. Full-repository build, typecheck, lint, and joint Chromium E2E are run for
   the integrated PR #21015 change.

## Acceptance Criteria

- [x] Exact user-sent `/autofix-pr` start, resume, stop, and status commands
      render as one localized action + PR line with no success claim.
- [x] Expanding reveals the original raw command with existing slash
      highlighting; collapsing hides it again.
- [x] Copy and inline edit continue to operate on the raw command text.
- [x] Automatic triggers, scheduled-task runs, tick prompts, ordinary text, and
      non-exact commands are never summarized.
- [x] All five locales are covered by component-local messages and parity
      tests.
