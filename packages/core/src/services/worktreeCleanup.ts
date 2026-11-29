/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  AGENT_WORKTREE_SLUG_PATTERN,
  type CarriedEntry,
  GitWorktreeService,
  computeCarriedIdentities,
  resolveWorktreeIncludePathsInCheckout,
  worktreeBranchForSlug,
  worktreeHasWork,
} from './gitWorktreeService.js';
import {
  assertWorktreeRootContainment,
  parseWorktreeRoot,
} from '../utils/worktree-root.js';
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

/**
 * Content identities for the repository's `.worktreeinclude` paths as the
 * source checkout holds them, for the shared has-work predicate.
 *
 * A creation copies those gitignored paths into the new worktree (`.env` and
 * the like) but leaves the source untouched, so on disk a pristine copy is
 * indistinguishable from the user's own untracked file. Without these
 * identities every such copy reads as work and preserves the checkout forever
 * (#12758's fail-closed rule turned into a leak). Deriving them from the
 * SOURCE keeps the shared predicate's rule: a path is waived only while the
 * worktree's copy still matches what the source holds. Edited or staged
 * copies count as work. These identities are inferred, so a missing path
 * waives nothing: the worktree might never have received that copy.
 *
 * Empty on every failure (no `.worktreeinclude`, unreadable source), which
 * waives nothing and preserves the checkout.
 */
async function resolveIncludeCarriedEntries(
  projectRoot: string,
): Promise<CarriedEntry[] | undefined> {
  try {
    const paths = await resolveWorktreeIncludePathsInCheckout(projectRoot);
    if (paths.length === 0) return undefined;
    const entries = await computeCarriedIdentities(projectRoot, paths);
    const present = entries.filter((e) => e.hash !== null);
    return present.length > 0 ? present : undefined;
  } catch (error) {
    debugLogger.debug(
      `cleanupStaleAgentWorktrees: cannot resolve .worktreeinclude copies: ${error}`,
    );
    return undefined;
  }
}

async function includeEntriesInWorktree(
  worktreePath: string,
  entries: CarriedEntry[],
): Promise<CarriedEntry[]> {
  const present = await Promise.all(
    entries.map(async (entry) => {
      try {
        const stat = await fs.lstat(path.join(worktreePath, entry.path));
        // Let the regular has-work check handle symlinks. Other file types
        // and probe failures still go through the carried-identity check.
        return stat.isSymbolicLink() ? undefined : entry;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? undefined
          : entry;
      }
    }),
  );
  return present.filter((entry) => entry !== undefined);
}

/**
 * Removes stale ephemeral worktrees under `<projectRoot>/.qwen/worktrees/`.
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
 *
 * Returns the number of worktrees actually removed.
 */
export async function cleanupStaleAgentWorktrees(
  projectRoot: string,
  options: { cutoffMs?: number; worktreeRoot?: string } = {},
): Promise<number> {
  const cutoffMs = options.cutoffMs ?? STALE_WORKTREE_CUTOFF_MS;
  const cutoffDate = Date.now() - cutoffMs;

  let parsedRoot;
  try {
    parsedRoot = parseWorktreeRoot(options.worktreeRoot);
  } catch (error) {
    debugLogger.warn(
      `Stale worktree sweep skipped due to invalid worktree.root: ${error}`,
    );
    return 0;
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
    debugLogger.warn(
      `Stale worktree sweep skipped due to unsafe worktree.root containment: ${error}`,
    );
    return 0;
  }
  const includeEntries = await resolveIncludeCarriedEntries(projectRoot);

  // Fast bail-out for the common case (user has never used worktrees):
  // skip the dynamic readdir entirely instead of relying on the catch
  // path's ENOENT handler, which preserves the original stack on any
  // other I/O error.
  try {
    await fs.access(worktreesDir);
  } catch {
    return 0;
  }

  let entries;
  try {
    entries = await fs.readdir(worktreesDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0;
    }
    debugLogger.warn(`Failed to read ${worktreesDir}: ${error}`);
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!isEphemeralSlug(entry.name)) continue;

    const worktreePath = path.join(worktreesDir, entry.name);

    let mtimeMs: number;
    try {
      const stats = await fs.stat(worktreePath);
      mtimeMs = stats.mtimeMs;
    } catch (error) {
      // Permission error / unmounted FS / EIO → skip this entry but
      // log so an operator can correlate accumulating disk usage with
      // the stat failure that prevents reaping. ENOENT is the only
      // truly silent case (the entry vanished between readdir and
      // stat) and is also benign.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        debugLogger.warn(
          `cleanupStaleAgentWorktrees: cannot stat ${worktreePath} — skipping: ${error}`,
        );
      }
      continue;
    }
    if (mtimeMs >= cutoffDate) continue;

    // Fail-closed: any sign of in-progress work or unmerged commits → keep.
    // Run the probes concurrently — neither depends on the other and each
    // spawns its own git invocation.
    const [dirty, unmerged] = await Promise.all([
      includeEntries
        ? includeEntriesInWorktree(worktreePath, includeEntries).then(
            (entries) => worktreeHasWork(worktreePath, entries),
          )
        : worktreeHasWork(worktreePath),
      service.hasUnmergedWorktreeCommits(entry.name),
    ]);
    if (dirty || unmerged) {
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

    const result = await service.removeUserWorktree(entry.name, {
      deleteBranch: true,
      // Stale agent worktrees were created named, so the slug ref is
      // theirs even if the agent switched branches before exiting.
      branchOwned: true,
    });
    if (!result.success) {
      debugLogger.warn(
        `Failed to remove stale agent worktree ${worktreePath}: ${result.error}`,
      );
      continue;
    }
    if (result.branchPreserved || result.keptBranch) {
      // Race: commits landed between hasUnmergedWorktreeCommits and
      // git branch -d, or the checkout's own branch survives. The
      // directory is gone but a branch remains so the work can still be
      // recovered. Surface it so an operator grepping logs can spot it.
      debugLogger.warn(
        `Removed stale agent worktree ${worktreePath} but kept branch ` +
          `${result.keptBranch ?? worktreeBranchForSlug(entry.name)}`,
      );
    } else {
      debugLogger.debug(`Removed stale agent worktree ${worktreePath}`);
    }
    removed += 1;
  }

  if (removed > 0) {
    debugLogger.debug(
      `cleanupStaleAgentWorktrees: removed ${removed} stale worktree(s)`,
    );
  }
  return removed;
}

export const __test__ = { isEphemeralSlug };
