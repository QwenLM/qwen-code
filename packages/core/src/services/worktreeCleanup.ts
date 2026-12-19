/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  AGENT_WORKTREE_SLUG_PATTERN,
  GitWorktreeService,
  worktreeBranchForSlug,
  worktreeHasWork,
} from './gitWorktreeService.js';
import {
  assertWorktreeRootContainment,
  parseWorktreeRoot,
} from '../utils/worktree-root.js';
import { realpathNearestExistingAsync } from '../utils/paths.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('WORKTREE_CLEANUP');

/**
 * Slug patterns for throwaway worktrees we are willing to auto-clean.
 *
 * Currently only the `agent-<7hex>` shape produced by
 * `AgentTool isolation:'worktree'` qualifies. User-named worktrees created
 * via `EnterWorktreeTool` are managed manually via `ExitWorktreeTool`, and
 * `validateUserWorktreeSlug` reserves the `agent-` prefix — except for the
 * exact `agent-<7hex>` shape, which is allowed through so `AgentTool`
 * isolation can share the same `createUserWorktree` path. A user can
 * therefore still pick that exact shape explicitly, and on disk such a
 * worktree is indistinguishable from an ephemeral agent one (no marker
 * records which path created it). That is why the dirty check below must
 * treat ANY content — including untracked files — as a reason to keep the
 * worktree, minus the three exemptions {@link worktreeHasWork} enumerates
 * (disposable build output, symlinks, the session marker): name-shape
 * matching alone cannot protect a user-named `agent-<7hex>` worktree from
 * being swept (issue #12735).
 *
 * Mirrors claude-code's `EPHEMERAL_WORKTREE_PATTERNS` in
 * `utils/worktree.ts`, restricted to the patterns qwen-code actually emits.
 */
const EPHEMERAL_WORKTREE_PATTERNS: readonly RegExp[] = [
  AGENT_WORKTREE_SLUG_PATTERN,
];

/**
 * Default age threshold for stale ephemeral worktree cleanup (30 days).
 * Matches claude-code's threshold so the on-disk hygiene story is the same.
 */
export const STALE_WORKTREE_CUTOFF_MS = 30 * 24 * 60 * 60 * 1000;

function isEphemeralSlug(slug: string): boolean {
  return EPHEMERAL_WORKTREE_PATTERNS.some((re) => re.test(slug));
}

export interface StaleAgentWorktreeCleanupOptions {
  cutoffMs?: number;
  worktreeRoot?: string;
  dryRun?: boolean;
  /** Measure reclaimed (or reclaimable in dry-run) bytes without following symlinks. */
  measureBytes?: boolean;
  /** Registered live workspace cwd; exact root or a descendant cwd is excluded. */
  protectedWorkspaceCwds?: readonly string[];
  /** Receives warning lines in contexts without an active session log sink. */
  onWarning?: (message: string) => void;
}

export interface StaleAgentWorktreeCleanupResult {
  removed: number;
  reclaimedBytes: number;
  /**
   * False when the sweep could not enumerate the worktrees directory (invalid
   * root, unsafe containment, or an unreadable directory) **or** when an
   * individual entry could not be examined (non-ENOENT stat/realpath failure),
   * could not be removed, or survived as an unverifiable orphan (missing
   * `.git` link, or a `.git` link that does not resolve to a registered
   * worktree of this repository and can never be reaped). Absent on a
   * completed sweep, including
   * the common "never used worktrees" case, so a caller can tell a silent
   * failure from a genuinely empty workspace.
   */
  completed?: boolean;
}

const MAX_WORKTREE_MEASURE_DEPTH = 32;

async function measureWorktreeBytesNoFollow(
  targetPath: string,
): Promise<number> {
  let rootStat;
  try {
    rootStat = await fs.lstat(targetPath);
  } catch {
    return 0;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return 0;
  }
  let total = 0;
  const stack: Array<{ dir: string; depth: number }> = [
    { dir: targetPath, depth: 0 },
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth + 1 < MAX_WORKTREE_MEASURE_DEPTH) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
      } else if (entry.isFile()) {
        try {
          const st = await fs.lstat(fullPath);
          if (st.isFile()) {
            total += st.size;
          }
        } catch {
          // Best-effort accounting; vanished files contribute 0.
        }
      }
    }
  }
  return total;
}

/**
 * Removes stale ephemeral worktrees under `<projectRoot>/.qwen/worktrees/`
 * and returns both count and (when `measureBytes: true`) reclaimed bytes.
 *
 * Safety guarantees (fail-closed):
 * - Only touches slugs matching {@link EPHEMERAL_WORKTREE_PATTERNS}.
 * - Skips entries newer than {@link STALE_WORKTREE_CUTOFF_MS} (default 30 days).
 * - Skips entries with any uncommitted work — tracked, untracked, or
 *   git-ignored content — via the shared {@link worktreeHasWork}
 *   predicate the daemon reaper also uses (#12758); only disposable
 *   build output, symlinks (their targets live outside the checkout)
 *   and the session marker stay exempt.
 * - Skips entries with commits not reachable from the upstream remote.
 * - Any error reading git status / log → skip the entry (don't delete).
 */
export async function cleanupStaleAgentWorktreesWithStats(
  projectRoot: string,
  options: StaleAgentWorktreeCleanupOptions = {},
): Promise<StaleAgentWorktreeCleanupResult> {
  const cutoffMs = options.cutoffMs ?? STALE_WORKTREE_CUTOFF_MS;
  const cutoffDate = Date.now() - cutoffMs;
  const measureBytes = options.measureBytes === true;
  const warn = (message: string) => {
    debugLogger.warn(message);
    options.onWarning?.(message);
  };

  let parsedRoot;
  try {
    parsedRoot = parseWorktreeRoot(options.worktreeRoot);
  } catch (error) {
    warn(`Stale worktree sweep skipped due to invalid worktree.root: ${error}`);
    return { removed: 0, reclaimedBytes: 0, completed: false };
  }

  const service = new GitWorktreeService(projectRoot, {
    worktreeRoot: parsedRoot.normalized,
  });
  const worktreesDir = service.getUserWorktreesDir();
  try {
    await assertWorktreeRootContainment(
      projectRoot,
      worktreesDir,
      parsedRoot,
      path.join(projectRoot, '.git'),
    );
  } catch (error) {
    warn(
      `Stale worktree sweep skipped due to unsafe worktree.root containment: ${error}`,
    );
    return { removed: 0, reclaimedBytes: 0, completed: false };
  }

  // Fast bail-out for the common case (user has never used worktrees):
  // skip the dynamic readdir entirely instead of relying on the catch
  // path's ENOENT handler, which preserves the original stack on any
  // other I/O error.
  try {
    await fs.access(worktreesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { removed: 0, reclaimedBytes: 0 };
    }
    warn(`Failed to access ${worktreesDir}: ${error}`);
    return { removed: 0, reclaimedBytes: 0, completed: false };
  }

  let entries;
  try {
    entries = await fs.readdir(worktreesDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { removed: 0, reclaimedBytes: 0 };
    }
    warn(`Failed to read ${worktreesDir}: ${error}`);
    return { removed: 0, reclaimedBytes: 0, completed: false };
  }

  const protectedWorkspaceCwds = new Set(
    await Promise.all(
      (options.protectedWorkspaceCwds ?? []).map(async (cwd) => {
        try {
          // The worktree base below is realpath'd, so a protected cwd must be
          // canonicalized the same way even when its leaf is gone — a lexical
          // fallback under a symlinked prefix compares unequal and reaps a
          // live workspace's checkout.
          return await realpathNearestExistingAsync(cwd);
        } catch {
          return path.resolve(cwd);
        }
      }),
    ),
  );

  let removed = 0;
  let reclaimedBytes = 0;
  let completed = true;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!isEphemeralSlug(entry.name)) continue;

    const worktreePath = path.join(worktreesDir, entry.name);

    let mtimeMs: number;
    let resolvedWorktreePath: string;
    try {
      const stats = await fs.stat(worktreePath);
      mtimeMs = stats.mtimeMs;
      resolvedWorktreePath = await fs.realpath(worktreePath);
    } catch (error) {
      // Permission error / unmounted FS / EIO → skip this entry but
      // log so an operator can correlate accumulating disk usage with
      // the stat failure that prevents reaping. ENOENT is the only
      // truly silent case (the entry vanished between readdir and
      // stat) and is also benign.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        warn(
          `cleanupStaleAgentWorktrees: cannot stat ${worktreePath} — skipping: ${error}`,
        );
        // This entry was never examined. Reporting a clean sweep would let
        // the caller certify the pass and seal the retry for a full interval.
        completed = false;
      }
      continue;
    }
    // Protect a live workspace itself or a cwd inside it, not every worktree
    // under its parent repository. Each registered workspace is independent.
    const isProtected = [...protectedWorkspaceCwds].some((cwd) => {
      const relative = path.relative(resolvedWorktreePath, cwd);
      return (
        relative !== '..' &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
      );
    });
    if (isProtected) continue;
    if (mtimeMs >= cutoffDate) continue;

    // Fail-closed: any sign of in-progress work or unmerged commits → keep.
    // Run both checks concurrently — neither depends on the other and each
    // spawns its own git invocation.
    const [dirty, unmerged] = await Promise.all([
      worktreeHasWork(worktreePath, undefined, { mode: 'stale-sweep' }),
      service.hasUnmergedWorktreeCommits(entry.name),
    ]);
    if (dirty || unmerged) {
      // A failed `git worktree remove --force` can unlink `.git` and leave the
      // directory behind (refreshing its mtime). `worktreeHasWork` then fails
      // closed on the missing link, so the entry is kept forever and can never
      // be reaped; certifying this pass would report a clean sweep indefinitely.
      let hasGitLink = true;
      try {
        await fs.lstat(path.join(worktreePath, '.git'));
      } catch {
        hasGitLink = false;
      }
      if (!hasGitLink) {
        warn(
          `cleanupStaleAgentWorktrees: ${worktreePath} has no .git link and cannot be reaped; remove it manually`,
        );
        completed = false;
      } else if (
        (await service.getRegisteredWorktreeBranch(worktreePath)) === null
      ) {
        // A `.git` file/symlink can survive while the gitdir it names is
        // gone or unreadable (deleted gitdir, pruned admin dir, dangling
        // link). `removeUserWorktree` refuses such a checkout as unverifiable,
        // so keeping it would seal a retry for a full interval while claiming
        // a clean pass.
        warn(
          `cleanupStaleAgentWorktrees: ${worktreePath} is not a registered worktree of this repository and cannot be reaped; remove it manually`,
        );
        completed = false;
      }
      // A deliberately preserved entry needs its own breadcrumb. The caller
      // logs "nothing to remove" at debug when the sweep returns 0, so
      // without this line an operator chasing growth under
      // `.qwen/worktrees/` cannot tell "the sweep never saw it" from "the
      // sweep saw it and refused" — and now that any untracked file
      // preserves an entry, refusing is a common outcome. Stays at `debug`
      // for the reason recorded at the call site in config.ts: `info` on
      // every CLI start that has any dirty worktree is log noise.
      debugLogger.debug(
        `cleanupStaleAgentWorktrees: keeping ${entry.name} (${
          dirty ? 'uncommitted changes' : 'unmerged commits'
        })`,
      );
      continue;
    }

    const bytes = measureBytes
      ? await measureWorktreeBytesNoFollow(worktreePath)
      : 0;

    if (options.dryRun === true) {
      removed += 1;
      reclaimedBytes += bytes;
      continue;
    }

    const result = await service.removeUserWorktree(entry.name, {
      deleteBranch: true,
      // Stale agent worktrees were created named, so the slug ref is
      // theirs even if the agent switched branches before exiting.
      branchOwned: true,
    });
    if (!result.success) {
      warn(
        `Failed to remove stale agent worktree ${worktreePath}: ${result.error}`,
      );
      // The entry is still on disk. A clean-looking result here would let the
      // caller stamp its throttle marker and stop retrying for a full interval.
      completed = false;
      continue;
    }
    if (result.branchPreserved || result.keptBranch) {
      // Race: commits landed between hasUnmergedWorktreeCommits and
      // git branch -d, or the checkout's own branch survives. The
      // directory is gone but a branch remains so the work can still be
      // recovered. Surface it so an operator grepping logs can spot it.
      warn(
        `Removed stale agent worktree ${worktreePath} but kept branch ` +
          `${result.keptBranch ?? worktreeBranchForSlug(entry.name)}`,
      );
    } else {
      debugLogger.debug(`Removed stale agent worktree ${worktreePath}`);
    }
    removed += 1;
    reclaimedBytes += bytes;
  }

  if (removed > 0) {
    debugLogger.debug(
      options.dryRun === true
        ? `cleanupStaleAgentWorktrees: would remove ${removed} stale worktree(s)`
        : `cleanupStaleAgentWorktrees: removed ${removed} stale worktree(s)`,
    );
  }
  return completed
    ? { removed, reclaimedBytes }
    : { removed, reclaimedBytes, completed: false };
}

/**
 * Removes stale ephemeral worktrees under `<projectRoot>/.qwen/worktrees/`.
 * Returns the number of worktrees removed — or, with `options.dryRun: true`,
 * the number that would be removed (nothing is deleted).
 */
export async function cleanupStaleAgentWorktrees(
  projectRoot: string,
  options: StaleAgentWorktreeCleanupOptions = {},
): Promise<number> {
  const { removed } = await cleanupStaleAgentWorktreesWithStats(
    projectRoot,
    options,
  );
  return removed;
}

export const __test__ = { isEphemeralSlug };
