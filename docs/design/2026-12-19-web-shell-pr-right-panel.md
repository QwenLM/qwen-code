# Web Shell PR Right Panel & Discussion Timeline (S1–S2)

[中文版本](./2026-12-19-web-shell-pr-right-panel.zh-CN.md)

Status: Implemented locally on `feat/web-shell-pr-right-panel` (S1 + S2; S3 diff viewing deferred as follow-up).

## Background & Motivation

Web Shell already ships a multi-tab right-panel shell (`RightPanelShell` / `ArtifactPanel`, docked on desktop `>=1001px` and rendered as a vaul drawer on mobile) and a workspace-scoped PR decision & maintainer action backend (`workspace_github_pr_decision`, `workspace_github_pr_actions`, PR #21073). However, two friction points kept users jumping out to GitHub:

1. **Modal-only PR inspection**: `GitHubPrDetailView` / `PrDecisionConsole` lived exclusively inside `GitHubPrsDialog`, covering the chat and making side-by-side discussion impossible.
2. **Truncated discussion & no chat back-link**: `github-pr-decision.ts` returned at most 10 plain-text comment excerpts (`<=400` chars) with no Markdown rendering, no inline `reviewThreads`, no in-place comment posting, and no one-click way to quote a PR comment or automation report back into the chat composer.

## Goals (S1 + S2)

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

## Architecture & Key Decisions

1. **Zero-daemon boundary for shared chat surfaces**:
   - `pr-link.ts`, `pr-tab-persistence.ts`, and `pr-add-to-chat.ts` have zero imports from `@qwen-code/sdk/daemon` or `daemon-react-sdk`, preserving `managed-host` and read-only transcript bundle isolation.
   - `pr-panel-messages.ts` provides 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) paired with `pr-panel-messages.transcript-stub.ts` aliased in `vite.lib.config.ts`.
2. **File-size ratchet discipline**:
   - `App.tsx` and `ArtifactPanel.tsx` are above the 5,000-line hard ratchet threshold (`<= +30` net lines). All tab host logic, SDK wiring, and context providers live in sibling modules under `packages/web-shell/client/components/pr-panel/` (`PrPanelTabHost.tsx`, `use-pr-panel-integration.tsx`, `PrPanelSections.tsx`), keeping both host edits well under budget and every new file below 2,000 lines.
3. **GitHub API quota discipline**:
   - Zero prefetching of PR links in chat messages; discussion loads only when a PR tab opens, and `Changes` files load lazily only when switching to the `Changes` section.
   - Cross-repo PR links propagate their parsed `[host/]owner/repo` slug through `decision`, `discussion`, `comments`, `files`, and all maintainer mutation selectors, guarded by the workspace host allowlist (`isAllowedPrSelectorHost`).
4. **Route ownership & trust boundaries**:
   - Both new daemon routes are `selected-runtime` scoped (`resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime` + `generationGuard?.assertOpen()`), never falling back to the primary runtime.
   - `workspace_github_pr_discussion` is classified `NO_MANAGED_EQUIVALENT` in `capability-parity.ts`.

## Non-Goals (Deferred)

- **S3**: Per-file unified diff patch loading & rendering in the `Changes` tab (current S1+S2 `Changes` tab shows the lazy-loaded changed-file list with search and `Add to chat`).
- **S4**: Emoji reactions, inline review-thread replies/resolve mutations.

## Acceptance Criteria

- Clicking a GitHub PR link in chat opens the PR in the right panel without leaving the session; `Cmd/Ctrl+Click`, read-only transcript mode, and Managed mode remain standard external links.
- Opening the same PR again deduplicates by `(repo, number)` and updates section/fragment in place; live PR title and state sync to the right-panel tab strip.
- `Summary` displays full Markdown comments (long items collapsed with `Expand`), unresolved review threads, automation reports, and a working bottom comment box; older daemons gracefully fall back to `decision` excerpts.
- `Add to chat` inserts a bounded Markdown quote into the composer and focuses it across desktop docked and mobile drawer layouts.
- `Changes` does not fetch PR files until selected and forwards `repo` on cross-repo PRs.
- All packages build, typecheck, lint, pass `ts-file-size-ratchet.mjs`, preserve managed-host/transcript zero-leakage invariants, and pass unit + real Chromium E2E tests.
