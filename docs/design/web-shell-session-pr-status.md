# Web Shell in-session PR status

[English](web-shell-session-pr-status.md) | [简体中文](web-shell-session-pr-status.zh-CN.md)

Status: revised, implemented, and locally verified in [PR #19800](https://github.com/QwenLM/qwen-code/pull/19800) on 2026-12-10. Focused unit tests, existing App tests, desktop Chromium, mobile Chromium, mobile WebKit (Debian 12 container), and repository build/typecheck/bundle all passed. Remaining platform boundaries (Linux WebKit vs. physical iOS, macOS/Windows) are recorded in `.qwen/e2e-tests/web-shell-session-pr-status.md`.

## Problem and current state

The session sidebar already exposes bound pull requests through a compact badge and hover/click details. The details include lifecycle, merge and check signals, review state, comments, remote updates, and snapshot timestamps. The ordinary conversation header, however, renders only the session title and does not consume `currentSessionSummary.prs`.

On a narrow touch device, entering a conversation therefore hides the PR state behind the sidebar drawer. A user who opens the daemon Web UI to decide whether a PR needs attention must leave the conversation and reopen the session list. Opening GitHub is not an acceptable primary fallback when the daemon already has the snapshot.

The required data and most of the presentation already exist:

- `DaemonSessionSummary.prs` carries bindings and their activity snapshots.
- `derivePrAttention` and `describePrAttention` provide shared status semantics.
- `SessionPrStateIcon`, `PrAttentionSignals`, and `PrAttentionDetailList` provide the existing visual language.
- `SessionDetailsContent` lists all openable bindings, newest first, and supports both `popover` and `sheet` variants.
- `SessionDetailsTooltip openOnClick` supplies a keyboard-accessible desktop popover.
- `SessionActionSheet` already embeds `SessionDetailsContent` in `variant="sheet"` with `85dvh`, safe-area padding, vertical touch scrolling, explicit close button, portal stacking, and focus restoration.

## Goals

1. Show an in-conversation PR summary without reopening the sidebar.
2. Let a narrow-screen user tap that summary to inspect complete PR status in the existing bottom sheet (`variant="sheet"`), keeping the top PR conclusion visible instead of auto-scrolling to the bottom copy button.
3. Keep the summary meaningful without GitHub: identify the PR and expose the most important current conclusion, including pending work rather than only failures.
4. Keep the in-session summary in sync with the session catalog while avoiding initial layout jump and avoiding unnecessary 200-row legacy catalog rescans on detail open.
5. Reuse the existing status derivation and details instead of creating a second PR-status contract.

## Non-goals

- No rerun, approve, merge, or other GitHub write actions.
- No new global polling loop or faster global PR-watch cadence.
- No Change Overview redesign or PR file-diff integration in this slice.
- No chat-message, composer-status, or full-width transcript PR feed.
- No change to binding provenance, binding limits, or the latest-plus-overflow summary convention.
- No new daemon or SDK response fields.

## Proposed design

### Header layout and summary

When the current session has at least one openable PR binding, `App.tsx` renders a `SessionPrHeaderStatus` control. Sessions without an openable PR render nothing extra and preserve the original header layout.

- **Wide layouts**: `ChatContextHeader` renders `secondaryContent` beside the title within the existing header row.
- **Compact layouts (`compactShell`)**: `.chatHeaderRow` retains its exact 3-level DOM ancestry (`.appShell` → `.contextShell` → `.chatHeaderRow` → `header`) and keeps the leading hamburger menu, `ChatContextHeader`, and any workflow button vertically centered on one row (with `.chatHeaderRowWithPrSubrow` removing its bottom border while the subrow is shown). `.chatHeaderPrRow` sits immediately below as a normal-flow sibling carrying the bottom border, with no absolute positioning or hard-coded margin offset. When the mobile soft keyboard occludes the visual viewport (`data-visual-viewport-occluded`), `.chatHeaderPrRow` collapses and `.chatHeaderRowWithPrSubrow` restores its bottom border so vertical space stays available for typing and reading.

The summary follows the sidebar convention:

- Show the latest openable binding as `#N`, with `+M` for additional bindings.
- Reuse the lifecycle/draft icon and attention icons.
- Show the highest-priority available text conclusion from `describePrAttention`, such as a conflict, failing or pending checks, unresolved review work, or merge readiness. If no attention item exists, show the lifecycle label.
- Subdue terminal-only PR summaries (`merged` or `closed` with no open attention items) visually while keeping them clickable for history details.
- Give the button an accessible name containing the PR number, lifecycle state, and all current attention labels, even when the visible text is truncated.
- Do not carry the sidebar-only `data-web-shell-pr-badge` marker on the header button, and do not acknowledge comments or remote updates merely because the summary or details opened. Existing acknowledgement remains tied to actually opening the external PR.

The summary is a button that opens details. It is not the existing external-link badge wrapped in another interactive element.

### Adaptive details presentation

- **Desktop (wide layouts)** uses `SessionDetailsTooltip` with `openOnClick` and `side="bottom"`, rendering `SessionDetailsContent` in its popover variant.
- **Mobile (`compactShell`)** uses `SessionActionSheet` with `showDetails`, an empty action list, and a callback-ref `returnFocusEl` pointing to the currently connected summary button. Because it renders `SessionDetailsContent` with `variant="sheet"`, mobile sessions automatically inherit sheet-specific decision enhancements (such as the mobile primary-conclusion view and future per-PR refresh controls), keep `scrollTop === 0` on open, and retain `85dvh`, safe-area padding, `touch-action: pan-y`, swipe dismissal, and an explicit close button.

Crossing the `compactShell` breakpoint closes any open presentation so a popover and sheet never coexist.

### Catalog sync and lightweight refresh

`SessionCatalogStore` exposes synchronous cache lookup (`peekSessionSummary`) and page-change subscription (`subscribeWorkspacePages`) without scheduling extra requests. `useSessionPrHeaderSync` coordinates three behaviors for the active session:

1. **Synchronous seed**: on logical session switch, seed `currentSessionSummary` from the existing catalog cache in the same layout pass as the title seed, avoiding a late layout shift when `/status` returns.
2. **Background catalog sync**: subscribe to workspace page commits so background PR-watch refreshes update the in-session summary automatically while the user stays in the conversation. Merging replaces `prs` and `prsUnreadable` authoritatively (so unbinding clears the header) while preserving `worktree`, `branch`, and `displayName` fallbacks.
3. **Lightweight single-session refresh on open**: opening details fetches only `sessionStatus(sid)` (or `getStandaloneSession(sid)` for standalone sessions) under the shared request-generation, logical-session-key, and owner guards, without triggering a 200-row legacy catalog rescan. A failed refresh leaves the last good snapshot intact, and a delayed response from a previous session is discarded.

## Affected files

- `packages/web-shell/client/session-catalog/session-catalog-store.ts` and test: add `peekSessionSummary` and `subscribeWorkspacePages`.
- `packages/web-shell/client/hooks/use-session-pr-header-sync.ts` and test: implement catalog seeding, background subscription, and lightweight guarded single-session refresh.
- `packages/web-shell/client/App.tsx` and `App.module.css`: wire `useSessionPrHeaderSync`, render normal-flow primary and compact PR header rows, and collapse the PR subrow under soft-keyboard occlusion.
- `packages/web-shell/client/components/ChatContextHeader.tsx` and CSS/test: support wide-layout `secondaryContent` beside the title.
- `packages/web-shell/client/components/SessionPrHeaderStatus.tsx` and CSS/test: render the summary button, terminal visual styling, desktop popover, and compact bottom sheet.
- `packages/web-shell/client/e2e/web-shell.session-pr-status.spec.ts` and `.mobile.spec.ts` plus `mockDaemon.ts`: cover desktop and real touch Chromium/WebKit flows.

Existing PR derivation, `SessionDetailsContent`, `SessionActionSheet`, and daemon/SDK implementations are reused without behavioral changes.

## Constraints and risks

- The primary row (including the compact hamburger button) must remain vertically aligned and non-wrapping at 320 px and 390 px, with no horizontal overflow.
- Opening details must not trigger extra 200-row legacy catalog fetches.
- A multi-PR summary still describes only the latest binding; the details list all bindings newest first and must not imply that the latest status is an aggregate.
- Stale or partial activity retains existing conservative semantics; missing observations must not become a green readiness claim.
- Narrow viewport tests in desktop Chromium are not evidence of iOS touch behavior. Acceptance requires a `mobile-webkit` run and inspected WebKit screenshots.

## Validation and acceptance criteria

1. A conversation with one bound PR shows the same latest number and current status semantics as its sidebar entry without opening the sidebar.
2. With multiple bindings, the summary shows latest-plus-overflow and details list every openable binding newest first.
3. Wide-layout click opens the details popover; compact-layout tap opens the bottom sheet (`variant="sheet"`) with `scrollTop === 0`, scrollable details, explicit close button, and focus restoration on close.
4. Crossing the compact/wide boundary never leaves two overlays open; soft-keyboard occlusion hides the compact PR row and restoring the viewport brings it back.
5. Opening details runs a lightweight single-session status refresh without re-scanning the 200-row legacy catalog; refresh failure preserves the last good snapshot, and a late response from session A cannot overwrite session B.
6. A session with no openable PR renders no PR row or extra header height, and keeps hamburger, workspace, and action controls aligned on one row.
7. Background catalog updates propagate into the open conversation without requiring a session switch.
8. Focused unit tests, existing App tests, `mobile-chromium` and `mobile-webkit` E2E tests, WebKit screenshot inspection, lint, format, build, typecheck, and bundle pass.

## Open questions

None for this slice. Per-PR daemon-side GitHub refresh and sheet primary-conclusion cards are tracked in the companion `mobile-pr-decision-view` slice and plug directly into the reused `SessionActionSheet` / `SessionDetailsContent` `variant="sheet"` surface.
