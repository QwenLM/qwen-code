# Web Shell PR Right Panel, Discussion Timeline, Per-File Diff & Inline Actions (S1–S4)

[中文版本](./2026-12-19-web-shell-pr-right-panel.zh-CN.md)

Status: S1–S3 merged on `main` (PR #21477, #21655, #21660); S4 inline review-thread replies, thread resolution, and emoji reactions implemented locally on `feat/web-shell-pr-right-panel-s4`.

## Background & Motivation

Web Shell already ships a multi-tab right-panel shell (`RightPanelShell` / `ArtifactPanel`, docked on desktop `>=1001px` and rendered as a vaul drawer on mobile) and a workspace-scoped PR decision & maintainer action backend (`workspace_github_pr_decision`, `workspace_github_pr_actions`, PR #21073). However, two friction points kept users jumping out to GitHub:

1. **Modal-only PR inspection**: `GitHubPrDetailView` / `PrDecisionConsole` lived exclusively inside `GitHubPrsDialog`, covering the chat and making side-by-side discussion impossible.
2. **Truncated discussion & no chat back-link**: `github-pr-decision.ts` returned at most 10 plain-text comment excerpts (`<=400` chars) with no Markdown rendering, no inline `reviewThreads`, no in-place comment posting, and no one-click way to quote a PR comment or automation report back into the chat composer.

## Goals (S1–S4)

- **S1 (Right-panel `pr` tab & entry points)**:
  - Add a deduplicated, persisted `kind: 'pr'` tab to `ArtifactPanel` backed by `RightPanelShell` (desktop split dock + mobile drawer).
  - Compact Codex-inspired sticky PR header (`Summary` / `Changes` segmented switch, refresh, copy link, open on GitHub, primary `Review` & `Merge` actions, and an overflow menu for secondary maintainer actions).
  - Intercept unmodified clicks on GitHub PR links in interactive chat messages (`MarkdownLink`, `LinkifiedText`) to open directly in the right panel while preserving native `<a href>` semantics (`Cmd/Ctrl+Click`, middle-click, right-click copy, read-only transcript fallback, Managed-mode zero-daemon isolation).
  - Add one-click "Open in panel" entry buttons in `SessionDetailsTooltip` (header & sidebar PR rows) and `GitHubPrDetailView`.
- **S2 (Full PR discussion, review threads, inline commenting & `Add to chat`)**:
  - Introduce daemon capability `workspace_github_pr_discussion` with two workspace-scoped routes:
    - `GET /workspaces/:workspace/github/prs/:number/discussion` — bounded single GraphQL read returning full Markdown PR description (up to 64 KiB), paginated issue comments (`last: 50`, `before` cursor), reviews (`last: 50`), and `reviewThreads` (`last: 50`, `comments(first: 20)`), backed by a 30s bounded LRU cache with in-flight coalescing and disconnect abort.
    - `POST /workspaces/:workspace/github/prs/:number/comments` — strict JSON-key allowlisted issue comment creation via `gh api --method POST ... -f body=...`, invalidating discussion, decision, report, and PR list caches on success.
  - Render Markdown comments in `PrDiscussionTimeline` with automatic clamping (`>10` lines or `>650` chars) + `Expand`/`Collapse`, filter pills (`All` / `Unresolved threads` / `Comments & reviews`), `#fragment` auto-expand/highlight, `Load older comments`, inline comment composer (`Cmd/Ctrl+Enter`), and graceful fallback to `decision` excerpts on older daemons.
  - Provide **`Add to chat`** actions on PR description, comments, review threads, automation reports, and changed files that insert a bounded Markdown quote into the chat composer and focus it (closing the floating drawer on mobile or exiting fullscreen on desktop).
- **S3 (On-demand per-file unified diff viewing in `Changes`)**:
  - Introduce daemon capability `workspace_github_pr_file_diff` with a workspace-scoped route `GET /workspaces/:workspace/github/prs/:number/files/diff?path=<repo-relative-path>[&headSha=...][&refresh=1][&repo=...][&cwd=...][&sessionId=...]` that loads one changed file's bounded unified diff patch (up to 128 KiB per file, truncated on newline boundaries) on demand via paginated GitHub REST `/repos/{owner}/{repo}/pulls/{number}/files` (capped at 10 pages / 1,000 files).
  - Keep `Changes` initial file listing lightweight without bundling patches upfront; cache paginated REST file diffs per PR in a bounded LRU + byte-budget cache (60s TTL, max 16 PRs, 4 MiB total, 1.5 MiB per PR) with in-flight coalescing, disconnect abort, and synchronized invalidation on `invalidatePrsCache`, PR mutations, `refresh=1`, or `headSha` changes.
  - Render expandable per-file unified diffs in `PrPanelFileDiff` reusing `parseUnifiedDiff`, preserving existing status badges, paths, `+N −M`, search filtering, and sibling `Add to chat` actions without accidental toggles; keep horizontal diff scrolling strictly contained inside the diff viewport (`0px` page overflow on desktop and 390px mobile); surface binary/empty, pure rename, GitHub-omitted/truncated large diff notices with safe GitHub links, errors/retries, and `headSha` mismatch guards.
  - Gracefully degrade to the existing plain changed-file list on older daemons lacking `workspace_github_pr_file_diff` without issuing 404 requests.
- **S4 (Inline review-thread replies, thread resolution & emoji reactions)**:
  - Extend `GET /workspaces/:workspace/github/prs/:number/discussion` incrementally with optional PR node `id`, non-empty `reactionGroups` on the PR body, issue comments, reviews, and review-thread comments, plus GitHub viewer permission flags (`viewerCanReply`, `viewerCanResolve`, `viewerCanUnresolve`) on review threads.
  - Introduce daemon capability `workspace_github_pr_discussion_actions` with three `selected-runtime` scoped write routes:
    - `POST /workspaces/:workspace/github/prs/:number/review-threads/:threadId/replies` — posts an inline reply via GraphQL `addPullRequestReviewThreadReply`, returning the new thread comment and invalidating discussion/decision caches.
    - `POST /workspaces/:workspace/github/prs/:number/review-threads/:threadId/resolution` — resolves or unresolves a review thread (`resolved: boolean`) via `resolveReviewThread` / `unresolveReviewThread`, returning updated `isResolved` / viewer permission flags and invalidating discussion/decision caches.
    - `POST /workspaces/:workspace/github/prs/:number/reactions` — adds or removes one of GitHub's 8 standard reactions (`action: 'add' | 'remove'`) on a PR, issue comment, review, or review-thread comment, returning authoritative server `reactionGroups` and invalidating the discussion cache.
  - Enforce GraphQL `node(id)` ownership verification before every S4 mutation so a node belonging to a different PR or repository fails closed (`not_found`) without mutating GitHub state.
  - Render compact reaction pills + on-demand 8-emoji picker (`PrReactionBar`), collapsible per-thread reply forms (collapsed by default to preserve vertical density), and `Resolve`/`Unresolve` controls gated on capability + GitHub viewer permissions; reconcile completed mutations against discussion GETs using a sequence allocated when each write completes (shared across panel instances), so a write completed while the panel was closed never overrides the fresher discussion fetched on reopen while a write completing after a GET started remains applied, and degrade gracefully on older daemons without issuing 404 requests.
  - Long review threads also request `latestComments: comments(last: 5)` and the first page's `totalCount`; the parser appends unseen newest replies after the first page so a freshly posted reply stays visible after refresh while the opening context is retained, and reports `commentsTruncated` only when the merged set still has a gap (so complete 21–25-comment threads do not show the omitted-replies notice).
  - Every S4 write re-checks the captured runtime generation after ownership verification and immediately before issuing the mutation (503 when the generation closed mid-request). The web composer keeps bottom-comment, inline-reply, open-reply-form drafts, and in-flight submission state in a subscribable in-memory store keyed by the stable PR identity (workspace + repo + number), surviving the desktop-dock/mobile-drawer remount: pending posts stay disabled after remount, success clears only the draft version that was submitted (latest-state functional updates keep concurrent thread completions consistent), failure keeps the text, and completed S4 mutation results (replies, comments, thread resolutions, reactions), pending mutation state, and form errors are handed to whichever panel instance is currently mounted for that PR identity (successful results merge immediately without another request; failures render in the matching form or reaction bar). Reaction toggles are serialized per PR and subject at the panel layer (busy state survives child remounts), the emoji picker registers as a `popup` overlay so Escape closes only the picker and returns focus to its trigger, fallback excerpts stay read-only, and empty PR bodies still render their reaction bar.

## Architecture & Key Decisions

1. **Zero-daemon boundary for shared chat surfaces**:
   - `pr-link.ts`, `pr-tab-persistence.ts`, `pr-add-to-chat.ts`, `pr-panel-drafts.ts`, `pr-file-diff-types.ts`, `PrPanelFileDiff.tsx`, `pr-discussion-reconcile.ts`, and `PrReactionBar.tsx` have zero imports from `@qwen-code/sdk/daemon` or `daemon-react-sdk`, preserving `managed-host` and read-only transcript bundle isolation.
   - `pr-panel-messages.ts` provides 6 locales (`en`, `ja`, `zh-CN`, `zh-TW`, `ru`, `ar`) paired with `pr-panel-messages.transcript-stub.ts` aliased in `vite.lib.config.ts`.
2. **File-size ratchet discipline**:
   - `App.tsx` and `ArtifactPanel.tsx` are above the 5,000-line hard ratchet threshold (`<= +30` net lines), and `packages/core/src/utils/github-prs.ts` approaches 5,000 lines. All tab host logic, SDK wiring, context providers, S3 diff loading/rendering, and S4 discussion mutations/reconciliation/reaction UI live in dedicated sibling modules (`packages/core/src/utils/github-pr-file-diff.ts`, `packages/core/src/utils/github-pr-discussion-actions.ts`, `packages/serve/src/routes/workspace-github-pr-file-diff.ts`, `packages/serve/src/routes/workspace-github-pr-discussion-actions.ts`, `packages/sdk-typescript/src/daemon/workspace-pr-file-diff*.ts`, `packages/web-shell/client/components/pr-panel/PrPanelFileDiff.tsx`, `PrReactionBar.tsx`, and `pr-discussion-reconcile.ts`), keeping every host edit minimal and every new file well below 2,000 lines.
3. **GitHub API quota discipline**:
   - Zero prefetching of PR links in chat messages; discussion loads only when a PR tab opens, `Changes` files load lazily only when switching to `Changes`, and per-file unified diffs load only when the user expands a file row (subsequent files whose REST page is already cached hit the daemon's bounded PR page cache with zero extra GitHub API calls; files on later pages resume pagination from the cached page frontier, still capped at 10 pages).
   - Cross-repo PR links propagate their parsed `[host/]owner/repo` slug through `decision`, `discussion`, `comments`, `review-threads/*`, `reactions`, `files`, `files/diff`, and all maintainer mutation selectors, guarded by the workspace host allowlist (`isAllowedPrSelectorHost`).
4. **Route ownership & trust boundaries**:
   - All PR discussion, discussion-action, and file-diff daemon routes are `selected-runtime` scoped (`resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime` + `generationGuard?.assertOpen()`), never falling back to the primary runtime.
   - `workspace_github_pr_discussion`, `workspace_github_pr_discussion_actions`, and `workspace_github_pr_file_diff` are classified `NO_MANAGED_EQUIVALENT` in `capability-parity.ts`.

## Non-Goals (Deferred)

- Starting brand-new inline code-line review comments directly on diff lines in `Changes` (handled via the existing `Review` dialog or GitHub).
- Editing or deleting existing GitHub comments from the panel.

## Acceptance Criteria

- Clicking a GitHub PR link in chat opens the PR in the right panel without leaving the session; `Cmd/Ctrl+Click`, read-only transcript mode, and Managed mode remain standard external links.
- Opening the same PR again deduplicates by `(repo, number)` and updates section/fragment in place; live PR title and state sync to the right-panel tab strip.
- `Summary` displays full Markdown comments (long items collapsed with `Expand`), unresolved review threads, automation reports, and a working bottom comment box; older daemons gracefully fall back to `decision` excerpts.
- `Add to chat` inserts a bounded Markdown quote into the composer and focuses it across desktop docked and mobile drawer layouts; clicking `Add to chat` on a file row never toggles diff expansion.
- `Changes` does not fetch PR files until selected, does not fetch per-file patches until a file row is expanded, forwards `repo` and `headSha` on cross-repo PRs, invalidates stale diffs on refresh/`headSha` changes/mutations, keeps horizontal diff scrolling strictly inside the diff viewport (`0px` page overflow on desktop and 390px mobile), and degrades cleanly on older daemons without `workspace_github_pr_file_diff`.
- Inline review-thread replies, resolve/unresolve toggles, and emoji reactions work end-to-end across desktop and 390px mobile (`0px` horizontal overflow), enforce target-PR ownership before mutating, update the UI immediately without stale GET overwrites, keep a reopened discussion GET authoritative over writes completed while the panel was closed while retaining writes that finished after that GET started, respect `viewerCan*` permission flags, and hide interactive controls cleanly on older daemons lacking `workspace_github_pr_discussion_actions`.
- All packages build, typecheck, lint, pass `ts-file-size-ratchet.mjs`, preserve managed-host/transcript zero-leakage invariants, and pass unit + real Chromium E2E tests.
