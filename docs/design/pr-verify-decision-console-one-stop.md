# One-Stop PR Verification & Decision Console in Web Shell (Batch 1: V1 + V2)

[English](pr-verify-decision-console-one-stop.md) | [简体中文](pr-verify-decision-console-one-stop.zh-CN.md)

**Status:** Implemented locally on branch `feat/pr-verify-one-stop-v1-v2` (Batch 1: V1 + V2); follow-up Batch 2 (V3 + V4) planned.

## Problem Statement

When managing pull requests from the Qwen Code Daemon Web Shell (on desktop and mobile), users frequently click a session's PR link solely to check on GitHub whether sandboxed verification has reached `passed:merge_ready` and to approve or merge the PR. Although the codebase already had comment-based verification parsing (`packages/core/src/utils/pr-comment-insights.ts`) and an in-app PR decision console (`PrDecisionConsole.tsx`) supporting approve, merge, auto-merge, dismiss, update branch, and rerun failed checks, two Batch 1 gaps forced users back to GitHub:

1. **PR links navigated directly to GitHub instead of opening the in-app decision console.** Clicking PR badges in the sidebar, session header, session details popover, mobile ActionSheet PR row, session overview, event inbox, picker rows, or watch rows either opened an external tab or lacked a direct jump into the target PR inside `GitDialog`.
2. **The PR decision console did not surface structured verification verdicts or full verification reports.** `fetchWorkspaceGitHubPullRequestDecision` only inspected `comments(last: 10)` and exposed truncated excerpts in `recentComments`, while `PrDecisionConsole` hid automation reports unless `.qwen/pr-automation-reports.json` was configured in the workspace.

## Goals

- **V1 — One-click jump to the PR decision console:** Plain-clicking a session PR entry across desktop and mobile Web Shell surfaces opens `GitDialog` directly on that PR's `GitHubPrDetailView` and `PrDecisionConsole`, while keeping an explicit external-link icon and modified/middle clicks (`Cmd`/`Ctrl`/`Shift`/`Alt` or middle-click) to open GitHub in a new tab.
- **V2 — Structured verification verdict and full report body in `PrDecisionConsole`:** Parse trusted-publisher verification comments in `fetchWorkspaceGitHubPullRequestDecision`, expose `decision.verification` through the daemon route and TypeScript SDK, render a compact top verification card with clear `Merge Ready` / `Failed` / `Running` / `Stale` states and a collapsed-by-default expandable full report body, deduplicate matching automation reports, and ship a repository-level `.qwen/pr-automation-reports.json` rule while keeping the mechanism generic.

## Scope Boundaries

### Included (Batch 1: V1 + V2)

- Shared `PrConsoleOpenerContext` (`SessionPrBadge.tsx`) wired at `App.tsx` to open `GitDialog` directly to `view: 'prs'` with `initialPrNumber` and `initialPrUrl`.
- In-app entry wiring for `SessionPrHeaderStatus`, `SessionPrBadge` (sidebar desktop/mobile, `SessionOverviewPanel`, `OverviewMobileList`, `OverviewSideSessionPane`, `EventInboxPanel`, `EventInboxSidePane`, `SessionRow`), `SessionDetailsTooltip` (hover popover & mobile ActionSheet details), `WatchCompactRow`, and `PrLinkGroup`.
- Immediate target PR opening in `GitHubPrsDialog` / `GitHubPrDetailView` with cross-repository safety via `repo` propagation (`[host/]owner/repo`) to `/decision`, `/files`, and all PR mutation endpoints.
- Core verification extraction (`github-pr-decision-verification.ts` + `github-pr-decision.ts`), SDK type validation (`DaemonGitHubPrVerification`), `PrDecisionConsole` verification card + expandable body + deduplication, `.qwen/pr-automation-reports.json` (with `.gitignore` exception `!.qwen/pr-automation-reports.json`), and five-language i18n (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).

### Out of Scope (Deferred to Batch 2 or Non-Goals)

- **V3 (Batch 2):** Surfacing a green `Verify ready` indicator directly in the sidebar/header primary attention slot and aligning Watch Fleet `ready_to_merge` bucketing with verification status (deferred to coordinate with concurrent `watch-fleet-model.ts` work).
- **V4 (Batch 2):** Adding `POST /workspaces/:workspace/github/prs/:number/comment` for in-app commenting / `/verify-pr` triggers and adding a "Verify ready" filter pill in `GitHubPrsDialog`.
- **Non-goals:** Rebuilding the full GitHub conversation timeline or line-by-line diff review editor inside Web Shell, adding permanent text badges to sidebar session rows, or hard-coding `qwen-triage:verify` exclusively for this repository at the expense of declarative rules.

## Proposed Solution & Design Decisions

### 1. Context-Based Opener & Entry Compatibility (V1)

- `SessionPrBadge.tsx` exports `PrConsoleOpenerContext`, `usePrConsoleOpener`, and `PrConsoleOpenRequest` (`number`, `url`, `workspaceCwd`, `gitCwd`, `gitSessionId`). Handlers returning `false` explicitly signal fallback to opening the external GitHub URL.
- `App.tsx` provides `PrConsoleOpenerContext.Provider` once near the root, avoiding deep prop drilling and keeping `App.tsx` net line growth within the repository file-size ratchet (+29 lines).
- **Mobile preservation & focus handoff:** Where `onActivate` is passed (mobile sidebar compact badge and compact header summary), tapping continues to open the mobile ActionSheet (`aria-expanded` preserved), whose PR detail row opens `PrDecisionConsole` in-app while retaining a 44px touch-target external link icon. `SidebarActionSheet` exposes a `dismissForHandoff` callback to its `details` renderer (`SessionActionSheet` → `SessionDetailsContent`) so dismissing the sheet on dialog handoff suppresses returning focus to the background trigger button.
- **Hover dismissal:** Clicking a desktop badge or header PR button dismisses any active hover tooltip/popover (`dismissSelf` / `dismissSessionDetailsHover`) so floating popovers never overlap `GitDialog`.
- **Zero extra sidebar chrome:** Sidebar rows keep their compact badge width; no text labels are added. Standalone sessions (no `workspaceCwd`) retain external anchor fallback.

### 2. Instant Target Opening & Cross-Repository Safety (V1)

- Passing `initialPrNumber` / `initialPrUrl` to `GitHubPrsContent` immediately selects the matching list item (when already loaded) or constructs a lightweight placeholder PR and mounts `GitHubPrDetailView` right away instead of waiting for list loads or issuing a GitHub Search query (`gh pr list --search=<url>` returns zero hits for full URLs and consumes the 30 req/min Search API quota).
- `extractRepoSlugFromPrUrl` derives an optional `repo` (`owner/repo` on `github.com`, or `<host>/owner/repo` on Enterprise hosts) from `initialPrUrl`. It reads the URL's `host`, not `hostname`, so a non-default port survives (`ghe.corp.example:8443/owner/repo`) while default `:443`/`:80` are elided — the same endpoint spelling the backend's `canonicalGhRepoHost` compares, so an Enterprise PR on a non-default port is not refused by the host gate. `matchesTargetPullRequest` verifies both PR number and repository identity so a cross-repository PR never collides with a same-numbered PR in the current workspace.
- `repo` is forwarded to `workspaceGitHubPullRequestFiles`, `fetchWorkspaceGitHubPrDecision`, and all PR action handlers through `PrDecisionConsole`'s `selector`. When `liveDecision` resolves, `GitHubPrDetailView` populates authoritative title, state, branches, author, checks, and URL; the background list query remains available immediately when navigating back.

### 3. Trusted Verification Extraction & Console Rendering (V2)

- `fetchWorkspaceGitHubPullRequestDecision` widens the GraphQL comment window to `comments(last: 100)` with `totalCount` and `pageInfo { hasPreviousPage startCursor }`. PRs with at most 100 comments pay a single request. When `totalCount > 100` (or `hasPreviousPage`), it issues an on-demand `earlyComments: comments(first: 100)` query; if a middle gap still exists (without overlap or covering `totalCount` unique IDs), it pages backward (`comments(last: 100, before: $before)`) up to `DECISION_MIDDLE_COMMENTS_PAGE_MAX` (8) pages until closing onto the early window or covering `totalCount` unique comment IDs (covering up to 1,000 comments without gaps: 300 in 3 requests and 1,000 in 10 requests with no false truncation; 1,001 marks truncated). Any extra page whose `pullRequest.number` differs from the requested PR is refused. If the early or middle page fails, aborts, or the budget expires with an unclosed gap, `decision.verificationWindowTruncated` is set to `true` and `PrDecisionConsole` downgrades any sampled verdict (including `running`), as well as any `bot_comment` automation report marked `sandboxedVerification` when structured `verification` is absent, to neutral with a "Possibly superseded" warning rather than presenting an outdated green. Comments are deduplicated by comment ID, `recentComments` stays sorted by `createdAt` (capped at 10), and comments sorted by recency (`updatedAt ?? createdAt`) feed `parseDecisionVerification` (`packages/core/src/utils/github-pr-decision-verification.ts`).
- `parseDecisionVerification` reuses `parseSandboxedVerificationFromComments` and `extractSandboxedVerificationReportBody` from `pr-comment-insights.ts`, preserving the trusted-publisher allowlist and fail-closed rejection of forged or untrusted comments without duplicating regex parsers.
- The extracted report body is stripped of leading markers, sanitized (preserving `\n` and `\t`, removing control and bidirectional override characters), and bounded to `16,000` UTF-16 code units with `bodyTruncated: true` when clipped.
- `DaemonGitHubPrVerification` is added as an optional field on `DaemonGitHubPrDecision` (backward-compatible) and validated strictly in `packages/sdk-typescript/src/daemon/workspace-pr-decision-types.ts` (closed status/reason enums, hex SHA format, `assertionsPassed + assertionsFailed === assertionsTotal`, required boolean `isStale`). The CLI route serializes and caches `decision.verification` with zero route-layer branching changes.
- **No false green on unattributed or mismatched heads:** `PrDecisionConsole` applies success tone and green `Merge Ready` styling only when `verification.headSha` and `decision.headSha` are both present, the verdict is non-stale, **and the two heads name the same commit** (`isCurrentHeadVerification`). Head identity follows session-side `verificationMatchesHead` in `prAttention.ts`: case-insensitive, with a short SHA matching when either side prefixes the other. A payload that claims `isStale: false` for a different head is downgraded to neutral. Running verifications keep `info` tone; stale verdicts display `Stale · built on <7-char SHA>` in neutral tone.
- **Deduplication & generic rules:** `.qwen/pr-automation-reports.json` registers a declarative `bot_comment` rule (`qwen-triage-verify`) for this repository. `PrDecisionConsole` suppresses a duplicate `bot_comment` report when the rule declares `sandboxedVerification` metadata, when it points at the same comment URL as the structured verification, or when its body and `updatedAt` are identical — no literal report-id matching, so the mechanism stays generic for other repositories.

## Constraints & Risks

- **File-size and bundle budgets:** `App.tsx` (+29) and `WebShellSidebar.tsx` (+30) must stay within the repository's +30 net-line ratchet for >5,000-line files; verification extraction was placed in `github-pr-decision-verification.ts` so `github-pr-decision.ts` stays below the 2,000-line soft target; document export renderer JS (`packages/web-templates`) remains under `DOCUMENT_RUNTIME_WARNING_BYTES` (`2,176,343 <= 2,176,543`).
- **Installed daemon version:** Users running older packaged daemon builds (for example, `0.30.6` built before #20280 and `PrDecisionConsole`) will only see these capabilities after upgrading or running the new bundle.
- **Untrusted body rendering:** Full verification report bodies are rendered strictly as inert text inside `<pre>` (never `dangerouslySetInnerHTML`) after control/bidi sanitization.
- **Cross-host PRs:** Backend routes enforce `isAllowedPrSelectorHost` for any supplied `repo`, comparing in `canonicalGhRepoHost` endpoint spelling (lowercased, default port elided, non-default port kept, `www.` folded only for `github.com`) and rejecting unconfigured hosts cleanly.

## Validation Plan & Acceptance Criteria

1. **Unit & contract tests:**
   - Core (`github-pr-decision`, `github-pr-automation-reports`, `pr-comment-insights`): trusted vs. forged publishers, `running`/`passed`/`passed_with_findings`/`failed`/`incomplete`, current vs. stale head, edited-comment recency ordering, the 100-comment window boundary (single query within the window, on-demand early page above it, early page answering for a different PR refused, failed early fetch falling back to the newest window), body sanitization and 16,000-unit truncation, workspace rule loading.
   - CLI (`workspace-github-pr-decision`): `verification` pass-through, cache hit, refresh update, error paths.
   - SDK (`workspace-pr-decision-types`, `workspace-pr-decision`): strict runtime validator coverage for valid and malformed verification objects.
   - Web Shell: all entry points (header, sidebar desktop/mobile, tooltip/sheet, overview, inbox, picker row, watch row, link group) open in-app on plain click and keep modified/middle clicks and external icons opening GitHub; `GitHubPrsContent` opens target PR immediately and propagates `repo` without cross-repo collision, keeping a non-default Enterprise port and eliding default `:443`/`:80` in both the `/files` selector and the `/decision` query; `PrDecisionConsole` renders `Merge Ready`, stale SHA, neutral downgrade for a missing head **and for mismatched heads despite `isStale: false`**, case-insensitive and short-prefix head matching, expandable report body, and report deduplication; five-language i18n parity.
2. **Build, typecheck, and gates:** Full workspace `npm run build`, `npm run typecheck`, `scripts/ts-file-size-ratchet.mjs`, `scripts/tests/document-export-budget.test.ts`, Prettier/ESLint/Oxlint clean.
3. **Packaged real-browser verification:** Run an isolated packaged `qwen serve` build with a realistic PR/verification fixture in headless Chromium at both desktop (`1280×800`) and mobile (`390×844`) viewports, clicking directly from the session UI into `PrDecisionConsole`, verifying the `Merge Ready` badge, expanding the full verify report body, and visually inspecting captured screenshots.

## Open Questions / Follow-Up

- Batch 2 (`V3` + `V4`): decide exact visual icon treatment for current-head `Verify ready` in sidebar/header and whether in-app quick comment templates (`/verify-pr`, `/triage`) should be workspace-configurable inside `.qwen/pr-automation-reports.json`.
