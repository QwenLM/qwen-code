# Managed Workspace Git: read-only v1

[English](managed-workspace-git.md) | [简体中文](managed-workspace-git.zh-CN.md)

2026-12-27 · Proposed in [#22682](https://github.com/QwenLM/qwen-code/pull/22682), not yet shipped. G0 is the design baseline for the four parallel PRs. It freezes the HTTP and worker protocols, checkout isolation and credential boundaries. Internal signatures are implementation guidance.

## Scope and precedent

Users need to inspect the selected Managed Workspace or Session without seeing its parent checkout or supplying credentials. A–C show the current branch, status, working tree versus HEAD (including untracked files), per-file hunks and HEAD history. Git reads never clone, contact a remote, switch branches or write the index or repository. D also provides a separate dialog to manage the existing Workspace GitHub token. It only writes credential settings.

Under `packages/serve/src/routes/`, `workspace-git.ts`, `workspace-git-diff.ts` and `workspace-git-log.ts` serve GET `/workspace/git` and `/workspaces/:workspace/git` for status. Append `/diff`, `/diff/file` or `/log` for the other reads.

Those handlers select a daemon runtime and use its local state. Managed must authorize the tenant and actor against a persisted binding, and the checkout may be on an SSH host. A single POST follows the Managed file API and lets all four operations share the same scope checks. A dedicated `git` worker request runs where the files live without starting a daemon, sharing its caches or inheriting GitHub authentication.

## Frozen read contract

POST `/api/agent/web-shell/v1/workspaces/git/read` with JSON `Locator & Query`, for example `{"sessionId":"s1","operation":"diffFile","path":"src/a.ts"}`. HTTP 200 returns `Result` directly. Use structural types without a new shared package. Import daemon types **type-only** from `@qwen-code/sdk/daemon` (definitions in `packages/sdk-typescript/src/daemon/types.ts`).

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
type Status = Pick<
  DaemonWorkspaceGitStatus,
  'hasUpstream' | 'ahead' | 'behind' | 'stashCount' | 'operation' | 'computedAt'
> & {
  v: 2;
  branch: string;
  detached: boolean;
  hasHead: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
};
type Result =
  | { operation: 'status'; data: Status }
  | { operation: 'diff'; data: Public<DaemonWorkspaceGitDiff> }
  | { operation: 'diffFile'; data: Public<DaemonWorkspaceGitDiffHunks> }
  | { operation: 'log'; data: Public<DaemonGitLog> };
type GitReader = (repoRoot: string, query: Query) => Promise<Result>;
```

- Exactly one locator (`.` for workspace root); reject unknown, mixed, null or operation-inapplicable fields. `path` is a nonempty literal repo-relative slash path of at most 1024 UTF-16 code units. Reject absolute/drive paths, backslashes, control characters, empty, `.` or `..` segments and symlink escapes. Log integers: `skip` 0–10000 (default 0), `limit` 1–200 (default 50); advance by returned entries while `hasMore` and within bounds.
- Match the requested operation. Managed reuses SDK data shapes with the following rules. For an authorized ordinary directory with no repository, `status`, `diff`, `diffFile` and `log` all return HTTP 409 `workspace_git_not_repository`. This lets the UI distinguish a non-repository from a valid checkout with no diff. Never return `branch:null` or `available:false` for a non-repository. A missing expected Session worktree is a scope failure.
- Successful `status` requires `v: 2`, a nonempty branch name or detached short SHA, `detached`, `hasHead` and all four counts. Only the six fields selected by `Pick` are optional. Omit them when unknown and reject extra fields.
- Other successes use `v: 1` with SDK totals, `hiddenCount`, truncation and pagination. Within a valid repository, an unborn HEAD yields a named branch with `hasHead:false` and unavailable `diff`, `diffFile` and `log`. During a merge, rebase, cherry-pick or revert in progress, `diff` and `diffFile` are unavailable as in the daemon. Unchanged, binary and rename-only files have unavailable hunks. Unavailable results use `available:false`, empty arrays, zero totals and `hasMore:false` where applicable. Never turn execution failures into successful responses.
- HTTP failures use `{error:{code,message}}` plus existing trace metadata. Preserve Managed auth, feature and scope errors (including 404 `session_not_found`, 409 `workspace_file_scope_changed`). New mapping: 400 `invalid_request`; 409 `workspace_git_unsupported` (storage/capability), `workspace_git_scope_invalid` (invalid checkout), `workspace_git_not_repository` (ordinary non-repo); 502 `workspace_git_unavailable` (execution, timeout, overflow, malformed reply); 503 `workspace_files_busy`. No raw stderr, absolute host metadata or credentials in diagnostics.

## A — shared reader

`packages/serve/src/workspace-git-read.ts` exports `Query`, `Result`, `GitReader`, `readWorkspaceGit: GitReader`. Input is a verified absolute checkout root, never a locator. Reject with `Error` carrying `code` (`invalid_request`, `workspace_git_not_repository`, `workspace_git_unavailable`). Reuse `packages/core/src/utils/gitDiff.ts` (`getGitWorkingTreeStatus`, `fetchGitDiff`, `fetchGitDiffHunksForFile`, `fetchGitLog`) and daemon projections where safe; otherwise reuse parsers with guarded execution. No daemon startup or route changes.

Use fixed argv, literal paths, bounded reads and a clean environment; disable optional locks, prompts, lazy fetch, external diff, textconv, hooks and executable filters. Reject unsafe configurations rather than executing helpers. Never read reserved `.qwen-managed-worktrees` content from the parent checkout. No secrets or credential lookup.

`diffFile` accepts only the current `path`. Resolve renames inside the verified checkout using the same detection as `diff`. Apply the shared `workspaceFilePath` grammar to both `path` and the derived `oldPath`, also rejecting `.` and drive prefixes. This excludes control characters, backslashes and private segments (`.git`, `.qwen-child-workspaces`, `.qwen-managed-*`) at any depth. If the source is invalid, count the rename in `hiddenCount` and return unavailable hunks for the destination. Otherwise pass both literal paths after `git diff -M HEAD --`. Restricting Git to the new path alone makes the whole file appear added. Return only the requested file’s hunks.

Check the source index against core’s 64 MiB limit before copying it. Bound the copy to the checked size and preserve the original timestamp to the second. Return `workspace_git_unavailable` for oversized or active split indexes, since Git can refresh shared index timestamps even with optional locks disabled.

## B — authorization and worker

Under `packages/managed-agent-server/`, add `server` API `ManagedWorkspaceGitController` → `persistence` `WorkspaceFileStore.git(String tenant, String actor, Locator locator, Map<String,Object> query)` returning `Map<String,Object>` (`Result`). Use `TenantContext`, validate strictly, mirror `github` transport, **not** `ManagedGitHubPrService.buildWorkerAuth`. B owns `contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json` and regenerated Web Shell `generated/managed-agent-api.ts`.

- Use `readScope(tenant, actor, locator, true)` before and after I/O outside transactions. Workspace uses `resolveForReader`; Session uses persisted binding, owner visibility, `canCreate`, generation and SSH access checks. Compare binding, revisions, mount, fence and identities; discard stale results. Preserve `JdbcSessionWorktreeStore.descriptor` and `requireReady`, prefix, digest, revision and device/inode checks via `sessionFileScope`. Missing expected descriptor, stale, moved or unverified worktree: refuse, never retry as workspace.
- Extend `LocalWorkspaceFiles` / `WorkspaceFileProcess` for `LOCAL`, `SshWorkspaceFiles` for `SSH_LOCAL`. Require `workspaceGit: 1`; keep existing probe identity/marker envelope, add `git: {protocolVersion:1,...query}` mutually exclusive with other operations. Reply `{qwenVersion,git:{protocolVersion:1,...result}}` or `git:{protocolVersion:1,error:{code}}` inside the same envelope. Validate version, shape, operation and allowed codes; strip transport fields. Bound exchange to 30 s and 2 MiB output. No SSH-to-local fallback.
- `packages/serve/src/managed-workspace-git.ts` exports `runManagedWorkspaceGit(root: string, cwdRelative: string, rawRequest: unknown, expected: {device:string; inode:string}, sessionScope: SessionWorkspaceFileScope | undefined, read: GitReader): Promise<Record<string, unknown>>` returning the inner `git` object. Declare compatible types locally until integration. Follow `managed-workspace-github.ts` for `workspaceFileDirectories`, recheck identity after reading. Discover only inside the authorized root; for a worktree require that exact checkout and verified Git metadata linkage, never ascend to parent. Reject external gitdirs/common dirs, alternates and reserved paths except verified worktree linkage. Pass only checkout root and validated query to `read`.
- Decode each Git worker reply as one UTF-8 JSON object. Reject duplicate keys at any depth and trailing values. Apply the same path rules to `diff` entries (`path` and `oldPath`) and `diffFile` requests. Invalid worker data returns `502 workspace_git_unavailable`. Invalid requests return `400 invalid_request`.
- Before and after a read, walk the entire common Git directory, including logs and worktree metadata. Reject symlinks and special files. Compare paths and metadata signatures, except for regular `sharedindex.*` files, the `worktrees` container, sibling worktrees and, for a linked checkout, the main index and its HEAD log. Require worktree pointers to resolve to their canonical paths.
- Count directory depth from the common Git directory at level 0. Each pass permits 32 levels and 20,000 entries. Descendants of `lfs/objects` and submodule object stores under `modules/` share a separate 100,000-entry limit so large caches do not consume the main allowance. Both limits include files and directories. Apply the same depth and identity checks to the caches. On overflow, discard the result and return `502 workspace_git_unavailable`.

## C — Managed UI

Paths here and in D are under `packages/web-shell/client/components/managed/`. Export `Locator`, `Query`, `Result` in `managed-workspace-git.ts`; add `JavaManagedAgentClient.readWorkspaceGit(request: Locator & Query, signal?: AbortSignal): Promise<Result>` in `java-managed-agent-client.ts` using `post`. Export `ManagedWorkspaceGitDialog({client, locator, onClose})` in `ManagedWorkspaceGitDialog.tsx`; props are `Pick<JavaManagedAgentClient, 'readWorkspaceGit'>`, `Locator`, `() => void` respectively.

Use `../changes/GitDiffHunks.tsx`, not the write-capable `GitDialog`. No daemon runtime imports, credential calls or absolute cwd. Show counts, branch, file list, hunks, paged history, loading, empty, truncated and error states. Render untrusted text safely. Abort and discard stale responses on selection change/close; never substitute a workspace for a failed Session.

## D — Git HTTPS credentials

Export `ManagedGitCredentialsDialog({client, workspaceId, onClose})` in `ManagedGitCredentialsDialog.tsx`; props are `Pick<JavaManagedAgentClient, 'getWorkspaceGitHubCredentialStatus' | 'setWorkspaceGitHubCredential'>`, `string`, `() => void`. Reuse the credential controls from `ManagedGitHubPrsDialog.tsx`. First round covers GitHub HTTPS hosts supported by the existing store only, not arbitrary providers. Explain that changing the token also affects GitHub PRs.

Reuse POST `/api/agent/web-shell/v1/workspaces/github/credentials/` + `status` (reader, `{workspaceId}`) or `set` (operator, `{workspaceId,token,host?}` for save/rotate or `{workspaceId,clear:true}`). Both return `ManagedWorkspaceGitHubCredentialStatus` (`workspaceId`, `configured`, `source`, `host?`, `localGhFallbackEnabled`). Keep encrypted `JdbcWorkspaceGitHubCredentialStore` precedence `workspace` → `channel` → `local_gh` → `none`; clearing removes only the workspace override. Fallback is not a saved HTTPS token. Preserve host validation and existing errors. Never echo, persist in browser storage, log or forward tokens to Git reads; reset input on submit, switch and close.

## Integration and acceptance

The main risk is drift between independently built readers, validators and UI types. At integration, compare the same requests and expected responses across the reader, both transports, OpenAPI and the Web Shell client.

A/B/C/D each branch from G0, build alone, and import no sibling changes. Test doubles only in tests. B must not advertise support before wiring; missing capability returns unsupported. Only integration replaces B's local types with A's, binds `readWorkspaceGit` in `packages/serve/src/managed-runtime-bootstrap.ts`, verifies SSH markers before/after, advertises capability and mounts C/D in the Managed host. No dummy reader, fabricated success or dormant mock service.

- A covers real repos, daemon parity where specified, detached/unborn HEAD, mixed changes, binary files, truncation, pagination, unsafe paths and unchanged index/refs. For a pure rename, `diff` lists the file and `diffFile` returns `available:false` and `hunks:[]`. For a detected rename with one line replaced, both the list and hunks show `+1/-1`.
- B checks both transports, strict envelopes, denied access before dispatch, mismatched scope after dispatch, removed worktree under a valid parent, old worker, timeout and oversized output. Assert no `auth`, HTTP 409 `workspace_git_not_repository` for all four operations outside a repository, and rejection of v1 or incomplete status replies.
- C/D: component and request tests for exact bodies, stale responses, keyboard access, no daemon traffic, reader/operator separation, rotation, clearing, fallback and redaction.
- Each PR runs affected tests and repository build/typecheck or applicable Java module checks. Integration runs both stacks against real `LOCAL` and `SSH_LOCAL` checkouts with distinct Session branches, with and without credentials; require identical reads, refusal after worktree removal, no outbound Git traffic and unchanged daemon behavior.
