# Web Shell in-session PR status

[English](web-shell-session-pr-status.md) | [简体中文](web-shell-session-pr-status.zh-CN.md)

Status: implemented and merged into `main` via [PR #19800](https://github.com/QwenLM/qwen-code/pull/19800) (`4db8fe06ff3`) on 2026-12-12; pre-merge review follow-ups (under-cap overflow eviction, shared standalone status fetch, core authority parity test, and regression witnesses) are implemented in [PR #20103](https://github.com/QwenLM/qwen-code/pull/20103). Remaining platform boundaries (Linux WebKit vs. physical iOS, macOS/Windows) are recorded in `.qwen/e2e-tests/web-shell-session-pr-status.md`.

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

1. Show an in-conversation PR trigger whenever the session sidebar is not visible (mobile/narrow touch layouts, collapsed desktop sidebar, or sidebar-disabled embedded hosts), without duplicating the sidebar badge when the desktop sidebar is already expanded.
2. Preserve 100% of mobile vertical screen real estate: place the compact mobile PR trigger inline in the existing header action row (`0 px` extra header height) and open the existing bottom sheet (`variant="sheet"`) with `scrollTop === 0`.
3. Keep PR status legible without GitHub: convey PR lifecycle state plus the highest-priority attention dot on the compact mobile trigger, full primary conclusion in the collapsed-desktop header pill, and complete PR details in the sheet/popover.
4. Keep the in-session PR state in sync with the session catalog while avoiding initial flicker and avoiding unnecessary 200-row legacy catalog rescans on detail open.
5. Reuse the existing status derivation and details instead of creating a second PR-status contract.

## Non-goals

- No rerun, approve, merge, or other GitHub write actions.
- No new global polling loop or faster global PR-watch cadence.
- No Change Overview redesign or PR file-diff integration in this slice.
- No chat-message, composer-status, second header subrow, or full-width transcript PR feed.
- No change to binding provenance, binding limits, or the latest-plus-overflow summary convention.
- No new daemon or SDK response fields.

## Proposed design

### Visibility gating and header layout

When the user is in an active chat conversation (`mainView === 'chat' && !isChatEmptyState`), the host enables `'sessionPr'` in `header.items` (enabled by default in `DEFAULT_CHAT_HEADER_ITEMS` and the shipped standalone shell, whose list is built from the tsc-checked `ALL_CHAT_HEADER_ITEMS` record), the current session has at least one openable PR binding, and the session list is **not** on screen, `App.tsx` renders `SessionPrHeaderStatus`. `isSessionSidebarVisible` owns that question: in the rail layout the Home and Channels sections both keep the session rows with their PR badges (Channels included, matching `WebShellSidebar`'s `statusSurfaceHidden` comment), while Live lists no project sessions and full pages hide the Home column; in the single-column layout the Home column is always on screen while expanded. Cockpit views, split views, sessions without an openable PR, hosts that omit `'sessionPr'` from `header.items`, and desktop sessions whose session list is already on screen render nothing extra in the built-in conversation header. Custom `renderChatHeader` hosts receive `sessionPrs` (the openable bindings) and `onRefreshSessionPrs` on `ChatHeaderRenderInfo` under the same eligibility and binding gate but **regardless of session-list visibility**, because a custom header replaces the built-in one entirely. Both fields are optional and absent together: `undefined` means "nothing to show" — `'sessionPr'` disabled, no active chat session, or no openable binding — and never signals "zero bindings", so hosts must treat it as absence rather than an empty list. `useHeaderPrSession` resolves that session and its openable list once per summary change, so a streaming turn's per-token renders re-derive neither.

- **Desktop when sidebar is collapsed / disabled / off-Home (`!compactShell`)**: `ChatContextHeader` renders `secondaryContent` beside the title within the existing single header row (`#N`, optional `+M`, lifecycle/draft icon, prioritized primary conclusion text shared with the mobile dot, and `PrAttentionSignals`).
- **Mobile / narrow touch layouts (`compactShell`)**: `App.tsx` passes a compact single-icon `SessionPrHeaderStatus` button (`30 × 30 px`) into `ChatContextHeader`'s existing `renderLeadingAction` slot alongside the header actions. `.chatHeaderRow` and `App.module.css` stay completely unchanged, preserving the original `52 px` single-row header height (`0 px` vertical cost) and exact 3-level DOM ancestry at both `390 px` and `320 px`. At `<= 420 px`, `ChatContextHeader` tightens outer horizontal padding (`4px 8px`) and action gap (`2px`) so all header buttons keep their `30 × 30 px` touch targets while keeping the session title readable (`>= 30 px`) even at `320 px`.

Status presentation follows one shared priority order (the shared `PRIMARY_ATTENTION_PRIORITY` in `SessionPrBadge.tsx`, used by the header, the sidebar badge and the details sheet alike: `conflict` > `ci` > `changes_requested` > `unresolved_threads` > `behind` > `merge_blocked` > `ci_pending` > `review_required` > `ready_to_merge` > `approved` > `comment` > `remote`):

- **Compact mobile icon button**: reuses `SessionPrStateIcon` (`15 × 15 px`, colored by open/draft/merged/closed) and adds a `6 × 6 px` top-right semantic attention dot driven by that priority order (`ci_pending` pulses subtly; static muted for `review_required`/`behind`/`merge_blocked`; none for terminal/quiet states). Full localized PR number, count, lifecycle state, and deduplicated attention labels are exposed on `aria-label` and `title`.
- **Collapsed-desktop summary pill**: shows `#N` (with `+M` for additional bindings), the lifecycle/draft icon, the primary conclusion label selected by the exact same priority order (or lifecycle fallback), and `PrAttentionSignals`.
- Terminal-only PR states (`merged` or `closed` with no open attention items) are visually subdued on both surfaces while remaining clickable for history details.
- Neither surface carries the sidebar-only `data-web-shell-pr-badge` marker, and opening details does not acknowledge comments or remote updates (acknowledgement remains tied to opening the external PR).

The trigger is a button that opens details, not the existing external-link badge wrapped in another interactive element.

### Adaptive details presentation

- **Desktop (`!compactShell`, sidebar hidden/collapsed)** uses `SessionDetailsTooltip` with `openOnClick` and `side="bottom"`, rendering `SessionDetailsContent` in its popover variant.
- **Mobile (`compactShell`)** uses `SessionActionSheet` with `showDetails`, an empty action list, and a callback-ref `returnFocusEl` pointing to the currently connected trigger button. Because it renders `SessionDetailsContent` with `variant="sheet"`, mobile sessions automatically inherit sheet-specific decision enhancements, keep `scrollTop === 0` on open, and retain `85dvh`, safe-area padding, `touch-action: pan-y`, swipe dismissal, and an explicit close button.

Crossing the `compactShell` breakpoint or re-expanding the desktop sidebar closes any open presentation so a popover and sheet never coexist and dismissed overlays never resurrect on round-trip resize. The sheet is mounted outside the compact branch and driven by `open={compact && detailsOpen}`, so a caller that toggles `compact` on the same instance closes it through a real open→false transition (vaul then restores focus to the connected trigger); in `App.tsx` the desktop and mobile triggers live in separate header slots (`secondaryContent` vs `renderLeadingAction`), so crossing the breakpoint — as well as session switches or bindings disappearing — unmounts the old instance and hands focus to a still-connected header control via the `presentationOpenRef` cleanup (covering both the mobile sheet and the desktop popover).

### Catalog sync and lightweight refresh

The daemon matches catalog PRs by number and canonical URL. When either list has multiple repositories for a number, each PR keeps its own status, activity and linked issues. A one-to-one rebind keeps the persisted URL in the workspace catalog and the live URL in standalone details. A full catalog sidecar still prevents live-only additions.

`SessionCatalogStore` exposes synchronous cache lookup (`peekSessionSummary`, ranking pages by last server/metadata commit sequence first — a retained page is last-known-good even when its latest refresh failed or an in-flight refresh marks it stale, so health and `updatedAt` only break ties within the same sequence) and workspace page-commit subscription (`subscribeWorkspacePages`, excluding `applyLiveState` ticks, whose cadence is the configurable `SESSION_LIVE_STATE_POLL_MS` — 5 s by default with a 1 s floor, the same default/floor the daemon advertises on `/capabilities`) without scheduling extra requests. `useSessionPrHeaderSync` coordinates three behaviors for the active session:

1. **Synchronous seed (workspace sessions)**: on logical session switch, seed `currentSessionSummary` from the existing catalog cache in the same layout pass as the title seed, so mobile headers and newly collapsed desktop sidebars show PR state immediately without waiting for `/status`.
2. **Background catalog sync (workspace sessions)**: subscribe to workspace page commits so background PR-watch refreshes update the in-session PR state automatically while the user stays in the conversation. Catalog merges preserve `prev.prs` when `next.prs` is omitted (sidecar unreadable / unknown bindings), clear bindings on an explicit `prs: []` unbind, and preserve `worktree`, `branch`, and `displayName` fallbacks. Standalone sessions have no workspace catalog and rely on direct `getStandaloneSession(sid)` fetches.
3. **Lightweight single-session refresh on open (non-regressing)**: opening details fetches only `sessionStatus(sid)` (or `getStandaloneSession(sid)` for standalone sessions, which authoritatively replaces non-undefined `prs`) under the shared request-generation, logical-session-key, and owner guards, without triggering a 200-row legacy catalog rescan. Workspace status merges key bindings by `(number, canonicalUrl)` — so same-numbered bindings from different repositories never collide, duplicate, or get dropped — while preserving the single-entry cross-repository rebind rule when neither side holds multiple distinct URLs for that number. Unseen `/status` bindings are gated on the size of the authoritative list exactly as the daemon's own `mergeSummaryPrs` does — at the 10-binding limit they are not re-admitted, because the server evicts by provenance authority (`capSessionPrListByAuthority`) and an unseen `/status` entry at the cap is indistinguishable from one the server already evicted; the bind route invalidates the catalog, so the authoritative page delivers the new number. Below the limit unseen entries are genuinely new and are appended; when that union exceeds 10 bindings, overflow eviction drops entries `/status` no longer carries first, then lowest provenance authority (`review` < absent < `create` < `worktree`, matching `capSessionPrListByAuthority`), then oldest position — so retained or session-created bindings are never sliced off positionally ahead of evicted review bindings. Status merges trust cleared `worktree`/`branch` values from `/status`, merge `observedAt` and `commentsObservedAt` independently while transplanting `latestComment`, `unresolvedReviewThreads` and `unresolvedReviewThreadsTruncated` together with the newer `commentsObservedAt` (the daemon only advances that stamp alongside a valid thread-count observation), treat `merged` as irreversible in both directions (neither `open` nor `closed` can overwrite `merged`, and a `merged` status always wins), keep `prev.state` whenever `prev` carries a valid `observedAt` and `/status` is strictly older or carries no observation at all (preventing a bind-time-frozen `closed` live entry from overwriting a fresher catalog `open`), and still require strictly newer valid `observedAt` on both sides before reopening `closed`. A failed refresh leaves the last good snapshot intact, and a delayed response from a previous session is discarded.

## Affected files

- `packages/web-shell/client/session-catalog/session-catalog-store.ts` and test: add commit-sequence-ranked `peekSessionSummary` and `subscribeWorkspacePages`.
- `packages/web-shell/client/hooks/use-session-pr-header-sync.ts` and test: implement workspace catalog seeding, background subscription, non-regressing status merge, standalone refresh, and lightweight guarded single-session refresh. Also owns `restoreSessionStatusSummary`, the session-load restore body that `App.tsx` calls from its status effect, so the request-generation, logical-session-key and owner guards live beside the merge rules they protect.
- `packages/web-shell/client/customization.tsx`, `packages/web-shell/client/main.tsx`, and `packages/web-shell/client/App.tsx`: add `'sessionPr'` to `WebShellChatHeaderItem` and `ChatHeaderRenderInfo`, wire `useSessionPrHeaderSync`, gate built-in header PR display on `mainView === 'chat'`, `'sessionPr'`, and sidebar visibility, pass the collapsed-desktop pill via `secondaryContent`, and pass the compact mobile icon trigger via `renderLeadingAction` (`App.module.css` stays untouched).
- `packages/web-shell/client/components/ChatContextHeader.tsx` and CSS/test: support wide-layout `secondaryContent` beside the title without clipping focus rings and tighten narrow-viewport (`<= 420 px`) horizontal padding/gap so the title remains visible at `320 px`.
- `packages/web-shell/client/components/SessionPrBadge.tsx`: append `'comment'` and `'remote'` at the tail of the shared `PRIMARY_ATTENTION_PRIORITY` chain so the header and sidebar badge share one priority table without changing precedence among higher-priority signals.
- `packages/web-shell/client/components/SessionPrHeaderStatus.tsx` and CSS/test: render the compact single-icon action button with prioritized semantic dot (mobile) or summary pill with shared priority conclusion (collapsed desktop, with a coarse-pointer size bump matching `.parentBreadcrumb`), terminal visual styling, desktop popover, and compact bottom sheet. Also exports the `isSessionSidebarVisible` / `isHeaderPrEligible` visibility predicates and `useHeaderPrSession` so each gating clause and memoization boundary is directly testable.
- `packages/web-shell/client/e2e/web-shell.session-pr-status.spec.ts` and `.mobile.spec.ts` plus `mockDaemon.ts`: cover desktop sidebar-open/collapsed gating and real touch Chromium/WebKit flows.

Existing PR derivation (`prAttention.ts`), `SessionDetailsContent`, `SessionActionSheet`, and daemon/SDK implementations are reused without behavioral changes.

## Constraints and risks

- At `320 px` and `390 px`, the single-row header (hamburger, workspace icon, readable title, compact PR action button, and sibling actions) must stay vertically aligned on one row (`<= 56 px`, identical height to no-PR sessions) with zero horizontal overflow.
- When the desktop Home sidebar is expanded, the header must not render a duplicate PR pill; collapsing the sidebar must reveal it immediately, and re-expanding must remove it and dismiss any open popover.
- Opening details must not trigger extra 200-row legacy catalog fetches.
- Catalog listing rows emit `prs: []` for a well-formed empty sidecar (an authoritative clear, matching item 2 above) and omit `prs` only when the sidecar is absent or unreadable (catalog rows do not emit `prsUnreadable`, which is only set by `GET /session/:id/status` when a corrupt sidecar has no live bindings), so on catalog pages only an absent sidecar and an unreadable one are indistinguishable. While a live bridge entry is still frozen at bind time, its `/status` response (and live-merged catalog rows) therefore continues to supply those bindings after the sidecar is emptied; the header clears once the live entry itself observes the unbind.
- A multi-PR trigger reflects only the **primary** binding, chosen by the same `orderSessionPrsForDisplay` rule as every other summary surface (active bindings before terminal ones, newest first within each group), so a merged newest binding cannot hide an older PR that still needs action. The details list all bindings and must not imply that the primary status is an aggregate.
- Stale or partial activity retains existing conservative semantics; missing observations, pending CI, or merge blockers must never display a green readiness signal.
- Narrow viewport tests in desktop Chromium are not evidence of iOS touch behavior. Acceptance requires a `mobile-webkit` run and inspected WebKit screenshots.

## Validation and acceptance criteria

1. On desktop with the Home sidebar expanded, no header PR pill is rendered; collapsing the sidebar immediately reveals the PR summary pill, and re-expanding hides it again. Hosts omitting `'sessionPr'` from `header.items` suppress the trigger, and custom `renderChatHeader` hosts receive `sessionPrs` / `onRefreshSessionPrs` when opted in.
2. On mobile (`390 px` and `320 px`), a session with bound PR(s) renders a `30 × 30 px` PR icon + prioritized attention dot inline in the existing action row with `0 px` additional header height, readable title width (`>= 30 px` at `320 px`), and zero horizontal overflow.
3. Tapping the mobile PR button opens the bottom sheet (`variant="sheet"`) with `scrollTop === 0`, listing every openable binding newest first, explicit close button, and focus restoration on close; clicking the collapsed-desktop pill opens the details popover with the same conclusion priority as the mobile dot.
4. Crossing the compact/wide boundary or re-expanding the desktop sidebar closes any open overlay cleanly and never leaves two overlays open or resurrects a dismissed overlay.
5. Opening details runs a lightweight single-session status refresh without re-scanning the 200-row legacy catalog; refresh failure preserves the last good snapshot, stale `/status` payloads cannot regress fresher catalog snapshots (including `merged` without activity, same-number rebinds, and the 10-PR cap), and a late response from session A cannot overwrite session B.
6. A session with no openable PR renders no PR button and has the exact same single-row header height and alignment as a PR-bound session on mobile.
7. Background workspace catalog updates propagate into the open conversation without requiring a session switch; standalone sessions refresh on demand via `getStandaloneSession`.
8. Focused unit tests, existing App tests, `mobile-chromium` and `mobile-webkit` E2E tests, WebKit screenshot inspection, lint, format, build, typecheck, and bundle pass.

## Open questions

None for this slice. On-demand daemon-side GitHub refresh for a single PR and dedicated primary-conclusion cards inside the bottom sheet are deferred to separate follow-up work and can plug directly into the reused `SessionActionSheet` / `SessionDetailsContent` `variant="sheet"` surface.
