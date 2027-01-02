/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getGitWorkingTreeStatus } from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import {
  resolveBranchName,
  watchRepoBranch,
} from '@qwen-code/qwen-code-core/utils/gitDirect.js';
import type {
  GitOperation,
  GitWorkingTreeStatus,
} from '@qwen-code/qwen-code-core';
import type { WorkspaceEventPublisher } from './acp-session-bridge.js';
import { writeStderrLineSafe } from './support/utils/stdioHelpers.js';

export interface WorkspaceGitStatus {
  v: 2;
  workspaceCwd: string;
  branch: string | null;
  /** v2 enriched fields — absent when not a repo or git is unavailable. */
  detached?: boolean;
  /** false for an unborn HEAD (no commits yet): no worktree base exists. */
  hasHead?: boolean;
  staged?: number;
  unstaged?: number;
  untracked?: number;
  conflicted?: number;
  hasUpstream?: boolean;
  ahead?: number;
  behind?: number;
  stashCount?: number;
  /** In-progress operation (merge/rebase/cherry-pick/revert/bisect). */
  operation?: GitOperation;
  /** Epoch ms when the enriched fields were computed. */
  computedAt?: number;
}

interface WorkspaceGitEntry {
  branch: string | undefined;
  dispose: () => void;
  /** Last computed working-tree summary; served as last-known on fast paths. */
  status?: GitWorkingTreeStatus;
  /** Cache identity includes the short SHA for a detached HEAD. */
  statusBranch?: string;
  statusComputedAt?: number;
  /** In-flight working-tree computation, shared by all callers. */
  statusPromise?: Promise<GitWorkingTreeStatus | undefined>;
  /** Last time a computation was kicked, for background-refresh throttling. */
  refreshStartedAt?: number;
  /** Set on dispose: a late-finishing refresh must not publish. */
  disposed?: boolean;
}

/**
 * Minimum interval between background working-tree refreshes. `wait: true`
 * callers bypass it — only reactive kicks (one per fast `getStatus`) are
 * throttled, so a focus/poll burst can't queue a train of `git status`
 * subprocesses.
 */
const BACKGROUND_REFRESH_THROTTLE_MS = 2_000;

function sameWorkingTreeStatus(
  a: GitWorkingTreeStatus,
  b: GitWorkingTreeStatus,
): boolean {
  // Exhaustiveness guard: if a field is added to GitWorkingTreeStatus,
  // this line will fail to compile until the field is added below.
  const _exhaustive: Record<keyof GitWorkingTreeStatus, true> = {
    branch: true,
    detached: true,
    hasHead: true,
    hasUpstream: true,
    ahead: true,
    behind: true,
    staged: true,
    unstaged: true,
    untracked: true,
    conflicted: true,
    stashCount: true,
    operation: true,
  };
  void _exhaustive;
  // A checkout can change the branch without changing any counters.
  // hasHead compares with ?? true: the field is optional on the wire and a
  // one-sided absence must not read as a change (the first-commit transition
  // false → true is exactly the delta the worktree default waits for).
  return (
    a.branch === b.branch &&
    a.detached === b.detached &&
    (a.hasHead ?? true) === (b.hasHead ?? true) &&
    a.hasUpstream === b.hasUpstream &&
    a.ahead === b.ahead &&
    a.behind === b.behind &&
    a.staged === b.staged &&
    a.unstaged === b.unstaged &&
    a.untracked === b.untracked &&
    a.conflicted === b.conflicted &&
    a.stashCount === b.stashCount &&
    a.operation === b.operation
  );
}

export class WorkspaceGitState {
  private readonly entries = new Map<string, Promise<WorkspaceGitEntry>>();

  /**
   * Default (fast) path: return the last-known status immediately — branch-only
   * when the working-tree summary has never been computed — and kick a
   * throttled background refresh that publishes `git_status_changed` when it
   * finds a delta. `wait: true` awaits a fresh computation and returns the
   * full status (in-flight refreshes are shared), matching the pre-cache
   * blocking semantics.
   */
  async getStatus(
    workspaceCwd: string,
    bridge: WorkspaceEventPublisher,
    opts?: { wait?: boolean },
  ): Promise<WorkspaceGitStatus> {
    const entry = await this.getOrCreateEntry(workspaceCwd, bridge);
    const wait = opts?.wait === true;
    const refresh = this.startRefresh(workspaceCwd, entry, bridge, wait);
    const status = wait ? await refresh : entry.status;
    // The watcher can advance before a waiter resumes.
    const current = entry.branch === entry.statusBranch;
    return this.materialize(workspaceCwd, entry, current ? status : undefined);
  }

  dispose(): void {
    for (const pending of this.entries.values()) {
      void pending
        .then((entry) => {
          entry.disposed = true;
          entry.dispose();
        })
        .catch(() => {});
    }
    this.entries.clear();
  }

  disposeWorkspace(workspaceCwd: string): void {
    const pending = this.entries.get(workspaceCwd);
    if (!pending) return;
    this.entries.delete(workspaceCwd);
    void pending
      .then((entry) => {
        entry.disposed = true;
        entry.dispose();
      })
      .catch(() => {});
  }

  private materialize(
    workspaceCwd: string,
    entry: WorkspaceGitEntry,
    status: GitWorkingTreeStatus | undefined,
  ): WorkspaceGitStatus {
    // The watcher keeps `entry.branch` live between refreshes; prefer it over
    // the (possibly stale) summary branch. A missing summary yields the
    // branch-only shape with no `computedAt`, which clients distinguish from
    // "computed and clean".
    //
    // Decision (6882263037): the cold-cache shape deliberately omits
    // `hasHead` (and every other computed field) rather than guessing a
    // value before the first status refresh lands. Absent `hasHead` means
    // "not yet computed" — a transient unknown, not a definitive answer.
    // The worktree default (design D1) intentionally reads this optimistically:
    // `App.gitModeEligible` arms on `hasHead !== false` and `gitModeIntent`
    // treats `hasHead === undefined` as transient, so an omitted field keeps
    // an armed intent alive; only a definitive `hasHead: false` (an unborn
    // HEAD with no worktree base) clears it. That is the shipped contract,
    // not a misreading. A consumer that needs a definitive answer before
    // acting must wait for a payload carrying `computedAt`; the cold-cache
    // shape is not a reason to fabricate a `hasHead` value. The first payload
    // after daemon start is branch-only by design; the watcher's refresh
    // fills the computed fields shortly after.
    if (!status) {
      return { v: 2, workspaceCwd, branch: entry.branch ?? null };
    }
    return {
      v: 2,
      workspaceCwd,
      branch: entry.branch ?? status.branch ?? null,
      detached: status.detached,
      hasHead: status.hasHead,
      staged: status.staged,
      unstaged: status.unstaged,
      untracked: status.untracked,
      conflicted: status.conflicted,
      hasUpstream: status.hasUpstream,
      ahead: status.ahead,
      behind: status.behind,
      stashCount: status.stashCount,
      ...(status.operation ? { operation: status.operation } : {}),
      computedAt: entry.statusComputedAt ?? Date.now(),
    };
  }

  /**
   * Start a working-tree computation unless one is already in flight (shared)
   * or a non-forced kick lands within the throttle window. Returns the
   * in-flight promise, or undefined when throttled. A failed computation keeps
   * the previous cache and stays silent; a successful one publishes
   * `git_status_changed` only when the summary actually changed.
   */
  private startRefresh(
    workspaceCwd: string,
    entry: WorkspaceGitEntry,
    bridge: WorkspaceEventPublisher,
    force: boolean,
  ): Promise<GitWorkingTreeStatus | undefined> | undefined {
    if (entry.statusPromise) return entry.statusPromise;
    if (
      !force &&
      entry.refreshStartedAt !== undefined &&
      Date.now() - entry.refreshStartedAt < BACKGROUND_REFRESH_THROTTLE_MS
    ) {
      return undefined;
    }
    const firstRefresh = entry.refreshStartedAt === undefined;
    entry.refreshStartedAt = Date.now();
    const run = (async () => {
      // A reflog watcher may be missing. Detached status has no commit ID,
      // so bracket the read with HEAD checks, reusing the initial entry read.
      const branchAtStart = firstRefresh
        ? entry.branch
        : await this.refreshBranch(workspaceCwd, entry, bridge);
      const previous = entry.branch;
      const status = await getGitWorkingTreeStatus(workspaceCwd);
      if (!status) return;
      // A detached summary has no branch name. Only a matching detached
      // cache can supply its display SHA if the second HEAD read fails.
      const cachedSha =
        status.detached &&
        entry.status?.detached &&
        entry.statusBranch === previous
          ? previous
          : undefined;
      const fallback =
        entry.branch === previous ? (cachedSha ?? status.branch) : entry.branch;
      const branchAtEnd = await this.refreshBranch(
        workspaceCwd,
        entry,
        bridge,
        fallback,
      );
      // A cache entry alone cannot identify the checkout for fresh counts.
      const confirmedSha = branchAtEnd === cachedSha ? cachedSha : undefined;
      const statusBranch = status.detached
        ? (branchAtStart ?? confirmedSha)
        : status.branch;
      if (entry.branch !== statusBranch) return;
      const changed =
        entry.statusBranch !== statusBranch ||
        !entry.status ||
        !sameWorkingTreeStatus(entry.status, status);
      entry.status = status;
      entry.statusBranch = statusBranch;
      entry.statusComputedAt = Date.now();
      if (changed && !entry.disposed) {
        try {
          bridge.publishWorkspaceEvent({
            type: 'git_status_changed',
            data: this.materialize(workspaceCwd, entry, status),
          });
        } catch {
          // SSE fan-out is a side effect — it must not reject the refresh
          // (an awaited wait:true call would 500 the route) or drop the cache.
        }
      }
      return status;
    })().catch((err) => {
      writeStderrLineSafe(
        `qwen serve: git status failed for ${workspaceCwd}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    });
    entry.statusPromise = run;
    void run.finally(() => {
      if (entry.statusPromise === run) {
        entry.statusPromise = undefined;
      }
    });
    return run;
  }

  private getOrCreateEntry(
    workspaceCwd: string,
    bridge: WorkspaceEventPublisher,
  ): Promise<WorkspaceGitEntry> {
    const existing = this.entries.get(workspaceCwd);
    if (existing) return existing;

    const pending = this.createEntry(workspaceCwd, bridge).catch((error) => {
      if (this.entries.get(workspaceCwd) === pending) {
        this.entries.delete(workspaceCwd);
      }
      throw error;
    });
    this.entries.set(workspaceCwd, pending);
    return pending;
  }

  private async createEntry(
    workspaceCwd: string,
    bridge: WorkspaceEventPublisher,
  ): Promise<WorkspaceGitEntry> {
    const entry: WorkspaceGitEntry = {
      branch: await resolveBranchName(workspaceCwd),
      dispose: () => {},
    };
    entry.dispose = await watchRepoBranch(workspaceCwd, () => {
      void this.refreshBranch(workspaceCwd, entry, bridge).catch(() => {});
    });
    return entry;
  }

  private async refreshBranch(
    workspaceCwd: string,
    entry: WorkspaceGitEntry,
    bridge: WorkspaceEventPublisher,
    fallback: string | null | undefined = entry.branch,
  ): Promise<string | undefined> {
    const previous = entry.branch;
    let head = await resolveBranchName(workspaceCwd);
    // Before clearing an unconfirmed label, retry once: it may be a short
    // SHA or the name of a branch we just left.
    if (!head && fallback === null && previous) {
      head = await resolveBranchName(workspaceCwd);
    }
    if (entry.disposed || entry.branch !== previous) return entry.branch;
    // A cached fallback is safe for display, never as a detached commit ID.
    const branch = head ?? fallback ?? undefined;
    if (branch === previous) return head;
    entry.branch = branch;
    try {
      bridge.publishWorkspaceEvent({
        type: 'git_branch_changed',
        data: { workspaceCwd, branch: branch ?? null },
      });
    } catch {
      // A failed notification must not discard a valid status read.
    }
    return head;
  }
}
