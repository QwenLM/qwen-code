# Managed Workspace Git: read-only v1

[English](managed-workspace-git.md) | [简体中文](managed-workspace-git.zh-CN.md)

G0 · 2026-12-27 · Proposed, interfaces frozen for parallel PRs; not shipped.

## Scope and precedent

Show the current branch, status, working tree versus HEAD (including untracked files), per-file hunks and HEAD history for a Managed Workspace or Session. No clone, network Git, branch switching, index or repository writes. Credential management is separate.

Under `packages/serve/src/routes/`, `workspace-git.ts`, `workspace-git-diff.ts` and `workspace-git-log.ts` serve GET `/workspace/git` and `/workspaces/:workspace/git` for status; append `/diff`, `/diff/file` or `/log` for the other reads. Reuse their data, not their runtime selection, caches or HTTP handlers. Managed must authorize the selection before running Git where the files live.

## Frozen read contract

POST `/api/agent/web-shell/v1/workspaces/git/read` with JSON `Locator & Query`; HTTP 200 returns `Result` directly. Example: `{"sessionId":"s1","operation":"diffFile","path":"src/a.ts"}`. The following are structural contracts, not a new shared package. Import daemon types **type-only** from `@qwen-code/sdk/daemon` (definitions in `packages/sdk-typescript/src/daemon/types.ts`).

```ts
type Locator =
  | { sessionId: string }
  | { workspaceId: string; cwdRelative: string };
type Query =
  | { operation: 'status' }
  | { operation: 'diff' }
  | { operation: 'diffFile'; path: string }
  | { operation: 'log'; skip?: number; limit?: number };
type Public<T> = Omit<T, 'workspaceCwd' | 'worktreeSupported'>;
type Result =
  | { operation: 'status'; data: Public<DaemonWorkspaceGitStatus> }
  | { operation: 'diff'; data: Public<DaemonWorkspaceGitDiff> }
  | { operation: 'diffFile'; data: Public<DaemonWorkspaceGitDiffHunks> }
  | { operation: 'log'; data: Public<DaemonGitLog> };
type GitReader = (repoRoot: string, query: Query) => Promise<Result>;
```

- Exactly one locator (`.` for workspace root); reject unknown, mixed, null or operation-inapplicable fields. `path` is a nonempty literal repo-relative slash path; reject absolute/drive paths, backslashes, NUL, empty, `.` or `..` segments and symlink escapes. Log integers: `skip` 0–10000 (default 0), `limit` 1–200 (default 50); advance by returned entries while `hasMore` and within bounds.
- Match the operation. Status `v: 2`: require `branch`, `detached`, `hasHead`, `staged`, `unstaged`, `untracked`, `conflicted`; detached shows short SHA. Others `v: 1`: retain SDK totals, `hiddenCount`, truncation and pagination semantics. Unborn: named branch, `hasHead:false`, unavailable diff and log. Unavailable means `available:false`, empty arrays, zero totals and `hasMore:false` where applicable; also use for unchanged/binary hunks. Never turn failures into clean results.
- HTTP failures use `{error:{code,message}}` plus existing trace metadata. Preserve Managed auth, feature and scope errors (including 404 `session_not_found`, 409 `workspace_file_scope_changed`). New mapping: 400 `invalid_request`; 409 `workspace_git_unsupported` (storage/capability), `workspace_git_scope_invalid` (invalid checkout), `workspace_git_not_repository` (ordinary non-repo); 502 `workspace_git_unavailable` (execution, timeout, overflow, malformed reply); 503 `workspace_files_busy`. No raw stderr, absolute host metadata or credentials in diagnostics.

## A — shared reader

`packages/serve/src/workspace-git-read.ts` exports `Query`, `Result`, `GitReader`, `readWorkspaceGit: GitReader`. Input is a verified absolute checkout root, never a locator. Reject with `Error` carrying `code` (`invalid_request`, `workspace_git_not_repository`, `workspace_git_unavailable`). Reuse `packages/core/src/utils/gitDiff.ts` (`getGitWorkingTreeStatus`, `fetchGitDiff`, `fetchGitDiffHunksForFile`, `fetchGitLog`) and daemon projections where safe; otherwise reuse parsers with guarded execution. No daemon startup or route changes.

Use fixed argv, literal paths, bounded reads and a clean environment; disable optional locks, prompts, lazy fetch, external diff, textconv, hooks and executable filters. Reject unsafe configurations rather than executing helpers. Never read reserved `.qwen-managed-worktrees` content from the parent checkout. No secrets or credential lookup.

## B — authorization and worker

Under `packages/managed-agent-server/`, add `server` API `ManagedWorkspaceGitController` → `persistence` `WorkspaceFileStore.git(String tenant, String actor, Locator locator, Map<String,Object> query)` returning `Map<String,Object>` (`Result`). Use `TenantContext`, validate strictly, mirror `github` transport, **not** `ManagedGitHubPrService.buildWorkerAuth`. B owns `contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json` and regenerated Web Shell `generated/managed-agent-api.ts`.

- Use `readScope(tenant, actor, locator, true)` before and after I/O outside transactions. Workspace uses `resolveForReader`; Session uses persisted binding, owner visibility, `canCreate`, generation and SSH access checks. Compare binding, revisions, mount, fence and identities; discard stale results. Preserve `JdbcSessionWorktreeStore.descriptor` and `requireReady`, prefix, digest, revision and device/inode checks via `sessionFileScope`. Missing expected descriptor, stale, moved or unverified worktree: refuse, never retry as workspace.
- Extend `LocalWorkspaceFiles` / `WorkspaceFileProcess` for `LOCAL`, `SshWorkspaceFiles` for `SSH_LOCAL`. Require `workspaceGit: 1`; keep existing probe identity/marker envelope, add `git: {protocolVersion:1,...query}` mutually exclusive with other operations. Reply `{qwenVersion,git:{protocolVersion:1,...result}}` or `git:{protocolVersion:1,error:{code}}` inside the same envelope. Validate version, shape, operation and allowed codes; strip transport fields. Bound exchange to 30 s and 2 MiB output. No SSH-to-local fallback.
- `packages/serve/src/managed-workspace-git.ts` exports `runManagedWorkspaceGit(root: string, cwdRelative: string, rawRequest: unknown, expected: {device:string; inode:string}, sessionScope: SessionWorkspaceFileScope | undefined, read: GitReader): Promise<Record<string, unknown>>` returning the inner `git` object. Declare compatible types locally until integration. Follow `managed-workspace-github.ts` for `workspaceFileDirectories`, recheck identity after reading. Discover only inside the authorized root; for a worktree require that exact checkout and verified Git metadata linkage, never ascend to parent. Reject external gitdirs/common dirs, alternates and reserved paths except verified worktree linkage. Pass only checkout root and validated query to `read`.

## C — Managed UI

Paths here and in D are under `packages/web-shell/client/components/managed/`. Export `Locator`, `Query`, `Result` in `managed-workspace-git.ts`; add `JavaManagedAgentClient.readWorkspaceGit(request: Locator & Query, signal?: AbortSignal): Promise<Result>` in `java-managed-agent-client.ts` using `post`. Export `ManagedWorkspaceGitDialog({client, locator, onClose})` in `ManagedWorkspaceGitDialog.tsx`; props are `Pick<JavaManagedAgentClient, 'readWorkspaceGit'>`, `Locator`, `() => void` respectively.

Use `../changes/GitDiffHunks.tsx`, not the write-capable `GitDialog`. No daemon runtime imports, credential calls or absolute cwd. Show counts, branch, file list, hunks, paged history, loading, empty, truncated and error states. Render untrusted text safely. Abort and discard stale responses on selection change/close; never substitute a workspace for a failed Session.

## D — Git HTTPS credentials

Export `ManagedGitCredentialsDialog({client, workspaceId, onClose})` in `ManagedGitCredentialsDialog.tsx`; props are `Pick<JavaManagedAgentClient, 'getWorkspaceGitHubCredentialStatus' | 'setWorkspaceGitHubCredential'>`, `string`, `() => void`. Reuse the credential controls from `ManagedGitHubPrsDialog.tsx`. First round covers GitHub HTTPS hosts supported by the existing store only, not arbitrary providers. Explain that changing the token also affects GitHub PRs.

Reuse POST `/api/agent/web-shell/v1/workspaces/github/credentials/` + `status` (reader, `{workspaceId}`) or `set` (operator, `{workspaceId,token,host?}` for save/rotate or `{workspaceId,clear:true}`). Both return `ManagedWorkspaceGitHubCredentialStatus` (`workspaceId`, `configured`, `source`, `host?`, `localGhFallbackEnabled`). Keep encrypted `JdbcWorkspaceGitHubCredentialStore` precedence `workspace` → `channel` → `local_gh` → `none`; clearing removes only the workspace override. Fallback is not a saved HTTPS token. Preserve host validation and existing errors. Never echo, persist in browser storage, log or forward tokens to Git reads; reset input on submit, switch and close.

## Integration and acceptance

A/B/C/D each branch from G0, build alone, and import no sibling changes. Test doubles only in tests. B must not advertise support before wiring; missing capability returns unsupported. Only integration replaces B's local types with A's, binds `readWorkspaceGit` in `packages/serve/src/managed-runtime-bootstrap.ts`, verifies SSH markers before/after, advertises capability and mounts C/D in the Managed host. No dummy reader, fabricated success or dormant mock service.

- A: real repos, daemon parity, detached/unborn, mixed changes, binary, rename, truncation, pagination, unsafe paths and unchanged index/refs.
- B: both transports, strict envelopes, denied access before dispatch, mismatched scope after dispatch, removed worktree under a valid parent, old worker, timeout and oversized output. Assert no `auth`.
- C/D: component and request tests for exact bodies, stale responses, keyboard access, no daemon traffic, reader/operator separation, rotation, clearing, fallback and redaction.
- Each PR runs affected tests and repository build/typecheck or applicable Java module checks. Integration runs both stacks against real `LOCAL` and `SSH_LOCAL` checkouts with distinct Session branches, with and without credentials; require identical reads, refusal after worktree removal, no outbound Git traffic and unchanged daemon behavior.
