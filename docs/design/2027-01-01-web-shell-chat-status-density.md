# Web Shell Chat Status Density and Wide-Screen Hierarchy

[English](2027-01-01-web-shell-chat-status-density.md) | [简体中文](2027-01-01-web-shell-chat-status-density.zh-CN.md)

Status: Implemented.

## Problem

A long-running Web Shell session currently presents the same turn through several competing surfaces: the transcript turn row, `StreamingStatus`, the composer status stack, context-compression transcript messages, and the approval card. Model routing and compression events also appear as visually heavy full-width transcript messages. On a wide screen this makes low-priority diagnostics look like primary conversation content, pushes the composer toward the bottom of the viewport, and makes it difficult to answer four questions at a glance:

- Is the session still running?
- What is the current turn doing?
- Does the user need to act now?
- Which model is currently active?

The screenshot that motivated this slice shows duplicated running metadata, a large compression event, opaque provider/channel names, and an approval action that is visually detached from its request context.

## Current state

- `ChatSurface` owns the shared decision-card and composer boundary for the main chat and split panes.
- The transcript is rendered through `LiveMessageList`/`MessageList`; turn summaries already have compact icon and tooltip support in `TurnExecution`.
- `StreamingStatus` is the single-line live status surface and already handles compression progress and scoped cancellation.
- `ComposerCompressionStrip` is the settled composer feedback surface and must remain available for before/after context usage and retry results.
- `SystemMessage` renders `context_compression` and `model_switch_summary` transcript blocks as ordinary system content, without a dedicated compact event presentation.
- The current model is available to the composer through existing model-label and picker wiring, but the built-in chat header does not show it.
- `ToolApproval` already preserves safe-default selection, focus management, and option ordering. `ChatSurface` renders the approval card above the composer while the related tool row remains in the transcript.
- The message list and composer already use independent flex regions and container queries. The main wide-screen density issue is the vertical budget of the header, status stack, decision surface, and composer rather than the transcript virtualizer.

## Goals

1. Make the active turn legible with one compact transcript summary and one actionable composer status line; do not duplicate duration, tool counts, or token estimates across multiple primary rows.
2. Render compression and model-routing events as quiet, compact transcript events while preserving their details and existing interaction paths.
3. Make an active approval visibly state what is waiting and keep the existing safe-default behavior unchanged.
4. Expose the current model in the built-in chat header using the existing model label and picker path, including split panes using their own session model.
5. Improve wide-screen vertical utilization without changing transcript ordering, virtualized row ownership, or narrow/mobile touch targets.
6. Preserve all daemon, transcript, compression-controller, and approval protocol contracts.

## Non-goals

- Moving approvals into the virtualized transcript or changing approval semantics.
- Changing model routing, provider selection, compression algorithms, slash-command parsing, or daemon APIs.
- Removing the settled `ComposerCompressionStrip` or the live `StreamingStatus` compression state.
- Redesigning the context usage popover, context panel, or model picker contents.
- Adding a persistent right rail on every screen. Any wide-screen status rail in this slice is conditional on an active turn or blocking state.
- Changing transcript export or read-only transcript content beyond presentation classes that are already part of interactive rendering.

## Proposed solution

### P0: compact status hierarchy

#### Active turn summary

Keep `TurnExecution` as the source for tool statistics and render the desktop turn row as a compact summary with:

- status (`Processing`/`Processed`);
- one duration value;
- compact tool icons and counts;
- token estimate only in the existing detail/tooltip path.

The composer shows a short running label while the same chat surface contains a live turn summary. Otherwise it shows the running clock, including when a host disables turn folding or streaming pauses during an active prompt. Each pane makes this decision independently. Cancellation remains available with the same accessible name and keyboard behavior.

#### Compression event presentation

Keep `StreamingStatus` as the only in-progress compression status and keep `ComposerCompressionStrip` as the settled composer result. Give `SystemMessage` events with `source === 'context_compression'` a dedicated compact event presentation:

- one line for completed/no-op/progress states;
- subtle status icon and muted visual weight;
- before/after token counts remain available;
- details and warning text may expand or wrap inside the event, but do not create a full-width section divider;
- no new compression request or controller state.

The existing composer strip is not removed because it is the interactive retry/dismiss/view surface.

#### Model-routing event presentation

Keep model-switch transcript records for auditability, but render them as a compact event line rather than a primary message block. Prefer a localized event label and short model names. Provider/channel provenance remains available through the event title/detail affordance; raw internal provider prefixes are not the dominant text. No new transcript records are emitted.

#### Approval context

Add a compact context header to the shared approval card using the existing `PermissionRequest` fields:

- localized `Needs approval` state;
- localized tool/command display name;
- the existing command or description when available;
- existing approval options and safe default.

The card remains in the `ChatSurface` decision area. The related transcript tool row remains expanded through the existing pending-approval logic. This gives the approval card sufficient context without moving it into the virtualized list.

If the request has no displayable command or description, keep the existing accessibility description and show the full tool name. Let long identifiers wrap so the user can distinguish actions with a common prefix.

### P1: header and wide-screen layout

#### Current model in the built-in header

Add a compact model chip to the built-in `ChatContextHeader` and split-pane header. It uses the existing localized/display label and model picker trigger path where the header can safely reuse it. The chip displays the current model, truncates long labels, and exposes the full value in a tooltip/accessible name. Split panes use their own `connection.currentModel`; the main pane uses its current connection model.

Custom header renderers are not expanded in this slice. Their existing public API remains stable.

#### Conditional active-state rail

When a turn is active, waiting for approval/question, retrying, compressing, or has a blocking error, expose a small wide-screen-only metadata region aligned with the chat content column. It contains only compact state already present elsewhere:

- current state and duration;
- tool counts;
- context usage summary;
- current model.

The region is hidden when idle and is not a second source of actions. The composer and approval controls remain the only action surfaces. If the existing layout cannot support a rail without affecting split panes or right-side panels, use a compact header/status band instead; the acceptance criteria require the information hierarchy, not a particular DOM topology.

#### Vertical budget

Reduce avoidable vertical padding only for the wide desktop chat shell:

- compact header metadata height;
- one-line status stack when no blocking card is present;
- settled compression result remains frameless and single-line;
- composer keeps its existing mobile/simple minimums and touch target sizes;
- transcript list retains scrolling and bottom inset behavior.

No `MessageList` virtualizer or scroll-follow algorithm changes are required.

## Design decisions and rationale

| Decision                                                                | Rationale                                                                                                                                                                                      |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep one live status surface and one settled compression result surface | Removing either would break cancellation or post-compression feedback. The duplication is reduced by making transcript events quiet, not by deleting state.                                    |
| Keep approval in `ChatSurface`                                          | Moving it into a virtualized row risks focus, scroll-follow, split-pane, and remount behavior. Adding context at the existing decision boundary solves the visibility problem with lower risk. |
| Reuse `TurnExecution` and the existing model label/picker               | The repository already has compact tool-stat and model-selection behavior; a second representation would drift in localization and accessibility.                                              |
| Make the wide-screen rail conditional                                   | Persistent diagnostics consume the same vertical and visual budget as conversation. Active-only metadata gives visibility when needed without making idle sessions feel like dashboards.       |
| Keep provider/channel provenance secondary                              | Internal route identifiers are useful for debugging but are not the user's primary model identity. They remain discoverable rather than dominating the chat.                                   |
| Avoid protocol changes                                                  | All needed state already exists in connection, transcript, compression controls, and permission request objects.                                                                               |

## Files affected

Production files:

- `packages/web-shell/client/components/messages/SystemMessage.tsx` and `SystemMessage.module.css` render compact left-aligned events. Users can reveal full channel names and exact token counts by hover, touch or keyboard. Document export keeps channel names and omits interactive controls and icons.
- `packages/web-shell/client/utils/modelDisplay.ts` for stripping leading `[Provider]` prefixes via `compactModelLabel`.
- `packages/web-shell/client/components/messages/ToolApproval.tsx` and `ToolApproval.module.css` for prefixing the card header with the localized `Needs approval` status in warning accent color.
- `packages/web-shell/client/components/MessageList.tsx` marks live turn summaries. `StreamingStatus.tsx` and `StreamingStatus.module.css` use that marker to avoid duplicate durations while preserving cancellation and token indicators.
- `packages/web-shell/client/components/ChatModelLabel.tsx`, `ChatContextHeader.tsx`/CSS, `ChatPane.tsx`/CSS, and `App.tsx` for the read-only header model chip across main and split panes. Split headers reserve space for branch and PR information before showing the model.

Tests:

- `packages/web-shell/client/components/messages/SystemMessage.timeline-dividers.test.tsx`
- `packages/web-shell/client/components/ChatPane.split-header.test.tsx`
- `packages/web-shell/client/e2e/web-shell.mcp-approval.spec.ts`
- `packages/web-shell/client/e2e/web-shell.smoke.spec.ts`
- `packages/web-shell/client/e2e/web-shell.loading-phrases.spec.ts`
- Existing `SystemMessage`, `ToolApproval`, `ChatContextHeader`, `TurnExecution`, `ComposerCompressionStrip`, and Web Shell Chromium E2E suites.

No daemon/core protocol files are changed.

## Constraints and risks

- The current compression visibility design explicitly requires `StreamingStatus` during compression and `ComposerCompressionStrip` after settlement; both contracts must remain true.
- Header model display must not introduce a second divergent picker implementation or use the main session model in a split pane.
- Approval text can contain untrusted tool-provided content; it must continue through existing display/localization/sanitization paths and must not be rendered as HTML.
- Wide-screen CSS must not reduce mobile touch targets or alter the simple composer cap.
- CSS-only visual changes can be difficult to assert in jsdom; use data attributes and accessible labels for state contracts, and use Chromium geometry checks for screen utilization.
- Existing custom chat header extensions should remain source-compatible.

## Validation plan

1. Run focused component tests for the modified rendering paths from `packages/web-shell`.
2. Run `npm run build` and `npm run typecheck` from the repository root, then the package's relevant E2E build/preview command if required by the existing scripts.
3. Run desktop Chromium checks at 1440px and 1280px widths for:
   - active turn status appears once as an actionable status plus one compact turn summary;
   - compression event is compact and does not add a second running banner;
   - current model is visible and truncated safely;
   - approval card includes the waiting tool/command context;
   - composer remains visible without excessive blank vertical space.
4. Run narrow checks at 700px and 390px to confirm no overflow, no loss of 44px controls, and no duplicate status rows.
5. Verify existing compression, model picker, approval, turn-header, and status-wrap E2E suites remain green.
6. Read the complete diff and perform two clean self-audit passes before reporting completion.

## Acceptance criteria

- An active turn does not expose duplicate primary duration/tool-count rows; one compact turn summary and one actionable composer status remain.
- Compression progress is represented by `StreamingStatus` only while running; settled composer feedback remains available; transcript compression events are compact and do not form a large section divider.
- Model-switch events remain auditable but are visually secondary, and the built-in header shows the current model with safe truncation and an accessible full label.
- A pending approval card shows what tool/command is awaiting approval and keeps the existing safe-default/option semantics.
- The wide desktop layout keeps the transcript, status, composer, and any conditional active metadata aligned without forcing the composer below an unnecessary blank region.
- At 700px and 390px widths, content does not horizontally overflow and existing mobile touch-target contracts remain intact.
- No daemon/core protocol behavior, model routing, compression execution, approval policy, or transcript ordering changes.

## Resolved questions

- The built-in chat header renders a read-only `ChatModelLabel` chip; the composer remains the sole model picker entry point so there is no duplicate popover anchor.
- No separate wide-screen right-side status rail is added; the header model chip, compact `StreamingStatus`, and existing transcript turn summary establish the hierarchy without competing with right-side panels.
