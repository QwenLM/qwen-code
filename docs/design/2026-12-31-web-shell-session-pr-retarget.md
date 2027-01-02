# Web Shell Session PR Retargeting for Stacked PRs

[English](2026-12-31-web-shell-session-pr-retarget.md) | [简体中文](2026-12-31-web-shell-session-pr-retarget.zh-CN.md)

Status: Proposed / In Implementation (2026-12-31)

## Problem Statement

Web Shell already models stacked pull requests (A1–A7), renders stack lineage in
the session details popover, compares stacked layer diffs in the PR detail
console, and offers an upstream-anchored `SessionStackSyncCard` when an upstream
PR merges. However, the PR popovers and action controls leave three gaps around
retargeting:

1. **Downstream blind spot:** `SessionStackSyncCard` is anchored to the upstream
   session header. When inspecting a downstream session's PR popover
   (`SessionDetailsContent`), users cannot see that the upstream PR has merged
   or that the PR still targets a non-trunk stack branch, nor can they trigger
   sync/retarget from the downstream session itself.
2. **Merge safety gap:** `SessionPrActionControls` and `MergePrDialog` do not
   warn when a PR's `baseRefName` targets another open stacked upstream PR
   branch (risking accidental merges into a feature branch instead of the
   default branch) or a merged upstream branch that still needs retargeting.
3. **Missing direct base-change primitive:** Core, Daemon, and SDK expose PR
   merge, auto-merge, update-branch, dismiss-review, review, labels, and state
   mutations, but lack a `change base` (`PATCH /pulls/{number}`) API. When a
   downstream branch is already rebased (or the upstream used a regular merge
   commit, or a PR was opened against the wrong base), users must leave Web
   Shell for GitHub or wake an agent turn just to run `gh pr edit --base`.

## Goals

- Surface known stacked upstream relationships (targeting an open upstream PR
  branch or `upstream-merged-retarget` signals) inside the session PR popover
  (`SessionDetailsContent`) with zero added noise for ordinary PRs, including
  repositories whose default branch is not a common trunk name.
- Add stack-aware guardrails in `MergePrDialog` (warning when targeting an open
  upstream PR branch or a merged upstream branch awaiting retarget, plus a
  lightweight post-merge notice listing known open downstream PRs without
  auto-cascading).
- Provide a unified `RetargetPrDialog` with explicit two-path guidance:
  - **Path A — Sync & retarget via current session (recommended when upstream
    merged):** sends a safe, structured sync prompt to the downstream session so
    the agent checks git status, fetches, rebases onto the new base, verifies,
    and confirms before pushing/retargeting (avoiding squash/rebase-merge
    conflict storms).
  - **Path B — Change GitHub PR base only (direct API):** executes
    `PATCH repos/{owner}/{repo}/pulls/{number}` with `expectedBaseRefName`
    optimistic concurrency verification, refreshing the bound PR sidecar and
    workspace caches immediately afterward.
- Expose a conditional `Retarget…` action in `SessionPrActionControls` (only
  when stacked / awaiting retarget) and a permanent `Change base…` action in the
  maintainer `PrDecisionConsole` / `PrPanelView` for open/draft PRs.

## Non-Goals

- No automatic cascading retargets, automatic rebases, or automatic force-pushes
  when an upstream PR merges. Every git history rewrite and remote base change
  remains explicit and user-confirmed.
- No inline branch picker inside the compact hover popover; all selection and
  confirmation happen inside the dedicated `RetargetPrDialog`.
- No Managed-mode parity for local daemon GitHub write actions (`session_pr_retarget`
  and `workspace_github_pr_retarget` are local-daemon-only, excluded from
  `hostedHarness` and `executionSandbox`).

## Proposed Architecture

### 1. Core GitHub Primitive (`packages/core/src/utils/github-pr-retarget.ts`)

- `trimGitHubRef(raw)` / `isValidGitHubBaseBranchName(raw)`: validate complete
  git branch syntax (`1..255` chars, no ASCII spaces, `~ ^ : ? * [ \`, `..`,
  `@{`, leading `-`/`.`/`/`, trailing `.`/`/`/`.lock`, `//`, `@`, or `HEAD`)
  and reject control characters (`Cc`, `Cf`), lone surrogates (`Cs`), line/paragraph
  separators, and other `Default_Ignorable_Code_Point` characters (zero-width
  fillers, Hangul fillers). Emoji variation selectors (`U+FE0E`/`U+FE0F`)
  immediately following an emoji base, skin-tone modifier, or keycap base
  followed by `U+20E3` remain valid. Only surrounding ASCII
  spaces are padding; non-ASCII edge whitespace and unsafe characters are
  rejected before trimming so two refs cannot collapse into one. Ordinary
  Chinese names, emoji branches, and internal full-width spaces remain valid.
  Merge info, decisions, and retarget share this validator; merge info and
  decisions omit unsafe refs independently, preserving a safe destination.
  An unrepresentable live base or PATCH ref returns `unprocessable`, not a
  base-change conflict or a fabricated confirmation.
- `fetchGitHubPullRequestRetargetInfo(url, cwd, options)`: single bounded
  GraphQL query returning `state`, `title`, `headRefName`, `baseRefName`,
  `defaultBranch`, up to 50 repository branch names (alphabetical with
  `defaultBranch` hoisted first), `branchesTruncated`, `viewerLogin`, and
  `viewerCanUpdate`; GraphQL errors are typed first and message-matched as a
  fallback.
- `retargetGitHubPullRequestBase(url, cwd, options)`:
  - Validates URL, `cwd`, `baseBranch`, `expectedBaseRefName`, and rejects
    no-op changes (`baseBranch === expectedBaseRefName`).
  - Performs a live GraphQL pre-check (`state`, `headRefName`, `baseRefName`,
    `isCrossRepository`) before calling REST `PATCH` because GitHub's
    `PATCH /pulls/{number}` does not accept an atomic `expected_base` field:
    - Non-open PRs fail with `unprocessable`.
    - Mismatched live `baseRefName !== expectedBaseRefName` fails with
      `base_mismatch` (mapped to HTTP `409` / `pr_base_mismatch`).
    - Same-repository `baseBranch === liveHeadRefName` fails with `invalid_input`.
  - Executes `gh api --method PATCH ... repos/{owner}/{repo}/pulls/{number} -f base=<baseBranch>`
    via `execFile` (no shell interpolation) and returns the confirmed
    `previousBaseRefName` and `baseRefName`.

### 2. Daemon Capabilities, Routes & Ownership

Two new conditional capabilities (`since: 'v1'`), both gated on
`toggles.hostedHarness !== true`, suppressed in `EXECUTION_SANDBOX_SUPPRESSED_FEATURES`,
and marked `NO_MANAGED_EQUIVALENT` in `capability-parity.ts`:

- **`session_pr_retarget`** — selected-runtime, trusted-workspace, session-bound
  PR routes (`packages/serve/src/routes/session-pr-retarget-route.ts`):
  - `GET /workspaces/:workspace/session/:id/prs/:number/retarget-info`
  - `POST /workspaces/:workspace/session/:id/prs/:number/retarget`
  - Enforces trusted workspace, bound non-terminal GitHub PR lookup, host
    allowlist, generation guard before branching on GitHub outcomes, abort scope,
    read-response headers before validation, and `deps.mutate({ strict: true })`
    on `POST`. Every retarget attempt invalidates the selected workspace's PR
    caches even when the head SHA stays the same. The route then attempts to
    refresh the bound PR sidecar and returns the refreshed `pr` when available.
- **`workspace_github_pr_retarget`** — selected-runtime, trusted-workspace,
  workspace-scoped PR routes (`packages/serve/src/routes/workspace-github-pr-retarget.ts`):
  - `GET /workspaces/:workspace/github/prs/:number/retarget-info`
  - `POST /workspaces/:workspace/github/prs/:number/retarget`
  - Enforces trusted workspace, `resolveWorkspacePullRequestUrl`, selector host
    allowlist, generation guard, abort scope, and `deps.mutate({ strict: true })`
    on `POST`. Invokes `onPrMutated` (invalidating decision, list, discussion,
    and file-diff caches) for every retarget outcome.

### 3. Protocol & SDK (`packages/sdk-protocol`, `packages/sdk-typescript`)

- Export `SESSION_PR_RETARGET_CAPABILITY` and
  `WORKSPACE_GITHUB_PR_RETARGET_CAPABILITY`.
- Add runtime guard `isDaemonSessionPrRetargetInfo` in `packages/sdk-protocol`.
- Add session-scoped SDK methods (`getSessionPrRetargetInfo`,
  `retargetSessionPr`) on `WorkspaceHandle` and workspace-scoped helpers
  (`getWorkspaceGitHubPrRetargetInfo`, `retargetWorkspaceGitHubPr`).

### 4. Web Shell UI & Stack Context

- **`session-pr-stack-context.ts`**:
  - `StackSyncFollowUpContext` passes `App.tsx`'s `sendStackSyncFollowUp` to
    nested session popovers without prop drilling.
  - `deriveSessionPrStackRetargetContext(sessions, session, pr)` reuses
    `session-stack-lifecycle.ts` and `session-stack.ts` to derive:
    `isStackedTarget`, `needsRetargetAfterUpstreamMerge`,
    `targetsOpenUpstreamPr`, `upstreamSession`, `upstreamPr`,
    `recommendedBaseBranch`, `syncFollowUpPrompt`, and `downstreamOpenPrs`.
    Only PRs with a known upstream PR relationship are flagged as stacked; no
    hard-coded default-branch name heuristic is used. The derivation accepts an
    optional resolved repository default branch (string or options object) and
    treats it as trunk, falling back to the shared name list only when no
    default branch is available. Branch-name fallback matching honors the shared
    trunk exclusion, deterministic tie-breaks, and explicit cleared dependency
    marker rules (`dependsOnPrsUpdatedAt`), so ordinary PRs and explicitly
    cleared stacks are never revived as stacked targets.
  - Each popover PR row memoizes its stack context by catalog, session,
    displayed PR and default-branch resolution. Session popovers prefetch
    `retarget-info` through retarget handlers or the workspace route only when
    `session_pr_retarget` is advertised (read-only GETs also run for read-only
    and archived views), and suppress cues while the request is pending or
    after it fails. Daemons without `session_pr_retarget` keep the degraded
    session-sync path by falling back to shared trunk safety plus name-based
    inference only for conventional feature branches (`feat/`, `fix/`, etc.),
    so custom default branches such as `stable`, `production`, or `release/1.0`
    are not misclassified as stack layers. When the resolved default branch is
    known and a PR targets a different branch without any local upstream
    session (cold catalog), derivation still emits a generic
    `targetsNonDefaultBranch` relationship so the merge guardrail and popover
    hint remain available. The decision console and right panel use
    `decision.defaultBranch` first and hide cues while the initial fallback
    `retarget-info` request is pending. If it fails or returns no default,
    retain the old-daemon open-upstream warning, never infer a merged upstream,
    and retry once when the merge dialog is open. Opening Change base uses
    the dialog's live read instead of firing a second background request.
    Both entry points ignore late responses for a previous PR or superseded
    request. A successful read replaces the fallback and selects the recovered
    recommendation before the repository default. Console/panel derivation
    remembers recently observed workspace sessions (bounded LRU that ignores
    PR-less entries) so an archived or evicted upstream session still
    contributes its PR edge instead of silently dropping the merge guardrail.
  - `sendStackSyncFollowUp` locates the target by workspace and session ID: the
    active session submits through the normal prompt flow, while other sessions
    call `/send` with the explicit target workspace (including cross-workspace
    popovers), avoiding self-send refusals and wrong-workspace delivery.
    Sync leaves the editor draft untouched. It reports success only after the
    daemon accepts the prompt or the active session queues it. Refusal,
    delivery-unknown (admission started but outcome lost), and accepted are
    distinct outcomes. Only pre-dispatch refusals and explicit rejections are
    retryable. A lost or mismatched acknowledgement, including an ambiguous
    downstream `409`, is unknown. The overview retains this receipt and exposes
    an explicit Close acknowledgement that clears it before allowing another
    confirmation. The sync card asks the user to check the session and hides
    confirmation until they explicitly click Close and reopen it. Escape or
    clicking outside does not clear the warning. A result arriving while closed
    appears on the next open.
  - The interactive entry supplies cached session pages through
    `StackCatalogSessionsContext` using `peekSessionCatalogWorkspaceSessions`
    and `subscribeCatalog`, so opening a popover never mints a new query key or
    triggers extra session-list requests, while `session-pr-stack-context.ts`
    stays free of daemon-facing value imports for the managed-host bundle.
- **`SessionPrStackHint.tsx` & `SessionPrActionControls.tsx`**:
  - Renders compact upstream-merged / open-upstream cues when a known upstream
    PR relationship exists, and a generic non-default-base cue when the
    resolved default branch is known but the upstream session is unavailable
    (ordinary PRs targeting the default branch still return `null`).
  - Conditionally exposes `Retarget…` only when stacked or awaiting retarget
    (and either API retarget or session sync follow-up is available).
  - Keeps the hover popover open while `RetargetPrDialog` is active via
    `data-web-shell-session-pr-action-open="true"`.
- **`RetargetPrDialog.tsx`**:
  - Supports two modes when session sync is available:
    1. **Sync & retarget in session** (default when `needsRetargetAfterUpstreamMerge`
       is true): previews and dispatches a safe rebase + retarget prompt to the
       target session; works even against older daemons without
       `session_pr_retarget`. The sync target is derived independently from the
       known upstream PR relationship (never from the direct-mode branch
       dropdown) and is preserved even when the fetched branch list is
       truncated; open-upstream PRs without a merged target branch show no
       sync prompt and disable dispatch. Programmatic sync prompts
       stay out of the user's input history. Unsafe shell-looking refs
       are dropped from prompts rather than escaped. When live `retarget-info`
       is supported, submit waits for the live check, blocks terminal PRs, and
       shows a “no sync needed” notice if the live base no longer targets the
       upstream branch; delivery-unknown disables retry until the dialog is
       reopened. If the catalog loses the upstream relationship or its target
       branch, the dialog removes the preview and disables sync. A direct
       change already in flight can finish.
    2. **Change GitHub PR base only** (direct API): lets users select from
       recommended/fetched branches or enter a custom branch name when truncated,
       warns explicitly that local commits are not rebased, enforces
       `expectedBaseRefName`, and recovers cleanly on `409 pr_base_mismatch`.
  - Opening the dialog always issues a fresh `retarget-info` request (so a
    popover prefetch plus dialog open may make two requests); the displayed
    base and submitted `expectedBaseRefName` come from that live response.
    An open response with an empty `baseRefName` becomes a load error. A 409
    conflict disables both direct and sync submissions until the user reloads,
    retains the selected branch across that reload, and clears the selection
    if the branch is no longer in the candidate list.
  - Both sync prompt builders share one safe order: check `git status` and fetch
    → rebase locally → run targeted checks (stop on conflicts/failures) → stop
    and wait for explicit human confirmation → only then push and change the
    specified PR base. Footer actions keep a 44px touch target on mobile.
- **`MergePrDialog.tsx`**:
  - Displays a stack guardrail warning when merging into an open upstream PR
    branch, a merged upstream branch, or a resolved non-default base branch
    with no local upstream session; when a concrete upstream PR is known it
    takes precedence over the generic non-default-base warning. A quick link
    opens `RetargetPrDialog` when available.
  - After merging a PR that has known open downstream PRs in the workspace
    catalog, reports a concise non-blocking notice listing those downstream PRs.
- **`PrDecisionConsole.tsx` & `PrPanelView.tsx`**:
  - When `workspace_github_pr_retarget` is advertised, the PR is open/draft, and
    the viewer has write permission, exposes `Change base…` opening
    `RetargetPrDialog` in direct API mode. Read-only viewers never see the
    mutating entry.
  - After a successful retarget, reloads decision/diff data and refetches the
    files list: the detail view invalidates and refetches only for diff-changing
    mutations (retarget / update-branch) while still refreshing the parent PR
    list for every mutation, and the right panel reloads both ready and
    in-flight file requests so a pre-retarget response cannot overwrite the new
    base diff.
  - Both surfaces also derive the same stack context from the workspace session
    catalog for `MergePrDialog`, so open-upstream / upstream-merged guardrails
    and the shortcut into retargeting are never inert outside session popovers.

## Design Decisions & Constraints

- **Why live pre-check instead of blind `PATCH`?** GitHub's REST update-PR
  endpoint lacks an `expected_base` field. Checking live `baseRefName` right
  before `PATCH` prevents silently overwriting an automatic GitHub retarget
  (e.g. triggered by upstream branch deletion) or a concurrent maintainer edit.
- **Why default to session sync on `upstream-merged-retarget`?** Repositories
  using squash or rebase merges (including `QwenLM/qwen-code`) rewrite commit
  SHAs on merge; changing only the GitHub base without rebasing causes immediate
  conflicts and duplicate diffs.
- **Bundle & file-size hygiene:**
  - All new i18n strings live in `session-stack-lifecycle-messages.ts` across
    all 6 locales (`en`, `zh`, `zh-TW`, `ja`, `ru`, `ar`), which already has a
    transcript stub in `vite.lib.config.ts` (`0 B` export HTML renderer impact).
  - New logic lives in sibling modules (`github-pr-retarget.ts`,
    `session-pr-retarget-route.ts`, `workspace-github-pr-retarget.ts`,
    `session-pr-stack-context.ts`, `SessionPrStackHint.tsx`,
    `RetargetPrDialog.tsx`) to keep edits in large existing files minimal.

## Validation Plan & Acceptance Criteria

1. **Core unit tests** (`github-pr-retarget.test.ts`): branch name validation,
   GraphQL retarget-info parsing & default-branch hoisting, `base_mismatch`
   detection, same-repo `head === base` rejection, non-open rejection, and
   `PATCH` argument safety.
2. **Serve route & contract tests** (`session-pr-retarget-route.test.ts`,
   `workspace-github-pr-retarget.test.ts`, `capabilities-docs-contract.test.ts`,
   `capability-parity.test.ts`, `server.capability-registry.test.ts`,
   `rest-integration-docs-contract.test.ts`, `execution-sandbox/guards.test.ts`):
   trusted workspace enforcement, strict mutation, host allowlist, 409
   `pr_base_mismatch`, sidecar refresh & cache invalidation, and capability
   advertisement/exclusion invariants.
3. **SDK & Web Shell tests** (`RetargetPrDialog.test.tsx`,
   `session-pr-stack-context.test.ts`, `SessionStackSyncCard.test.tsx`,
   `GitHubPrDetailViewContent.files-reload.test.tsx`,
   `PrPanelView.retarget.test.tsx`, `SessionPrActionControls` / `MergePrDialog` /
   `PrDecisionConsole` / `i18n.stack.test.ts`):
   - Ordinary PRs — including repositories whose default branch is not a common
     trunk name (`stable`) or have a merged trunk-headed fork PR — show no extra
     stack noise or `Retarget…` button; cleared dependency declarations stay
     clear.
   - Stacked / `upstream-merged-retarget` PRs show base cues, `Retarget…`,
     default to safe session sync when upstream merged, keep the real merged
     base when the branch list is truncated, block sync while the live check is
     pending or the PR is terminal, and stop asking for sync when live base
     already moved off the upstream branch. Direct base change supports
     `expectedBaseRefName` + 409 recovery.
   - Session sync dispatches the current session through the normal prompt flow
     and includes the explicit workspace for cross-workspace targets. Verify
     draft preservation during queuing and delayed preparation, refusal feedback,
     and disabled sync after catalog eviction or explicit dependency removal.
   - Both sync prompts order local rebase → checks → explicit confirmation →
     push/retarget, and footer buttons meet mobile touch targets.
   - `MergePrDialog` warns when targeting an open or merged upstream branch and
     lists open downstream PRs after a successful merge from the session popover,
     decision console, or right panel. Toggling auto-merge skips this notice.
   - `PrDecisionConsole` and `PrPanelView` show `Change base…` only when
     `workspace_github_pr_retarget` is advertised and the viewer can write, and
     both reload file lists (discarding in-flight stale responses) after
     retarget succeeds.
4. **Full build, typecheck, lint, and real local daemon verification** against
   a real `qwen serve` instance with a fake `gh` shim verifying live HTTP
   `GET /retarget-info`, `POST /retarget`, `409 pr_base_mismatch`, and
   `session_pr_retarget` / `workspace_github_pr_retarget` capabilities end to end.
