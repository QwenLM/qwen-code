# Web Shell in-session PR status

[English](web-shell-session-pr-status.md) | [简体中文](web-shell-session-pr-status.zh-CN.md)

Status: implemented and locally verified on 2026-12-10. The installed global `qwen` 0.29.8 gap was reproduced before the change. Focused tests, existing App tests, desktop and mobile browser checks, and the repository build/typecheck/bundle pipeline passed. The remaining explicitly unexecuted late-response scenario and Linux-WebKit-versus-real-iOS limits are recorded in `.qwen/e2e-tests/web-shell-session-pr-status.md`. The completed feature and Merged-main verification were published in [PR #19800](https://github.com/QwenLM/qwen-code/pull/19800); its separate [verification report](https://github.com/QwenLM/qwen-code/pull/19800#issuecomment-7577535432) records the exact checks, screenshots, and disclosed platform limits.

## Problem and current state

The session sidebar already exposes bound pull requests through a compact badge and hover/click details. The details include lifecycle, merge and check signals, review state, comments, remote updates, and snapshot timestamps. The ordinary conversation header, however, renders only the session title and does not consume `currentSessionSummary.prs`.

On a narrow touch device, entering a conversation therefore hides the PR state behind the sidebar drawer. A user who opens the daemon Web UI to decide whether a PR needs attention must leave the conversation and reopen the session list. Opening GitHub is not an acceptable primary fallback when the daemon already has the snapshot.

The required data and most of the presentation already exist:

- `DaemonSessionSummary.prs` carries bindings and their activity snapshots.
- `derivePrAttention` and `describePrAttention` provide shared status semantics.
- `SessionPrStateIcon`, `PrAttentionSignals`, and `PrAttentionDetailList` provide the existing visual language.
- `SessionDetailsContent` lists all openable bindings, newest first.
- `SessionDetailsTooltip openOnClick` supplies a keyboard-accessible desktop popover.
- `SessionActionSheet` already embeds the same details with safe-area, scrolling, portal, and focus handling.

## Goals

1. Show an in-conversation PR summary without reopening the sidebar.
2. Let a narrow-screen user tap that summary to inspect complete PR status in the existing details popover.
3. Keep the summary meaningful without GitHub: identify the PR and expose the most important current conclusion, including pending work rather than only failures.
4. Reuse the existing status derivation and details instead of creating a second PR-status contract.
5. Refresh the current session summary through the existing status-loading path when details open.

## Non-goals

- No rerun, approve, merge, or other GitHub write actions.
- No new global polling loop or faster global PR-watch cadence.
- No Change Overview redesign or PR file-diff integration in this slice.
- No chat-message, composer-status, or full-width transcript PR feed.
- No change to binding provenance, binding limits, or the latest-plus-overflow summary convention.
- No new daemon or SDK response fields.

## Proposed design

### Header summary

The ordinary `ChatContextHeader` receives optional secondary content. When the current session has at least one openable PR binding, `App.tsx` supplies a `SessionPrHeaderStatus` control; otherwise the header retains its current layout.

On wide layouts, the control sits beside the title. With `compactShell`, it occupies a short full-width row below the entire title/action row rather than inheriting the width-limited title slot. This preserves a readable status conclusion and the existing workspace icon, title truncation, and header actions.

The summary follows the sidebar convention:

- Show the latest openable binding as `#N`, with `+M` for additional bindings.
- Reuse the lifecycle/draft icon and attention icons.
- Show the highest-priority available text conclusion from `describePrAttention`, such as a conflict, failing or pending checks, unresolved review work, or merge readiness. If no attention item exists, show the lifecycle label.
- Give the button an accessible name containing the PR number, lifecycle state, and all current attention labels, even when the visible text is truncated.
- Do not acknowledge comments or remote updates merely because the summary or details opened. Existing acknowledgement remains tied to actually opening the external PR.

The summary is a button that opens details. It is not the existing external-link badge wrapped in another interactive element.

### Details presentation

Both wide and compact layouts use `SessionDetailsTooltip` with `openOnClick` and `side="bottom"`. It renders `SessionDetailsContent`, including every openable bound PR, newest first, with the same activity and issue semantics as the sidebar. The existing portal, collision handling, vertical scrolling, Escape behavior, and focus restoration are shared rather than reimplemented.

Narrow screens reserve a full-width touch row with a centered, content-sized summary, but detail presentation does not switch between a bottom sheet and a popover. Using one overlay implementation avoids duplicate open-state ownership and focus races between two overlay implementations. A resize must leave the summary and its decision text reachable; the shared tooltip retains responsibility for positioning or dismissing its own content, so this slice adds no new cross-layout focus or portal-lifecycle policy.

### Snapshot refresh and freshness

Opening details increments a session-status refresh token. The existing summary effect reruns and continues to use its current session-kind dispatch, request generation, logical-session key, and ownership guards. No parallel fetch implementation or polling timer is introduced.

While a refresh is in flight, the current snapshot remains visible. Existing `observedAt`, comment-observation, and remote-head presentation continues to describe snapshot freshness. A failed refresh does not clear the visible title or replace a good snapshot with an empty PR state.

## Affected files

- `packages/web-shell/client/App.tsx`: provide the current summary, compact-layout state, header metadata, and refresh trigger.
- `packages/web-shell/client/components/ChatContextHeader.tsx` and its CSS/test: add optional secondary content and adaptive placement.
- `packages/web-shell/client/components/SessionPrHeaderStatus.tsx` and its CSS/test: implement the summary button and shared details composition.
- `packages/web-shell/client/e2e/web-shell.session-pr-status.mobile.spec.ts`: prove the real compact-shell tap flow in mobile browsers; a desktop spec may cover the popover path.

Existing PR derivation, details, and daemon/SDK implementations are reused without behavioral changes unless verification exposes a direct integration defect.

## Constraints and risks

- The header must preserve `min-width: 0`, title truncation, and non-shrinking actions at 320 px and 390 px.
- The summary button must not contain the external-link badge or create nested interactive controls.
- A multi-PR summary still describes only the latest binding; the details must list all bindings and must not imply that the latest status is an aggregate.
- Stale or partial activity must retain the existing conservative semantics; missing observations must not become a green readiness claim.
- A layout change must not mix two overlay implementations; explicit open/close interactions use the shared tooltip's focus restoration.
- Narrow viewport tests in desktop Chromium are not evidence of iOS touch behavior. Acceptance requires a `mobile-webkit` run and a WebKit screenshot.

## Validation and acceptance criteria

1. A conversation with one bound PR shows the same latest number and current status semantics as its sidebar entry without opening the sidebar.
2. With multiple bindings, the summary shows latest-plus-overflow and details list every openable binding newest first.
3. Both wide-layout click and compact-layout tap open the existing scrollable details popover; after a resize, the summary remains visible and can reopen details normally.
4. Opening details requests a fresh status through the existing summary loader, and a late response for a previously selected session cannot replace the current one.
5. The 320 px and 390 px layouts keep the title, summary, and existing actions reachable without horizontal overflow.
6. Keyboard activation, Escape, external-link activation, and focus restoration work in their respective presentations.
7. `mobile-webkit` and `mobile-chromium` E2E tests exercise actual taps; WebKit screenshots cover open and failing/pending PR states, including long status text and multiple PRs.
8. Focused unit tests, Web Shell typecheck/lint/format checks, the repository build and typecheck, and the bundle complete successfully. Results are recorded in the E2E plan with environment limitations where applicable.

## Open questions

None for this slice. Follow-up integration with Change Overview or additional GitHub actions requires a separate decision.
