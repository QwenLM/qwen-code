# Workspace PR Menu Slice 3: In-App PR Detail View and Enhanced Create PR Flow

[English](workspace-pr-menu-s3-detail-create.md) | [简体中文](workspace-pr-menu-s3-detail-create.zh-CN.md)

Status: Implemented  
Date: 2026-12-15

## 1. Problem Statement

The Workspace Pull Requests tab in `GitDialog` currently has two major UX gaps—especially for operators reviewing and shipping PRs from mobile Web Shell:

1. **No in-app PR inspection**: Clicking a PR row jumps straight out to GitHub in a new tab. Users cannot read the full untruncated title, branch flow, review/CI status, or inspect the PR's changed file list and diff scale inside Web Shell—even though the daemon already exposes `GET /workspaces/:workspace/github/prs/:number/files`.
2. **Buried and repo-specific Create PR flow**:
   - Opening the PR creation form requires opening the Commit view first and clicking a secondary button; there is no direct `+ New PR` entry from the Pull Requests tab.
   - `Create PR` does not support creating Draft PRs (`gh pr create --draft`).
   - The LLM prompt for generating PR descriptions hardcodes a `QwenLM/qwen-code`-specific template (including a bilingual `<details><summary>中文说明</summary>` block and OS matrix) for every repository instead of discovering the workspace repository's own GitHub PR template.
   - All PR form state and `BranchSelect` live inline in `GitDialog.tsx` (>1,000 lines), making the dialog harder to maintain and test.

## 2. Goals and Scope Boundaries

### Goals

- Add an in-app PR detail view (`GitHubPrDetailView`) inside the Pull Requests tab that shows full metadata and lazily loads changed files via the existing `workspaceGitHubPullRequestFiles(pr.number, gitCwd, gitSessionId)` API.
- Preserve one-click external GitHub opening via an explicit icon button in each list row and a primary "Open on GitHub" action in the detail view.
- Support optional `draft?: boolean` end-to-end across Core (`runGhPrCreate` → `--draft`), CLI (`POST /workspaces/:workspace/github/prs/create`), TypeScript SDK, and Web Shell UI.
- Discover the repository's GitHub PR template safely on the daemon (`GET /workspaces/:workspace/github/pr-template`), surface a subtle loaded-template hint in the UI, and drive prompt generation from the discovered template—or a concise generic Markdown template when absent.
- Add a `+ New PR` shortcut from the Pull Requests tab that switches directly to the create-PR view with the PR form expanded, while preserving the existing Commit-view workflow.
- Extract PR creation form logic and `BranchSelect` into `GitPrCreateForm.tsx` and `git-pr-create-prompt.ts` to slim down `GitDialog.tsx`.
- Ship all new UI copy in a standalone modular i18n pack (`workspace-prs-s3-messages.ts`) with a transcript stub across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) so exported HTML transcripts incur zero bundle growth.

### Non-Goals and Slice Orthogonality

- Do **not** modify `GET /workspaces/:workspace/github/prs` caching or refresh semantics (owned by Slice 1) or list filtering/sorting (owned by Slice 2).
- Do **not** implement Update Branch / Dismiss Requested Changes routes (#20346) or Discussion/Verify routes (#20282); expose clean optional extension slots (`extraActions`, `extraSections`) on `GitHubPrDetailView` so those features can mount later without refactoring.
- Do **not** modify `packages/web-shell/client/App.tsx`.

## 3. Architecture and Design

### 3.1 Core (`packages/core/src/utils/github-prs.ts` & `github-pr-template.ts`)

1. **Draft support** (`github-prs.ts`):
   - Add `draft?: boolean` to `CreateGitHubPullRequestOptions`.
   - In `runGhPrCreate`, append `'--draft'` only when `opts.draft === true`.
2. **Safe repository PR template reader** (`github-pr-template.ts`, re-exported from `github-prs.ts`):
   - Constants:
     - `GITHUB_PR_TEMPLATE_MAX_BYTES = 16 * 1024`
     - `GITHUB_PR_TEMPLATE_CANDIDATES` in GitHub's documented probe order:
       1. `.github/pull_request_template.md`
       2. `.github/PULL_REQUEST_TEMPLATE.md`
       3. `pull_request_template.md`
       4. `PULL_REQUEST_TEMPLATE.md`
       5. `docs/pull_request_template.md`
       6. `docs/PULL_REQUEST_TEMPLATE.md`
   - Security invariants:
     - Resolve `gitRoot = findGitRoot(cwd)` and canonicalize `realGitRoot = await fsPromises.realpath(gitRoot)`. Return `null` outside a git repository.
     - For candidates inside subdirectories (`.github/`, `docs/`), verify the directory segment with `lstat` (rejecting symlinks and non-directories) and confirm `realpath` stays strictly within `realGitRoot`.
     - Open the target file through the shared `openNoFollowWithParentIdentity(target, { nonBlocking: true })` helper: it records the parent directory's `lstat` identity, opens through `openNoFollow` (`O_NOFOLLOW | O_NONBLOCK` where supported, falling back to `lstat` → `open` → `fstat` dev/ino identity verification on platforms without `O_NOFOLLOW`), and re-checks the parent identity after the open so an intermediate directory swapped to a symlink between containment validation and open is rejected; then verify `await fh.stat()` reports `isFile()` (rejecting directories, FIFOs, sockets, and devices—even writer-fed FIFOs).
     - Read strictly through the opened file descriptor `fh` up to `GITHUB_PR_TEMPLATE_MAX_BYTES`, trim any trailing incomplete UTF-8 multibyte sequence when truncated at the byte cap, and close `fh` with best-effort `.catch(() => {})` so a close failure does not mask a successful read; fall through to the next candidate when the open helper refuses a path (including unverifiable inode-0 volumes and swapped parents).
     - Skip missing, unreadable, non-regular, symlinked, or whitespace-only files and continue to the next candidate. Never throw host paths to callers.

### 3.2 CLI Daemon Routes (`packages/cli/src/serve/routes/workspace-github-prs.ts`)

1. **`POST /workspaces/:workspace/github/prs/create`** (workspace-scoped, trusted runtime + generation guard + `mutate({ strict: true })`):
   - Validate optional `body['draft']`: if `body['draft'] !== undefined && typeof body['draft'] !== 'boolean'`, return `400 { error: 'draft must be a boolean' }`.
   - Forward `draft` to `createGitHubPullRequest` when defined.
2. **`GET /workspaces/:workspace/github/pr-template`** (workspace-scoped, selected-runtime / managed-git-cwd-aware read route):
   - Resolve workspace runtime via `resolveWorkspaceRuntimeFromParam`, enforce `requireTrustedWorkspaceRuntime`, check `runtime.generationGuard?.assertOpen()` before and after async work, and resolve optional `cwd`/`sessionId` via `resolveSessionManagedGitCwdForRoute`.
   - Apply standard read headers (`applyReadHeaders`) and return:
     `200 { v: 1, workspaceCwd: runtime.workspaceCwd, template: string | null }`.
   - Wire `pr-template` into the lazy-route matcher in `packages/cli/src/serve/server.ts` so `createServeApp` mounts `workspace-github-prs.ts` on `GET /workspaces/:workspace/github/pr-template` without falling through to Express 404.

### 3.3 TypeScript SDK (`packages/sdk-typescript/src/daemon/`)

- `types.ts`:
  - Add optional `baseRefName?: string` to `DaemonGitHubPullRequest` and widen `state` to `'open' | 'draft' | 'merged' | 'closed'` to match core's `GitHubPullRequest` payload.
  - Add `DaemonGitHubPullRequestTemplate { v: 1; workspaceCwd: string; template: string | null }`.
- `index.ts`: Export `DaemonGitHubPullRequestTemplate`.
- `DaemonClient.ts` (keeping net growth strictly <= 15 lines):
  - Add `draft?: boolean` to `workspaceGitHubCreatePullRequest` options.
  - Add `workspaceGitHubPullRequestTemplate(cwd?: string, sessionId?: string)`.

### 3.4 Web Shell UI (`packages/web-shell/client/components/dialogs/`)

1. **`GitHubPrDetailView.tsx` & `GitHubPrDetailView.module.css`**:
   - Triggered when clicking a PR row body in `GitHubPrsDialog.tsx` (without leaving the dialog or losing the loaded list).
   - Header: Back button (`>= 44px` touch target), `#number`, full multi-line title (`overflow-wrap: anywhere`), primary "Open on GitHub" link button (`>= 44px` touch target), `AutofixPrActionButton`, and optional `extraActions` slot.
   - Metadata section: Open / Draft / Merged / Closed status badge, `headRefName` (and `→ baseRefName` when present), author, relative `updatedAt`, review decision badge, and aggregated CI status badge.
   - Changed files section:
     - Lazily fetches `workspaceGitHubPullRequestFiles(pr.number, gitCwd, gitSessionId)` with cancellation on unmount/PR change and a retry trigger.
     - Displays total changed file count (`files.length + hiddenCount`), PR-wide `+additions / -deletions`, and short 7-char `headSha`.
     - Includes a case-insensitive path filter input (with clear button and match count) when files are present; when `hiddenCount > 0`, the counter and no-match copy are explicitly scoped to the loaded files.
     - Each file row renders a line-change status badge (`+` additions-only, `−` deletions-only, `±` mixed edits, `•` zero line delta—honestly reflecting the fields returned by `gh pr view --json files`), safe-wrapping file path, and `tabular-nums` `+N / -M`.
     - Displays a truncation notice when `hiddenCount > 0`.
     - Handles loading, unavailable (`available: false`), `github_cli_unavailable`, and error states with sanitized plain-text error rendering and a Retry button.
   - Optional `extraSections` slot at the bottom for future Discussion/Verify panels.
   - Keyboard/mobile: focus moves to the Back button when the detail view opens and returns to the originating PR row on Back; each row body and `+ New PR` button expose accessible names containing their visible text.
   - Mobile (`375px`): single-column responsive flow, wrapping action bar, `>= 44px` touch targets on Back and external link buttons, and zero horizontal viewport overflow on long paths.

2. **`GitHubPrsDialog.tsx` & `GitHubPrsDialog.module.css`**:
   - Row body becomes a `<button>` opening `GitHubPrDetailView`; each row retains a dedicated external link `<a aria-label={t('githubPrs.open', { number })} ...>` icon button so both native browser navigation and Tauri desktop opener remain one click away.
   - Adds a top toolbar with a `+ New PR` button when `onCreatePr` is provided and the workspace is a git repository (including the empty-PR state).

3. **`git-pr-create-prompt.ts` & `GitPrCreateForm.tsx` + `GitDialog.tsx` slimming**:
   - `buildPrCreatePrompt`: Uses the discovered repository template inside explicit untrusted-structure fences when provided, and falls back to a concise generic Markdown structure (`## Summary`, `## Changes`, `## Verification`) when no template exists or an older daemon returns 404.
   - `GitPrCreateForm.tsx`: Owns PR form state, branch picker (`BranchSelect`), repository template discovery (`workspaceGitHubPullRequestTemplate` with graceful fallback), Draft PR checkbox, loaded-template subtle hint, and PR submission (`draft: true` only when checked; Draft-specific creation notice; session PR binding).
   - `GitDialog.tsx`: Wires `onCreatePr` from `GitHubPrsContent` to expose the Commit/Create-PR view with the PR form immediately opened, while skipping redundant commit-message auto-generation when entered via `+ New PR`. Existing `initialView="commit"` flows remain unchanged.

4. **Modular i18n (`workspace-prs-s3-messages.ts` & transcript stub)**:
   - Covers all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with CLDR plural rules for Russian and Arabic and Taiwan Traditional vocabulary checks for `zh-TW`.
   - Registered in all 5 locale catalogs and in `packages/web-shell/vite.lib.config.ts` (`TRANSCRIPT_STUBS`).

## 4. Constraints, Security, and Risks

- **File-size ratchet**: `DaemonClient.ts` (>11k lines) and `types.ts` (>6.7k lines) are over the 5,000-line hard limit; net additions must stay well below `+30` lines (targeting `<= 15`). `github-prs.ts` (3,700 lines) stays under `+80` net lines. `GitDialog.tsx` shrinks substantially.
- **Symlink & FIFO safety**: `readGitHubPullRequestTemplate` refuses symlinked directories and files, opens through the shared `openNoFollowWithParentIdentity` helper (leaf `openNoFollow` with its lstat/open/fstat fallback when `O_NOFOLLOW` is unavailable, plus a bounded parent-directory identity re-check closing the intermediate-directory swap window), rejects non-regular files (including writer-fed and writer-less FIFOs) via `fh.stat().isFile()`, bounds reads to 16 KiB on the opened handle, and never exposes host paths on error.
- **Backward compatibility with older daemons**: Calling `GET /pr-template` degrades cleanly to `null` (generic prompt) if the route is unavailable (404/error). Calling `POST /create` omits `draft` when unchecked so older daemons continue to accept normal PR creation.
- **Prompt injection defense**: Repository PR templates come from workspace files; `buildPrCreatePrompt` treats the template strictly as a section skeleton inside explicit boundary delimiters.

## 5. Validation Plan and Acceptance Criteria

- **Core unit tests**: `--draft` flag forwarding/omission; `readGitHubPullRequestTemplate` priority order across all 6 candidate paths, non-repo `null`, empty template skip, 16 KiB byte-cap truncation (including UTF-8 boundary), symlinked file/directory rejection, intermediate directory swapped to a symlink before open rejection, writer-fed and writer-less FIFO handling (no blocking), `fstat().isFile()` rejection of non-regular handles, post-open descriptor-bound read, and best-effort `close` error handling.
- **CLI route tests**: `POST /create` `draft` validation (400 on non-boolean, forwarding `draft: true`, omitting when absent); `GET /pr-template` trusted/untrusted/unknown workspace gates, generation guard 503 before the read and while the read is in flight, managed worktree `cwd`/`sessionId` scoping, and `template` string/`null` payloads.
- **SDK unit tests**: `workspaceGitHubCreatePullRequest` with `draft: true` and `workspaceGitHubPullRequestTemplate` REST routing and query params.
- **Web Shell unit tests**:
  - `workspace-prs-s3-messages.test.ts` (all 5 locales parity, `zh-TW` glyph gate, `ru`/`ar` plurals, `TRANSCRIPT_STUBS` registration).
  - `git-pr-create-prompt.test.ts` (custom repo template vs generic fallback, no hardcoded `QwenLM/qwen-code` template).
  - `GitHubPrDetailView.test.tsx` (metadata states, files loading/filter/truncation/empty/unavailable/error+retry, external link opener, back navigation, slots).
  - `GitHubPrsDialog.test.tsx` (row click opens in-app detail, external icon link preserved, `+ New PR` shortcut).
  - `GitDialog.test.tsx` (Create PR from Pull Requests tab opens form, Draft PR submission + Draft notice, repository template hint & prompt usage, legacy Commit flow preserved).
- **Real environment verification**:
  - Isolated `HOME`/`QWEN_HOME` live `packages/cli/dist/index.js serve` + fake `gh` shim verifying `GET /pr-template`, `POST /create` with `draft: true`, and `GET /prs/:number/files`.
  - Real Playwright Chromium desktop + mobile (`375px`) verification exercising row click → detail view → file filter → back, external link, and `+ New PR` → Draft + template hint, with real Before/After screenshots.
- **Static & budget gates**: `build`, `typecheck`, `eslint --max-warnings=0`, `prettier --check`, `node scripts/ts-file-size-ratchet.mjs`, `check-i18n`, and `packages/web-templates` document renderer bundle build.
