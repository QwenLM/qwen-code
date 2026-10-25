/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Wire types for the `qwen serve` daemon HTTP API.
 *
 * These mirror the shapes emitted by `packages/cli/src/serve` but are
 * defined SDK-side to avoid an SDK→CLI dependency. The shapes are stable
 * once the capabilities envelope's `v` advances; bumping `v` is what
 * signals breaking wire changes (per the design doc).
 */

import {
  PERMISSION_MODES,
  type PermissionMode,
} from '../types/permission-mode.js';

export type DaemonMode = 'http-bridge' | 'native';

/** Goal v2 wire types, duplicated here to keep the SDK independent of Core. */
export type GoalStatus =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'usage_limited'
  | 'complete';

export type GoalActivity = 'idle' | 'running' | 'verifying';

export interface TranscriptCursor {
  recordId: string | null;
}

/**
 * Why the runtime stopped a Goal at one of its enumerated bounds. Set alongside
 * `lastReason` — that stays the human-readable half, this is the half a client
 * may key behavior off. Resuming an evidence-limited Goal restarts its evidence
 * window: the objective and revision carry over, but evidence recorded before
 * the resume is no longer citable. The three budget kinds each mark a spent
 * autonomous authorization that a resume re-arms: `token_budget` for model
 * spend, `turn_budget` for finished turns, `time_budget` for active wall time.
 * Older daemons never send the last two.
 */
export type GoalLimitKind =
  | 'evidence_catalog'
  | 'checkpoint_request'
  | 'token_budget'
  | 'turn_budget'
  | 'time_budget';

export interface GoalRecord {
  goalId: string;
  revision: number;
  objective: string;
  status: GoalStatus;
  evidenceCursor: TranscriptCursor;
  turnCount: number;
  activeTimeMs: number;
  /**
   * Model tokens billed to Goal turns, direct foreground subagents, and the
   * Goal's verifier and checkpoint checks. Nested/background agents, other side
   * queries, cron and notification turns are excluded. Optional because an older daemon sends a snapshot
   * without it.
   */
  tokensUsed?: number;
  /**
   * The ceiling `tokensUsed` may reach before the Goal stops and waits for
   * the user. Absent means the Goal is unbounded, which is also what an older
   * daemon's snapshot looks like.
   */
  tokenBudget?: number;
  /**
   * The count `turnCount` may reach before the Goal stops and waits for the
   * user. Absent means no turn ceiling, which is both the default and what an
   * older daemon's snapshot looks like.
   */
  turnBudget?: number;
  /**
   * The ceiling on `activeTimeMs` -- wall time spent running -- before the
   * Goal stops and waits for the user, in milliseconds. Absent means no time
   * ceiling, which is both the default and what an older daemon sends.
   */
  activeTimeBudgetMs?: number;
  createdAt: number;
  updatedAt: number;
  /**
   * @deprecated Goals no longer run evidence checkpoints, so a current daemon
   * never sends this. Kept so a snapshot from an older daemon still types.
   */
  checkpointStalls?: number;
  /**
   * @deprecated See `checkpointStalls`: only an older daemon sends this.
   */
  lastCheckpointFailure?: string;
  lastReason?: string;
  limitKind?: GoalLimitKind;
}

export interface GoalSnapshotV2 {
  v: 2;
  goal: GoalRecord | null;
  activity: GoalActivity;
  clearedGoal?: {
    goalId: string;
    revision: number;
    updatedAt: number;
  };
}

/**
 * The reason a `/goal pause` records, duplicated here for the same reason the
 * Goal wire types are: the SDK stays independent of Core. It must match
 * `GOAL_PAUSE_REASON_COMMAND` in
 * `packages/core/src/goals/goal-protocol.ts`, and stay within that file's
 * `GOAL_PAUSE_REASON_MAX_CHARACTERS`, or the daemon rejects the request.
 */
export const GOAL_PAUSE_REASON_COMMAND = 'Paused with /goal pause.';

/**
 * @deprecated Goals no longer run evidence checkpoints, so there is no stall
 * streak to show against this, and core no longer defines the limit it used
 * to mirror. Kept only because it is part of the published surface.
 */
export const GOAL_CHECKPOINT_STALL_LIMIT = 3;

export type GoalControlRequest =
  | { action: 'create'; objective: string }
  | {
      action: 'replace' | 'edit';
      objective: string;
      expectedGoalId: string;
      expectedRevision: number;
    }
  | {
      action: 'pause';
      expectedGoalId: string;
      expectedRevision: number;
      /**
       * Why the Goal is being paused, in the user's words. Accepted on
       * `pause` alone: the daemon rejects any other key on `resume`/`clear`,
       * so this must not be folded back into a shared union member.
       */
      reason?: string;
    }
  | {
      action: 'resume' | 'clear';
      expectedGoalId: string;
      expectedRevision: number;
    };

export interface GoalStateResponse {
  snapshot: GoalSnapshotV2;
}

export interface DaemonProtocolVersions {
  current: string;
  supported: string[];
}

export interface DaemonCapabilitiesLimits {
  maxRegisteredWorkspaces?: number;
  maxChannelControlWorkspaces?: number;
  maxPendingPromptsPerSession?: number | null;
  maxSessionsPerWorkspace?: number | null;
  maxTotalSessions?: number | null;
  /** Server-side deadline for ACP session load/resume. */
  sessionRestoreTimeoutMs?: number;
  /** Present when `workspace_file_upload` is advertised. */
  maxWorkspaceFileUploadBytes?: number;
  /** Only raw Skill archives and zip-file sources; legacy limits are unchanged. */
  maxSkillArchiveBytes?: number;
  maxSkillArchiveExpandedBytes?: number;
  maxSkillArchiveEntries?: number;
  maxSkillArchiveManifestBytes?: number;
}

export interface DaemonWorkspaceCapability {
  id: string;
  cwd: string;
  displayName?: string;
  ssh?: { host: string; port?: number; directory: string };
  primary: boolean;
  trusted: boolean;
  /** Whether persistent Agent collaboration is enabled for this workspace. */
  agentCollaborationEnabled?: boolean;
  /** Whether new sessions in this workspace can use Workflow. */
  workflowsEnabled?: boolean;
  /** Whether this runtime can be removed without restarting the daemon. */
  removable?: boolean;
  /** Daemon-owned Live conversation runtime. */
  kind?: 'live';
}

export interface DaemonWorkspaceUpdate {
  displayName: string | null;
}

export type DaemonGitCloneJobStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface DaemonGitCloneJob {
  jobId: string;
  status: DaemonGitCloneJobStatus;
  startedAt: number;
  finishedAt?: number;
  /** Latest reported completion percentage, when the clone reports one. */
  percent?: number;
  /** Latest sanitized progress or failure line. */
  message?: string;
  /** Canonical clone directory, present when `status` is `succeeded`. */
  cwd?: string;
  error?: { code: string; message: string };
}

export interface DaemonWorkspaceRemovalActivity {
  sessions: number;
  activePrompts: number;
  pendingSessionStarts: number;
  acpConnections: number;
  memoryTasks: number;
  channelWorkers: number;
  voiceSessions?: number;
  workspaceRuntime?: number;
}

export interface DaemonRuntimeStopRequest {
  confirmInterruptions: true;
  expectedChannelId: string;
  expectedRuntimeEpoch: number;
  expectedStopToken: string;
  expectedSessionIds: string[];
}

export interface DaemonRuntimeStopSession {
  sessionId: string;
  displayName?: string;
  hasActivePrompt: boolean;
  queuedPrompts: number;
  isWaitingForPermission: boolean;
  isWaitingForUserQuestion: boolean;
  hasRunningBackgroundTasks?: boolean;
}

/** One live ACP channel addressed by a workspace runtime stop. */
export interface DaemonRuntimeStopChannel {
  channelId: string;
  runtimeEpoch: number;
  executionEngine?: 'legacy' | 'managed';
}

export interface DaemonRuntimeStopResult {
  /** The first stopped channel. */
  channelId: string;
  /** The newest epoch among the stopped channels. */
  runtimeEpoch: number;
  /** Every stopped channel; absent from daemons that predate it. */
  channels?: DaemonRuntimeStopChannel[];
  stopToken: string;
  state: 'stopping' | 'stopped' | 'incomplete' | 'failed';
  stopped: boolean;
  released: boolean;
  affectedSessionIds: string[];
  closedSessionIds: string[];
  interruptedSessionIds: string[];
  remainingSessionIds: string[];
  /** Failure detail, or a warning if stopped and released are true. */
  error?: string;
}

/**
 * Echo `stopToken`, `channelId`, `runtimeEpoch` and the exact session IDs to
 * confirm a stop. A channel started after the preview stales it.
 */
export interface DaemonRuntimeStopSnapshot {
  /** The first listed channel. */
  channelId?: string;
  /** The newest epoch among the listed channels. */
  runtimeEpoch: number;
  /** Every live channel; absent from daemons that predate it. */
  channels?: DaemonRuntimeStopChannel[];
  stopToken: string;
  blockedReasons: string[];
  sessions: DaemonRuntimeStopSession[];
  lastStop?: DaemonRuntimeStopResult;
}

export interface DaemonRuntimeStopOption extends DaemonRuntimeStopSnapshot {
  workspaceId: string;
  cwd: string;
  displayName?: string;
  primary: boolean;
  state: string;
  canStop: boolean;
  enabledTaskCount: number | null;
  activity?: DaemonWorkspaceRemovalActivity;
}

export interface DaemonRuntimeStopOptions {
  committedAcpChildren: number;
  maxConcurrentChildren: number | null;
  workspaces: DaemonRuntimeStopOption[];
}

export interface DaemonWorkspaceRuntimeStopResult
  extends DaemonRuntimeStopResult {
  workspaceId: string;
  committedAcpChildren: number;
  maxConcurrentChildren: number | null;
}

export interface DaemonWorkspaceRemovalResult {
  removed: true;
  workspaceId: string;
  workspaceCwd: string;
  forced: boolean;
  persistedRegistrationRemoved: boolean;
  activity: DaemonWorkspaceRemovalActivity;
}

/** In-progress Git operation detected from the repo's transient state. */
export type DaemonGitOperation =
  | 'merge'
  | 'rebase'
  | 'cherry-pick'
  | 'revert'
  | 'bisect';

export interface DaemonWorkspaceGitIgnoredPaths {
  v: 1;
  ignoredPaths: string[];
}

/**
 * Current Git metadata returned from a workspace Git status route.
 *
 * `v: 1` daemons return only `branch`. `v: 2` daemons additionally return the
 * enriched working-tree summary; every enriched field is optional so older
 * clients (and non-repo / git-unavailable workspaces) degrade gracefully.
 */
export interface DaemonWorkspaceGitStatus {
  v: 1 | 2;
  workspaceCwd: string;
  /** Branch name, short detached-HEAD hash, or null outside a Git repository. */
  branch: string | null;
  /** v2: HEAD is detached (branch holds the short SHA). */
  detached?: boolean;
  /** v2: false for an unborn HEAD (no commits yet). */
  hasHead?: boolean;
  /** v2: number of staged entries. */
  staged?: number;
  /** v2: number of unstaged (modified) entries. */
  unstaged?: number;
  /** v2: number of untracked entries. */
  untracked?: number;
  /** v2: number of conflicted (unmerged) entries. */
  conflicted?: number;
  /** v2: branch has a configured upstream. */
  hasUpstream?: boolean;
  /** v2: commits ahead of upstream. */
  ahead?: number;
  /** v2: commits behind upstream. */
  behind?: number;
  /** v2: number of stash entries. */
  stashCount?: number;
  /** v2: in-progress operation (merge/rebase/cherry-pick/revert/bisect). */
  operation?: DaemonGitOperation;
  /** v2: epoch ms when the enriched fields were computed. */
  computedAt?: number;
  /** The active session can branch into a managed worktree. */
  worktreeSupported?: boolean;
}

/** One changed file in the working-tree-vs-HEAD diff file list. */
export interface DaemonWorkspaceGitDiffFile {
  /** Repo-root-relative path (render after sanitizing — git allows odd bytes). */
  path: string;
  /** Pre-rename path when this entry is a rename; absent otherwise. `path` is
   *  the current (post-rename) path used to fetch the per-file diff. */
  oldPath?: string;
  /** Lines added (`0` for binary files). */
  added?: number;
  /** Lines removed (`0` for binary files). */
  removed?: number;
  isBinary: boolean;
  isUntracked: boolean;
  isDeleted: boolean;
  /** Untracked text file exceeded the read cap, so `added` is a lower bound. */
  truncated: boolean;
}

/** File list + summary returned from `GET /workspace/git/diff`. */
export interface DaemonWorkspaceGitDiff {
  v: 1;
  workspaceCwd: string;
  /** `false` for a non-repo / missing-HEAD / transient-state workspace. */
  available: boolean;
  filesCount: number;
  linesAdded: number;
  linesRemoved: number;
  files: DaemonWorkspaceGitDiffFile[];
  /** `filesCount - files.length`: files dropped by the per-file cap. */
  hiddenCount: number;
}

/** A unified-diff hunk, mirroring the `diff` library's `Hunk` over the wire. */
export interface DaemonDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Diff lines, each prefixed with `' '`, `'+'`, or `'-'`. */
  lines: string[];
}

/** Single-file hunks returned from `GET /workspace/git/diff/file?path=`. */
export interface DaemonWorkspaceGitDiffHunks {
  v: 1;
  workspaceCwd: string;
  /** The requested repo-root-relative path, echoed back. */
  path: string;
  /** `false` when the file has no diff (unchanged / binary / untracked-empty). */
  available: boolean;
  hunks: DaemonDiffHunk[];
  /**
   * Present (and `true`) when the daemon's per-file caps cut content from
   * `hunks`, so the viewer can label the diff incomplete. Absent from older
   * daemons and untruncated responses (additive to v=1).
   */
  truncated?: boolean;
}

/** A single commit entry in the log list. */
export interface DaemonGitLogEntry {
  sha: string;
  shortSha: string;
  authorName: string;
  authorEmail: string;
  /** Unix timestamp in seconds. */
  authorDate: number;
  subject: string;
  /** Ref decorations, e.g. `"HEAD -> main, origin/main, v1.2.0"`. */
  refs?: string;
  /** Parent SHAs (length > 1 ⇒ merge commit). */
  parents: string[];
}

/** Optional filters for `GET /workspace/git/log`. */
export interface DaemonGitLogOptions {
  /** Walk every local branch, remote branch, and tag instead of HEAD only. */
  all?: boolean;
  /** Keep only commits whose message, author, or hash matches. */
  search?: string;
  /**
   * Single refs whose reachable commits are excluded from the window. Used
   * to drop commits already covered by a bound PR. Requires the
   * `workspace_git_log_exclude_refs` capability; an unsafe ref makes the
   * daemon refuse the fetch (`available:false`).
   */
  excludeRefs?: string[];
}

/** Response from `GET /workspace/git/log`. */
export interface DaemonGitLog {
  v: 1;
  workspaceCwd: string;
  /** `false` when git is not available for this workspace. */
  available: boolean;
  entries: DaemonGitLogEntry[];
  hasMore: boolean;
}

/** Per-file numstat entry within a commit detail. */
export interface DaemonGitCommitFileStat {
  path: string;
  added: number;
  removed: number;
  isBinary: boolean;
}

/** Response from `GET /workspace/git/log/commit?sha=`. */
export interface DaemonGitCommitDetail {
  v: 1;
  workspaceCwd: string;
  /** `false` when the commit was not found or git is unavailable. */
  available: boolean;
  sha?: string;
  shortSha?: string;
  authorName?: string;
  authorEmail?: string;
  authorDate?: number;
  subject?: string;
  body?: string;
  refs?: string;
  parents?: string[];
  files?: DaemonGitCommitFileStat[];
  filesCount?: number;
  linesAdded?: number;
  linesRemoved?: number;
  hiddenCount?: number;
}

/** A single branch entry in the branch listing. */
export interface DaemonGitBranchInfo {
  name: string;
  isHead: boolean;
  upstream?: string;
  /** The configured upstream ref no longer exists (git's `[gone]` state). */
  upstreamGone?: boolean;
  ahead: number;
  behind: number;
  /** Where `git push` would push (git's own resolution); may differ from
   *  `upstream` in triangular workflows. Absent when unresolvable. */
  pushTarget?: string;
  /** Commits ahead of the push target; absent when `pushTarget` is. */
  pushAhead?: number;
  /** Commits behind the push target; absent when `pushTarget` is. */
  pushBehind?: number;
  /** Push destination resolves but its ref is missing (push creates it). */
  pushGone?: boolean;
  /** Unix epoch seconds of the branch tip commit. */
  commitDate: number;
  commitSubject: string;
}

/** A single tag entry in the branch listing. */
export interface DaemonGitTagInfo {
  name: string;
  /** Unix epoch seconds. */
  date: number;
  subject: string;
}

/** Response from `GET /workspaces/:workspace/git/branches`. */
export interface DaemonGitBranchesResult {
  v: 1;
  workspaceCwd: string;
  available: boolean;
  local: DaemonGitBranchInfo[];
  remote: DaemonGitBranchInfo[];
  tags: DaemonGitTagInfo[];
  recent: string[];
  head: string;
  detached: boolean;
}

/** One worktree of the workspace's repository. */
export interface DaemonGitWorktree {
  /** Absolute path as git records it. */
  path: string;
  head: string;
  /** Short branch name; `null` when detached or bare. */
  branch: string | null;
  detached: boolean;
  bare: boolean;
  /** Present when the worktree is locked; the reason when git recorded one. */
  locked?: string;
  /** Present when the directory is gone and git would prune the entry. */
  prunable?: string;
  /** The main worktree, listed first and never removable. */
  isMain: boolean;
  /** The selected workspace's own checkout. */
  isWorkspace: boolean;
  /** Present for worktrees Qwen Code created under `.qwen/worktrees/`. */
  slug?: string;
}

/** Response from `GET /workspaces/:workspace/git/worktrees`. */
export interface DaemonGitWorktreesResult {
  v: 1;
  workspaceCwd: string;
  /** `false` when the workspace is not a git repository. */
  available: boolean;
  worktrees: DaemonGitWorktree[];
}

/** Response from `GET /workspaces/:workspace/git/worktrees/status?path=`. */
export interface DaemonGitWorktreeStatus {
  v: 1;
  path: string;
  /** `false` when the working tree could not be read. */
  available: boolean;
  branch?: string | null;
  detached?: boolean;
  staged?: number;
  unstaged?: number;
  untracked?: number;
  conflicted?: number;
  ahead?: number;
  behind?: number;
}

/** Response from `POST /workspaces/:workspace/git/worktrees/remove`. */
export interface DaemonGitWorktreeRemoveResult {
  removed: true;
  path: string;
  /**
   * Present when git dropped the registration but the directory is still on
   * disk: the checkout's deletion failed, or the entry was stale and cleared
   * by a prune, which deletes no files.
   */
  directoryRemains?: true;
}

/** Response from `POST /workspaces/:workspace/git/checkout` (2xx body). */
export interface DaemonGitCheckoutResult {
  branch: string;
  detached: boolean;
  /**
   * SHA of the auto-stash entry kept by a successful `stash` checkout.
   * The entry holds the pre-switch changes; restore it manually with
   * `git stash apply` when wanted. A 409 failure whose entry survives
   * with a known SHA (a failed restore, or a parked-operation refusal
   * after the push) carries the same field in its ERROR body
   * (`{ error, message, stashSha }`), not in this interface.
   */
  stashSha?: string;
}

/** Response from `POST /workspaces/:workspace/git/push`. */
export interface DaemonGitPushResult {
  success: boolean;
  output: string;
}

/** Response from `POST /workspaces/:workspace/git/pull`. */
export interface DaemonGitPullResult {
  success: boolean;
  output: string;
  /**
   * Present and true when the pull succeeded but restoring the
   * auto-stashed changes failed; the stash entry is kept, and the
   * working tree may carry conflict markers.
   */
  stashRestoreConflict?: boolean;
  /**
   * Present and true when the pull and restore succeeded but a stash
   * entry was kept on the stack; `output` carries the notice.
   */
  stashKept?: boolean;
  /**
   * SHA of the kept auto-stash entry when `stashRestoreConflict` or
   * `stashKept` is set.
   */
  stashSha?: string;
}

/** Response from `POST /workspaces/:workspace/git/commit`. */
export interface DaemonGitCommitResult {
  sha: string;
  subject: string;
}

/** A single configured remote. `pushUrl` equals `fetchUrl` unless a
 * push-URL override is configured (`git remote set-url --push`). */
export interface DaemonGitRemoteInfo {
  name: string;
  fetchUrl: string;
  pushUrl: string;
  /** Configured fetch URLs beyond the first (multi-fetch remotes). */
  extraFetchUrls: number;
  /** Configured push URLs beyond the first (mirror-push remotes). */
  extraPushUrls: number;
  /** The remote feeds a partial clone (`remote.<name>.promisor`). */
  promisor: boolean;
  /** `remote.<name>.partialclonefilter` value when configured. */
  partialCloneFilter?: string;
  /** A configured fetch refspec differs from git's add-time default. */
  customRefspec: boolean;
  /** Other `remote.<name>.*` settings (proxy, mirror, tagopt, …) that
   * removal destroys and re-adding cannot restore. */
  otherSettings: number;
}

/** Response from `GET /workspaces/:workspace/git/remotes`. */
export interface DaemonGitRemotesResult {
  v: 1;
  workspaceCwd: string;
  available: boolean;
  remotes: DaemonGitRemoteInfo[];
}

/** Response from the remote add/remove mutations: the fresh list. */
export interface DaemonGitRemoteMutationResult {
  v: 1;
  workspaceCwd: string;
  remotes: DaemonGitRemoteInfo[];
}

/** Review decision for an open pull request, lowercased from GitHub's enum. */
export type DaemonGitHubPullRequestReviewDecision =
  | 'approved'
  | 'changes_requested'
  | 'review_required';

/** Aggregated CI rollup state for an open pull request. */
export type DaemonGitHubPullRequestChecks =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'none';

/** A single open pull request in the list. */
export interface DaemonGitHubPullRequest {
  number: number;
  title: string;
  url: string;
  /** Author login, or empty when the account was deleted. */
  author: string;
  headRefName: string;
  state: 'open' | 'draft';
  reviewDecision: DaemonGitHubPullRequestReviewDecision | null;
  checks: DaemonGitHubPullRequestChecks;
  /** Unix timestamp in seconds. */
  updatedAt: number;
}

/** Response from `GET /workspaces/:workspace/github/prs`. */
export interface DaemonGitHubPullRequestList {
  v: 1;
  workspaceCwd: string;
  /** `false` when the workspace is not a git repository. */
  available: boolean;
  pullRequests: DaemonGitHubPullRequest[];
}

/** One changed file within a pull request's file list. */
export interface DaemonGitHubPullRequestFile {
  path: string;
  additions: number;
  deletions: number;
}

/** Response from `GET /workspaces/:workspace/github/prs/:number/files`. */
export interface DaemonGitHubPullRequestFiles {
  v: 1;
  workspaceCwd: string;
  /** `false` when the workspace is not a git repository. */
  available: boolean;
  files: DaemonGitHubPullRequestFile[];
  /** Rows dropped because the per-file list is capped. */
  hiddenCount: number;
  /** PR-wide totals (cover hidden rows too). */
  additions: number;
  deletions: number;
  /** The PR head commit (`headRefOid`), for scoping commit fallback. */
  headSha: string;
}

/** Response from `POST /workspaces/:workspace/github/prs/create`. */
export interface DaemonGitHubPullRequestCreateResult {
  url: string;
  number: number | null;
}

/** Response from `GET /workspaces/:workspace/github/prs/resolve`. */
export type DaemonGitHubPullRequestResolution =
  | {
      v: 1;
      workspaceCwd: string;
      status: 'pr';
      number: number;
      url: string;
      state: 'open' | 'merged' | 'closed';
    }
  | {
      v: 1;
      workspaceCwd: string;
      status: 'error';
      reason: 'unavailable' | 'timeout' | 'failed';
    };

/**
 * Web Shell product branding returned from `GET /brand`, resolved from the
 * operator settings scopes only (system defaults, user, system). Every field is
 * optional and an empty object is a valid response meaning "use the client's
 * built-in brand".
 */
export interface DaemonBrand {
  /** Product name. Absent means the client's built-in name. */
  name?: string;
  /**
   * Logo as a `data:image/svg+xml` URI, ready for an `img` src or a favicon
   * href. Absent means the client's built-in logo. Clients must render this as
   * an image, never as injected markup.
   */
  logoDataUri?: string;
}

/** Capabilities envelope returned from `GET /capabilities`. */
export interface DaemonCapabilities {
  v: 1;
  /**
   * Serve protocol versions supported by the daemon. Optional because this is
   * additive to v=1; older v=1 daemons omit it.
   */
  protocolVersions?: DaemonProtocolVersions;
  /**
   * Qwen Code CLI/SDK version served by this daemon. Optional because this is
   * additive to v=1; older v=1 daemons omit it.
   */
  qwenCodeVersion?: string;
  /**
   * Process-wide live-state polling interval in milliseconds. Older daemons
   * omit it; polling consumers should default to 5000 ms.
   */
  sessionLiveStatePollIntervalMs?: number;
  mode: DaemonMode;
  /**
   * Feature tags the client should gate UI off (e.g. `permission_vote`,
   * `session_events`). Never gate UI off `mode`.
   */
  features: string[];
  /**
   * Numeric daemon limits. `null` means the daemon advertises the limit as
   * disabled; absence means an older daemon did not advertise it.
   */
  limits?: DaemonCapabilitiesLimits;
  modelServices: string[];
  /**
   * Transport protocols the daemon advertises. Clients use this to
   * negotiate the preferred transport (e.g. `['rest-sse', 'acp-ws',
   * 'acp-http']`). Optional because older v=1 daemons predate
   * transport negotiation — absence implies `['rest-sse']` only.
   */
  transports?: readonly string[];
  /**
   * Absolute canonical workspace path this daemon is bound to
   * as its primary workspace. Clients use this to (a) detect mismatch
   * before posting `/session` on old single-workspace daemons, and (b)
   * omit `cwd` on `POST /session` — the route falls back to this path
   * when the body has no `cwd` field. Newer daemons that advertise
   * `multi_workspace_sessions` keep this field as the primary workspace
   * compatibility value and expose every accepted runtime in
   * `workspaces[]`.
   *
   * Optional at the type level because the field is an additive
   * extension to v=1 envelopes. Daemons
   * predating this feature still announce `v: 1` but omit this field; the
   * protocol's "bump v only on incompatible frame changes" stance
   * (see `qwen-serve-protocol.md`) makes additive optionality the
   * correct shape. All newer daemons populate it.
   *
   * **SDK consumers**: if you need the value as a non-undefined
   * `string` (e.g. to call `.startsWith()` or pass into a function
   * typed `string`), use the `requireWorkspaceCwd` helper from this
   * module — it throws `DaemonCapabilityMissingError` with an
   * actionable "this daemon predates workspaceCwd support" message instead of
   * letting the call site hit a cryptic
   * "Cannot read properties of undefined".
   */
  workspaceCwd?: string;
  /**
   * Registered workspace runtimes. Newer daemons include the primary runtime
   * even in single-workspace mode so workspace-qualified features can address
   * it by ID; `workspaceCwd` remains the primary cwd for old clients.
   */
  workspaces?: DaemonWorkspaceCapability[];
}

/**
 * Thrown by `requireWorkspaceCwd` (and any future
 * `requireCapability` helpers) when the daemon's
 * `/capabilities` envelope is missing a field the caller needs.
 * Carries the field name so handlers can branch on it.
 */
export class DaemonCapabilityMissingError extends Error {
  readonly capability: string;
  constructor(capability: string, hint: string) {
    super(
      `DaemonCapabilities.${capability} is missing — ${hint}. The daemon ` +
        `you are connected to likely predates the feature that added ` +
        `this field; upgrade the daemon or fall back to a different ` +
        `code path that doesn't require it.`,
    );
    this.name = 'DaemonCapabilityMissingError';
    this.capability = capability;
  }
}

/**
 * Assert that `caps.workspaceCwd` is populated (i.e. the daemon was
 * built with workspaceCwd support) and return it as a non-undefined `string`. Throws
 * `DaemonCapabilityMissingError` otherwise so the call site gets an
 * actionable error rather than a downstream
 * `Cannot read properties of undefined`.
 *
 * Use this when you need the value as a guaranteed `string` —
 * e.g. to render in UI, log, compare with `.startsWith()`, or pass
 * into a function typed `string`. If your code is fine with the
 * value being absent (e.g. you fall back to `POST /session` without
 * `workspaceCwd` and let the daemon choose), just read
 * `caps.workspaceCwd` directly.
 */
export function requireWorkspaceCwd(caps: DaemonCapabilities): string {
  if (typeof caps.workspaceCwd !== 'string' || caps.workspaceCwd.length === 0) {
    throw new DaemonCapabilityMissingError(
      'workspaceCwd',
      caps.workspaceCwd === ''
        ? 'daemon returned an empty workspaceCwd (newer daemon with a bug)'
        : 'daemon predates workspaceCwd support; upgrade it',
    );
  }
  return caps.workspaceCwd;
}

/** Process-global update state from `GET /daemon/update`. */
export interface DaemonUpdateStatus {
  state:
    | 'available'
    | 'up-to-date'
    | 'installing'
    | 'ready'
    | 'restarting'
    | 'unavailable'
    | 'error';
  currentVersion?: string;
  latestVersion?: string;
  canInstall: boolean;
  instructions?: string[];
  message?: string;
}

/** Detail level accepted by `GET /daemon/status?detail=`. */
export type DaemonStatusReportDetail = 'summary' | 'full';

/** Overall health rollup of a daemon status report. */
export type DaemonStatusReportLevel = 'ok' | 'warning' | 'error';

export type DaemonLogMode = 'stable' | 'fallback' | 'stderr-only';
export type DaemonLogHealth = 'ok' | 'degraded';
export type DaemonLogIssue =
  | 'init_failed'
  | 'rotation_failed'
  | 'retention_failed'
  | 'queue_overflow'
  | 'write_failed'
  | 'lease_compromised';

/** One triage finding surfaced by the daemon status rollup. */
export interface DaemonStatusReportIssue {
  code: string;
  severity: 'warning' | 'error';
  message: string;
  /** Status section the issue was derived from (e.g. `workspace.mcp`). */
  section?: string;
}

/**
 * One independently-degraded workspace diagnostics section in a
 * `detail=full` status report (`full.workspace.<name>`). `data` is the raw
 * section payload (shape varies per section) — render `summary` instead.
 */
export interface DaemonStatusReportSection {
  status: DaemonStatusReportLevel | 'unavailable';
  durationMs: number;
  summary?: Record<string, string | number | boolean | null>;
  data?: unknown;
  error?: { kind: 'timeout' | 'error'; message: string };
}

/** Per-session diagnostics row in a `detail=full` status report. */
export interface DaemonStatusReportSession {
  sessionId: string;
  workspaceCwd: string;
  createdAt: string;
  displayName?: string;
  clientCount: number;
  subscriberCount: number;
  attachCount: number;
  pendingPromptCount: number;
  pendingPermissionCount: number;
  hasActivePrompt: boolean;
  lastEventId: number;
  eventRingCount?: number;
  eventRingBytes?: number;
  eventRingEarliestEventId?: number;
  eventRingEvictedEvents?: number;
  eventRingEvictedBytes?: number;
  availableCommandsSnapshotBytes?: number;
  lastSeenAt?: number;
  currentModelId?: string;
  currentApprovalMode?: string;
  /** Selected execution policy while the session is in Plan. */
  planExecutionMode?: string;
  /**
   * Effective live-journal caps right now — the baseline, or higher when
   * adaptive growth raised them mid-turn. Absent on older daemons.
   */
  maxJournalEvents?: number;
  maxJournalBytes?: number;
}

/**
 * One time-bucketed sample in the Daemon Status metrics series. **Manual mirror
 * of `packages/cli/src/serve/daemon-metrics-ring.ts` → `DaemonMetricsBucket`;
 * keep the two field lists in sync.** Each bucket covers a fixed window: the
 * request/token counters, the `*P50Ms`/`*P95Ms` percentiles, the
 * `llmApiErrors`/`llmApiRetries` counters, and `promptsCompleted` aggregate
 * what happened *during* the window, while
 * `activeSessions`/`activePrompts`/`queuedPrompts`/`rssBytes`/`heapUsedBytes`/
 * `eventLoopLagP99Ms` are gauges read at seal time `t`.
 */
export interface DaemonMetricsSeriesBucket {
  /** Epoch ms at which this bucket was sealed (window end). */
  t: number;
  /** Active sessions at seal time. */
  activeSessions: number;
  /** In-flight prompts at seal time (tasks running concurrently). */
  activePrompts: number;
  /** Prompts queued (accepted, not yet dispatched) across sessions at seal time. */
  queuedPrompts: number;
  /** HTTP requests completed in the window. */
  requests: number;
  /** Subset of `requests` returning 4xx/5xx. */
  errors: number;
  /** Median HTTP request duration over the window (ms); 0 when idle. */
  latencyP50Ms: number;
  /** p95 HTTP request duration over the window (ms); 0 when idle. */
  latencyP95Ms: number;
  /** Prompts that finished in the window (task throughput). */
  promptsCompleted: number;
  /** p95 prompt queue-wait over the window (ms); backpressure signal. */
  promptQueueWaitP95Ms: number;
  /** p95 end-to-end prompt duration over the window (ms). */
  promptDurationP95Ms: number;
  /** Median per-round LLM API round-trip over the window (ms); daemon→model,
   *  not the client→daemon `latency*`. 0 when none. */
  llmApiP50Ms: number;
  /** p95 per-round LLM API round-trip over the window (ms); 0 when none. */
  llmApiP95Ms: number;
  /** Model API errors in the window (one per failed model API attempt);
   *  provider-side failures, distinct from the client→daemon HTTP `errors`. */
  llmApiErrors: number;
  /** Automatic backoff retries in the window (one per retried attempt). */
  llmApiRetries: number;
  /** Process CPU utilization over the window, percent of total capacity across
   *  all cores, clamped to [0,100]. */
  cpuPercent: number;
  /** Resident set size at seal time (bytes). */
  rssBytes: number;
  /** V8 heap used at seal time (bytes). */
  heapUsedBytes: number;
  /** Event-loop lag p99 over the window (ms); CPU-saturation signal. */
  eventLoopLagP99Ms: number;
  /** Bytes received from the ACP child over the stdio pipe in the window. */
  pipeInBytes: number;
  /** Bytes sent to the ACP child over the stdio pipe in the window. */
  pipeOutBytes: number;
  /** Active REST/SSE streams at seal time. */
  sseConnections: number;
  /** Active ACP WebSocket streams at seal time. */
  wsConnections: number;
  /** Active ACP connections at seal time. */
  acpConnections: number;
  /** Rate-limited (429) rejections in the window. */
  rateLimitRejected: number;
  /** Input (prompt) tokens burned in the window. */
  tokensIn: number;
  /** Output (completion) tokens burned in the window. */
  tokensOut: number;
  /** ACP child process CPU % at seal time (self-reported over ACP; percent of
   *  total capacity across all cores, clamped [0,100]) — where the real LLM/tool
   *  work runs. 0 when no child. */
  childCpuPercent: number;
  /** ACP child process RSS at seal time (bytes; self-reported). 0 when none. */
  childRssBytes: number;
}

/** One recent slow normalized HTTP route surfaced for overload diagnostics. */
export interface DaemonSlowRouteSummary {
  /** Normalized low-cardinality HTTP route template. */
  route: string;
  /** Completed requests for this route in the recent window. */
  count: number;
  /** Slowest single request duration in the recent window (ms). */
  maxMs: number;
  /** Mean request duration in the recent window (ms). */
  avgMs: number;
  /** Completed requests at or above the slow threshold (250 ms) in the recent window. */
  slowCount: number;
  /** Epoch ms when this route last completed a request in the recent window. */
  lastSeenAtMs: number;
}

/**
 * Status report envelope returned from `GET /daemon/status`. Fields the
 * daemon may add over time arrive as additive optional members, mirroring
 * the `DaemonCapabilities` convention.
 */
export interface DaemonStatusReport {
  v: 1;
  detail: DaemonStatusReportDetail;
  generatedAt: string;
  status: DaemonStatusReportLevel;
  issues: DaemonStatusReportIssue[];
  daemon: {
    pid: number;
    uptimeMs: number;
    mode: DaemonMode;
    workspaceCwd: string;
    /** Startup timing/preheat snapshot; `preheat.status` is widened to string. */
    startup?: {
      processStartedAt: string;
      listenerReadyAt?: string;
      processToListenMs?: number;
      runQwenServeToListenMs?: number;
      preheat: { status: string; durationMs?: number; error?: string };
    };
    qwenCodeVersion?: string;
    daemonId?: string;
    runId?: string;
    logMode?: DaemonLogMode;
    logHealth?: DaemonLogHealth;
    /** Present only in `detail=full` responses. */
    logPath?: string;
    /** Present only in `detail=full` responses. */
    logIssues?: readonly DaemonLogIssue[];
    /** Present only in `detail=full` responses. */
    logDroppedRecords?: number;
    /** Present only in `detail=full` responses. */
    logDroppedBytes?: number;
  };
  security: {
    tokenConfigured: boolean;
    requireAuth: boolean;
    loopbackBind: boolean;
    allowOriginConfigured: boolean;
    allowOriginMode: string;
    sessionShellCommandEnabled: boolean;
  };
  limits: {
    maxRegisteredWorkspaces?: number;
    maxChannelControlWorkspaces?: number;
    maxSessions: number | null;
    maxTotalSessions: number | null;
    maxPendingPromptsPerSession: number | null;
    listenerMaxConnections: number | null;
    /**
     * Effective admission cap for concurrent long-lived streams across every
     * surface; the live occupancy is `runtime.transport.streamOccupancy.total`
     * (`restSseActive` remains the REST event surface alone). `null` =
     * unlimited. Additive — older daemons omit this field.
     */
    maxSseConnections?: number | null;
    /**
     * Per-listener admission clamps paired with `maxSseConnections`
     * (issue #17554): `primary`, `local-control`, `remote-access`. Each
     * pairing listener keeps its own short-request headroom. `null` =
     * unlimited. Additive — older daemons omit this field.
     */
    maxSseConnectionsPerListener?: Record<string, number | null>;
    eventRingSize: number;
    eventRingMaxBytes?: number;
    promptDeadlineMs: number | null;
    writerIdleTimeoutMs: number | null;
    channelIdleTimeoutMs: number;
    sessionIdleTimeoutMs: number;
    /**
     * Grace period after a prompt settles before an otherwise-idle session may
     * be auto-closed, in ms. `0` means the feature is disabled and the session
     * closes immediately. Additive — older daemons omit this field.
     */
    sessionPromptSettledCloseGraceMs?: number;
    acpConnectionCap: number | null;
    acpPreAttachMaxFramesPerStream?: number | null;
    acpPreAttachMaxFramesPerConnection?: number | null;
    acpPreAttachMaxFramesGlobal?: number | null;
    acpPreAttachMaxPayloadBytesPerConnection?: number | null;
    acpPreAttachMaxPayloadBytesGlobal?: number | null;
    compactedReplayMaxBytes: number;
    maxJournalEvents: number;
    maxJournalBytes: number;
    /**
     * The daemon's resolved memory model and admission policy.
     * Additive — older daemons omit it, and it is `null` on paths that resolve
     * none.
     */
    memory?: {
      /**
       * True only when managed child-count admission and the fixed old-space
       * ceiling are both applied. Does not bound total process RSS.
       */
      enforced: boolean;
      /**
       * Adaptive live-journal growth derived from the budget: session journal caps really do grow
       * within this daemon-wide pool mid-turn. `null` when growth is
       * disabled; absent on daemons predating it.
       */
      journalGrowth?: {
        poolBytes: number;
        hardCapBytes: number;
        baselineMaxEvents: number;
        baselineMaxBytes: number;
      } | null;
      /**
       * The fixed per-child heap partition, applied only under `enforce`.
       * `null` when no policy was built; absent on daemons predating it.
       */
      childHeap?: {
        mode: 'off' | 'observe' | 'admit' | 'enforce';
        admissionEnforced?: boolean;
        /**
         * `null` under `off`, which models nothing — distinct from `0`,
         * a computed answer meaning the pool hosts no child.
         */
        maxConcurrentChildren: number | null;
        /**
         * Never 0 and never below `modeled.minChildHeapMb`; `null` instead,
         * under `off` and wherever no partition fits within that floor.
         */
        perChildCeilingMb: number | null;
        /**
         * Admission pressure only. 0 does not mean the partition is safe to
         * apply. Under `observe` and `admit`, children retain legacy heap
         * arguments. A channel swap at full occupancy also books one, and on
         * a host too small to model a partition this equals the total ACP
         * spawn count.
         */
        refusals: number;
      } | null;
      configuredBudgetMb: number;
      effectiveBudgetMb: number;
      budgetSource: 'flag' | 'derived';
      availableMemoryMb: number;
      availableMemorySource: 'constrained' | 'host';
      insufficientMemory: boolean;
      /** Memory model used for child-count admission, not reserved memory. */
      modeled: {
        rootReserveMb: number;
        childPoolMb: number;
        minChildHeapMb: number;
        maxChildHeapMb: number;
        legacyChildCeilingMb: number;
      };
    } | null;
  };
  capabilities: {
    protocolVersions: DaemonProtocolVersions;
    features: string[];
  };
  /** Present only when one daemon hosts multiple workspace runtimes. */
  workspaces?: DaemonWorkspaceCapability[];
  runtime: {
    /** Present while the daemon runtime is still starting up. */
    loading?: boolean;
    /** Present when the daemon runtime failed to start. */
    error?: string;
    sessions: { active: number };
    permissions: { pending: number; policy: string };
    /**
     * Load-based fresh-session admission state. Additive — older daemons
     * omit this field, and `enabled: false` marks the operator opt-out or
     * an injected bridge. While `overloaded`, new child spawns are refused
     * with 503 `system_overloaded`; live sessions and the control plane stay
     * open. `reason` is widened to string per the SDK convention.
     */
    loadAdmission?: {
      enabled: boolean;
      overloaded: boolean;
      reason: string | null;
      loadRatio: number;
      eventLoopLagP99Ms: number;
      sampledAtMs: number;
      /** Active monitor thresholds (omitted when disabled or on older daemons). */
      thresholds?: {
        loadRatioEnter: number;
        loadRatioExit: number;
        loadCorroborationEnterMs: number;
        loadCorroborationExitMs: number;
        eventLoopLagEnterMs: number;
        eventLoopLagExitMs: number;
        sustainSamples: number;
        sampleIntervalMs: number;
      };
    };
    channel: { live: boolean };
    // Mirrors the daemon's ChannelWorkerSnapshot. `state` and `signal` are
    // widened to string to avoid coupling the wire type to the daemon's unions.
    channelWorker: DaemonChannelWorkerSnapshot;
    /** Present only when a multi-workspace daemon has channel workers. */
    channelWorkers?: DaemonChannelWorkerGroupSnapshot[];
    transport: {
      restSseActive: number;
      /**
       * Listener-slot occupancy across every long-lived stream surface
       * (issue #17554), by surface (`restEvents`, `agentEvents`,
       * `generation`, `artifactLibrary`, `hostedEvents`, `acpSse`, `acpWs`,
       * `daemonLink`)
       * and by listener (`primary`, `local-control`, `remote-access`).
       * Includes ACP WebSocket connections: the gauge measures slots, not
       * frames. Keys are widened to string per the SDK convention.
       * Additive — older daemons omit this field.
       */
      streamOccupancy?: {
        total: number;
        bySurface: Record<string, number>;
        byListener: Record<string, number>;
      };
      acp: {
        enabled: boolean;
        connections: number;
        connectionStreams: number;
        sessionStreams: number;
        sseStreams: number;
        wsStreams: number;
        pendingClientRequests: number;
        preAttach?: {
          bufferedConnectionFrames: number;
          bufferedSessionFrames: number;
          pendingDeliveryFrames: number;
          usedFrames: number;
          usedBytes: number;
          highWaterFrames: number;
          highWaterBytes: number;
          guardFailures: number;
        };
      };
    };
    rateLimit: {
      enabled: boolean;
      rejectedSinceStart: Record<string, number>;
    };
    /**
     * Live counts against the resolved memory budget, with advisory per-child
     * shares. Additive and observation-only; absent when no budget resolved.
     * Each share is capped at the legacy child ceiling, and floored at the
     * minimum child heap only when the ceiling allows — on a small host the
     * ceiling sits below the floor, so share x count can exceed the child
     * pool. Read a share as advisory, not a partition of the pool.
     */
    memory?: {
      /**
       * Registration count: non-removed workspace entries, including draining,
       * transitioning, or blocked ones. Not a live-child count.
       */
      registeredWorkspaces: number;
      /**
       * Daemon-managed ACP children with a live (non-dying) channel, including
       * transitioning or blocked entries. Excludes a workspace whose kill has
       * started even if the child has not exited. Not a process-tree count.
       */
      activeAcpChildren: number;
      committedAcpChildren?: number | null;
      /**
       * Which children the daemon's RSS sampling covers, and only while an
       * SSE/WS watcher is active; with no client observing, nothing is
       * sampled. After the last watcher detaches, each reading persists until
       * it ages out (~30s).
       *
       * A union, unlike the daemon's own type: `primary_only` is what daemons
       * before the aggregate send, and this mirror describes every version.
       */
      childRssCoverage: 'primary_only' | 'active_children';
      /**
       * Aggregate RSS across the children `childRssCoverage` names. Both an
       * over-count (summed per-process RSS double-counts shared pages) and a
       * floor (each child reports only its own process, so its MCP descendants
       * and all channel workers are missing). Not the daemon tree's memory.
       *
       * Optional because it is additive within an existing block: a daemon
       * that shipped `runtime.memory` before it exists sends the block without
       * it, and a daemon reporting `primary_only` never sends it at all.
       */
      children?: {
        /** A floor rather than a total whenever `sampled < activeAcpChildren`. */
        rssBytes: number;
        /** Contributors. The denominator is the sibling `activeAcpChildren`. */
        sampled: number;
        /**
         * Age of the oldest reading in the sum. `null` when nothing was
         * sampled, and also when every contributor predates the field — so
         * `null` never means "fresh".
         */
        oldestReadingAgeMs: number | null;
        /**
         * Lifetime V8 old-generation high-water marks across the sampled
         * children, as a **maximum, not a sum** — a heap ceiling applies per
         * child, and the peaks were reached at different times.
         *
         * `null`, never a zeroed object, when no sampled child reported one.
         * With no SSE/WS watcher attached nothing is sampled at all, so this
         * is a routine state, and zeros there would assert that no child needs
         * any heap.
         *
         * Optional for the same reason as the enclosing block: a daemon that
         * predates the fields omits it. Observational — nothing here sizes a
         * child or refuses a spawn.
         */
        heap?: {
          /** Committed high-water. Rises with the ceiling the child was given,
           *  so it bounds what the workload needs rather than stating it. */
          peakOldGenerationBytes: number;
          /** Retained-after-major-GC high-water, independent of the ceiling.
           *  An upper bound rather than an exact live set: GC entries arrive
           *  asynchronously, so allocation between the collection and the read
           *  is counted. 0 when no major GC was observed — not a measured
           *  zero. */
          peakLiveSetBytes: number;
          /** `total_heap_size` high-water; includes the young generation. */
          peakTotalHeapBytes: number;
          majorGcCount: number;
          majorGcMs: number;
          /**
           * Heap spaces no reporting child could classify, unioned. Non-empty
           * means the byte figures are incomplete and must not be read as a
           * full measurement: V8 changes its space taxonomy between versions,
           * and an unknown space is dropped from the sums, which under-counts.
           */
          unclassifiedSpaceNames: string[];
          /** How many of `sampled` contributed a heap report. */
          reported: number;
        } | null;
      };
      modeled: {
        /** `null` when no workspace is registered. */
        recommendedShareAtRegisteredMb: number | null;
        /** `null` when no ACP child is active. */
        recommendedShareAtActiveMb: number | null;
      };
      /**
       * The daemon root's own memory pressure. Reported in both modes; only
       * `observe` also raises a status issue from it, so `off` leaves the
       * top-level `status` rollup unaffected. Root process only: these are
       * this process's own figures, so children growing does not move them —
       * compare against `children.rssBytes` for that.
       *
       * Optional because it is additive *within* an existing block: a daemon
       * that shipped `runtime.memory` before this field exists and sends the
       * block without it. Typing it as required would make this mirror lie
       * about those daemons.
       */
      pressure?: {
        mode: 'off' | 'observe';
        level: 'normal' | 'soft' | 'hard' | 'critical';
        /** `unknown` means neither denominator was usable, not that all is well. */
        source: 'rss' | 'heap' | 'unknown';
        ratio: number;
        rssBytes: number;
        rssRatio: number;
        availableBytes: number;
        heapUsedBytes: number;
        heapRatio: number;
        heapLimitBytes: number;
      };
    };
    /** Optional daemon-process performance counters. */
    perf?: {
      eventLoop: {
        meanMs: number;
        p50Ms: number;
        p99Ms: number;
        maxMs: number;
      };
      promptQueueWait?: {
        count: number;
        meanMs: number;
        maxMs: number;
        lastMs: number | null;
      };
      pipe: {
        inbound: { count: number; totalBytes: number; maxBytes: number };
        outbound: { count: number; totalBytes: number; maxBytes: number };
      };
    };
    /**
     * Rolling per-interval activity series backing the Daemon Status charts
     * (requests, latency, prompts, tokens, memory, event-loop lag over time).
     * Optional/additive: absent on daemons predating it or before the sampler
     * seals its first bucket. Ordered oldest→newest.
     */
    metrics?: {
      series: DaemonMetricsSeriesBucket[];
      /** Top recent slow normalized routes (>= 250 ms), slowest first. */
      slowRoutes?: DaemonSlowRouteSummary[];
    };
    /**
     * Prompt/session activity counters. Optional because this is additive to
     * v=1; daemons predating it omit the sub-object. `lastActivityAt`/
     * `idleSinceMs` are null when the daemon has seen no activity yet.
     */
    activity?: {
      activePrompts: number;
      pendingPrompts?: number;
      queuedPrompts?: number;
      lastActivityAt: string | null;
      idleSinceMs: number | null;
    };
    process: {
      rss: number;
      heapTotal: number;
      heapUsed: number;
      external?: number;
      arrayBuffers?: number;
    };
  };
  /** Present only when requested with `detail=full`. */
  full?: {
    sessions: DaemonStatusReportSession[];
    /** Additive; absent when reading full status from an older daemon. */
    acpMounts?: Array<{
      workspaceId: string | null;
      primary: boolean;
      connectionCount: number;
      wsStreams: number;
      preAttachGuardFailures: number;
    }>;
    acpConnections: Array<{
      connectionIdPrefix?: string;
      workspaceId?: string | null;
      workspaceCwd?: string;
      primary?: boolean;
      bufferedConnectionFrames?: number;
      bufferedSessionFrames?: number;
      pendingDeliveryFrames?: number;
      preAttachOwnedFrames?: number;
      preAttachOwnedBytes?: number;
      [key: string]: unknown;
    }>;
    workspace: Record<string, DaemonStatusReportSection>;
    auth: {
      supportedDeviceFlowProviders: string[];
      pendingDeviceFlowCount: number;
    };
  };
}

/** Worktree metadata returned when a session is created with worktree isolation. */
export interface DaemonWorktreeInfo {
  slug: string;
  path: string;
  /** Empty string while the worktree is detached (no branch ref). */
  branch: string;
  /**
   * The base tip the worktree was created from (its physical creation base).
   * A legacy sidecar without `worktreeBase` is restored from
   * `originalHeadCommit`, so this is populated on restore even for worktrees
   * persisted before the field. The commit fallback prefers the session's own
   * top-level start commit over this derived tip, so a plain session that
   * hands off into a worktree keeps its pre-handoff commits.
   */
  baseCommit?: string;
  /**
   * The branch the worktree was created from (its upstream base). The commit
   * fallback excludes commits reachable from it so integrating upstream does
   * not re-list pre-session work. Absent when unknown.
   */
  baseBranch?: string;
  /** An owned checkout removed after capturing its retained snapshot. */
  worktreeRemoved?: { archiveKey: string };
  /** True only after a matching archive pair passed strict validation. */
  canRestore?: boolean;
}

/** Result of `POST /session/:id/worktree-branch` ("Create branch here"). */
export interface DaemonWorktreeBranchResult {
  sessionId: string;
  worktree: DaemonWorktreeInfo;
}

/** Result of `POST /session/:id/worktree-handoff` ("Hand off"). */
export interface DaemonWorktreeHandoffResult {
  sessionId: string;
  /** Null after handing off to the local checkout. */
  worktree: DaemonWorktreeInfo | null;
  currentCwd: string;
}

/** Result of `POST /session/:id/move`. */
export interface DaemonSessionMoveResult {
  sessionId: string;
  /** The target workspace, which now owns the session. */
  workspaceCwd: string;
}

/** Branch metadata returned when a session is created with a new branch. */
export interface DaemonBranchInfo {
  name: string;
  baseBranch: string;
  /**
   * The HEAD the branch was created from — the session's start commit.
   * Immutable; the commit fallback scopes its window to `<baseCommit>..HEAD`.
   * Live-only: branch metadata is not yet restored across a daemon restart,
   * so this (and `baseBranch`) are absent on a restored branch session and the
   * fallback suppresses until durable branch metadata lands. Worktree sessions
   * carry the start commit durably on `worktree.baseCommit` instead.
   */
  baseCommit?: string;
}

export interface DaemonSessionPrCommentActivity {
  id: string;
  createdAt: string;
  author?: string;
}

export type DaemonSessionPrReviewDecision =
  | 'approved'
  | 'changes_requested'
  | 'review_required';

export interface DaemonSessionPrActivity {
  observedAt: string;
  commentsObservedAt?: string;
  headSha?: string;
  mergeable?: 'mergeable' | 'conflicting' | 'unknown';
  checks?: 'none' | 'passing' | 'failing' | 'pending';
  failingChecks?: string[];
  failingChecksTotal?: number;
  reviewDecision?: DaemonSessionPrReviewDecision;
  latestComment?: DaemonSessionPrCommentActivity;
}

/** GitHub pull request bound to a session (e.g. created from the Web Shell Git dialog). */
export interface DaemonSessionPrInfo {
  number: number;
  url: string;
  /** Snapshot of the PR's state at last bind/refresh; optional. */
  state?: 'open' | 'merged' | 'closed';
  /** Daemon-derived activity; absent until a full GitHub view succeeds. */
  activity?: DaemonSessionPrActivity;
  /**
   * Binding provenance: `create`/`worktree` are the session's own delivery
   * units; `review` is a PR merely mentioned in a review/verify command and is
   * not this session's work. Absent on bindings persisted before provenance.
   */
  source?: 'create' | 'worktree' | 'review';
  /**
   * Issues the PR closes (its GitHub closing references), derived by the
   * daemon's refresh sweep; absent until the first sweep after binding.
   */
  issues?: DaemonSessionIssueInfo[];
}

export interface DaemonSessionIssueInfo {
  number: number;
  url: string;
  /** Snapshot of the issue's state at last refresh; optional. */
  state?: 'open' | 'completed' | 'not_planned';
}

export interface DaemonBackgroundTurn {
  turnId: string;
  taskId: string;
  /**
   * What produced the turn. `peer` is a message another session sent to
   * this one, which the receiving session's cross-session gate accepted.
   * It is not a task: its `taskId` is the message id, and `tasks/cancel`
   * does not answer to it.
   */
  kind: 'agent' | 'monitor' | 'shell' | 'workflow' | 'peer';
  toolUseId?: string;
  sourceTurnId?: string;
  label?: string;
  startedAt: number;
}

export function parseDaemonBackgroundTurn(
  value: unknown,
): DaemonBackgroundTurn | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record['turnId'] !== 'string' ||
    !record['turnId'] ||
    typeof record['taskId'] !== 'string' ||
    !record['taskId'] ||
    (record['kind'] !== 'agent' &&
      record['kind'] !== 'monitor' &&
      record['kind'] !== 'shell' &&
      record['kind'] !== 'workflow' &&
      record['kind'] !== 'peer') ||
    typeof record['startedAt'] !== 'number' ||
    !Number.isFinite(record['startedAt']) ||
    record['startedAt'] < 0 ||
    ['toolUseId', 'sourceTurnId', 'label'].some(
      (key) => record[key] !== undefined && typeof record[key] !== 'string',
    )
  )
    return undefined;
  return value as DaemonBackgroundTurn;
}

/** Effective built-in Generated UI state of the owning runtime session. */
export interface DaemonGeneratedUiStatus {
  version: 1;
  enabled: boolean;
  reason?: string;
}

/** Returned from `POST /session`. */
export interface DaemonSession {
  generatedUi?: DaemonGeneratedUiStatus;
  startupConfigApplied?: SessionStartupConfigApplied;
  sessionId: string;
  /** Immutable runtime ownership root used for daemon routing. */
  workspaceCwd: string;
  /** Current agent cwd when it differs from `workspaceCwd`. */
  currentCwd?: string;
  /** True when an existing session was reused under sessionScope:single. */
  attached: boolean;
  /**
   * Opaque id stamped by the daemon for this attached HTTP client. Newer
   * daemons return it from create/load/resume; older daemons omit it.
   */
  clientId?: string;
  /** ISO 8601 timestamp of when the session was created. */
  createdAt?: string;
  /** True while the live session has an in-flight prompt. */
  hasActivePrompt?: boolean;
  backgroundTurn?: DaemonBackgroundTurn;
  hasRunningBackgroundTasks?: boolean;
  /**
   * Epoch token of the session's event bus. Newer daemons stamp it on the
   * create/attach response; older daemons omit it and the first subscription
   * learns it from the `X-Qwen-Event-Epoch` response header.
   */
  eventEpoch?: string;
  /** Immutable creator attribution, absent on legacy/unattributed sessions. */
  sourceType?: string;
  /** Optional source-specific identifier paired with `sourceType`. */
  sourceId?: string;
  /** True iff supplied source metadata was durably written to the transcript. */
  sourcePersisted?: boolean;
  /**
   * Only present on a fresh spawn (`attached: false`) that carried
   * `modelServiceId` or `startupConfig`. Always true for successful
   * startupConfig preparation. For legacy model selection, true confirms
   * the model switch; false means the apply failed (surfaced via
   * `model_switch_failed`) and the session is running on the agent's
   * default model. An attach omits the key or, when it coalesced with an
   * in-flight spawn, reports the spawn owner's outcome — on attach the
   * `model_switch_failed` event is the caller's signal. Lets create
   * callers distinguish a confirmed selection from a silent fallback
   * instead of assuming the requested model is live.
   */
  modelApplied?: boolean;
  /** Present when the session was created with worktree isolation. */
  worktree?: DaemonWorktreeInfo;
  /** Durable worktree metadata/ownership attestation from the daemon. */
  worktreeState?: 'persisted-v1';
  /**
   * Present on a worktree-reset response when the superseded session survived
   * the sever step because its child refused the conditional idle close (it
   * holds work — a background shell inside the worktree, for example). The
   * transfer itself committed and `worktreeState` still attests the
   * replacement, but the old session is still live inside that checkout, so
   * the daemon keeps its reset barrier armed: prompts and the other writers
   * that reach the checkout keep failing with `worktree_reset_active` until
   * the survivor is discarded.
   *
   * Diagnostic only: no first-party caller reads it, and nothing depends
   * on one doing so. The channel worker reports the same success message
   * either way, and what actually keeps the survivor out of the checkout is
   * the armed barrier plus the on-disk sidecar link, not this flag. An
   * external caller that needs to tell "the old id is gone" from "still
   * live but fenced" should read it, since a `200` alone does not say which.
   */
  supersededSessionLive?: boolean;
  /** Present when the session was created with a new branch. */
  branch?: DaemonBranchInfo;
}

/**
 * ACP state returned by session load/resume routes.
 *
 * Fields mirror the ACP `LoadSessionResponse` / `ResumeSessionResponse`
 * shapes (see `@agentclientprotocol/sdk`):
 * - `models`: the agent's `SessionModelState` — current model id +
 *   available models the session can switch to.
 * - `modes`: the agent's `SessionModeState` — current mode id +
 *   available approval / interaction modes.
 * - `configOptions`: array of `SessionConfigOption` describing
 *   per-session toggles the client can flip via
 *   `POST /session/:id/config-option`.
 *
 * They are typed as `unknown` here to avoid coupling the SDK to ACP's
 * internal protocol types, which the SDK doesn't re-export. Callers
 * that need richer typing should narrow to the ACP shapes themselves.
 */
export interface DaemonSessionState {
  _meta?: Record<string, unknown> | null;
  models?: unknown;
  modes?: unknown;
  configOptions?: unknown[] | null;
  [key: string]: unknown;
}

/** Returned from `POST /session/:id/load` and `POST /session/:id/resume`. */
export interface DaemonRestoredSession extends DaemonSession {
  state: DaemonSessionState;
  artifactWarnings?: string[];
  /**
   * Restored artifact snapshot embedded by newer daemons so clients can surface
   * a session-level artifact entry before the replay renders. Absent on older
   * daemons and on sessions with no artifacts; clients fall back to
   * `GET /session/:id/artifacts`.
   */
  artifacts?: DaemonSessionArtifact[];
  /** True when persisted replay could only be reconstructed partially. */
  partial?: true;
  /** Diagnostic for a partial persisted replay. */
  replayError?: string;
  /** Compacted events for completed turns (load only). */
  compactedReplay?: DaemonEvent[];
  /** Bounded replay events for the current incomplete turn (load only). */
  liveJournal?: DaemonEvent[];
  /** Bounded in-memory lifecycle supplement for a persisted replay page. */
  lifecycleReplay?: DaemonEvent[];
  /** The lifecycle supplement does not cover the complete retained history. */
  lifecycleReplayIncomplete?: boolean;
  /** True when older persisted records precede this load replay page. */
  historyHasMore?: boolean;
  /**
   * Fallback pagination anchor: the oldest `qwen.session.recordId` in
   * the last persisted transcript page the daemon could read when the replay
   * snapshot's `history_truncated` marker carries none. Live sessions
   * whose in-flight turn pushed the journal past its cap before any
   * turn boundary fired have no recordId-bearing `session_update` in
   * the retained window, so the marker ships without an anchor; the
   * daemon backfills this field from the transcript so clients can
   * still page backward via `beforeRecordId`. Absent when no anchor
   * was needed or none could be read.
   */
  historyAnchorRecordId?: string;
  /** Event bus watermark — used as initial SSE cursor. */
  lastEventId?: number;
  /**
   * Epoch token of the event bus that produced `lastEventId`. Pass it back
   * as `SubscribeOptions.epoch` alongside the cursor so a daemon restart
   * between this response and the subscription is detected (forces a
   * `state_resync_required` with reason `epoch_reset`). Absent on older
   * daemons — the bus falls back to its numeric stale-cursor heuristic.
   */
  eventEpoch?: string;
  /**
   * Publish-time summary/unverified-seed boundary captured with a full load
   * snapshot in eventEpoch. A suffix starting after it excludes those sources,
   * not other partial/truncated/degraded content. Zero precedes the first event;
   * absence is not zero. Omitted for summary reads and persisted-page refreshes.
   */
  replayProjectionWatermark?: number;
  /**
   * True when publication retention or compaction failed for this session
   * (load only): `compactedReplay`/`liveJournal` may lag behind live
   * events. Clients should prefer the full transcript (see
   * `fullTranscriptAvailable`) over the degraded snapshot.
   */
  replayDegraded?: boolean;
}

export interface BranchSessionRequest {
  name?: string;
}

export interface HistoricalBranchSessionRequest extends BranchSessionRequest {
  atRecordId: string;
}

export interface WorktreeBranchSessionRequest extends BranchSessionRequest {
  atRecordId?: string;
  worktree: { slug?: string };
}

export type DaemonBranchSessionRequest =
  | BranchSessionRequest
  | HistoricalBranchSessionRequest
  | WorktreeBranchSessionRequest;

export interface DaemonBranchPoint {
  assistantRecordUuid: string;
  checkpointUuid: string;
}

export interface DaemonPersistedBranchedSession {
  sourceWarnings?: string[];
  sessionId: string;
  displayName: string;
  forkedFrom: { sessionId: string; displayName: string };
}

export interface DaemonBranchedSession
  extends DaemonRestoredSession,
    DaemonPersistedBranchedSession {}

export type DaemonBranchSessionResult =
  | DaemonBranchedSession
  | DaemonPersistedBranchedSession;

export interface SideTaskSessionRequest {
  name?: string;
}

export interface DaemonSideTaskSession extends DaemonRestoredSession {
  sourceWarnings?: string[];
  displayName: string;
  parentSessionId: string;
}

export interface ForkSessionRequest {
  directive: string;
}

export interface DaemonForkSessionResult {
  sessionId: string;
  description: string;
  launched: boolean;
}

/**
 * A person's send from the open session to another session
 * (`POST /session/:id/sub-sessions`, capability `session_sub_session_send`).
 */
export interface SendToSubSessionRequest {
  prompt: string;
  /** Registered workspace path or id; absent means the session's own. */
  workspace?: string;
  /** Any other active session, to send to instead of starting one. */
  targetSessionId?: string;
}

export interface DaemonSubSessionSendResult {
  sessionId: string;
  /** Set when the target runs in another workspace. */
  workspaceCwd?: string;
  /** The completion's task id, set for a follow-up. */
  taskId?: string;
}

/**
 * Wire-format mirror of `BridgePendingInteraction*` in
 * `packages/acp-bridge/src/bridgeTypes.ts`; keep fields synchronized.
 * Session runtime interaction details returned by live session endpoints.
 */
export interface DaemonPendingInteractionOption {
  optionId: string;
  label?: string;
  kind?: string;
}

export interface DaemonPendingPermissionInteraction {
  requestId: string;
  kind: 'permission';
  createdAt: string;
  action: {
    type?: string;
    title?: string;
    content?: unknown;
    locations?: unknown;
    input?: unknown;
  };
  options: DaemonPendingInteractionOption[];
}

export interface DaemonPendingUserQuestion {
  /** Key to use in `PermissionResponse.answers` when voting. */
  answerKey: string;
  header?: string;
  question?: string;
  options?: Array<{ label?: string; description?: string }>;
  multiSelect?: boolean;
  [key: string]: unknown;
}

export interface DaemonPendingUserQuestionInteraction {
  requestId: string;
  kind: 'user_question';
  createdAt: string;
  title?: string;
  questions: DaemonPendingUserQuestion[];
  options: DaemonPendingInteractionOption[];
}

export type DaemonPendingInteraction =
  | DaemonPendingPermissionInteraction
  | DaemonPendingUserQuestionInteraction;

/** Wire-format mirror of the bridge's `BridgeSessionSummary`; keep fields synchronized. */
export interface DaemonSessionSummary {
  sessionId: string;
  workspaceCwd: string;
  createdAt?: string;
  updatedAt?: string;
  /** Recorded ISO time of the latest real user input on the active main branch.
   * Absent when unavailable; never substitute createdAt or updatedAt. */
  lastUserPromptAt?: string;
  displayName?: string;
  titleSource?: 'manual' | 'auto';
  /** Id of the session that spawned this one (via `create_sub_session`), or
   * absent for a top-level session. Lets a UI link a sub-session back to its
   * parent. */
  parentSessionId?: string;
  /** Immutable creator attribution, absent on legacy/unattributed sessions. */
  sourceType?: string;
  /** Optional source-specific identifier paired with `sourceType`. */
  sourceId?: string;
  clientCount?: number;
  hasActivePrompt?: boolean;
  /** Prompts admitted but not yet finished (running + queued); flips at
   * admission, before the active flag. Absent on older daemons. */
  pendingPromptCount?: number;
  /** Per-session active-work observation from the owning runtime. */
  activeWorkState?: 'active' | 'idle' | 'unknown' | 'unsupported';
  backgroundTurn?: DaemonBackgroundTurn;
  hasRunningBackgroundTasks?: boolean;
  isWaitingForPermission?: boolean;
  isWaitingForUserQuestion?: boolean;
  pendingInteractionCount?: number;
  hasTurnError?: boolean;
  /**
   * Persisted prompt-ledger evidence that the session's latest prompt was cut
   * off mid-flight (dangling admission, reconciled interruption, or a teardown
   * flush), so opening the session can offer "Continue execution". A hint for
   * list surfaces only — the loaded session's recovery status stays
   * authoritative. Absent when there is no ledger evidence; never `false`.
   */
  needsContinuation?: boolean;
  /** Present for live sessions in status and workspace-list responses. */
  turnError?: {
    message: string;
    code?: string;
    errorKind?: string;
  };
  /** Present for live sessions in status and workspace-list responses. */
  pendingInteractions?: DaemonPendingInteraction[];
  isArchived?: boolean;
  isPinned?: boolean;
  pinnedAt?: string;
  groupId?: string | null;
  /** Quick color grouping tag; mutually exclusive with `groupId` in the UI. */
  color?: DaemonSessionGroupPresetColor | null;
  /** Present when the session was created with worktree isolation. */
  worktree?: DaemonWorktreeInfo;
  /** Present when the session was created with a new branch. */
  branch?: DaemonBranchInfo;
  /**
   * The HEAD captured when the session was created — its immutable start
   * commit. Present for plain sessions (which have no branch/worktree meta);
   * branch/worktree sessions carry it on their respective meta instead. The
   * commit fallback scopes its window to `<baseCommit>..HEAD`. Live-only for
   * plain sessions (not restored across a daemon restart); absent when the
   * creation read failed. Worktree sessions carry it durably on
   * `worktree.baseCommit`.
   */
  baseCommit?: string;
  /** Present when GitHub PRs have been bound to the session (last = latest). */
  prs?: DaemonSessionPrInfo[];
  /**
   * True on `GET /session/:id/status` when the persisted PR sidecar is corrupt
   * or unreadable and no live in-memory bindings are present, so callers can
   * distinguish unreadable bindings from an authoritative empty list.
   */
  prsUnreadable?: boolean;
  /**
   * Session artifact count, present when non-zero. Live sessions carry the
   * live public count; there, absent means ZERO — the in-memory store is
   * authoritative, and the list merge drops a stale sidecar-derived count
   * when the live entry omits the field — EXCEPT while
   * `artifactCountPending` is true (see there). Cold sessions carry the
   * restorable count hydrated best-effort from the artifact summary
   * sidecar; there, absent means unknown (older daemon or no sidecar yet),
   * not zero.
   */
  artifactCount?: number;
  /**
   * True while the session's artifact restore is still in flight: the
   * session is live, but its store is not hydrated yet, so `artifactCount`
   * is omitted and MUST NOT be read as zero. The list merge keeps the
   * sidecar-enriched count for such rows. Absent once the restore settles.
   */
  artifactCountPending?: boolean;
  /**
   * List-facing projection of the session's Goal, read from the goal
   * sidecar on disk. Present for unloaded and archived sessions too,
   * unlike the live-only Goals listing; absent when the session has no
   * goal. Older daemons omit it.
   */
  goal?: DaemonSessionGoalInfo;
}

/**
 * The goal sidecar's wire projection: identity + lifecycle state. Budgets
 * and spend stay on the Goals page's live listing.
 */
export interface DaemonSessionGoalInfo {
  status: GoalStatus;
  objective: string;
  /** ISO time of the goal's last transition. */
  updatedAt: string;
}

export type DaemonSessionExportFormat = 'html' | 'md' | 'json' | 'jsonl';

export interface DaemonSessionExportResult {
  content: string;
  filename: string;
  mimeType: string;
  format: DaemonSessionExportFormat;
}

export interface DaemonSessionTranscriptPageOptions {
  /** Projection of persisted replay; defaults to full. */
  compactedReplayMode?: 'full' | 'summary';
  cursor?: string;
  /** Start a forward page containing this persisted navigation turn UUID. */
  atRecordId?: string;
  /** Turn-index snapshot required by explicit record anchors. */
  snapshot?: string;
  /** Start a newest-to-oldest page before this persisted record UUID. */
  beforeRecordId?: string;
  /** Read pages from newest to oldest. */
  direction?: 'backward';
  limit?: number;
  clientId?: string;
}

export interface DaemonSessionTranscriptPage {
  v: 1;
  sessionId: string;
  events: DaemonEvent[];
  nextCursor?: string;
  hasMore: boolean;
  startTime?: string;
  lastUpdated?: string;
  partial?: true;
  replayError?: string;
  targetRecordId?: string;
  hasOlder?: boolean;
}

/** Complete persisted tool replay for one navigation turn; agents are summaries. */
export interface DaemonSessionToolCalls {
  v: 1;
  sessionId: string;
  turnId: string;
  events: DaemonEvent[];
}

export type DaemonSessionTurnHooksPage =
  import('./ui/hook-lifecycle.js').HookTurnPage;
export type DaemonSessionTurnHooksPageOptions =
  DaemonSessionTurnIndexPageOptions;

export interface DaemonSessionTurnIndexPageOptions {
  snapshot?: string;
  start?: number;
  limit?: number;
  clientId?: string;
}

export interface DaemonSessionTurnIndexEntry {
  ordinal: number;
  turnId: string;
  kind: 'prompt' | 'realtime' | 'scheduled';
  promptId?: string;
  /** Canonical persisted identity for per-turn history queries. */
  historyPromptId?: string;
  timestamp?: string;
  label: string;
  detail?: string;
}

export interface DaemonSessionTurnIndexPage {
  v: 1;
  sessionId: string;
  snapshot: string;
  totalTurns: number;
  start: number;
  turns: DaemonSessionTurnIndexEntry[];
  startTime?: string;
  lastUpdated?: string;
}

export interface DaemonSubagentSessionResolution {
  sessionId: string;
  taskId: string;
  title: string;
  status: string;
  durationMs?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

export type DaemonSessionArchiveState = 'active' | 'archived';

export type DaemonSessionGroupPresetColor =
  | 'red'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'blue'
  | 'purple';

/** Shape hint only; the daemon validates exactly six Hex digits at runtime. */
export type DaemonSessionGroupHexColor = `#${string}`;

export type DaemonSessionGroupColor =
  | DaemonSessionGroupPresetColor
  | DaemonSessionGroupHexColor;

export interface DaemonSessionGroup {
  id: string;
  name: string;
  color: DaemonSessionGroupColor;
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface DaemonSessionGroupCatalog {
  groups: DaemonSessionGroup[];
  colorOptions: DaemonSessionGroupPresetColor[];
}

export interface DaemonSessionGroupInput {
  name: string;
  color: DaemonSessionGroupColor;
}

export interface DaemonSessionGroupUpdate {
  name?: string;
  color?: DaemonSessionGroupColor;
  order?: number;
}

export interface DaemonSessionOrganizationUpdate {
  isPinned?: boolean;
  groupId?: string | null;
  color?: DaemonSessionGroupPresetColor | null;
}

export interface DaemonSessionOrganizationResult {
  sessionId: string;
  groupId: string | null;
  isPinned: boolean;
  pinnedAt?: string;
  color?: DaemonSessionGroupPresetColor | null;
  updatedAt: string;
}

export type DaemonSessionListView = 'organized';

export type DaemonSessionGroupFilter =
  | 'all'
  | 'pinned'
  | 'ungrouped'
  | (string & {});

export interface DaemonSessionListPageOptions {
  /** Descending order; question sort requires session_last_user_prompt_sort. Unknown times sort last. */
  sortBy?: 'updatedAt' | 'lastUserPromptAt';
  pageSize?: number;
  cursor?: string;
  archiveState?: DaemonSessionArchiveState;
  view?: DaemonSessionListView;
  group?: DaemonSessionGroupFilter;
  /**
   * Restrict the page to sessions spawned by this parent (via
   * `create_sub_session`), matched against each session's `parentSessionId`.
   * Cannot be combined with `view: 'organized'`. The whole workspace is
   * gathered and filtered before pagination, and the returned `nextCursor` is
   * opaque and activity-based.
   */
  parentSessionId?: string;
  /** Filter by source; `default` includes legacy and `qwen-live` tasks. */
  sourceType?: string;
  /** Restrict the page to this source identifier. Requires `sourceType`. */
  sourceId?: string;
  /**
   * List the sessions currently live in the workspace bridge instead of
   * persisted history, so closed rows cannot crowd live sessions out of the
   * first page. Served over native REST; the ACP transport does not carry it.
   * Cannot be combined with `view`, archived `archiveState`,
   * `parentSessionId`, `sourceType`, or `sourceId`.
   */
  liveOnly?: boolean;
}

export interface DaemonSessionListPage {
  sessions: DaemonSessionSummary[];
  nextCursor?: string;
  liveMergeFailed?: boolean;
  truncated?: boolean;
}

export interface DaemonSessionCatalogWorkspace {
  /** Registered workspace id or absolute cwd. */
  workspace: string;
  /** This workspace's opaque cursor from a previous catalog batch. */
  cursor?: string;
}

export interface DaemonSessionCatalogRequest {
  /** 1–20 entries; `all` excludes internal workspaces. */
  workspaces: 'all' | DaemonSessionCatalogWorkspace[];
  /** Shared filters; pageSize is 1–100, default 20. `liveOnly` is not shared. */
  options?: Omit<DaemonSessionListPageOptions, 'cursor' | 'liveOnly'>;
  includeGroups?: boolean;
}

export interface DaemonSessionCatalogPage extends DaemonSessionListPage {
  workspace: string;
  workspaceId: string;
  cwd: string;
  groups?: DaemonSessionGroupCatalog;
}

export interface DaemonSessionCatalogError {
  workspace: string;
  workspaceId?: string;
  cwd?: string;
  error: { code: string; message: string; status: number };
}

export interface DaemonSessionCatalogResult {
  /** One page or explicit error per selected workspace, in selection order. */
  workspaces: Array<DaemonSessionCatalogPage | DaemonSessionCatalogError>;
}

/** One content-search hit: the matching session plus an excerpt of the match. */
export interface DaemonSessionSearchMatch {
  session: DaemonSessionSummary;
  /** Short single-line excerpt of the first matching message. */
  snippet: string;
}

export interface DaemonSessionSearchResult {
  results: DaemonSessionSearchMatch[];
}

export interface DaemonSessionSearchOptions {
  /**
   * Maximum matching sessions to return; the server rejects values outside
   * 1–50 with 400 `invalid_search_max_results`.
   */
  maxResults?: number;
  signal?: AbortSignal;
}

export interface DaemonSessionCatalogVersion {
  generation: string;
  revision: number;
}

export interface DaemonSessionLiveState {
  sessionId: string;
  clientCount: number;
  hasActivePrompt: boolean;
  /** Absent when talking to an older daemon. */
  activeWorkState?: 'active' | 'idle' | 'unknown' | 'unsupported';
  backgroundTurn?: DaemonBackgroundTurn;
  hasRunningBackgroundTasks?: boolean;
  isWaitingForPermission: boolean;
  isWaitingForUserQuestion: boolean;
  hasTurnError?: boolean;
  /**
   * Daemon-observed activity watermark: the newest terminal of a prompt that
   * reached the running state in the current bridge, as an ISO timestamp.
   * Absent before the first such terminal and after a bridge or runtime
   * replacement. It is not proof that the transcript was flushed, so clients
   * treat it as recency for ordering only.
   */
  updatedAt?: string;
}

export interface DaemonWorkspaceSessionLiveState {
  v: 1;
  catalogVersion: DaemonSessionCatalogVersion;
  sessions: DaemonSessionLiveState[];
}

export interface DaemonSessionLiveStateBatchRequest {
  /** 1–20 registered workspace ids or absolute cwd paths. */
  workspaces: string[];
}

export interface DaemonSessionLiveStateBatchSnapshot
  extends DaemonWorkspaceSessionLiveState {
  /** Original selector from the request. */
  workspace: string;
  workspaceId: string;
  cwd: string;
}

export interface DaemonSessionLiveStateBatchError {
  workspace: string;
  workspaceId?: string;
  cwd?: string;
  error: { code: string; message: string; status: number };
}

export interface DaemonSessionLiveStateBatchResult {
  workspaces: Array<
    DaemonSessionLiveStateBatchSnapshot | DaemonSessionLiveStateBatchError
  >;
}

/** One session whose newest prompt did not settle. */
export interface DaemonRestartRecoveryItem {
  sessionId: string;
  /** ISO timestamp of the newest prompt-ledger record in the scan tail. */
  lastActivityAt: string;
  /** `in_flight`, a terminal code such as `daemon_shutdown`, or `interrupted`. */
  interruption: string;
}

export interface DaemonRestartRecoveryBatchRequest {
  workspaces: string[];
  /**
   * Scan window in milliseconds. The daemon defaults to 24 hours and caps at
   * 30 days.
   */
  sinceMs?: number;
}

export interface DaemonWorkspaceRestartRecoverySnapshot {
  workspace: string;
  workspaceId: string;
  cwd: string;
  v: 1;
  items: DaemonRestartRecoveryItem[];
  truncated: boolean;
}

export interface DaemonWorkspaceRestartRecoveryError {
  workspace: string;
  workspaceId?: string;
  cwd?: string;
  error: { code: string; message: string; status: number };
}

export interface DaemonRestartRecoveryBatchResult {
  workspaces: Array<
    DaemonWorkspaceRestartRecoverySnapshot | DaemonWorkspaceRestartRecoveryError
  >;
}

export interface DaemonRestartRecoverySessionRef {
  workspace: string;
  sessionId: string;
}

export interface DaemonRestartRecoveryContinueRequest {
  sessions: DaemonRestartRecoverySessionRef[];
  /** Required to continue an `interrupted_turn` in a batch. */
  confirmToolTurn?: boolean;
}

export type DaemonRestartRecoveryContinueStatus =
  | 'accepted'
  | 'not_continuable'
  | 'confirmation_required'
  | 'rejected'
  | 'error';

export interface DaemonRestartRecoveryContinueResult {
  workspace: string;
  sessionId: string;
  status: DaemonRestartRecoveryContinueStatus;
  kind?:
    | 'clean'
    | 'interrupted_prompt'
    | 'interrupted_turn'
    | 'degraded_history';
  interruption?: 'none' | 'interrupted_prompt' | 'interrupted_turn';
  code?: string;
  promptId?: string;
  lastEventId?: number;
  eventEpoch?: string;
}

export interface DaemonRestartRecoveryContinueBatchResult {
  results: DaemonRestartRecoveryContinueResult[];
}

export interface DaemonWorkspaceSessionInfo {
  active: number;
  archived: number;
  total: number;
  live?: number;
  expensive: true;
  cost: 'disk_scan';
  truncated?: boolean;
}

export interface DaemonArchiveSessionsResult {
  archived: string[];
  alreadyArchived: string[];
  resolvedConflicts?: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: string }>;
}

export interface DaemonUnarchiveSessionsResult {
  unarchived: string[];
  alreadyActive: string[];
  resolvedConflicts?: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: string }>;
}

/** Effective mutable metadata returned from `PATCH /session/:id/metadata`. */
export interface SessionMetadataResult {
  displayName?: string;
  prs?: DaemonSessionPrInfo[];
}

type OpenStringUnion<T extends string> = T | (string & {});

/** Known artifact kinds mirrored from the daemon/core contract. */
export type SessionSourceLocator =
  | { type: 'workspace_file'; workspacePath: string }
  | { type: 'attachment'; attachmentId: string }
  | { type: 'url'; url: string };

export interface SessionSourceInput {
  title: string;
  locator: SessionSourceLocator;
  description?: string;
}

export interface SessionSource extends SessionSourceInput {
  id: string;
  kind: 'file' | 'link';
  workspaceCwd?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionSourcesResult {
  revision: number;
  sources: SessionSource[];
}

export interface SessionSourcesSnapshot extends SessionSourcesResult {
  version: 1;
}

export interface SessionSourceUpsertResult {
  revision: number;
  source: SessionSource;
  change: 'created' | 'updated' | 'unchanged';
}

export interface SessionSourceRemoveResult {
  revision: number;
  removed: boolean;
}

export type KnownDaemonSessionArtifactKind =
  | 'file'
  | 'link'
  | 'html'
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'notebook'
  | 'document'
  | 'other';

export type DaemonSessionArtifactKind =
  OpenStringUnion<KnownDaemonSessionArtifactKind>;

export type KnownDaemonSessionArtifactStorage =
  | 'workspace'
  | 'external_url'
  | 'managed'
  | 'published';

export type DaemonSessionArtifactStorage =
  OpenStringUnion<KnownDaemonSessionArtifactStorage>;

export type KnownDaemonSessionArtifactSource = 'tool' | 'hook' | 'client';

export type DaemonSessionArtifactSource =
  OpenStringUnion<KnownDaemonSessionArtifactSource>;

export type KnownDaemonSessionArtifactStatus =
  | 'available'
  | 'missing'
  | 'changed';

export type DaemonSessionArtifactStatus =
  OpenStringUnion<KnownDaemonSessionArtifactStatus>;

export type KnownDaemonSessionArtifactRetention = 'ephemeral' | 'restorable';

export type DaemonSessionArtifactRetention =
  OpenStringUnion<KnownDaemonSessionArtifactRetention>;

export type KnownDaemonSessionArtifactRestoreState =
  | 'live'
  | 'restored'
  | 'unverified'
  | 'blocked';

export type DaemonSessionArtifactRestoreState =
  OpenStringUnion<KnownDaemonSessionArtifactRestoreState>;

export type KnownDaemonSessionArtifactPersistenceWarning =
  | 'persistence_unavailable'
  | 'metadata_only_restore'
  | 'restore_validation_failed'
  | 'sticky_override_active';

export type DaemonSessionArtifactPersistenceWarning =
  OpenStringUnion<KnownDaemonSessionArtifactPersistenceWarning>;

export interface DaemonSessionArtifactInput {
  kind?: KnownDaemonSessionArtifactKind;
  storage?: Exclude<KnownDaemonSessionArtifactStorage, 'published'>;
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
  retention?: KnownDaemonSessionArtifactRetention;
  clientRetained?: boolean;
}

export interface DaemonSessionArtifact {
  id: string;
  kind: DaemonSessionArtifactKind;
  storage: DaemonSessionArtifactStorage;
  source: DaemonSessionArtifactSource;
  status: DaemonSessionArtifactStatus;
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
  retention: DaemonSessionArtifactRetention;
  restoreState?: DaemonSessionArtifactRestoreState;
  persistenceWarning?: DaemonSessionArtifactPersistenceWarning;
  persistedAt?: string;
  clientRetained: boolean;
  createdAt: string;
  updatedAt: string;
  toolCallId?: string;
  toolName?: string;
  hookEventName?: string;
  clientId?: string;
}

export type KnownDaemonSessionArtifactChangeAction =
  | 'created'
  | 'updated'
  | 'removed';
export type DaemonSessionArtifactChangeAction =
  OpenStringUnion<KnownDaemonSessionArtifactChangeAction>;

export type KnownDaemonSessionArtifactRemovalReason =
  | 'eviction'
  | 'explicit'
  | 'unpin_to_ephemeral';
export type DaemonSessionArtifactRemovalReason =
  OpenStringUnion<KnownDaemonSessionArtifactRemovalReason>;

export interface DaemonSessionArtifactChange {
  action: DaemonSessionArtifactChangeAction;
  artifactId: string;
  artifact?: DaemonSessionArtifact;
  reason?: DaemonSessionArtifactRemovalReason;
}

export interface DaemonSessionArtifactsEnvelope {
  v: 1;
  sessionId: string;
  artifacts: DaemonSessionArtifact[];
  generatedAt: string;
  limits: {
    maxArtifacts: number;
  };
  warnings?: string[];
  warningDetails?: DaemonSessionArtifactWarningDetail[];
}

export interface DaemonArtifactLibrarySessionMetadata {
  displayName?: string;
  createdAt: string;
  archiveState: 'active' | 'archived';
  sourceType: string;
  sourceId?: string;
}

export interface DaemonArtifactLibrarySessionEnvelope
  extends DaemonSessionArtifactsEnvelope {
  session: DaemonArtifactLibrarySessionMetadata;
}

export interface DaemonArtifactLibraryMemberError {
  sessionId: string;
  status: number;
  code: string;
  message: string;
  snapshotSize?: number;
  maxBytes?: number;
  dimension?: 'snapshot' | 'line' | 'index' | 'replay' | 'artifact_library';
  measuredBytes?: number;
  retryable?: boolean;
}

export interface DaemonWorkspaceArtifactLibraryResult {
  v: 1;
  sessions: DaemonArtifactLibrarySessionEnvelope[];
  errors: DaemonArtifactLibraryMemberError[];
}

export type DaemonWorkspaceArtifactLibraryStreamEvent =
  | { type: 'start'; v: 1; total: number }
  | ({ type: 'session' } & DaemonArtifactLibrarySessionEnvelope)
  | ({ type: 'session_error'; v: 1 } & DaemonArtifactLibraryMemberError)
  | {
      type: 'complete';
      v: 1;
      total: number;
      succeeded: number;
      failed: number;
      skipped: number;
    }
  | {
      type: 'error';
      v: 1;
      status: number;
      code: string;
      message: string;
    };

export interface DaemonSessionArtifactMutationResult {
  v: 1;
  sessionId: string;
  changes: DaemonSessionArtifactChange[];
  warnings?: string[];
  warningDetails?: DaemonSessionArtifactWarningDetail[];
}

export interface DaemonSessionArtifactWarningDetail {
  code: string;
  operation: 'upsert' | 'remove' | 'restore' | (string & {});
  artifactIds?: string[];
  durability?: 'durable' | 'live_only' | 'unavailable' | (string & {});
  retryable?: boolean;
  message: string;
}

export type DaemonStatus =
  | 'ok'
  | 'warning'
  | 'error'
  | 'disabled'
  | 'not_started'
  | 'unknown';

/**
 * Closed taxonomy of structured error categories surfaced on diagnostic
 * status cells (workspace preflight, env, MCP guardrails). SDK consumers
 * can switch on a known set rather than parsing free-form messages.
 */
export const DAEMON_ERROR_KINDS = [
  'missing_binary',
  'blocked_egress',
  'auth_env_error',
  'init_timeout',
  'restore_timeout',
  'protocol_error',
  'missing_file',
  'parse_error',
  // Budget refusal under `--mcp-budget-mode=enforce`.
  'budget_exhausted',
  // Runtime MCP mutation routes (POST/DELETE /workspace/mcp/servers).
  'mcp_budget_would_exceed',
  'mcp_server_spawn_failed',
  'invalid_config',
  // A prompt exceeded the daemon-configured wallclock cap (or the
  // request's own `deadlineMs`, capped at the server flag).
  'prompt_deadline_exceeded',
  // An SSE writer's write was stuck waiting for `drain` — the consumer
  // stopped reading — past the daemon's writer-stall budget.
  'writer_idle_timeout',
  // The model response stream ended before a complete turn could be read.
  'model_stream_interrupted',
  // Tool-call loop protection stopped the current turn.
  'loop_detected',
  // A workspace auto-memory root could not be listed or stat'ed, or a
  // project root was refused because it is (or resolves through) a
  // symlink (reported per root in the auto-memory status `errors` cells).
  'readdir_failed',
  'stat_failed',
  'symlinked_root',
] as const;

export type DaemonErrorKind = (typeof DAEMON_ERROR_KINDS)[number];

export interface DaemonStatusCell {
  kind: string;
  status: DaemonStatus;
  error?: string;
  errorKind?: DaemonErrorKind;
  hint?: string;
}

export type DaemonMcpDiscoveryState =
  | 'not_started'
  | 'in_progress'
  | 'completed';

export type DaemonMcpServerRuntimeStatus =
  | 'connected'
  | 'connecting'
  | 'disconnected';

export type DaemonMcpTransport =
  | 'stdio'
  | 'sse'
  | 'http'
  | 'websocket'
  | 'sdk'
  | 'unknown';

export interface DaemonWorkspaceMcpServerStatus extends DaemonStatusCell {
  kind: 'mcp_server';
  name: string;
  mcpStatus?: DaemonMcpServerRuntimeStatus;
  transport: DaemonMcpTransport;
  disabled: boolean;
  hasOAuthTokens?: boolean;
  requiresAuth?: boolean;
  approvalState?: 'pending' | 'rejected';
  authenticationState?: 'pending' | 'succeeded' | 'failed';
  authenticationError?: string;
  source?: 'user' | 'project' | 'extension';
  configOrigin?:
    | 'user_settings'
    | 'workspace_settings'
    | 'project_mcp_json'
    | 'system_settings'
    | 'extension'
    | 'runtime';
  removable?: boolean;
  config?: {
    command?: string;
    args?: string[];
    httpUrl?: string;
    url?: string;
    cwd?: string;
  };
  description?: string;
  extensionName?: string;
  /**
   * Count of MCP resources (`resources/list`) this server advertises.
   * Rides the base status so a client can show "Resources: N" and gate a
   * resource browser without a separate fetch. Absent on older daemons;
   * present (including `0`) on newer daemons for non-disabled servers.
   * The full list is fetched lazily via `workspaceMcpResources()`.
   */
  resourceCount?: number;
  /**
   * Count of MCP prompts (`prompts/list`) this server advertises.
   * Inline-only — prompts have no drill-down endpoint (they surface as
   * slash commands). Absent on older daemons; present (including `0`) on
   * newer daemons for non-disabled servers.
   */
  promptCount?: number;
  /**
   * Why this server is not live, when known.
   * `'config'`  -- operator-disabled via `disabledMcpServers`.
   * `'budget'`  -- refused by the workspace MCP client budget
   *               (snapshot also surfaces `errorKind:
   *               'budget_exhausted'`).
   * Absent on older daemons.
   */
  disabledReason?: 'config' | 'budget';
}

/** Budget enforcement mode for MCP client guardrails. */
export type DaemonMcpBudgetMode = 'enforce' | 'warn' | 'off';

/**
 * MCP client budget status cell. Daemons advertising
 * `mcp_workspace_pool` emit workspace-scoped accounting; the legacy
 * no-pool fallback emits session-scoped accounting. Consumers MUST
 * tolerate unrecognized scope values — drop, don't fail.
 */
export interface DaemonMcpBudgetStatusCell extends DaemonStatusCell {
  kind: 'mcp_budget';
  /**
   * `'workspace'` means sessions inside the selected runtime share an
   * MCP pool and budget. `'session'` is the legacy per-session manager
   * used when `mcp_workspace_pool` is absent.
   *
   * The `string & {}` widening keeps IDE autocomplete + literal
   * narrowing for known scopes while allowing unknown scopes through
   * — the protocol contract is "consumers MUST tolerate additional
   * scope values, drop don't fail." See `qwen-serve-protocol.md`.
   */
  scope: 'session' | 'workspace' | (string & {});
  liveCount: number;
  /** Configured cap. Absent when mode is `off`. */
  budget?: number;
  mode: DaemonMcpBudgetMode;
  refusedCount: number;
}

/** Extra workspace directories persisted at workspace scope. */
export interface DaemonWorkspaceDirectories {
  v: 1;
  primaryDirectory: string;
  directories: string[];
}

/** Result of adding or removing one extra workspace directory. */
export interface DaemonWorkspaceDirectoriesMutation
  extends DaemonWorkspaceDirectories {
  changed: boolean;
  warnings: string[];
}

export interface DaemonWorkspaceMcpStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  runtimeEpoch?: number;
  source?: 'live' | 'cache';
  discoveryState?: DaemonMcpDiscoveryState;
  servers: DaemonWorkspaceMcpServerStatus[];
  errors?: DaemonStatusCell[];
  /** Live MCP client count, all transports. Absent on older daemons. */
  clientCount?: number;
  /** Configured budget. Absent when no cap set. */
  clientBudget?: number;
  /** Active enforcement mode. Absent on older daemons. */
  budgetMode?: DaemonMcpBudgetMode;
  /**
   * Workspace-level budget cells. Empty array (not absent) on newer
   * daemons when no budget is configured AND mode resolves to `off`.
   * Older daemons omit the field.
   */
  budgets?: DaemonMcpBudgetStatusCell[];
}

export type DaemonMcpConfigScope = 'user' | 'workspace';

export interface DaemonWorkspaceMcpConfigStatus {
  v: 1;
  effective: Record<string, unknown>;
  user: Record<string, unknown>;
  workspace: Record<string, unknown>;
}

export interface DaemonMcpConfigMutationResult {
  name?: string;
  serverName?: string;
  scope?: DaemonMcpConfigScope;
  config?: unknown;
  action?: 'enable' | 'disable';
  ok?: true;
  changed?: boolean;
  activation: 'applied' | 'deferred' | 'reconciling';
}

/** Response of `POST /workspace/mcp/initialize`. */
export interface DaemonWorkspaceMcpInitializeResult {
  /** True only when this request started a new background discovery task. */
  accepted: boolean;
}

export interface DaemonWorkspaceMcpReloadResult {
  accepted: boolean;
}

export interface DaemonWorkspaceMcpReloadOptions {
  forceReconnectAll?: boolean;
  forceReconnectWhich?: string[];
}

export interface DaemonWorkspaceMcpToolStatus {
  name: string;
  serverToolName?: string;
  description?: string;
  schema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  isValid: boolean;
  invalidReason?: string;
}

export interface DaemonWorkspaceMcpToolsStatus {
  v: 1;
  workspaceCwd: string;
  serverName: string;
  initialized: boolean;
  runtimeEpoch?: number;
  acpChannelLive: boolean;
  tools: DaemonWorkspaceMcpToolStatus[];
  errors?: DaemonStatusCell[];
}

/**
 * One resource advertised by an MCP server (`resources/list`). Metadata
 * only — content is read on demand in-chat via the `@<serverName>:<uri>`
 * reference reconstructed from the parent `serverName` + this `uri`.
 */
export interface DaemonWorkspaceMcpResourceStatus {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

/**
 * Drill-down payload returned by `workspaceMcpResources(serverName)`.
 * Mirrors `DaemonWorkspaceMcpToolsStatus`.
 */
export interface DaemonWorkspaceMcpResourcesStatus {
  v: 1;
  workspaceCwd: string;
  serverName: string;
  initialized: boolean;
  runtimeEpoch?: number;
  acpChannelLive: boolean;
  resources: DaemonWorkspaceMcpResourceStatus[];
  errors?: DaemonStatusCell[];
}

export type DaemonSkillLevel = 'project' | 'user' | 'extension' | 'bundled';

export interface DaemonWorkspaceSkillStatus extends DaemonStatusCell {
  kind: 'skill';
  name: string;
  description: string;
  level: DaemonSkillLevel;
  modelInvocable: boolean;
  disabledReason?: 'hard' | 'default' | 'inactive_extension';
  lockedScope?: 'system' | 'user' | 'systemDefaults';
  userInvocable?: false;
  installedPath?: string;
  argumentHint?: string;
  model?: string;
  /** Canonical name of the extension that provides this skill. */
  extensionName?: string;
  /** Localized presentation name; never use as an extension identity. */
  extensionDisplayName?: string;
}

export interface DaemonWorkspaceSkillsSnapshot {
  workspaceCwd: string;
  skills: Array<{
    name: string;
    description: string;
    body: string;
    model_invocable?: boolean;
    user_invocable?: boolean;
  }>;
}

export interface DaemonWorkspaceSkillsStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  runtimeEpoch?: number;
  skills: DaemonWorkspaceSkillStatus[];
  errors?: DaemonStatusCell[];
  /** Daemon observation metadata; omitted by direct runtime/config reads. */
  snapshot?: {
    observedAt: number;
    ageMs: number;
    stale: boolean;
    refreshing: boolean;
  };
}

/** Sanitized Skill and MCP snapshots built from one live session's Config. */
export interface DaemonSessionResourcesStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  skills: DaemonWorkspaceSkillsStatus;
  /**
   * Session-scoped MCP snapshot. Status, discovery, and accounting come from
   * the selected session's manager; workspace-owned pool, budget, and
   * discovery-error enrichments are absent. The name-keyed `hasOAuthTokens`,
   * `requiresAuth`, `authenticationState`, and `authenticationError` fields
   * are always absent; consumers must not treat their absence as a negative
   * authentication state.
   */
  mcp: DaemonWorkspaceMcpStatus;
}

export interface DaemonWorkspaceAcpStatusResult {
  channelLive: boolean;
}

export interface DaemonWorkspaceAcpPreheatResult {
  ready: boolean;
  channelLive: boolean;
  durationMs: number;
  reason?: 'timeout' | 'error';
  error?: string;
}

export interface DaemonWorkspaceRuntimeStatus {
  v: 1;
  workspaceCwd: string;
  state: 'cold' | 'starting' | 'active' | 'idle' | 'stopping';
  runtimeLive: boolean;
  runtimeEpoch: number;
  capabilities?: {
    mcp?: {
      state: 'not_started' | 'starting' | 'ready' | 'stale' | 'error';
      revision: number;
      runtimeEpoch?: number;
      error?: { code: string; message: string };
    };
    skills?: {
      state: 'not_started' | 'starting' | 'ready' | 'stale' | 'error';
      revision: number;
      runtimeEpoch?: number;
      error?: { code: string; message: string };
    };
  };
}

export interface DaemonWorkspaceProviderCurrent {
  authType?: string;
  modelId?: string;
  baseUrl?: string;
  fastModelId?: string;
  visionModelId?: string;
}

export interface DaemonWorkspaceProviderModel {
  configurationKey?: string;
  modelId: string;
  baseModelId: string;
  name: string;
  description?: string | null;
  contextLimit?: number;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  baseUrl?: string;
  envKey?: string;
  isCurrent: boolean;
  isRuntime: boolean;
  configOptions?: unknown[];
}

export interface DaemonWorkspaceProviderStatus extends DaemonStatusCell {
  kind: 'model_provider';
  authType: string;
  current: boolean;
  models: DaemonWorkspaceProviderModel[];
}

export interface DaemonWorkspaceProvidersStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  acpChannelLive?: boolean;
  current?: DaemonWorkspaceProviderCurrent;
  approvalMode?: DaemonApprovalMode;
  providers: DaemonWorkspaceProviderStatus[];
  errors?: DaemonStatusCell[];
}

/**
 * Workspace memory snapshot returned from
 * `GET /workspace/memory`. Mirrors the `kind / status / error?` cell
 * pattern used by mcp/skills/providers — adapters can render any of
 * the four with the same component.
 */
export type DaemonContextFileScope = 'workspace' | 'global';

export interface DaemonWorkspaceMemoryFile {
  kind: 'memory_file';
  path: string;
  scope: DaemonContextFileScope;
  bytes: number;
  /**
   * Present only for `workspaceMemory({ includeContent: true })` when the
   * read succeeded and the on-disk bytes are valid BOM-free UTF-8 — only
   * then may a client treat it as the file's full text for a replace
   * write. Absent for non-UTF-8/BOM'd files and for reads that raced a
   * write.
   */
  content?: string;
  /**
   * Present and true when `content` stops at the daemon's read cap, the
   * read raced a concurrent write, or the on-disk bytes are not BOM-free
   * UTF-8. `content` is omitted for the latter two cases; retrying
   * unchanged bytes cannot repair an encoding issue.
   */
  truncated?: boolean;
}

export interface DaemonWorkspaceMemoryStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  files: DaemonWorkspaceMemoryFile[];
  totalBytes: number;
  fileCount: number;
  ruleCount: number;
  errors?: DaemonStatusCell[];
}

/**
 * Scope of a managed auto-memory entry: `project` is the workspace's
 * project memory (the configured root under the runtime's memory base —
 * `~/.qwen/projects/.../memory` by default — plus, for a trusted
 * workspace, the repo-local `.qwen/memory`); `user` is the root shared
 * across every project (`<memory base>/memories`). The memory base is the
 * workspace runtime's storage base: the global `~/.qwen` unless the
 * runtime pins its own output dir.
 */
export type DaemonAutoMemoryScope = 'project' | 'user';

export interface DaemonAutoMemoryFile {
  kind: 'auto_memory_file';
  scope: DaemonAutoMemoryScope;
  /** Absolute path — pass back to `workspaceAutoMemoryFile()`. */
  path: string;
  title: string;
  description?: string;
  type?: string;
  category?: string;
  bytes: number;
  /** ISO timestamp of the file's last modification. */
  modifiedAt: string;
}

/**
 * Managed auto-memory listing returned from
 * `GET /workspace/auto-memory` (and `GET /workspaces/:workspace/
 * auto-memory`). The directories sit outside the bound workspace, so this
 * route (not `readWorkspaceFile`) is the way to browse them.
 * `initialized: false` and empty `entries` until a directory has been
 * created.
 */
export interface DaemonWorkspaceAutoMemoryStatus {
  v: 1;
  workspaceCwd: string;
  /** True when at least one managed root exists on disk. */
  initialized: boolean;
  /** Root directory of `user`-scoped entries (may not exist yet). */
  userDir: string;
  /** True when `userDir` exists and was walked. */
  userDirExists: boolean;
  /** The configured `project` root (may not exist yet). */
  projectDir: string;
  /**
   * The `project` roots that exist and were walked, in precedence order
   * (the configured root, then the repo-local `.qwen/memory` for a trusted
   * workspace). A project entry lives under exactly one of them.
   */
  projectDirs: string[];
  entries: DaemonAutoMemoryFile[];
  totalBytes: number;
  fileCount: number;
  errors?: DaemonStatusCell[];
}

/**
 * Body of `GET /workspace/auto-memory/file?path=...`. The path is
 * re-validated by the daemon against its auto-memory roots; `content`
 * is absent for BOM'd or non-UTF-8 files and for reads that raced a
 * write, and `contentUnavailable` then says which: `torn` is transient
 * (retry the read), `undecodable` is permanent until the file changes.
 * The `content`-absence contract matches `DaemonWorkspaceMemoryFile.content`;
 * unlike that type, `truncated` here is set only for the daemon's read cap.
 */
export interface DaemonAutoMemoryFileContent {
  scope: DaemonAutoMemoryScope;
  path: string;
  bytes: number;
  modifiedAt?: string;
  content?: string;
  truncated?: boolean;
  /** Set exactly when `content` is absent. */
  contentUnavailable?: 'torn' | 'undecodable';
}

/**
 * Body of `POST /workspace/memory`. `mode` defaults to `'append'`
 * server-side when omitted; clients SHOULD send it explicitly so a
 * future server-side default flip doesn't silently change semantics.
 */
export interface DaemonWriteMemoryRequest {
  scope: DaemonContextFileScope;
  content: string;
  mode?: 'append' | 'replace';
}

export interface DaemonWriteMemoryResult {
  ok: true;
  filePath: string;
  /**
   * Bytes actually written by THIS request. `0` when the daemon
   * short-circuited the write (`changed: false`) — e.g. whitespace-
   * only append. NOT the on-disk file size; callers needing that
   * should issue a `GET /workspace/memory` for the file's current
   * `bytes`.
   */
  bytesWritten: number;
  mode: 'append' | 'replace';
  /**
   * `true` when the daemon actually mutated the file on disk. `false`
   * for whitespace-only `append` requests that short-circuited
   * upstream — the route accepted the request as well-formed (200
   * OK) but the helper detected the trimmed content was empty and
   * skipped the write to avoid an mtime bump + a misleading
   * `memory_changed` event. SDK consumers can branch on this to
   * suppress redundant cache invalidation. Optional at the type
   * level for forward-compat with daemons that predate the field —
   * those return undefined and callers should treat that as
   * `changed: true` (the legacy contract).
   */
  changed?: boolean;
}

export type DaemonWorkspaceMemoryRememberContextMode = 'workspace' | 'clean';
export type DaemonWorkspaceMemoryRememberTargetScope = 'project' | 'user';

export type DaemonWorkspaceMemoryTaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed';

export type DaemonWorkspaceMemoryRememberTaskStatus =
  DaemonWorkspaceMemoryTaskStatus;

export type DaemonWorkspaceMemoryTopic =
  | 'user'
  | 'feedback'
  | 'project'
  | 'reference';

export interface DaemonWorkspaceMemoryRememberResult {
  summary?: string;
  filesTouched: string[];
  touchedScopes: Array<'user' | 'project'>;
}

export interface DaemonWorkspaceMemoryRememberTask {
  taskId: string;
  status: DaemonWorkspaceMemoryTaskStatus;
  contextMode: DaemonWorkspaceMemoryRememberContextMode;
  scope?: DaemonWorkspaceMemoryRememberTargetScope;
  createdAt: string;
  updatedAt: string;
  result?: DaemonWorkspaceMemoryRememberResult;
  error?: {
    code: string;
    message: string;
    details?: string;
  };
}

export interface DaemonWorkspaceMemoryRememberOptions {
  contextMode?: DaemonWorkspaceMemoryRememberContextMode;
  scope?: DaemonWorkspaceMemoryRememberTargetScope;
  clientId?: string;
}

export interface DaemonWorkspaceMemoryForgetMatch {
  topic: DaemonWorkspaceMemoryTopic;
  summary: string;
  filePath: string;
}

export interface DaemonWorkspaceMemoryForgetResult {
  summary?: string;
  removedEntries: DaemonWorkspaceMemoryForgetMatch[];
  touchedTopics: DaemonWorkspaceMemoryTopic[];
  touchedScopes: Array<'user' | 'project'>;
}

export interface DaemonWorkspaceMemoryForgetTask {
  taskId: string;
  status: DaemonWorkspaceMemoryTaskStatus;
  scope?: DaemonWorkspaceMemoryRememberTargetScope;
  createdAt: string;
  updatedAt: string;
  result?: DaemonWorkspaceMemoryForgetResult;
  error?: {
    code: string;
    message: string;
    details?: string;
  };
}

export interface DaemonWorkspaceMemoryForgetOptions {
  scope?: DaemonWorkspaceMemoryRememberTargetScope;
  clientId?: string;
}

export interface DaemonWorkspaceMemoryDreamResult {
  summary?: string;
  touchedTopics: DaemonWorkspaceMemoryTopic[];
  dedupedEntries: number;
}

export interface DaemonWorkspaceMemoryDreamTask {
  taskId: string;
  status: DaemonWorkspaceMemoryTaskStatus;
  createdAt: string;
  updatedAt: string;
  result?: DaemonWorkspaceMemoryDreamResult;
  error?: {
    code: string;
    message: string;
    details?: string;
  };
}

export interface DaemonWorkspaceMemoryDreamOptions {
  clientId?: string;
}

export type DaemonMemoryImportScope = 'project' | 'user';

export interface DaemonMemoryImportSourceFile {
  path: string;
  content: string;
}

export interface DaemonMemoryImportSource {
  version: 1;
  source: 'codex';
  files: DaemonMemoryImportSourceFile[];
}

export interface DaemonMemoryImportSection {
  id: string;
  groupId: string;
  title: string;
  path: string;
  line: number;
  content: string;
  references: string[];
  suggestedScope: DaemonMemoryImportScope | 'unassigned';
  sourceProject?: string;
  reason: string;
  selectable: boolean;
}

export interface DaemonMemoryImportEstimate {
  basis: 'source-only-with-context-reserve';
  modelCalls: number;
  sourceTokens: number;
  maxOutputTokens: number;
  reservedTokens: number;
  exceedsBudget: boolean;
  limits: {
    maxCalls: number;
    maxReservedTokens: number;
    batchSections: number;
    sourceBytes: number;
    contextBytes: number;
    outputTokens: number;
    promptBytes: number;
  };
}

export interface DaemonMemoryImportPreview {
  version: 1;
  kind: 'preview';
  digest: string;
  groups: Array<{
    id: string;
    scope: DaemonMemoryImportSection['suggestedScope'];
    sourceProject?: string;
    sectionIds: string[];
    estimate: DaemonMemoryImportEstimate;
  }>;
  sections: DaemonMemoryImportSection[];
  warnings: string[];
  estimate: DaemonMemoryImportEstimate;
}

export interface DaemonMemoryImportSelection {
  id: string;
  scope: DaemonMemoryImportScope;
}

export interface DaemonMemoryImportRequest {
  source: DaemonMemoryImportSource;
  selection: DaemonMemoryImportSelection[];
  idempotencyKey: string;
}

export interface DaemonMemoryImportItemResult {
  id: string;
  scope: DaemonMemoryImportScope;
  status: 'pending' | 'added' | 'duplicate' | 'conflict' | 'skipped' | 'failed';
  reason?: string;
  refs?: string[];
}

export interface DaemonMemoryImportResult {
  sourceSections: number;
  newDocuments: number;
  duplicateSections: number;
  conflictSections: number;
  failedSections: number;
}

export interface DaemonMemoryImportTask {
  version: 1;
  kind: 'task';
  id: string;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  items: DaemonMemoryImportItemResult[];
  usage: { modelCalls: number; reservedTokens: number };
  budget: { maxCalls: number; maxReservedTokens: number };
  result?: DaemonMemoryImportResult;
}

export type DaemonContentHash = `sha256:${string}`;

const DAEMON_CONTENT_HASH_RE = /^sha256:[0-9a-f]{64}$/;

export function isDaemonContentHash(
  value: unknown,
): value is DaemonContentHash {
  return typeof value === 'string' && DAEMON_CONTENT_HASH_RE.test(value);
}

export interface DaemonWorkspaceFile {
  kind: 'file';
  path: string;
  content: string;
  encoding: string;
  bom: boolean;
  lineEnding: 'crlf' | 'lf';
  sizeBytes: number;
  returnedBytes: number;
  truncated: boolean;
  hash?: DaemonContentHash;
  matchedIgnore: 'file' | 'directory' | null;
  originalLineCount: number | null;
  /**
   * Resume token for the next page, or `null` at the end. Optional in the type
   * because a daemon older than `workspace_file_read_cursor` sends neither
   * this nor `hasMore` — same reason `hash` is optional.
   */
  nextCursor?: string | null;
  /** Whether content remains beyond what was returned. */
  hasMore?: boolean;
}

export interface DaemonWorkspaceFileBytes {
  kind: 'file_bytes';
  path: string;
  offset: number;
  sizeBytes: number;
  returnedBytes: number;
  truncated: boolean;
  contentBase64: string;
  hash?: DaemonContentHash;
}

interface DaemonWorkspaceFileWriteRequestBase {
  path: string;
  content: string;
  bom?: boolean;
  encoding?: string;
  lineEnding?: 'crlf' | 'lf';
}

export type DaemonWorkspaceFileWriteRequest =
  | (DaemonWorkspaceFileWriteRequestBase & {
      mode: 'create';
      expectedHash?: DaemonContentHash;
    })
  | (DaemonWorkspaceFileWriteRequestBase & {
      mode: 'replace';
      expectedHash: DaemonContentHash;
    });

export interface DaemonWorkspaceFileEditRequest {
  path: string;
  oldText: string;
  newText: string;
  expectedHash: DaemonContentHash;
}

export interface DaemonWorkspaceFileWriteResult {
  kind: 'file_write';
  path: string;
  mode: 'create' | 'replace';
  created: boolean;
  sizeBytes: number;
  hash: DaemonContentHash;
  encoding: string;
  bom: boolean;
  lineEnding: 'crlf' | 'lf';
  matchedIgnore: 'file' | 'directory' | null;
}

export interface DaemonWorkspaceFileEditResult {
  kind: 'file_edit';
  path: string;
  replacements: 1;
  sizeBytes: number;
  hash: DaemonContentHash;
  encoding: string;
  bom: boolean;
  lineEnding: 'crlf' | 'lf';
  matchedIgnore: 'file' | 'directory' | null;
}

/**
 * Binary file upload request. The bytes are sent as
 * `application/octet-stream`; `path` is the target relative to the workspace
 * root. Uploads never overwrite — an occupied name is auto-numbered by the
 * daemon, and the returned `path` is the final server-confirmed name.
 */
export interface DaemonWorkspaceFileUploadRequest {
  path: string;
  data: ArrayBuffer | Uint8Array | Blob;
  signal?: AbortSignal;
  /** Omitted inherits the client's default; `0` disables the timeout. */
  timeoutMs?: number;
  /**
   * Browser-only upload progress. Requesting progress where
   * `XMLHttpRequest` is unavailable throws before sending.
   */
  onProgress?: (event: { loaded: number; total: number }) => void;
}

export interface DaemonWorkspaceFileUploadResult {
  kind: 'file_upload';
  path: string;
  sizeBytes: number;
  hash: DaemonContentHash;
}

/**
 * Subagent CRUD types. `agentType` on the wire is
 * the `name` field from the agent's frontmatter (case-insensitive);
 * `level` distinguishes project-/user-/builtin-/extension-level
 * registrations. Built-in / extension agents are read-only — POST and
 * DELETE return 403 `agent_readonly`.
 */
/**
 * Storage level for a subagent definition.
 *
 * `project` / `user` / `builtin` are the levels the `qwen serve`
 * daemon currently surfaces through `GET /workspace/agents` and the
 * per-`agentType` detail route.
 *
 * `extension` and `session` are present on the union for forward-
 * compat but the daemon does NOT return them today — the daemon-
 * scoped `SubagentManager` is constructed against a stub `Config`
 * whose `getActiveExtensions()` returns `[]` (extension plumbing has
 * no entry point through the workspace daemon yet) and session-level
 * subagents live in a runtime-only cache no CRUD route reads. SDK
 * consumers writing exhaustive switches over `DaemonAgentLevel`
 * should therefore include arms for both values but treat them as
 * unreachable on today's route surface — having them on the type
 * avoids a breaking SDK change when a future PR exposes either
 * source.
 */
export type DaemonAgentLevel =
  | 'project'
  | 'user'
  | 'builtin'
  | 'extension'
  | 'session';

export interface DaemonWorkspaceAgentSummary {
  kind: 'agent';
  name: string;
  description: string;
  level: DaemonAgentLevel;
  isBuiltin: boolean;
  hasTools: boolean;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  color?: string;
  background?: boolean;
  approvalMode?: string;
  permissionMode?: string;
  maxTurns?: number;
  mcpServerNames?: string[];
  hookEvents?: string[];
  runConfig?: { max_time_minutes?: number; max_turns?: number };
  extensionName?: string;
  filePath?: string;
}

export interface DaemonWorkspaceAgentDetail
  extends DaemonWorkspaceAgentSummary {
  systemPrompt: string;
  mcpServers?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
}

export interface DaemonWorkspaceAgentsStatus {
  v: 1;
  workspaceCwd: string;
  agents: DaemonWorkspaceAgentSummary[];
  errors?: DaemonStatusCell[];
}

/**
 * Body of `POST /workspace/agents`. The daemon translates `scope` into
 * the corresponding `SubagentLevel` (`workspace`→`project`,
 * `global`→`user`).
 */
export interface DaemonCreateAgentRequest {
  name: string;
  description: string;
  systemPrompt: string;
  scope: 'workspace' | 'global';
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  runConfig?: { max_time_minutes?: number; max_turns?: number };
  color?: string;
  approvalMode?: string;
  permissionMode?: string;
  maxTurns?: number;
  mcpServers?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
  background?: boolean;
}

export interface DaemonGeneratedAgentContent {
  name: string;
  description: string;
  systemPrompt: string;
}

/** Stateless generation events emitted by the resolved workspace runtime. */
export type DaemonWorkspaceGenerationEvent = DaemonSessionGenerationEvent;

export interface DaemonWorkspaceGenerationOptions {
  workspaceId?: string;
  modelPolicy?: 'fast-only';
  reasoningEffort?: Exclude<ReasoningSelection, 'default'>;
  signal?: AbortSignal;
  clientId?: string;
}

/**
 * Body of `POST /workspace/agents/:agentType`. `name` / `level` /
 * `filePath` / `isBuiltin` are intentionally omitted — agent type
 * comes from the URL, level is determined by the existing record, and
 * the other two are server-managed.
 */
export interface DaemonUpdateAgentRequest {
  description?: string;
  systemPrompt?: string;
  tools?: string[];
  disallowedTools?: string[];
  model?: string | null;
  runConfig?: { max_time_minutes?: number; max_turns?: number };
  color?: string | null;
  approvalMode?: string | null;
  permissionMode?: string | null;
  maxTurns?: number | null;
  mcpServers?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
  background?: boolean;
}

export interface DaemonAgentMutationResult {
  ok: true;
  agent: DaemonWorkspaceAgentDetail;
  /**
   * `true` when the daemon actually rewrote the agent definition;
   * `false` when the request was a no-op (every supplied field
   * already matched the existing record). The update route emits
   * the field on every response (introduced alongside the no-op
   * short-circuit); create responses currently omit it
   * because every successful create is a write — typed consumers
   * should treat `undefined` as `true` (the legacy contract). This
   * mirrors `DaemonWriteMemoryResult.changed`. Optional at the type
   * level for forward-compat with daemons that predate the field.
   */
  changed?: boolean;
}

export type DaemonEnvKind =
  | 'runtime'
  | 'platform'
  | 'sandbox'
  | 'proxy'
  | 'env_var'
  | 'memory';

export interface DaemonEnvCell extends DaemonStatusCell {
  kind: DaemonEnvKind;
  name: string;
  present?: boolean;
  /** Non-sensitive value; ALWAYS omitted for kind='env_var'. */
  value?: string;
}

export interface DaemonWorkspaceEnvStatus {
  v: 1;
  workspaceCwd: string;
  initialized: true;
  acpChannelLive: boolean;
  cells: DaemonEnvCell[];
  errors?: DaemonStatusCell[];
}

export type DaemonPreflightKind =
  | 'node_version'
  | 'cli_entry'
  | 'workspace_dir'
  | 'ripgrep'
  | 'git'
  | 'npm'
  | 'auth'
  | 'mcp_discovery'
  | 'skills'
  | 'providers'
  | 'tool_registry'
  | 'egress';

export interface DaemonPreflightCell extends DaemonStatusCell {
  kind: DaemonPreflightKind;
  locality: 'daemon' | 'acp';
  detail?: Record<string, unknown>;
}

export interface DaemonWorkspacePreflightStatus {
  v: 1;
  workspaceCwd: string;
  initialized: true;
  acpChannelLive: boolean;
  cells: DaemonPreflightCell[];
  errors?: DaemonStatusCell[];
}

export interface DaemonWorkspaceToolStatus {
  name: string;
  displayName?: string;
  description?: string;
  enabled: boolean;
}

export interface DaemonWorkspaceToolsStatus {
  v: 1;
  workspaceCwd: string;
  initialized: true;
  acpChannelLive: boolean;
  tools: DaemonWorkspaceToolStatus[];
  errors?: DaemonStatusCell[];
}

export interface DaemonSessionContextStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  state: DaemonSessionState;
  recovery?: {
    kind:
      | 'clean'
      | 'interrupted_prompt'
      | 'interrupted_turn'
      | 'degraded_history';
    canContinue: boolean;
    cancellationConfirmationId?: string;
  };
}

export type DaemonContinueSessionResult =
  | {
      accepted: true;
      interruption: 'interrupted_prompt' | 'interrupted_turn';
      promptId: string;
      lastEventId: number;
      eventEpoch?: string;
    }
  | {
      accepted: false;
      interruption: 'none' | 'interrupted_prompt' | 'interrupted_turn';
    };

/** Local category estimates are independent of the reported totalTokens. */
export interface DaemonContextCategoryBreakdown {
  systemPrompt: number;
  builtinTools: number;
  mcpTools: number;
  /** Instructions are separate when present; older producers combine them with memory. */
  instructionFiles?: number;
  memoryFiles: number;
  skills: number;
  /** Startup prelude outside the skill listing. Absent from older daemons. */
  startupContext?: number;
  /**
   * Independent conversation estimate after the startup prelude, never derived
   * from or capped by totalTokens. When `totalTokens` is 0
   * (no provider count yet: after a model switch, `/restore` or a resume) this
   * is a local estimate of the history rather than 0, so the rows include the
   * conversation. Older daemons report 0 there.
   */
  messages: number;
  /** @deprecated Legacy residual; accepted from old daemons but no longer emitted or displayed. */
  unattributed?: number;
  /** Cached prefix tokens; an annotation that overlaps categories. Absent from older daemons. */
  cachedTokens?: number;
  freeSpace: number;
  autocompactBuffer: number;
}

export interface DaemonContextToolDetail {
  name: string;
  tokens: number;
}

export interface DaemonContextMemoryDetail {
  path: string;
  tokens: number;
  /**
   * Absolute on-disk path when the row maps to a file the context preview
   * can open: inside the session workspace, or a global memory file. Absent
   * for synthetic aggregates and instruction files outside that readable
   * scope (parent-directory or extension files). Absent from older daemons.
   */
  absolutePath?: string;
}

export interface DaemonContextSkillDetail {
  name: string;
  tokens: number;
  loaded?: boolean;
  bodyTokens?: number;
}

export interface DaemonSessionContextUsage {
  modelName: string;
  totalTokens: number;
  contextWindowSize: number;
  breakdown: DaemonContextCategoryBreakdown;
  builtinTools: DaemonContextToolDetail[];
  mcpTools: DaemonContextToolDetail[];
  instructionFiles?: DaemonContextMemoryDetail[];
  memoryFiles: DaemonContextMemoryDetail[];
  skills: DaemonContextSkillDetail[];
  isEstimated?: boolean;
  showDetails?: boolean;
}

export interface DaemonSessionContextUsageStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  /**
   * Stable workspace root the session was admitted under. Unlike
   * `workspaceCwd` (the live target dir, which moves when a session enters a
   * worktree or `cd`s into a subdirectory), this stays at the registered
   * workspace root, so a client can resolve the owning workspace for file
   * reads. Absent from older daemons.
   */
  workspaceRoot?: string;
  usage: DaemonSessionContextUsage;
  formattedText: string;
}

export interface DaemonAvailableCommand {
  name: string;
  description?: string;
  input: { hint: string } | null;
  _meta?: Record<string, unknown> | null;
}

export interface DaemonSessionSupportedCommandsStatus {
  v: 1;
  sessionId: string;
  availableCommands: DaemonAvailableCommand[];
  availableSkills: string[];
  /** Whether Workflow is available for this session. */
  workflowsEnabled?: boolean;
  workflowToolFeatures?: {
    sourceRef: boolean;
    agentStepId: boolean;
    workflowStepId: boolean;
    /** Whether `run-saved` reads `args` and `sourceRef` from the request. */
    runSavedArgs?: boolean;
    /** Whether the `run-script` action exists. */
    runScript?: boolean;
    /**
     * Whether the session's model may run named workflows only. The host's
     * own `run-saved`, `run-script`, `retry` and `rerun` are not restricted.
     */
    nameOnly?: boolean;
    /**
     * Whether `retry` and `rerun` accept a run restored from history
     * (`isHistorical`), such as one a daemon restart interrupted.
     */
    retryHistorical?: boolean;
  };
  /** Reusable workflow definitions visible to this session. */
  savedWorkflows?: Array<{
    name: string;
    /** `extension` definitions are named `<extension>:<workflow>`. */
    source: 'project' | 'user' | 'extension';
  }>;
}

/** Parsed `export const meta` contract of a saved workflow script. */
export interface DaemonSavedWorkflowMeta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: Array<{ title: string; detail?: string; model?: string }>;
}

/** One saved workflow definition, resolved and read for display. */
export interface DaemonSessionSavedWorkflowDetail {
  v: 1;
  sessionId: string;
  name: string;
  source: 'project' | 'user' | 'extension';
  /** Absolute path of the `.js` file the definition was read from. */
  scriptPath: string;
  /** Full script source, `export const meta` included. */
  script: string;
  /** Parsed meta block, or null when the script declares none or it is malformed. */
  meta: DaemonSavedWorkflowMeta | null;
  /** Why `meta` is null although a meta block is present. */
  metaError?: string;
}

/**
 * Response for `GET /session/:id/saved-workflows/:name`. `workflow` is null
 * when the name is unknown or Workflow controls are unavailable for the
 * session (untrusted workspace) — the same shape on every transport.
 */
export interface DaemonSessionSavedWorkflowStatus {
  v: 1;
  sessionId: string;
  name: string;
  workflow: DaemonSessionSavedWorkflowDetail | null;
}

export type DaemonSessionTaskLifecycleStatus =
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type DaemonSessionProcessTaskLifecycleStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface DaemonSessionAgentTaskStatus {
  kind: 'agent';
  id: string;
  label: string;
  description: string;
  status: DaemonSessionTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  subagentType?: string;
  isBackgrounded: boolean;
  error?: string;
  resumeBlockedReason?: string;
  stats?: { totalTokens: number; toolUses: number; durationMs: number };
  recentActivities?: Array<{ name: string; description: string; at: number }>;
  prompt?: string;
  /** Tool call in the parent session that launched this agent. */
  toolUseId?: string;
  /**
   * `id` of the agent task that spawned this one. Absent for agents
   * launched by the top-level session. Sub-agents may spawn sub-agents
   * (bounded by `maxSubagentDepth`); clients render the roster as a tree
   * by correlating this against sibling `id`s.
   */
  parentAgentId?: string;
  /**
   * Display name (`subagentType`) of the spawning agent, captured at
   * registration time so it survives the parent's eviction from the
   * registry. Display-only.
   */
  parentName?: string;
  /** Launch depth (0-based; 0 = spawned by the top-level session). */
  depth?: number;
}

export interface DaemonSessionShellTaskStatus {
  kind: 'shell';
  id: string;
  label: string;
  description: string;
  status: DaemonSessionProcessTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  command: string;
  cwd: string;
  pid?: number;
  exitCode?: number;
  error?: string;
  toolUseId?: string;
}

export interface DaemonSessionMonitorTaskStatus {
  kind: 'monitor';
  id: string;
  label: string;
  description: string;
  status: DaemonSessionProcessTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  command: string;
  pid?: number;
  eventCount: number;
  lastEventTime: number;
  droppedLines: number;
  exitCode?: number;
  error?: string;
  ownerAgentId?: string;
  toolUseId?: string;
}

export interface DaemonWorkflowPhaseVisit {
  id: string;
  index: number;
  title: string;
  startedAt: number;
  endedAt?: number;
}

/** A phase the script declares in `meta.phases`, reached or not. */
export interface DaemonWorkflowPlannedPhase {
  title: string;
  detail?: string;
}

export type DaemonWorkflowDispatchStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'cached';

export interface DaemonWorkflowDispatchStatusEntry {
  stepId?: string;
  workflowCallId?: string;
  id: string;
  phaseVisitId: string | null;
  label: string;
  prompt: string;
  subagentId?: string;
  status: DaemonWorkflowDispatchStatus;
  dependsOn: string[];
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  error?: string;
}

export interface DaemonWorkflowApprovalStatusEntry {
  approvalId: string;
  subagentId: string;
  name: string;
  description: string;
  at: number;
}

interface DaemonWorkflowEventBase {
  id: string;
  at: number;
}

export type DaemonWorkflowEvent =
  | (DaemonWorkflowEventBase & {
      type: 'phase-started';
      phaseVisitId: string;
      title: string;
    })
  | (DaemonWorkflowEventBase & {
      type: 'phase-completed';
      phaseVisitId: string;
    })
  | (DaemonWorkflowEventBase & {
      type:
        | 'dispatch-queued'
        | 'dispatch-started'
        | 'dispatch-completed'
        | 'dispatch-cancelled'
        | 'dispatch-cached';
      dispatchId: string;
    })
  | (DaemonWorkflowEventBase & {
      type: 'dispatch-failed';
      dispatchId: string;
      error: string;
    })
  | (DaemonWorkflowEventBase & { type: 'log'; message: string })
  | (DaemonWorkflowEventBase & {
      type: 'approval-requested' | 'approval-settled';
      name: string;
      dispatchId?: string;
    })
  | (DaemonWorkflowEventBase & {
      type: 'workflow-completed' | 'workflow-cancelled';
    })
  | (DaemonWorkflowEventBase & {
      type: 'workflow-failed';
      error: string;
    });

/**
 * A workflow run's large-run flag: the first size threshold it crossed. Mirrors
 * the daemon's `ServeWorkflowSizeWarning`.
 */
export interface DaemonWorkflowSizeWarning {
  axis: 'agents' | 'tokens';
  /** Dispatches issued by the run, excluding journal replays. */
  scheduledAgents: number;
  totalTokens: number;
  projectedTokens: number;
  agentCap: number;
  tokenCap: number;
  /** Whether the agent threshold came from the size guideline setting. */
  capFromGuideline: boolean;
  at: number;
}

export interface DaemonWorkflowCallTrace {
  id: string;
  stepId?: string;
  workflowName?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startedAt: number;
  endedAt?: number;
  error?: string;
}

/**
 * Start input for the `run-saved` and `run-script` workflow actions. The
 * control actions ignore it: a retry or rerun replays the original run's own
 * `args` and `sourceRef`. Mirrors the daemon's `ServeWorkflowActionInput`.
 */
export interface DaemonWorkflowActionInput {
  /** Bound to the script's `args` global; any JSON value. */
  args?: unknown;
  /** The caller's own definition id and revision, recorded on the run. */
  sourceRef?: { id: string; revision: string };
  /** `run-script` only: the script source to run. */
  script?: string;
}

export interface DaemonSessionWorkflowTaskStatus {
  sourceRef?: { id: string; revision: string };
  workflowCalls?: DaemonWorkflowCallTrace[];
  workflowCallsTruncated?: boolean;
  kind: 'workflow';
  id: string;
  /** Tool call in the parent session that launched this workflow. */
  toolUseId?: string;
  /** Chat that owns the dispatch transcripts, including project-wide history. */
  parentSessionId?: string;
  /** Saved workflow definition name, when this run came from one. */
  workflowName?: string;
  /**
   * Restored from the project snapshot store. `pause` and `resume` do not
   * apply; `delete-history` does, and so do `retry` and `rerun` when
   * `workflowToolFeatures.retryHistorical` is reported.
   */
  isHistorical?: boolean;
  /**
   * The run was launched with `args` too large for its snapshot to keep. It
   * is one reason for {@link argsUnavailable}, reported separately so a
   * client can say which.
   */
  argsOmitted?: true;
  /**
   * The run cannot be retried or rerun from history because its history does
   * not have the `args` to start it with: they were too large to keep
   * (`argsOmitted`), or the snapshot predates keeping them at all and so
   * cannot say whether the run had any. Offer neither action when this is
   * set -- the daemon answers both with `workflow_args_unavailable`.
   */
  argsUnavailable?: true;
  sourceRunId?: string;
  startMode?: 'retry' | 'rerun';
  label: string;
  description: string;
  status: DaemonSessionTaskLifecycleStatus | 'pausing';
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  isBackgrounded: boolean;
  currentPhase: string | null;
  phaseVisits: DaemonWorkflowPhaseVisit[];
  /**
   * The phases the script declares in `meta.phases`, in order. Present from
   * the start of the run, so a client can show phases the script has not
   * reached yet; absent when the script declares none, and on daemons that
   * predate the field.
   */
  plannedPhases?: DaemonWorkflowPlannedPhase[];
  dispatches: DaemonWorkflowDispatchStatusEntry[];
  agentsDispatched: number;
  agentsCompleted: number;
  /** Calls re-run from a prior failed or interrupted attempt. */
  agentsRespawned?: number;
  /** Present once the run crossed a large-run threshold. */
  sizeWarning?: DaemonWorkflowSizeWarning;
  tokensSpent: number;
  tokenBudgetTotal: number | null;
  recentLogs: string[];
  /** Ordered runtime facts; absent for snapshots created before event tracing. */
  events?: DaemonWorkflowEvent[];
  pendingApprovalCount: number;
  pendingApprovals?: DaemonWorkflowApprovalStatusEntry[];
  error?: string;
}

export interface DaemonSessionScheduledTaskStatus {
  id: string;
  /** 'cron' for session-scoped cron_create jobs, 'wakeup' for self-paced loop_wakeup. */
  source: 'cron' | 'wakeup';
  cronExpr: string;
  prompt: string;
  recurring: boolean;
  createdAt: number;
  expiresAt: number | null;
  lastFiredAt: number | null;
  nextRunAt: number | null;
  gate?: string;
  /** False when the owning session's scheduler has been disabled. */
  enabled?: boolean;
}

export type DaemonSessionCancelableTaskKind =
  | DaemonSessionTaskWithWorkflowStatus['kind']
  | 'cron';

export type DaemonSessionTaskStatus =
  | DaemonSessionAgentTaskStatus
  | DaemonSessionShellTaskStatus
  | DaemonSessionMonitorTaskStatus;

export type DaemonSessionTaskWithWorkflowStatus =
  | DaemonSessionTaskStatus
  | DaemonSessionWorkflowTaskStatus;

export interface DaemonSessionTasksStatus {
  v: 1;
  sessionId: string;
  now: number;
  tasks: DaemonSessionTaskStatus[];
  /** Present when requested with `includeSubSessions`. */
  subSessions?: DaemonSessionSubSessionTaskStatus[];
  /** Active in-memory session-scoped cron jobs and pending loop wakeups. */
  scheduledTasks?: DaemonSessionScheduledTaskStatus[];
}

/**
 * A launch this session made that the daemon follows: a person's send from
 * its page, or the model's `create_sub_session` in `first-turn` mode or in
 * `sent` mode when the daemon reports it back.
 * Kept in daemon memory, so a daemon restart forgets it.
 */
export interface DaemonSessionSubSessionTaskStatus {
  kind: 'session';
  /** The completion's task id. */
  id: string;
  /** The session the message went to. */
  sessionId: string;
  workspaceCwd: string;
  label: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  /** A person sent it from the session page, not the session's model. */
  byPerson: boolean;
  /**
   * The target is waiting on a permission or a question. Absent from daemons
   * that predate it.
   */
  waitingForInput?: boolean;
}

/**
 * On-demand detail for one shell task. `memoryBytes` is the resident memory
 * of the shell's process tree (shared pages counted once per process);
 * `outputTail` is the last few KB of the captured stdout/stderr.
 */
export interface DaemonSessionShellTaskRuntime {
  memoryBytes?: number;
  outputBytes?: number;
  outputModifiedAt?: number;
  outputTail?: string;
  outputTailTruncated?: boolean;
  outputError?: string;
}

export interface DaemonSessionTaskRuntimeStatus {
  v: 1;
  sessionId: string;
  taskId: string;
  /** Null when the task is unknown/evicted or is not a shell task. */
  runtime: DaemonSessionShellTaskRuntime | null;
  /** Reconstructed terminal shell task metadata when evicted from memory. */
  task?: DaemonSessionShellTaskStatus;
}

export interface DaemonSessionAgentsStatus {
  v: 1;
  sessionId: string;
  now: number;
  tasks: DaemonSessionAgentTaskStatus[];
}

export interface DaemonAgentTraceNode {
  agentId: string;
  agentType: string;
  description: string;
  parentSessionId: string;
  parentAgentId: string | null;
  rootAgentId: string;
  toolUseId?: string;
  depth?: number;
  status?: 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
  createdAt: string;
  lastUpdatedAt?: string;
  lastError?: string;
  lineageState: 'complete' | 'orphaned' | 'cycle';
}

export interface DaemonAgentTrace {
  v: 1;
  sessionId: string;
  nodes: DaemonAgentTraceNode[];
  rootAgentIds: string[];
  warnings: string[];
}

export interface DaemonSessionWorkflowTasksStatus {
  v: 1;
  sessionId: string;
  now: number;
  tasks: DaemonSessionTaskWithWorkflowStatus[];
  /** Active in-memory session-scoped cron jobs and pending loop wakeups. */
  scheduledTasks?: DaemonSessionScheduledTaskStatus[];
}

export interface DaemonLspServerStatus {
  name: string;
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'READY' | 'FAILED';
  languages: string[];
  transport?: string;
  command?: string;
  error?: string;
}

export interface DaemonSessionLspStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  enabled: boolean;
  configuredServers: number;
  readyServers: number;
  failedServers: number;
  inProgressServers: number;
  notStartedServers: number;
  statusUnavailable?: true;
  initializationError?: string;
  servers: DaemonLspServerStatus[];
}

export interface DaemonSessionStatsModelMetrics {
  api: {
    totalRequests: number;
    totalErrors: number;
    totalLatencyMs: number;
  };
  tokens: {
    prompt: number;
    /** Provider-reported candidate tokens; may already include reasoning. */
    candidates: number;
    /** Prompt plus all generated output, with reasoning counted once. */
    total: number;
    cached: number;
    /** Reasoning tokens, shown as a subset of generated output. */
    thoughts: number;
  };
  /** Streaming timing; absent until a streamed request records its TTFT. */
  generation?: {
    /** Streamed requests with a recorded time to first token. */
    timedRequests: number;
    totalTtftMs: number;
    /**
     * Time from the first to the last visible output, summed over requests
     * whose window is at least 100 ms. With `totalThroughputOutputTokens` it
     * gives the generation-window rate that clients before
     * `totalOutputSpeedDurationMs` show.
     */
    totalGenerationDurationMs: number;
    /** Output tokens of the requests in `totalGenerationDurationMs`. */
    totalThroughputOutputTokens: number;
    /**
     * Time from the first to the last visible output, summed over every timed
     * request like `totalTtftMs`. Absent from older daemons.
     */
    totalTimedGenerationDurationMs?: number;
    /**
     * Output tokens, reasoning counted once, of the timed requests that
     * reported any. Absent from older daemons.
     */
    totalOutputSpeedTokens?: number;
    /**
     * TTFT plus generation time of the requests in `totalOutputSpeedTokens`:
     * output speed divides the tokens by it. Absent from older daemons.
     */
    totalOutputSpeedDurationMs?: number;
  };
  /**
   * Most recent timed, non-internal responses (oldest first, at most 200).
   * Absent until a streamed response records its timing, and from older
   * daemons.
   */
  timingSamples?: Array<{
    /** Event time, epoch ms. */
    at: number;
    ttftMs: number;
    /**
     * From the first to the last visible output. Output speed divides
     * `outputTokens` by `ttftMs + generationMs`; for a daemon without
     * `generation.totalOutputSpeedDurationMs`, by `generationMs` when it is at
     * least 100 ms.
     */
    generationMs: number;
    /** Reasoning counted once; older daemons sent the provider's count. */
    outputTokens: number;
    /** Subagent that issued the request; absent for the main conversation. */
    source?: string;
  }>;
  /** Failed API calls; absent until the first failure, and from older daemons. */
  failures?: {
    /** Count per HTTP status code, else error type, else `unknown`. */
    byKind: Record<string, number>;
    /** Most recent failures, oldest first, at most 50. */
    recent: Array<{ at: number; kind: string; source?: string }>;
  };
}

export interface DaemonSessionStatsToolByName {
  count: number;
  success: number;
  fail: number;
  durationMs: number;
  /** Measured parts of the raw duration, in milliseconds. */
  timing?: { attributedMs: number; overlapMs: number };
  decisions: {
    accept: number;
    reject: number;
    modify: number;
    auto_accept: number;
  };
}

export interface DaemonSessionStatsSkillByName {
  count: number;
  success: number;
  fail: number;
}

/** One subagent invocation's token consumption, with readable labels. */
export interface DaemonSessionStatsSource {
  /** Unique invocation id of the subagent. */
  id: string;
  /** Agent type name (e.g. "general-purpose"). */
  type: string;
  /** Business/task name for this invocation. */
  name: string;
  tokens: DaemonSessionStatsModelMetrics['tokens'];
}

/** Returned from `GET /session/:id/stats`. */
export interface DaemonSessionStatsStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  sessionStartTimeMs: number;
  durationMs: number;
  promptCount: number;
  models: Record<string, DaemonSessionStatsModelMetrics>;
  /**
   * Per-subagent-invocation token totals, sorted by total tokens desc.
   * `main` conversation calls are excluded — they are the aggregate remainder.
   */
  sources?: DaemonSessionStatsSource[];
  tools: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    totalDurationMs: number;
    byName: Record<string, DaemonSessionStatsToolByName>;
  };
  files: {
    totalLinesAdded: number;
    totalLinesRemoved: number;
  };
  skills?: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    byName: Record<string, DaemonSessionStatsSkillByName>;
  };
}

/**
 * Summary window the usage dashboard aggregates over (UI: Today / 7D / 30D).
 * `week` = trailing 7 days, `month` = trailing 30 days. Mirrors the subset of
 * core's `TimeRange` the route accepts.
 */
export type DaemonUsageRange = 'today' | 'week' | 'month';

/**
 * Flattened summary totals for the usage dashboard hero + breakdown tiles.
 * Mirrors core's `UsageDashboardTotals`.
 */
export interface DaemonUsageDashboardTotals {
  totalTokens: number;
  inputTokens: number;
  /** Output tokens with reasoning counted once, so input + output = total. */
  outputTokens: number;
  cachedTokens: number;
  /** Raw reasoning count; most providers already include it in outputTokens. */
  thoughtsTokens: number;
  requests: number;
  sessions: number;
  toolCalls: number;
  linesAdded: number;
  linesRemoved: number;
  /** cachedTokens / inputTokens as a 0..1 fraction (0 when there is no input). */
  cacheReadRate: number;
}

/** One model's token share of the range. Mirrors core's `UsageModelShare`. */
export interface DaemonUsageModelShare {
  model: string;
  totalTokens: number;
  /** cachedTokens / inputTokens, 0..1. */
  cacheReadRate: number;
  /** totalTokens / range total, 0..1. */
  share: number;
}

/** One skill's invocation count over the range. Mirrors `UsageSkillCall`. */
export interface DaemonUsageSkillCall {
  name: string;
  count: number;
}

/** Tokens plus distinct active-session counts for daily charts. Mirrors `UsageDailyPoint`. */
export interface DaemonUsageDailyPoint {
  date: string;
  tokens: number;
  /** Distinct `sessionId`s from ended non-supplement records and ledger rows on this date. */
  sessions: number;
}

/** One heatmap cell: tokens (intensity) + cache rate. Mirrors `UsageHeatmapDay`. */
export interface DaemonUsageHeatmapDay {
  tokens: number;
  /** cachedTokens / inputTokens for that day, 0..1. */
  cacheReadRate: number;
}

/**
 * Returned from `GET /usage/dashboard`. Aggregate local token usage across all
 * projects, powering the Daemon Status "统计 / Usage" tab. Mirrors core's
 * `UsageDashboard`.
 */
export interface DaemonUsageDashboard {
  generatedAt: string;
  /** The window `summary` covers; the heatmap below is always ~6 months. */
  range: DaemonUsageRange;
  summary: DaemonUsageDashboardTotals;
  /** Per-model token share for the range, sorted by tokens desc. */
  models: DaemonUsageModelShare[];
  /** Skill invocations for the range, sorted by count desc. */
  skills: DaemonUsageSkillCall[];
  /** Per-day tokens + distinct active-session counts across the range window. */
  daily: DaemonUsageDailyPoint[];
  /** Per-day cells keyed by local `YYYY-MM-DD`, trailing `heatmapDays`. */
  heatmap: Record<string, DaemonUsageHeatmapDay>;
  heatmapDays: number;
}

/** Returned from `POST /session/:id/model`. ACP currently allows an opaque body. */
export interface SetModelResult {
  [key: string]: unknown;
}

/** Returned from `POST /session/:id/feedback`. */
export interface RateSessionTurnResult {
  /**
   * False when the session workspace's `ui.enableUserFeedback` setting
   * suppresses collection; true once the event reached the session's
   * telemetry logger. RUM delivery itself remains best-effort and is
   * additionally gated by the usage-statistics opt-in.
   */
  recorded: boolean;
}

/** Creation-only selection; does not change shared defaults or later session behavior. */
export interface SessionStartupConfig {
  modelServiceId: string;
  reasoningEffort?: ReasoningSelection;
}

/** Confirmed state after startup preparation, not a lifetime policy. */
export interface SessionStartupConfigApplied extends SessionStartupConfig {
  effectiveReasoning?:
    | {
        state: 'enabled';
        effort?: Exclude<ReasoningSelection, 'default' | 'none'>;
      }
    | { state: 'disabled' }
    | { state: 'provider-default' };
}

/** Returned from `POST /session/:id/config-option`. */
export const DAEMON_REASONING_SELECTIONS = [
  'none',
  'default',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type ReasoningSelection = (typeof DAEMON_REASONING_SELECTIONS)[number];

export interface ReasoningSelectionOptions {
  persist?: boolean;
  /** Set an initial default for an explicit tier when no default exists. */
  persistIfUnset?: boolean;
}

export interface DaemonSessionConfigOptionResult {
  configOptions: unknown[];
  /** For workflow_mode, confirms session persistence; reasoning_effort retains settings persistence semantics. */
  persisted: boolean;
}

/** Returned from `POST /session/:id/language`. */
export interface SetSessionLanguageResult {
  language: string;
  outputLanguage: string | null;
  refreshed: boolean;
}

/**
 * Returned from `POST /language` (capability `user_language_sync`). The
 * sessionless user-level sync succeeds with zero sessions; the `refresh`
 * summary reports the best-effort runtime fan-out.
 */
export interface SetUserLanguageResult {
  language: string;
  /** Resolved output language, or `null` when `syncOutputLanguage` was false. */
  outputLanguage: string | null;
  refresh: {
    /** Runtimes that applied the switch over a live channel. */
    runtimes: number;
    /** Sessions attempted (per-session failures are counted in `failed`). */
    sessions: number;
    /** Session-level refresh failures plus failed runtimes. */
    failed: number;
  };
}

/**
 * Closed enumeration of session approval modes the
 * daemon exposes via `POST /session/:id/approval-mode`. Mirrors core's
 * `ApprovalMode` enum — the drift detector test in
 * `packages/cli/src/acp-integration/approvalMode.test.ts` walks the
 * core enum and fails CI if any value is missing here.
 *
 * Order matters for diagnostic UIs that render the modes in the
 * advertised sequence.
 */
export const DAEMON_APPROVAL_MODES = PERMISSION_MODES;
export type DaemonApprovalMode = PermissionMode;

/**
 * Result body of `POST /session/:id/approval-mode`. `previous` and
 * `mode` are typed as `string` (rather than `DaemonApprovalMode`) so
 * older SDK builds against a hypothetical future fifth mode literal
 * still parse — branch on the values you handle and treat the rest as
 * opaque. `persisted: true` indicates the change was also written to
 * `tools.approvalMode` in workspace settings (set via the route's
 * optional `persist: true` body flag).
 */
export interface DaemonApprovalModeResult {
  sessionId: string;
  planExecutionMode?: string;
  mode: string;
  previous: string;
  persisted: boolean;
}

/**
 * Result body of `POST /workspace/tools/:name/
 * enable`. The `enabled` flag echoes the requested state; daemon
 * always succeeds when the bridge has a `persistDisabledTools` hook
 * (production wires it). Already-registered tools in active sessions
 * are not retroactively unregistered — see `tool_toggled` event docs.
 */
export interface DaemonToolToggleResult {
  toolName: string;
  enabled: boolean;
}

export type DaemonSkillToggleActivation =
  | 'applied'
  | 'deferred'
  | 'reconciling'
  | 'partial';

export type DaemonUserSkillActivation =
  | { state: 'enabled' }
  | { state: 'disabled'; mode?: 'hard' | 'default' };

export interface DaemonUserSkillsActivationResult {
  scope: 'user';
  state: 'enabled' | 'disabled';
  mode?: 'hard' | 'default';
  /** Queue disposition for this write, not effective Skill availability. */
  propagation: 'queued' | 'deferred' | 'not_required';
  results: Array<{ skillName: string; changed: boolean }>;
}

export interface DaemonSkillToggleMutationSkill {
  name: string;
  enabled: boolean;
}

export interface DaemonSkillToggleMutation {
  id: string;
  kind: 'skill_toggle';
  skills: DaemonSkillToggleMutationSkill[];
  activation: DaemonSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
}

export interface DaemonSkillToggleResult {
  skillName: string;
  enabled: boolean;
  changed: boolean;
  activation: DaemonSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
}

export interface DaemonSkillRefreshResult {
  sessionsRefreshed: number;
  sessionsFailed: number;
  configsRefreshed: number;
  configsFailed: number;
  reason: 'all';
}

/** Per-target error codes returned by older daemon versions. */
export type DaemonSkillBatchToggleErrorCode =
  | 'skill_not_found'
  | 'skill_not_toggleable'
  | 'skill_inactive_extension';

export interface DaemonSkillBatchToggleError {
  skillName: string;
  code: DaemonSkillBatchToggleErrorCode;
  error: string;
  reason?: 'not_user_invocable' | 'inactive_extension' | 'locked';
  lockedScope?: 'system' | 'user' | 'systemDefaults';
}

export interface DaemonSkillBatchToggleResult {
  enabled: boolean;
  activation: DaemonSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
  results: DaemonSkillBatchToggleItem[];
  errors: DaemonSkillBatchToggleError[];
}

export interface DaemonSkillBatchToggleItem {
  skillName: string;
  enabled: boolean;
  changed: boolean;
}

export type DaemonSkillScope = 'workspace' | 'global';

export type DaemonSkillInstallSource =
  | { type: 'github'; url: string }
  | { type: 'folder'; path: string }
  | { type: 'zip'; contentBase64: string };

export interface DaemonSkillInstallRequest {
  name: string;
  scope: DaemonSkillScope;
  source: DaemonSkillInstallSource;
}

export type DaemonSkillConfigInstallRequest =
  | DaemonSkillInstallRequest
  | {
      name: string;
      scope: DaemonSkillScope;
      attemptId?: string;
      source: { type: 'zip-file'; path: string; sha256?: string };
    };

export interface DaemonSkillInstallOptions {
  signal?: AbortSignal;
  /** Native sources default to 130 seconds; 0 disables only the client timeout. */
  timeoutMs?: number;
}

export interface DaemonSkillArchiveInstallRequest
  extends Omit<DaemonWorkspaceFileUploadRequest, 'path'> {
  name: string;
  attemptId?: string;
}

export interface DaemonSkillArchiveInstallResult
  extends DaemonSkillMutationResult {
  attemptId: string;
  archiveSha256: string;
}

export interface DaemonSkillInstallAttempt {
  attemptId: string;
  scope: DaemonSkillScope;
  skillName: string;
  workspaceId: string;
  generationId?: number;
  state: 'running' | 'committed' | 'not_committed' | 'recovery_required';
  phase:
    | 'receiving'
    | 'copying'
    | 'waiting'
    | 'extracting'
    | 'publishing'
    | 'cleanup';
  archiveSha256?: string;
  result?: DaemonSkillMutationResult;
  error?: { code: string; message: string; retainedPaths?: string[] };
}

export interface DaemonSkillMutationResult {
  skillName: string;
  scope: DaemonSkillScope;
  installedPath?: string;
  deleted?: boolean;
  activation?: DaemonSkillToggleActivation;
  attemptId?: string;
  archiveSha256?: string;
  activationWarning?: string;
}

export interface DaemonSettingDescriptor {
  key: string;
  type: string;
  label: string;
  category: string;
  description?: string;
  requiresRestart: boolean;
  default: unknown;
  /**
   * The value a host writes when it toggles a boolean that has no stored
   * value and no schema default, mirroring `unsetToggleValue` in the CLI
   * settings dialogs. Absent when the schema does not declare one.
   */
  unsetToggleValue?: boolean;
  options?: ReadonlyArray<{ value: string | number; label: string }>;
  values: {
    effective: unknown;
    user?: unknown;
    workspace?: unknown;
  };
}

export interface DaemonWorkspaceSettingsStatus {
  v: 1;
  warnings?: Array<{
    type: 'corrupted';
    recovered: boolean;
  }>;
  settings: DaemonSettingDescriptor[];
}

export interface DaemonSettingUpdateResult {
  key: string;
  scope: 'workspace' | 'user';
  value: unknown;
  requiresRestart: boolean;
  /** This Generated UI workspace write checked all local workspace runtimes. */
  restartCheckCoversAllWorkspaces?: boolean;
}

export interface DaemonModelConfiguration {
  key: string;
  authType: string;
  modelId: string;
  name?: string;
  baseUrl?: string;
  envKey?: string;
  contextWindowSize?: number;
  canEditContextWindow?: boolean;
  purpose: 'chat' | 'image' | 'voice' | 'realtime';
  imageModel?: string;
  advisorModel?: string;
}

export type DaemonModelPreferenceScope = 'user' | 'workspace';
export type DaemonModelPreferenceEffort = Exclude<
  ReasoningSelection,
  'none' | 'default'
>;
export type DaemonModelPreferenceField = 'enabled' | 'effort' | 'contextWindow';
export type DaemonModelPreferenceSource =
  | DaemonModelPreferenceScope
  | 'system'
  | 'model';

export interface DaemonModelPreference {
  contextWindow?: number;
  reasoning?: { enabled?: boolean; effort?: DaemonModelPreferenceEffort };
}

export interface DaemonModelPreferenceRow {
  key: string;
  modelId: string;
  authType: string;
  name: string;
  provider?: string;
  isCurrent: boolean;
  contextLimit: number;
  reasoning?: {
    canEnable: boolean;
    canDisable: boolean;
    efforts: DaemonModelPreferenceEffort[];
    effortEnablesThinking: boolean;
  };
  locked: DaemonModelPreferenceField[];
  values: {
    user: DaemonModelPreference;
    workspace: DaemonModelPreference;
    userEffective: DaemonModelPreference;
    effective: DaemonModelPreference;
    inherited: Record<DaemonModelPreferenceScope, DaemonModelPreference>;
  };
  sources: Record<DaemonModelPreferenceField, DaemonModelPreferenceSource>;
  inheritedSources: Record<
    DaemonModelPreferenceScope,
    Record<DaemonModelPreferenceField, DaemonModelPreferenceSource>
  >;
}

export interface DaemonModelPreferences {
  workspaceWritable: boolean;
  models: DaemonModelPreferenceRow[];
}

export interface DaemonModelPreferencesPatch {
  scope: DaemonModelPreferenceScope;
  changes: Array<{
    key: string;
    contextWindow?: number | null;
    reasoning?: {
      enabled?: boolean | null;
      effort?: DaemonModelPreferenceEffort | null;
    };
  }>;
}

export interface DaemonModelConfigurationUpdateResult {
  updated: true;
  requiresRestart: boolean;
  runtimeSync?: DaemonModelProviderRuntimeSyncResult;
}

/** Identifies a configured model to remove from `modelProviders`. */
export interface DaemonModelDeleteRequest {
  key?: string;
  authType: string;
  modelId: string;
  baseUrl?: string;
}

export interface DaemonModelProviderRuntimeSyncResult {
  status: 'applied' | 'deferred' | 'failed';
  modelCatalogWarning?: string;
}

export interface DaemonModelDeleteResult {
  removed: boolean;
  clearedActiveModel: boolean;
  /** True when a committed write targets a restart-required setting. */
  requiresRestart?: boolean;
  runtimeSync?: DaemonModelProviderRuntimeSyncResult;
}

export type DaemonVoiceMode = 'hold' | 'tap';

export type DaemonVoiceTransport =
  | 'qwen-asr-chat'
  | 'qwen-asr-realtime'
  | 'dashscope-task-realtime';

export interface DaemonVoiceModelDescriptor {
  name?: string;
  baseUrl?: string;
  contextWindow?: number;
  id: string;
  authType?: string;
  transport: DaemonVoiceTransport;
}

export interface DaemonWorkspaceVoiceStatus {
  v: 1;
  workspaceCwd: string;
  enabled: boolean;
  mode: DaemonVoiceMode;
  language: string;
  voiceModel: string | null;
  availableVoiceModels: DaemonVoiceModelDescriptor[];
  modelCatalogWarning?: string;
}

export interface DaemonWorkspaceVoiceUpdate {
  enabled?: boolean;
  mode?: DaemonVoiceMode;
  language?: string;
  voiceModel?: string;
}

export type DaemonVoiceAudioInput = Blob | ArrayBuffer | Uint8Array;

export interface DaemonWorkspaceVoiceTranscribeOptions {
  mimeType: string;
  voiceModel?: string;
  clientId?: string;
  timeoutMs?: number;
}

export interface DaemonWorkspaceVoiceTranscriptionResult {
  v: 1;
  text: string;
  model: string;
  transport: DaemonVoiceTransport;
}

export type DaemonLiveState =
  | 'unavailable'
  | 'idle'
  | 'starting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'stopping'
  | 'error';

export type DaemonLiveBlocker =
  | 'host_missing'
  | 'host_disconnected'
  | 'host_version'
  | 'microphone_permission'
  | 'accessibility_permission'
  | 'screen_recording_permission'
  | 'audio_input'
  | 'audio_output'
  | 'global_shortcut'
  | 'appshot'
  | 'provider_config'
  | 'provider_unreachable';

export type DaemonLiveRequirementState =
  | 'ready'
  | 'missing'
  | 'denied'
  | 'unavailable'
  | 'checking';

/** Process-global Live Voice state. It never contains provider credentials. */
export interface DaemonLiveStatus {
  v: 1;
  available: boolean;
  state: DaemonLiveState;
  shortcut: string;
  blocker?: DaemonLiveBlocker;
  message?: string;
  callId?: string;
  coordinator?: {
    workspaceCwd: string;
    workspaceId?: string;
    sessionId: string;
  };
  inputMuted?: boolean;
  outputMuted?: boolean;
  transcript?: string;
  caption?: string;
  statusText?: string;
  requirements?: Partial<
    Record<
      | 'host'
      | 'microphone'
      | 'accessibility'
      | 'screenRecording'
      | 'audioInput'
      | 'audioOutput'
      | 'globalShortcut'
      | 'appshot'
      | 'provider',
      DaemonLiveRequirementState
    >
  >;
  host?: {
    version?: string;
    protocolVersion?: number;
    /**
     * Present as `'browser'` when the Web Shell page itself holds the Host
     * lease over WS `/live/web`. Absent for the native macOS Host.
     */
    kind?: 'native' | 'browser';
  };
}

export type DaemonLiveHostInstallState =
  | 'missing'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'launching'
  | 'installed'
  | 'error';

export interface DaemonLiveHostInstallStatus {
  state: DaemonLiveHostInstallState;
  version?: string;
  progress?: number;
  message?: string;
  retryable?: boolean;
}

/** WebShell-only Live onboarding state. Provider credentials are never returned. */
export interface DaemonLiveSetupStatus {
  v: 1;
  enabled: boolean;
  keyConfigured: boolean;
  model: string;
  /**
   * Where the selected model's key comes from. `route`: the `envKey` of its
   * `realtimeOnly` route — `apiKey` cannot be set and `replace` is refused.
   * `settings`: the stored `liveVoice.apiKey`. Absent on older daemons, which
   * only know `settings`.
   */
  keySource?: 'route' | 'settings';
  /** The environment variable a `route` key is read from. Never its value. */
  keyEnv?: string;
  /**
   * Why the resolved route cannot produce a credential (rejected `baseUrl`,
   * missing `envKey`). Absent when the credential resolves, when the only
   * problem is the unset `keyEnv` variable, and on older daemons.
   */
  keyError?: string;
  /**
   * Whether a clear-text `liveVoice.apiKey` is stored (never its value), so
   * `clear` can be offered even when the selected model cannot use the key.
   * Absent on older daemons.
   */
  storedKey?: boolean;
  /** Why `model` cannot be resolved; absent when it resolves. */
  modelError?: string;
  /** Absent on daemons that predate selectable Live Voice models. */
  voice?: string;
  /**
   * The base URL the selected model connects through: the stored
   * `liveVoice.endpoint`, empty while the default is in use, or with
   * `keySource: 'route'` the route's `baseUrl` (which cannot be set here).
   * Absent on daemons that predate a configurable endpoint.
   */
  endpoint?: string;
  /** Why the stored endpoint would be refused at call time. */
  endpointError?: string;
  /** `realtimeOnly` routes the user may pick from; absent on older daemons. */
  models?: Array<{ id: string; provider: string; name?: string }>;
  /**
   * Whether the native macOS Host can attach on this daemon. `false` means
   * the browser is the only endpoint, so install/launch/shortcut do not
   * apply. Absent on older daemons, which are macOS-only.
   */
  nativeHost?: boolean;
  shortcut: string;
  install: DaemonLiveHostInstallStatus;
  live: DaemonLiveStatus;
}

export type DaemonLiveSetupApiKeyMutation =
  | { operation: 'replace'; value: string }
  | { operation: 'clear' };

export interface DaemonLiveSetupUpdate {
  enabled?: boolean;
  shortcut?: string;
  apiKey?: DaemonLiveSetupApiKeyMutation;
  /**
   * `modelId` or `provider:modelId` of a `realtimeOnly` route, or any model
   * id used with the stored `endpoint` and key.
   */
  model?: string;
  voice?: string;
  /**
   * An OpenAI-compatible base URL (`https://…/compatible-mode/v1`) on a
   * DashScope or `*.maas.aliyuncs.com` host, stored as entered; empty
   * restores the default. Refused with `live_endpoint_unused` when the model
   * follows a `realtimeOnly` route.
   */
  endpoint?: string;
}

export interface DaemonLiveMuteUpdate {
  inputMuted?: boolean;
  outputMuted?: boolean;
}

export type DaemonWorkspaceTrustState = 'trusted' | 'untrusted' | 'unknown';

export type DaemonWorkspaceTrustSource = 'disabled' | 'ide' | 'file' | 'none';

export type DaemonWorkspaceTrustLevel =
  | 'TRUST_FOLDER'
  | 'TRUST_PARENT'
  | 'DO_NOT_TRUST';

export interface DaemonWorkspaceTrustStatus {
  v: 1;
  workspaceCwd: string;
  folderTrustEnabled: boolean;
  effective: {
    state: DaemonWorkspaceTrustState;
    source: DaemonWorkspaceTrustSource;
  };
  explicitTrustLevel: DaemonWorkspaceTrustLevel | null;
  requiresDaemonRestartForChanges: true;
}

export type DaemonWorkspaceTrustReconciliationState =
  | 'stable'
  | 'applying'
  | 'failed';

export interface DaemonWorkspaceTrustStatusV2 {
  v: 2;
  workspaceCwd: string;
  folderTrustEnabled: boolean;
  configured: {
    state: DaemonWorkspaceTrustState | 'error';
    source: DaemonWorkspaceTrustSource;
    explicitTrustLevel: DaemonWorkspaceTrustLevel | null;
  };
  effective:
    | { state: 'trusted'; trusted: true }
    | { state: 'untrusted'; trusted: false }
    | { state: 'unavailable'; trusted: null };
  reconciliation: {
    state: DaemonWorkspaceTrustReconciliationState;
    revision: string;
    appliedRevision: string | null;
    error?: {
      code:
        | 'trust_policy_invalid'
        | 'trust_policy_unreadable'
        | 'runtime_rebuild_failed';
    };
  };
  requiresDaemonRestartForChanges: false;
}

export type DaemonWorkspaceTrustStatusResponse =
  | DaemonWorkspaceTrustStatus
  | DaemonWorkspaceTrustStatusV2;

export type DaemonWorkspaceTrustDesiredState = 'trusted' | 'untrusted';

export interface DaemonWorkspaceTrustChangeRequest {
  desiredState: DaemonWorkspaceTrustDesiredState;
  reason?: string;
}

export interface DaemonWorkspaceTrustChangeResult {
  accepted: boolean;
  desiredState: DaemonWorkspaceTrustDesiredState;
  requiresOperatorAction: true;
}

export type DaemonPermissionScope = 'user' | 'workspace';

export type DaemonPermissionRuleType = 'allow' | 'ask' | 'deny';

export interface DaemonPermissionRuleSet {
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface DaemonWorkspacePermissionScopeState {
  path: string;
  rules: DaemonPermissionRuleSet;
}

export interface DaemonWorkspacePermissionsStatus {
  v: 1;
  user: DaemonWorkspacePermissionScopeState;
  workspace: DaemonWorkspacePermissionScopeState;
  merged: DaemonPermissionRuleSet;
  isTrusted: boolean;
}

/**
 * Result body of `POST /workspace/init`.
 *
 * - `'created'`: the target file did not exist; daemon scaffolded an
 *   empty file fresh.
 * - `'overwrote'`: the target file had non-whitespace content and the
 *   caller passed `force: true`; daemon truncated to empty.
 * - `'noop'`: the target file already existed but contained only
 *   whitespace, so the daemon left it alone (no write, no on-disk
 *   change). Honors the "init only if absent" intent without
 *   requiring `force: true`.
 *
 * Note: `path` is the absolute path on the daemon host filesystem —
 * not the client's. Per the runtime-locality contract, file ops
 * resolve in the daemon environment.
 */
export interface DaemonInitWorkspaceResult {
  path: string;
  action: 'created' | 'overwrote' | 'noop';
}

export interface DaemonGithubSetupRequest {
  consent: true;
}

export interface DaemonGithubSetupWorkflowResult {
  sourcePath: string;
  path: string;
  status: 'written' | 'failed';
  sizeBytes?: number;
  error?: string;
}

export interface DaemonGithubSetupGitignoreResult {
  path: '.gitignore';
  status: 'created' | 'updated' | 'unchanged' | 'failed' | 'skipped';
  added?: string[];
  error?: string;
}

export interface DaemonGithubSetupResult {
  kind: 'github_setup';
  workspaceCwd: string;
  gitRepoRoot: string;
  releaseTag: string;
  readmeUrl: string;
  secretsUrl?: string;
  workflows: DaemonGithubSetupWorkflowResult[];
  gitignore: DaemonGithubSetupGitignoreResult;
  warnings: string[];
  partial?: boolean;
}

/**
 * Returned from `POST /session/:id/recap`. The recap
 * is a one-sentence "where did I leave off" summary generated by core's
 * `generateSessionRecap` via a side-query against the fast model.
 *
 * `recap` is `null` (not absent, not an empty string) when:
 * - the session has fewer than two dialog turns yet,
 * - the side-query returns no extractable `<recap>...</recap>` payload,
 * - or any underlying model error occurred (the core helper is
 *   best-effort and never throws).
 *
 * The route returns 200 in all three cases; only hard errors (unknown
 * session, ACP transport down, bridge timeout) surface as non-2xx.
 * Pre-flight `caps.features.session_recap` before calling.
 */
export interface DaemonSessionRecapResult {
  sessionId: string;
  recap: string | null;
}

/**
 * A transcript row a client draws, for the session's Mods to rewrite:
 * `component` names the site, and `props` are the ones the row draws with
 * (for `AssistantMessage`: `{ text, isFirstOfReply }`).
 */
export interface DaemonModRow {
  component: string;
  props: Record<string, unknown>;
}

/**
 * A session's answer for one row. `unhooked`: no hook hears the site in this
 * session, so ask it no more. `unanswered`: the hooks did not answer in time
 * or the session moved on; ask again later. `answered`: draw `props` where
 * the hooks rewrote the row, and the row's own props otherwise.
 * Pre-flight `caps.features.session_mod_rows` before asking.
 */
export type DaemonModRowAnswer =
  | { status: 'unhooked' }
  | { status: 'unanswered' }
  | { status: 'answered'; props?: Record<string, unknown> };

export type DaemonSessionBtwStreamEvent =
  | { v: 1; type: 'answer' | 'done'; requestId: string; answer: string }
  | { v: 1; type: 'error'; requestId: string; code: string; message: string };

export type DaemonSessionGenerationEvent =
  | {
      v: 1;
      type: 'started';
      requestId: string;
      model: string;
      modelSource: 'fast' | 'main';
    }
  | { v: 1; type: 'thinking'; requestId: string }
  | { v: 1; type: 'delta'; requestId: string; seq: number; text: string }
  | {
      v: 1;
      type: 'done';
      requestId: string;
      model: string;
      modelSource: 'fast' | 'main';
      inputTokens?: number;
      outputTokens?: number;
    }
  | { v: 1; type: 'error'; code: string; message: string };

export interface DaemonSessionBtwResult {
  sessionId: string;
  answer: string | null;
}

/**
 * Result body of `POST /session/:id/mid-turn-message`. `accepted` is `true`
 * when the message is owned by the daemon, either in the running turn's queue
 * or promoted into the normal prompt FIFO. On a rejection, `reason` is
 * `'session_idle'` when an open session has no prompt admitted to its prompt
 * FIFO and no active Goal turn, so the caller can resubmit the message as an
 * ordinary prompt; the verdict describes only what can drain a mid-turn
 * message, not everything the session may hold (a session snapshot can still
 * report `hasActivePrompt: true`). It is absent on older daemons and on every
 * other rejection cause (queue full, closing session, attachment budget,
 * mismatched `messageId` — the payload the daemon already admitted is kept,
 * though that is not a delivery promise: a removed promoted message
 * disappears from pending-prompt snapshots at once — one that had not
 * started is dropped where it stands, one already running is hidden until
 * its aborted turn settles — so the removal response is the only
 * `removed = true` a client observes), so callers must
 * keep their own idle detection alongside it. For a new admission, a
 * `content` reference the session no longer holds (or an invalid one) does
 * not produce this body: the request is declined before the idle verdict
 * with a 410/400 `{ error, code }` response. A matching same-`messageId`
 * retry is answered `{ accepted: true }` and a closing session
 * `{ accepted: false }` first.
 */
export interface DaemonMidTurnMessageResult {
  accepted: boolean;
  messageId?: string;
  reason?: 'session_idle';
}

export interface DaemonRemoveMidTurnMessageResult {
  removed: boolean;
}

/**
 * `requested` is true when user messages were waiting in the mid-turn queue
 * and the agent was asked to deliver them now; false when none were waiting.
 */
export interface DaemonSendMidTurnMessagesNowResult {
  requested: boolean;
}

/**
 * One entry still waiting in the daemon's mid-turn queue (projection of the
 * bridge's `MidTurnQueueEntry`). The queue is session-global. `content` carries
 * any image blocks attached to the message, so a refreshed client
 * can rebuild its queued row with the attachments intact.
 */
export interface DaemonMidTurnMessageSummary {
  messageId: string;
  text: string;
  content?: PromptContentBlock[];
}

/**
 * Response body of `GET /session/:id/mid-turn-messages`. Reconciliation
 * session-owned snapshot for page refresh, session switching, and missed
 * event recovery: a row whose `messageId` appears in
 * `messages` is still waiting (restore/keep it), a row whose id appears in
 * `settledMessageIds` was injected or explicitly removed, and an id in
 * `promotedMessageIds` entered the normal prompt FIFO. None may be resent.
 * Older daemons lack the route — pre-flight the
 * `session_mid_turn_message_query` capability before calling.
 */
export interface DaemonMidTurnMessagesResult {
  messages: DaemonMidTurnMessageSummary[];
  settledMessageIds: string[];
  promotedMessageIds: string[];
}

/**
 * One entry in the daemon's pending prompt queue. The `state` is
 * `'running'` for the currently dispatching prompt and `'queued'`
 * for prompts waiting in the FIFO. `content` carries any image blocks attached
 * to the prompt, so a refreshed client can restore
 * the full payload (text + images) instead of just the text.
 */
export interface DaemonPendingPromptSummary {
  promptId: string;
  text: string;
  content?: PromptContentBlock[];
  queuedAt: number;
  state: 'queued' | 'running';
  originatorClientId?: string;
}

export interface DaemonPendingPromptsResult {
  pendingPrompts: DaemonPendingPromptSummary[];
}

export interface DaemonRemovePendingPromptResult {
  removed: boolean;
}

export interface DaemonShellCommandResult {
  exitCode: number | null;
  output: string;
  aborted: boolean;
}

/**
 * Result body of `POST /workspace/mcp/:server/
 * restart`. Discriminated by `restarted`: `true` carries the wall-
 * clock duration of the disconnect+reconnect+rediscover sequence;
 * `false` is a soft skip with the reason. Both shapes return HTTP
 * 200 — only hard errors (server not configured, no live ACP child)
 * surface as non-2xx.
 *
 * Soft skip reasons:
 * - `'in_flight'`: another restart / discovery is already in progress
 *   for this server. Caller should wait or retry.
 * - `'disabled'`: the server is configured but in
 *   `excludedMcpServers`. Re-enable it before restart.
 * - `'budget_would_exceed'`: under `--mcp-budget-mode=enforce`, the
 *   target server is not currently in `reservedSlots` and the live
 *   total has reached `clientBudget`. Caller should free a slot
 *   (disconnect another server) before retrying.
 */
export interface DaemonReloadResponse {
  env: { updatedKeys: string[]; removedKeys: string[] };
  changedKeys: string[];
  childReloaded: boolean;
  sessionsRefreshed?: string[];
  sessionsSkipped?: string[];
  childError?: string;
  runtimeEnvironmentApplied?: boolean;
}

/** A bounded, credential-redacted adapter startup diagnostic. */
export interface DaemonChannelStartupFailure {
  channel: string;
  /** The daemon currently emits only `connect`; this is widened for evolution. */
  phase: string;
  code?: string;
  message: string;
}

export interface DaemonChannelStartupAttemptFailure
  extends DaemonChannelStartupFailure {
  workspaceCwd: string;
}

/**
 * Mirrors the daemon's ChannelWorkerSnapshot. `state` and `signal` are
 * widened to string to avoid coupling the wire type to the daemon's unions.
 */
export interface DaemonChannelWorkerSnapshot {
  enabled: boolean;
  state: string;
  channels: string[];
  requestedChannels?: string[];
  pid?: number;
  startedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  restartCount?: number;
  lastExitAt?: string;
  lastRestartAt?: string;
  nextRestartAt?: string;
  lastHeartbeatAt?: string;
  staleHeartbeatAt?: string;
  startupFailures?: DaemonChannelStartupFailure[];
  startupFailuresTruncated?: boolean;
}

export type DaemonChannelSelection =
  | { mode: 'all' }
  | { mode: 'names'; names: string[] };

export interface DaemonChannelDelivery {
  kind: 'channel';
  target: {
    channelName: string;
    type: 'user' | 'chat';
    id: string;
  };
}

export interface DaemonChannelNotifyRequest {
  text: string;
  delivery: DaemonChannelDelivery;
}

export interface DaemonChannelNotifyResult {
  delivered: true;
  deliveryId: string;
}

export type DaemonChannelControlTransition =
  | 'idle'
  | 'starting'
  | 'reconciling'
  | 'stopping'
  | 'rolling_back';

/** A channel worker snapshot annotated with its owning workspace. */
export interface DaemonChannelWorkerGroupSnapshot
  extends DaemonChannelWorkerSnapshot {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
}

export interface DaemonChannelControlState {
  enabled: boolean;
  selection: DaemonChannelSelection | null;
  pendingSelection?: DaemonChannelSelection;
  transition: DaemonChannelControlTransition;
  workers: DaemonChannelWorkerGroupSnapshot[];
}

export interface DaemonChannelSetResult {
  changed: boolean;
  replaced: boolean;
  partial: boolean;
  state: DaemonChannelControlState;
}

export interface DaemonChannelStopResult {
  changed: boolean;
  state: DaemonChannelControlState;
}

export interface DaemonChannelWorkerStartErrorResponse {
  error: string;
  code: 'channel_worker_start_failed';
  rolledBack?: boolean;
  rollbackError?: string;
  state: DaemonChannelControlState;
  startupFailures?: DaemonChannelStartupAttemptFailure[];
  startupFailuresTruncated?: boolean;
}

/**
 * Result of `POST /workspace/channel/reload`: the daemon restarted its channel
 * worker group (which re-reads settings.json). `worker` is the compatible
 * primary snapshot, or the first snapshot when only a non-primary workspace
 * owns channels; inspect daemon status for the full multi-workspace list.
 */
export interface DaemonChannelReloadResult {
  reloaded: boolean;
  worker: DaemonChannelWorkerSnapshot;
}

export type DaemonChannelConfigFieldKind =
  | 'string'
  | 'secret'
  | 'boolean'
  | 'number'
  | 'enum'
  | 'string-list'
  | 'record'
  | 'object';

/**
 * One selectable value of a config field. `description` explains the value
 * in management UIs; `group` buckets related values under one picker
 * section. Both are optional display metadata — validators only ever read
 * `value`.
 */
interface DaemonChannelConfigFieldOption {
  value: string;
  label: string;
  description?: string;
  group?: string;
}

interface DaemonChannelConfigFieldDescriptorBase {
  key: string;
  label: string;
  options?: readonly DaemonChannelConfigFieldOption[];
  default?: string;
  description?: string;
}

export interface DaemonChannelConfigValueFieldDescriptor
  extends DaemonChannelConfigFieldDescriptorBase {
  kind: 'string' | 'secret';
  required?: boolean;
  envResolvable?: boolean;
  /** Render the field as a multi-line text area in management UIs. */
  multiline?: boolean;
  properties?: never;
}

export interface DaemonChannelConfigPlainValueFieldDescriptor
  extends DaemonChannelConfigFieldDescriptorBase {
  kind: 'boolean' | 'string-list' | 'record';
  required?: boolean;
  envResolvable?: never;
  multiline?: never;
  properties?: never;
}

export interface DaemonChannelConfigEnumFieldDescriptor
  extends DaemonChannelConfigFieldDescriptorBase {
  kind: 'enum';
  required?: boolean;
  envResolvable?: never;
  multiline?: never;
  options: readonly DaemonChannelConfigFieldOption[];
  properties?: never;
}

export interface DaemonChannelConfigNumberFieldDescriptor
  extends DaemonChannelConfigFieldDescriptorBase {
  kind: 'number';
  required?: boolean;
  envResolvable?: never;
  multiline?: never;
  /** Exclusive lower bound: the value must be strictly greater than this. */
  exclusiveMinimum?: number;
  /**
   * Inclusive lower bound: the value may equal this. Needed because a field
   * whose real floor is 0 cannot express it with `exclusiveMinimum` — writing
   * -1 to admit 0 also admits (-1, 0), which the editor then accepts and the
   * adapter rejects at save. When both are declared the stricter one wins.
   */
  minimum?: number;
  /** Inclusive upper bound. A poll interval above Node's 32-bit timer range is
   * clamped to 1ms, so an unbounded interval field can persist a hot loop. */
  maximum?: number;
  properties?: never;
}

export interface DaemonChannelConfigObjectFieldDescriptor
  extends DaemonChannelConfigFieldDescriptorBase {
  kind: 'object';
  required?: false;
  envResolvable?: never;
  multiline?: never;
  properties: readonly DaemonChannelConfigNestedFieldDescriptor[];
}

export type DaemonChannelConfigNestedFieldDescriptor =
  | (Omit<
      DaemonChannelConfigValueFieldDescriptor,
      'kind' | 'envResolvable' | 'multiline'
    > & {
      kind: Exclude<
        DaemonChannelConfigFieldKind,
        'secret' | 'enum' | 'number' | 'object'
      >;
      envResolvable?: never;
      multiline?: never;
    })
  | (Omit<DaemonChannelConfigEnumFieldDescriptor, 'kind' | 'envResolvable'> & {
      kind: 'enum';
      envResolvable?: never;
    })
  | (Omit<
      DaemonChannelConfigNumberFieldDescriptor,
      'kind' | 'envResolvable'
    > & {
      kind: 'number';
      envResolvable?: never;
    })
  | DaemonChannelConfigObjectFieldDescriptor;

export type DaemonChannelConfigFieldDescriptor =
  | DaemonChannelConfigValueFieldDescriptor
  | DaemonChannelConfigPlainValueFieldDescriptor
  | DaemonChannelConfigEnumFieldDescriptor
  | DaemonChannelConfigNumberFieldDescriptor
  | DaemonChannelConfigObjectFieldDescriptor;

export interface DaemonChannelTypeDescriptor {
  type: string;
  displayName: string;
  manageable: boolean;
  /**
   * Whether the adapter offers browser-rendered QR login. Absent on daemons
   * that predate the capability.
   */
  supportsQrLogin?: boolean;
  fields: readonly DaemonChannelConfigFieldDescriptor[];
  /** True for sending-only integrations; absent on older daemons. */
  outboundOnly?: boolean;
  /** Adapter-owned logical destination, without endpoint credentials. */
  defaultDeliveryTarget?: {
    type: 'user' | 'chat';
    id: string;
    label?: string;
  };
}

export type DaemonChannelTypeCatalog = DaemonChannelTypeDescriptor[];

export type DaemonChannelQrLoginStatus =
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'expired'
  | 'cancelled';

/**
 * A browser-rendered QR login session. Carries no credential values: the daemon
 * persists them itself and the client only learns that binding succeeded.
 */
export interface DaemonChannelQrLoginView {
  loginId: string;
  channelType: string;
  channelName: string;
  status: DaemonChannelQrLoginStatus;
  expiresAt: number;
  /** Rendered QR image; only the initiating client receives it. */
  qrCodeDataUrl?: string;
  error?: string;
}

export interface DaemonChannelQrLoginStartResult
  extends DaemonChannelQrLoginView {
  /** True when an existing pending login for the same channel was reattached. */
  attached: boolean;
}

export interface DaemonChannelRuntimeState {
  state: 'stopped' | 'starting' | 'connected' | 'partial' | 'error';
  lastError?: string;
}

export interface DaemonChannelSecretState {
  present: boolean;
  source?: 'literal' | 'environment';
}

export interface DaemonChannelInstanceSnapshot {
  name: string;
  config: Record<string, unknown>;
  secrets: Record<string, DaemonChannelSecretState>;
  startsWithServe: boolean;
  runtime: DaemonChannelRuntimeState;
}

export interface DaemonChannelsSnapshot {
  revision: string;
  instances: Record<string, DaemonChannelInstanceSnapshot>;
}

export type DaemonChannelEventType = 'inbound' | 'outbound' | 'task' | 'poll';

/**
 * One entry of a Channel's event journal: what the Channel did, not what a
 * message said. Records never carry message text.
 */
export interface DaemonChannelEvent {
  at: string;
  channel: string;
  type: DaemonChannelEventType;
  outcome: string;
  reason?: string;
  triggerKind?: string;
  repository?: string;
  thread?: string;
  number?: number;
  actor?: string;
  sessionId?: string;
  /**
   * Workspace owning `sessionId`, when the Channel knew it at write time.
   * Bound-session delivery can target a session in another workspace;
   * clients need this to open it. Absent on older records, where the
   * journal's own workspace is the fallback.
   */
  sessionWorkspaceCwd?: string;
  messageId?: string;
  durationMs?: number;
  error?: string;
  detail?: Record<string, string | number | boolean>;
}

export interface DaemonChannelEventsSnapshot {
  events: DaemonChannelEvent[];
  /**
   * True when older events are missing: the record limit was reached, a
   * journal was left out by the route's read bounds, or a journal was taller
   * than the tail window the route reads.
   */
  truncated: boolean;
  /**
   * Non-secret link metadata (platform type, API base URL, and the resolved
   * GitHub web origin) for the channels named in `events`, resolved from the
   * merged system + user + workspace settings and filtered to channels owned
   * by the queried workspace. Present only when at least one channel
   * resolves; absent on older daemons. Lets a client link journal rows of
   * channels configured outside the workspace's own settings scope.
   */
  channelLinkMeta?: Record<string, DaemonChannelLinkMeta>;
}

export interface DaemonChannelLinkMeta {
  type?: string;
  baseUrl?: string;
  /**
   * The resolved GitHub web origin (e.g. `https://github.com` or a GHE web
   * host). Clients should concatenate it directly; `baseUrl` remains for
   * daemons that predate this field.
   */
  webOrigin?: string;
}

export interface DaemonChannelEventsQuery {
  limit?: number;
  types?: readonly DaemonChannelEventType[];
  channels?: readonly string[];
  since?: string;
}

export type DaemonChannelSecretUpdate =
  | { operation: 'preserve' }
  | { operation: 'replace'; value: string }
  | { operation: 'clear' };

export interface DaemonRevisionRequest {
  expectedRevision: string;
}

export interface DaemonChannelUpsertRequest extends DaemonRevisionRequest {
  config: Record<string, unknown> & { type: string };
  secrets?: Record<string, DaemonChannelSecretUpdate>;
}

export interface DaemonChannelStartupRequest extends DaemonRevisionRequest {
  enabled: boolean;
}

export interface DaemonChannelMutationResult {
  snapshot: DaemonChannelsSnapshot;
  instance: DaemonChannelInstanceSnapshot;
}

export interface DaemonChannelPairingRequest {
  senderId: string;
  senderName: string;
  subject?: DaemonChannelPairingSubject;
  code: string;
  createdAt: number;
}

export interface DaemonChannelPairingSubject {
  type: 'user' | 'group';
  id: string;
  name: string;
}

export interface DaemonChannelPairingRequestsSnapshot {
  requests: DaemonChannelPairingRequest[];
}

export interface DaemonChannelPairingApprovalRequest {
  code: string;
}

export interface DaemonChannelPairingApprovalResult
  extends DaemonChannelPairingRequestsSnapshot {
  approved: DaemonChannelPairingRequest;
}

export interface DaemonChannelPairingApprovalsSnapshot {
  senderIds: string[];
  groupIds?: string[];
}

export type DaemonChannelPairingRevocationRequest =
  | { senderId: string; groupId?: never }
  | { senderId?: never; groupId: string };

export interface DaemonChannelPairingRevocationResult
  extends DaemonChannelPairingApprovalsSnapshot {
  revoked: string;
}

export interface DaemonChannelManagementOptions {
  clientId?: string;
  timeoutMs?: number;
}

export type DaemonMcpRestartResult =
  | {
      serverName: string;
      restarted: true;
      durationMs: number;
    }
  | {
      serverName: string;
      restarted: false;
      skipped: true;
      reason:
        | 'in_flight'
        | 'disabled'
        | 'budget_would_exceed'
        | 'authentication_required';
    }
  | {
      serverName: string;
      entries: Array<{
        entryIndex: number;
        restarted: boolean;
        durationMs?: number;
        reason?: string;
      }>;
    };

export type DaemonMcpManageAction =
  | 'approve'
  | 'enable'
  | 'disable'
  | 'authenticate'
  | 'clear-auth';

export interface DaemonMcpManageResult {
  serverName: string;
  action: DaemonMcpManageAction;
  ok: true;
  changed?: boolean;
  messages?: string[];
  authUrl?: string;
  pending?: boolean;
}

/**
 * Structural subset of core's `MCPServerConfig` exposed
 * on the `POST /workspace/mcp/servers` route body. Covers all wire-
 * relevant transport fields without pulling in core-only concerns
 * (e.g. `includeTools` / `excludeTools` filtering, `extensionName`).
 *
 * All fields are optional — the daemon infers transport family from
 * whichever set of fields is populated (stdio: `command`; SSE: `url`;
 * HTTP: `httpUrl`; WebSocket: `tcp`; SDK: `type: 'sdk'`).
 */
export interface MCPServerConfigShape {
  readonly type?: 'stdio' | 'sse' | 'http' | 'websocket' | 'sdk';
  readonly command?: string;
  readonly args?: string[];
  readonly env?: Record<string, string>;
  readonly cwd?: string;
  readonly url?: string;
  readonly httpUrl?: string;
  readonly headers?: Record<string, string>;
  readonly tcp?: string;
  readonly timeout?: number;
  readonly discoveryTimeoutMs?: number;
  readonly versionNegotiation?: 'auto' | 'legacy';
  readonly appResourceMaxBytes?: number;
  readonly appResourceTimeoutMs?: number;
  readonly trust?: boolean;
  readonly description?: string;
  readonly oauth?: Record<string, unknown>;
}

/**
 * Body of `POST /workspace/mcp/servers` — adds (or
 * replaces) a runtime MCP server.
 */
export interface DaemonRuntimeMcpAddRequest {
  readonly name: string;
  readonly config: MCPServerConfigShape;
  readonly displayName?: string;
}

/**
 * Response of `POST /workspace/mcp/servers`.
 * Discriminated union: `.skipped` is absent (or `never`) on the
 * success branch and `true` on the soft-refuse branch. Callers
 * narrow with `if ('skipped' in res && res.skipped)`.
 */
export type DaemonRuntimeMcpAddResult =
  | {
      readonly name: string;
      readonly transport: DaemonMcpTransport;
      readonly replaced: boolean;
      readonly shadowedSettings: boolean;
      readonly toolCount: number;
      readonly originatorClientId: string;
      readonly skipped?: never;
    }
  | {
      readonly name: string;
      readonly skipped: true;
      readonly reason: 'budget_warning_only' | 'runtime_name_conflict';
    };

/**
 * Response of `DELETE /workspace/mcp/servers/:name`.
 * Discriminated union: `.skipped` absent on success, `true` on
 * soft-refuse (server was not present — idempotent skip).
 */
export type DaemonRuntimeMcpRemoveResult =
  | {
      readonly name: string;
      readonly removed: true;
      readonly wasShadowingSettings: boolean;
      readonly originatorClientId: string;
      readonly skipped?: never;
    }
  | {
      readonly name: string;
      readonly skipped: true;
      readonly reason: 'not_present';
    };

/**
 * Returned from `POST /session/:id/heartbeat`. `lastSeenAt` is the
 * server-side `Date.now()` epoch (ms) the daemon stored for this
 * session. `clientId` is echoed back only when the caller supplied a
 * trusted one through `X-Qwen-Client-Id`. Older daemons do
 * not expose this route — clients should pre-flight
 * `caps.features.client_heartbeat` before sending.
 */
export interface HeartbeatResult {
  sessionId: string;
  clientId?: string;
  lastSeenAt: number;
}

/** Auth device-flow wire types. */

export type DaemonAuthProviderId = 'qwen-oauth' | (string & {});

// Sdk-prefixed aliases single-source the canonical definitions from
// `./events.js` so a single source of truth governs both layers
// (event payloads + REST wire shapes). TypeScript handles the
// circular type-only import cleanly because there is no runtime
// dependency direction. Local `type X = ...` aliases (rather than a
// re-export) make the symbols usable INSIDE this module too -- required
// by `DaemonDeviceFlowState` / `DaemonAuthProviderStatus` below.
import type {
  DaemonAuthDeviceFlowStatus,
  DaemonAuthDeviceFlowErrorKind,
} from './events.js';
export type DaemonAuthDeviceFlowSdkStatus = DaemonAuthDeviceFlowStatus;
export type DaemonAuthDeviceFlowSdkErrorKind = DaemonAuthDeviceFlowErrorKind;

/** Returned from `POST /workspace/auth/device-flow`. */
export interface DaemonDeviceFlowStartResult {
  deviceFlowId: string;
  providerId: DaemonAuthProviderId;
  status: DaemonAuthDeviceFlowSdkStatus;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresAt: number;
  intervalMs: number;
  /** True iff the daemon returned an existing pending entry rather than
   *  starting a fresh flow (per-provider singleton take-over). */
  attached: boolean;
  initiatorClientId?: string;
}

/** Returned from `GET /workspace/auth/device-flow/:id`. */
export interface DaemonDeviceFlowState {
  deviceFlowId: string;
  providerId: DaemonAuthProviderId;
  status: DaemonAuthDeviceFlowSdkStatus;
  errorKind?: DaemonAuthDeviceFlowSdkErrorKind;
  hint?: string;
  userCode?: string;
  verificationUri?: string;
  verificationUriComplete?: string;
  expiresAt?: number;
  intervalMs?: number;
  lastPolledAt?: number;
  createdAt: number;
  initiatorClientId?: string;
}

export interface DaemonAuthProviderStatus extends DaemonStatusCell {
  kind: 'auth_provider';
  providerId: DaemonAuthProviderId;
  expiresAt?: number;
  /** Best-effort non-PII account label. Never email/phone/username. */
  accountAlias?: string;
}

/** Returned from `GET /workspace/auth/status`. */
export interface DaemonAuthStatusSnapshot {
  v: 1;
  workspaceCwd: string;
  /** Currently registered providers and their auth status. */
  providers: DaemonAuthProviderStatus[];
  /** Pending flows; userCode/verificationUri intentionally redacted (the
   *  full record is fetched via GET /workspace/auth/device-flow/:id). */
  pendingDeviceFlows: Array<{
    deviceFlowId: string;
    providerId: DaemonAuthProviderId;
    expiresAt: number;
  }>;
  /** Provider ids the daemon advertises support for under
   *  `POST /workspace/auth/device-flow`. */
  supportedDeviceFlowProviders: DaemonAuthProviderId[];
}

export interface DaemonAuthProviderModel {
  id: string;
  contextWindowSize?: number;
  enableThinking?: boolean;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  description?: string;
}

export interface DaemonAuthProviderBaseUrlOption {
  id: string;
  label: string;
  url: string;
  documentationUrl?: string;
  apiKeyUrl?: string;
}

export interface DaemonAuthProviderDescriptor {
  id: string;
  label: string;
  description: string;
  uiGroup?: string;
  protocol: string;
  protocolOptions?: string[];
  baseUrl?: string | DaemonAuthProviderBaseUrlOption[];
  envKey?: string;
  models?: DaemonAuthProviderModel[];
  modelsEditable?: boolean;
  apiKeyPlaceholder?: string;
  documentationUrl?: string;
  showAdvancedConfig?: boolean;
  uiLabels?: {
    flowTitle?: string;
    baseUrlStepTitle?: string;
  };
  steps: Array<
    'protocol' | 'wireApi' | 'baseUrl' | 'apiKey' | 'models' | 'advancedConfig'
  >;
}

export interface DaemonAuthProviderCatalog {
  v: 1;
  workspaceCwd: string;
  providers: DaemonAuthProviderDescriptor[];
  groups: Array<{
    id: 'qwencloud' | 'alibaba' | 'third-party' | 'custom';
    label: string;
    description: string;
    providerIds: string[];
  }>;
}

export interface DaemonAuthProviderInstallRequest {
  providerId: string;
  protocol?: string;
  wireApi?: 'chat-completions' | 'responses';
  baseUrl?: string;
  apiKey: string;
  modelIds?: string[];
  advancedConfig?: {
    /** Replace all advanced form controls; omitted fields otherwise stay unchanged. */
    replaceExisting?: boolean;
    purpose?: 'image' | 'voice';
    enableThinking?: boolean;
    multimodal?: {
      image?: boolean;
      pdf?: boolean;
      audio?: boolean;
      video?: boolean;
    };
    contextWindowSize?: number;
    maxTokens?: number;
  };
}

export interface DaemonAuthProviderInstallResult {
  v: 1;
  providerId: string;
  providerLabel: string;
  authType: string;
  modelId?: string;
  baseUrl?: string;
  message: string;
  runtimeSync?: DaemonModelProviderRuntimeSyncResult;
}

/** A frame in the SSE event stream. */
export interface DaemonEvent {
  /**
   * Monotonic per-session id; pass back as `Last-Event-ID` to resume.
   *
   * Optional because terminal/synthetic frames (notably `stream_error`)
   * are emitted without an `id` line so they don't pollute the
   * Last-Event-ID sequence the client uses for resume tracking. Consumers
   * persisting the last-seen id should ignore frames where `id === undefined`.
   */
  id?: number;
  /** Schema version; clients should ignore frames whose `v` they don't understand. */
  v: 1;
  /** Frame discriminator: `session_update`, `permission_request`, etc. */
  type: string;
  /** Frame payload — opaque JSON. */
  data: unknown;
  /** Admitted prompt identifier for events belonging to a specific turn. */
  promptId?: string;
  /** Envelope metadata, including daemon-emitted timestamps when available. */
  _meta?: Record<string, unknown>;
  originatorClientId?: string;
}

export interface PromptTextContent {
  type: 'text';
  text: string;
}

export type DaemonSessionAttachmentReference = Record<string, unknown> & {
  type: 'image' | 'resource';
  attachmentId: string;
  mimeType: string;
  size: number;
};

export interface DaemonSessionAttachmentData {
  data: string;
  mimeType: string;
}

/**
 * The set of content blocks the daemon's prompt route accepts. The full ACP
 * `ContentBlock` union is wider; SDK clients can pass any of those shapes
 * through — the route forwards the array verbatim.
 */
export type PromptContentBlock = PromptTextContent | Record<string, unknown>;

/** Returned from `POST /session/:id/prompt`. */
export interface PromptResult {
  stopReason: string;
  branchPoint?: DaemonBranchPoint;
  [key: string]: unknown;
}

export interface PermissionOutcomeCancelled {
  outcome: 'cancelled';
}

export interface PermissionOutcomeSelected {
  outcome: 'selected';
  optionId: string;
}

export type PermissionOutcome =
  | PermissionOutcomeCancelled
  | PermissionOutcomeSelected;

export interface PermissionResponse {
  /** Execution permission displayed when approving a DAC plan. */
  expectedPlanExecutionMode?: string;
  outcome: PermissionOutcome;
  /** Answers to ask_user_question, keyed by its `answerKey`. */
  answers?: Record<string, string>;
  [key: string]: unknown;
}

export interface DaemonMessageGroupsSnapshot {
  snapshot: string;
  groups: Array<{
    id: string;
    promptId?: string;
    promptIds?: string[];
    recordIds: string[];
  }>;
}

export interface DaemonDeleteMessageGroupsResult {
  deletedGroupIds: string[];
  deletedPromptIds: string[];
}

export interface DaemonRewindSnapshotInfo {
  promptId: string;
  daemonPromptId?: string;
  turnIndex: number;
  timestamp: string;
  diffStats: { filesChanged: number; insertions: number; deletions: number };
}

export interface DaemonRewindResult {
  rewound: boolean;
  targetTurnIndex: number;
  filesChanged: string[];
  filesFailed: string[];
}

// ---------------------------------------------------------------------------
// Issue #4514 T3.9: workspace + session hooks diagnostic surfaces.
// ---------------------------------------------------------------------------

/**
 * Widened event-name union for hook events. Core's `HookEventName` is a
 * closed enum; the `(string & {})` arm keeps SDK consumers forward-compat
 * when the daemon returns a new event name not yet in the SDK's enum.
 */
export type DaemonHookEventName =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PostToolUseFailure'
  | 'PostToolBatch'
  | 'Notification'
  | 'UserPromptSubmit'
  | 'UserPromptExpansion'
  | 'SessionStart'
  | 'Stop'
  | 'SubagentStart'
  | 'SubagentStop'
  | 'PreCompact'
  | 'PostCompact'
  | 'SessionEnd'
  | 'PermissionRequest'
  | 'PermissionDenied'
  | 'StopFailure'
  | 'TodoCreated'
  | 'TodoCompleted'
  | 'InstructionsLoaded'
  | 'FileChanged'
  | (string & {});

export type DaemonHookMatcherKind =
  | 'toolName'
  | 'agentType'
  | 'trigger'
  | 'sessionTrigger'
  | 'error'
  | 'notificationType'
  | 'commandName'
  | 'filePath';

export interface DaemonHookEventMeta {
  description: string;
  matcherKind?: DaemonHookMatcherKind;
}

export interface DaemonCommandHookConfig {
  type: 'command';
  command: string;
  /** Display text for an exec-form hook, with settings placeholders intact. */
  commandText?: string;
  name?: string;
  description?: string;
  timeout?: number;
  env?: Record<string, string>;
  async?: boolean;
  shell?: 'bash' | 'powershell';
  statusMessage?: string;
}

export interface DaemonHttpHookConfig {
  type: 'http';
  url: string;
  name?: string;
  description?: string;
  timeout?: number;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  if?: string;
  statusMessage?: string;
  once?: boolean;
}

export interface DaemonFunctionHookConfig {
  type: 'function';
  id?: string;
  name?: string;
  description?: string;
  timeout?: number;
  errorMessage?: string;
  statusMessage?: string;
}

export interface DaemonPromptHookConfig {
  type: 'prompt';
  prompt: string;
  name?: string;
  description?: string;
  timeout?: number;
  model?: string;
  statusMessage?: string;
}

export interface DaemonUnknownHookConfig {
  type: string;
  name?: string;
  description?: string;
  timeout?: number;
  statusMessage?: string;
}

export type DaemonHookConfig =
  | DaemonCommandHookConfig
  | DaemonHttpHookConfig
  | DaemonFunctionHookConfig
  | DaemonPromptHookConfig
  | DaemonUnknownHookConfig;

export type DaemonHookSource =
  | 'project'
  | 'user'
  | 'system'
  | 'extensions'
  | 'session';

export interface DaemonHookEntry {
  kind: 'hook';
  eventName: DaemonHookEventName;
  config: DaemonHookConfig;
  source: DaemonHookSource;
  matcher?: string;
  sequential?: boolean;
  enabled: boolean;
  /** Why a disabled hook is off (e.g. 'untrusted'); absent when enabled. */
  disabledReason?: string;
  hookId?: string;
  skillRoot?: string;
}

export interface DaemonWorkspaceHooksStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  disabled: boolean;
  hooks: DaemonHookEntry[];
  events: Record<string, DaemonHookEventMeta>;
  /** Project hooks await the user's approval; see the hooks approve control. */
  pendingApproval?: boolean;
  /** Sanitized display lines of the withheld hooks, for the approval prompt. */
  pendingApprovalHooks?: string[];
  /**
   * The hash of the block the prompt renders. Echo it back to
   * `approveWorkspaceHooks` so the decision binds to the exact block the
   * user reviewed; a block that changed since the render stays pending.
   */
  pendingApprovalHash?: string;
  errors?: DaemonStatusCell[];
}

export interface DaemonSessionHooksStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  disabled: boolean;
  hooks: DaemonHookEntry[];
  errors?: DaemonStatusCell[];
}

// ---------------------------------------------------------------------------
// Workspace extensions diagnostic surface.
// ---------------------------------------------------------------------------

export type DaemonExtensionInstallType =
  | 'git'
  | 'local'
  | 'link'
  | 'archive-url'
  | 'github-release'
  | 'npm'
  | 'snapshot';

export type DaemonExtensionOriginSource =
  | 'QwenCode'
  | 'Claude'
  | 'Gemini'
  | 'Qoder'
  | 'AgentPlugins';

export interface DaemonExtensionCapabilities {
  mcpServerCount: number;
  skillCount: number;
  agentCount: number;
  hookCount: number;
  commandCount: number;
  contextFileCount: number;
  channelCount: number;
  hasSettings: boolean;
}

export type DaemonExtensionUpdateState =
  | 'checking for updates'
  | 'updated, needs restart'
  | 'updated with warnings'
  | 'updating'
  | 'updated'
  | 'update available'
  | 'up to date'
  | 'error'
  | 'not updatable'
  | 'unknown';

export interface DaemonExtensionDetails {
  mcpServers: string[];
  commands: string[];
  skills: string[];
  agents: string[];
  contextFiles: string[];
  settings: string[];
}

export interface DaemonExtensionEntry {
  kind: 'extension';
  id: string;
  name: string;
  displayName?: string;
  description?: string;
  version: string;
  isActive: boolean;
  path: string;
  source?: string;
  installType?: DaemonExtensionInstallType;
  originSource?: DaemonExtensionOriginSource;
  ref?: string;
  autoUpdate?: boolean;
  credentialPersistence?: 'stored' | 'one_time';
  updateState?: DaemonExtensionUpdateState;
  capabilities: DaemonExtensionCapabilities;
  details?: DaemonExtensionDetails;
}

export interface DaemonWorkspaceExtensionsStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  extensions: DaemonExtensionEntry[];
  errors?: DaemonStatusCell[];
}

export type DaemonExtensionSummary = Omit<
  DaemonExtensionEntry,
  'capabilities' | 'details'
>;

export type DaemonWorkspaceExtensionSummaries = Omit<
  DaemonWorkspaceExtensionsStatus,
  'extensions'
> & { extensions: DaemonExtensionSummary[] };

export interface ExtensionInstallRequest {
  /** Git, GitHub, npm, or an absolute path on the daemon host. */
  source: string;
  credentialPersistence?: 'stored' | 'one_time';
  ref?: string;
  autoUpdate?: boolean;
  allowPreRelease?: boolean;
  registry?: string;
  consent?: boolean;
}

export interface ExtensionArchiveInstallRequest {
  archive: Blob;
  filename: string;
  consent?: boolean;
}

export type ExtensionInitialActivation =
  | { scope: 'user' }
  | { scope: 'workspace'; workspaceId: string };

export interface ExtensionManagementInstallRequest
  extends ExtensionInstallRequest {
  consent: true;
  activation: ExtensionInitialActivation;
}

export type ExtensionActivationState = 'enabled' | 'disabled';
export type ExtensionWorkspaceActivation = ExtensionActivationState | null;
export type ExtensionWorkspaceBatchActivationState =
  | ExtensionActivationState
  | 'inherit';

export interface ExtensionCatalogEntry {
  id: string;
  name: string;
  version: string;
  installType?: DaemonExtensionInstallType;
  credentialPersistence?: 'stored' | 'one_time';
  defaultActivation: ExtensionActivationState;
  workspaceOverrideCount: number;
}

export interface ExtensionCatalog {
  v: 1;
  generation: number;
  extensions: ExtensionCatalogEntry[];
}

export interface WorkspaceExtensionProjectionEntry {
  extensionId: string;
  name: string;
  version: string;
  defaultActivation: ExtensionActivationState;
  workspaceActivation: ExtensionWorkspaceActivation;
  effectiveActivation: ExtensionActivationState;
  activationSource:
    | 'cli_override'
    | 'workspace_override'
    | 'legacy_path_rule'
    | 'default';
}

export interface WorkspaceExtensionProjection {
  v: 1;
  workspaceId: string;
  workspaceCwd: string;
  trusted: boolean;
  desiredGeneration: number;
  appliedGeneration: number;
  extensions: WorkspaceExtensionProjectionEntry[];
}

export interface WorkspaceExtensionSkillState {
  name: string;
  defaultEnabled: boolean;
  workspaceEnabled: boolean | null;
  effectiveEnabled: boolean;
  disabledReason?: 'hard' | 'default' | 'inactive_extension';
  lockedScope?: 'system' | 'user' | 'systemDefaults';
}

export interface WorkspaceExtensionState {
  v: 1;
  workspaceId: string;
  workspaceCwd: string;
  extensionId: string;
  name: string;
  skills: WorkspaceExtensionSkillState[];
}

export interface ExtensionStateUpdate {
  skills: Array<{ name: string; state: ExtensionActivationState }>;
}

export interface ExtensionInstallResponse {
  accepted: true;
  operationId: string;
}

export type ExtensionMutationResponse = ExtensionInstallResponse;

export type ExtensionOperationState =
  | 'queued'
  | 'running'
  | 'waiting_for_input'
  | 'succeeded'
  | 'succeeded_with_refresh_error'
  | 'succeeded_with_warnings'
  | 'failed';

export interface ExtensionOperationResult {
  status:
    | 'installed'
    | 'enabled'
    | 'disabled'
    | 'updated'
    | 'uninstalled'
    | 'checked'
    | 'refreshed';
  source?: string;
  name?: string;
  version?: string;
  credentialPersistence?: 'stored' | 'one_time';
  credentialStorage?: 'keychain' | 'encrypted_file';
  refreshed?: number;
  failed?: number;
  error?: string;
  updated?: boolean;
  reason?: string;
  states?: Record<string, DaemonExtensionUpdateState>;
  resourceStates?: { skills: WorkspaceExtensionSkillState[] };
  results?: Array<
    ExtensionDefaultActivationBatchItem | ExtensionWorkspaceActivationBatchItem
  >;
}

export interface ExtensionDefaultActivationBatchItem {
  name: string;
  defaultActivation: ExtensionActivationState;
}

export interface ExtensionWorkspaceActivationBatchItem {
  name: string;
  workspaceActivation: ExtensionWorkspaceActivation;
  effectiveActivation: ExtensionActivationState;
}

export interface ExtensionOperationStatus {
  v: 1;
  operationId: string;
  operation: string;
  status: ExtensionOperationState;
  phase?: 'preparing' | 'committing' | 'reconciling';
  createdAt: number;
  updatedAt: number;
  source?: string;
  name?: string;
  result?: ExtensionOperationResult;
  interaction?: ExtensionPendingInteraction;
  error?: string;
  code?: string;
  warnings?: Array<{
    workspaceId?: string;
    workspaceCwd: string;
    code?: string;
    error: string;
  }>;
}

export interface ExtensionActiveOperations {
  v: 1;
  operations: ExtensionOperationStatus[];
}

export type ExtensionPendingInteraction =
  | ExtensionMarketplacePluginInteraction
  | ExtensionSettingInteraction;

export interface ExtensionMarketplacePluginInteraction {
  id: string;
  kind: 'marketplace_plugin';
  marketplace: { name: string };
  plugins: Array<{
    name: string;
    description?: string;
    source: string;
    category?: string;
    tags?: string[];
  }>;
}

export interface ExtensionSettingInteraction {
  id: string;
  kind: 'setting';
  setting: {
    name: string;
    description: string;
    sensitive: boolean;
  };
}

export type ExtensionInteractionResponse =
  | { pluginName: string }
  | { value: string }
  | { cancelled: true };

export interface ExtensionInteractionResponseResult {
  accepted: true;
}

export type ExtensionScope = 'user' | 'workspace';

export interface ExtensionScopeRequest {
  scope: ExtensionScope;
}

export interface ExtensionUpdateCheckResponse {
  states: Record<string, DaemonExtensionUpdateState>;
}

export interface ExtensionRefreshResponse {
  refreshed: number;
  failed: number;
}

/** One Generated UI card's saved view state; revision 0 means never saved. */
export interface DaemonGeneratedUiState {
  cardId: string;
  revision: number;
  value: unknown;
}

/**
 * Outcome of saving view state. `stale` carries the current revision and value
 * when another view saved first; `too_large` reports the size limit in bytes.
 */
export type DaemonGeneratedUiStateWriteResult =
  | { outcome: 'saved'; cardId: string; revision: number }
  | { outcome: 'stale'; cardId: string; revision: number; value: unknown }
  | { outcome: 'too_large'; cardId: string; limitBytes: number };

export interface DaemonMcpAppToolCall {
  serverName: string;
  resourceUri: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface DaemonMcpAppToolResult {
  content?: Array<{
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
    [key: string]: unknown;
  }>;
  isError?: boolean;
  structuredContent?: unknown;
  [key: string]: unknown;
}

export interface DaemonSubscriptionConfig {
  enabled: boolean;
  signedIn?: boolean;
  plansUrl?: string;
}

export interface DaemonSubscriptionUserInfo {
  sub: string;
  name: string;
  email: string;
  member_type: string;
}

export interface DaemonSubscriptionFlow {
  id: string;
  status: 'waiting' | 'ready' | 'error' | 'cancelled';
  authorizationUrl?: string;
  userInfo?: DaemonSubscriptionUserInfo;
  errorCode?: string;
  errorStage?:
    | 'device'
    | 'exchange'
    | 'credentials'
    | 'userinfo'
    | 'refresh'
    | 'revoke'
    | 'cleanup';
  errorStatus?: number;
  retryAfterMs?: number;
}

export interface DaemonSubscriptionActivation {
  authType: 'qwen-subscription';
  modelId: string;
  runtimeSync: DaemonModelProviderRuntimeSyncResult;
}

/**
 * WeChat login state. The credential is process-global (one account.json in
 * the daemon's home), so these views are served outside any workspace scope.
 * Neither carries the bot token: it is consumed by the daemon when it saves
 * the account and is never returned to a client.
 */
export interface DaemonWeixinAccountStatus {
  /** False once the daemon has disposed these routes; login is unavailable. */
  enabled: boolean;
  configured: boolean;
  userId?: string;
  savedAt?: string;
}

export interface DaemonWeixinLoginFlow {
  id: string;
  /** Not monotonic: `scanned` can return to `waiting` with a replacement QR. */
  status: 'waiting' | 'scanned' | 'ready' | 'expired' | 'error';
  /** Block-glyph QR rendering, absent when the encoder could not render it. */
  qrText?: string;
  /**
   * The URL the operator scans. A live status does not guarantee one: while
   * the daemon mints a replacement after an expiry the view has neither this
   * nor qrText, and terminal views have neither. Derive the scan prompt from
   * these two fields, never from `status`.
   */
  qrcodeUrl?: string;
  /** Set on the failure terminals only; `ready` carries none. */
  errorCode?: string;
}
