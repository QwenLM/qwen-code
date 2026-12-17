/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { WorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/atomicFileWrite';
import { openNoFollow } from '@qwen-code/qwen-code-core/noFollowOpen';
import { runGit } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  buildWorktreeSidecarIndex,
  canonicalPath,
  readSidecarForDaemonDecision,
} from './worktree-sidecar-index.js';
import { acquireWorktreeOwnershipOp } from './worktree-ownership-op.js';
import {
  RetentionClaimDirectory,
  RetentionClaimDirectoryChangedError,
} from './worktree-retention-claim-directory.js';

export const REMOVED_WORKSPACE_CLAIM_DIR = 'qwen-retention-claims';

const SIDECAR_SUFFIX = '.worktree.json';
const MAX_CLAIM_BYTES = 64 * 1024;

interface RemovedWorkspaceClaim {
  version: 1;
  nonce: string;
  workspaceCwd: string;
  sessionId: string;
  worktreePath: string;
  sidecarDirs: string[];
}

export interface RemovedWorkspaceRetentionDrain {
  rollback(): Promise<void>;
}

function isClaim(value: unknown): value is RemovedWorkspaceClaim {
  if (value === null || typeof value !== 'object') return false;
  const claim = value as Record<string, unknown>;
  return (
    claim['version'] === 1 &&
    typeof claim['nonce'] === 'string' &&
    claim['nonce'].length > 0 &&
    typeof claim['workspaceCwd'] === 'string' &&
    path.isAbsolute(claim['workspaceCwd']) &&
    typeof claim['sessionId'] === 'string' &&
    claim['sessionId'].length > 0 &&
    typeof claim['worktreePath'] === 'string' &&
    path.isAbsolute(claim['worktreePath']) &&
    Array.isArray(claim['sidecarDirs']) &&
    claim['sidecarDirs'].length === 2 &&
    claim['sidecarDirs'].every(
      (dir) => typeof dir === 'string' && path.isAbsolute(dir),
    )
  );
}

async function isProvableGitDir(gitDir: string): Promise<boolean> {
  // A conservative subset of git's own acceptance rule, never a superset: a
  // regular-file HEAD carrying a ref or an object id, plus objects/ and refs/
  // directories in the common gitdir. Whatever this cannot prove falls back to
  // git, which stays authoritative — over-refusal costs two `rev-parse` spawns,
  // while a wrong acceptance would publish claims into a non-repository. lstat
  // leaves every symlinked HEAD shape to git instead of guessing which ones it
  // accepts (it takes a symlink only when the target is a relative `refs/...`).
  try {
    const head = await fs.lstat(path.join(gitDir, 'HEAD'));
    if (!head.isFile()) return false;
    // Only the trailing newline is stripped: git reads the payload from offset
    // zero, so trimming leading whitespace would accept a HEAD it refuses.
    const raw = (await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8')).replace(
      /\r?\n$/,
      '',
    );
    if (
      !/^ref: refs\//.test(raw) &&
      !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(raw)
    ) {
      return false;
    }
  } catch {
    return false;
  }
  let common = gitDir;
  let commondirFile: string | undefined;
  try {
    const stat = await fs.lstat(path.join(gitDir, 'commondir'));
    if (!stat.isFile()) return false;
    commondirFile = await fs.readFile(path.join(gitDir, 'commondir'), 'utf8');
  } catch (error) {
    // Only a genuinely absent commondir means "main repository gitdir". An
    // empty file, a directory or an unreadable one is a corrupt linked
    // worktree, which git refuses — guessing `common = gitDir` there would
    // accept a gitdir git rejects.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  if (commondirFile !== undefined) {
    const commondir = commondirFile.replace(/\r?\n$/, '');
    if (!commondir || commondir !== commondir.trim()) return false;
    common = path.resolve(gitDir, commondir);
  }
  try {
    const [objects, refs] = await Promise.all([
      fs.lstat(path.join(common, 'objects')),
      fs.lstat(path.join(common, 'refs')),
    ]);
    return objects.isDirectory() && refs.isDirectory();
  } catch {
    return false;
  }
}

async function resolveCheckoutGitDir(worktreePath: string): Promise<string> {
  // Filesystem-only fast path. Callers hold the cleanup and session locks, so
  // spawning two `git rev-parse` processes per checkout per sweep is the cost
  // the sidecar index exists to keep off this path. A linked worktree's `.git`
  // is a regular file whose first line is `gitdir: <path>`, and a main
  // repository's `.git` is a directory; `isProvableGitDir` then proves the
  // repository structure git itself requires before the checkout is treated as
  // a worktree root. Anything else falls back to git, which still refuses a path
  // that is not the root. The fast path does not replicate
  // git config overrides: a per-worktree `core.worktree` naming another
  // directory makes git's toplevel differ from this one, and only the fallback
  // catches that.
  const dotGit = path.join(worktreePath, '.git');
  const dotGitStat = await fs.lstat(dotGit).catch(() => undefined);
  if (dotGitStat?.isFile()) {
    const firstLine = (await fs.readFile(dotGit, 'utf8')).split('\n', 1)[0];
    const prefix = 'gitdir: ';
    if (firstLine?.startsWith(prefix)) {
      const gitDir = firstLine.slice(prefix.length).trim();
      if (gitDir) {
        const resolved = await fs.realpath(path.resolve(worktreePath, gitDir));
        if (await isProvableGitDir(resolved)) return resolved;
      }
    }
  } else if (dotGitStat?.isDirectory()) {
    const resolved = await fs.realpath(dotGit);
    if (await isProvableGitDir(resolved)) return resolved;
  }
  const [topLevel, gitDir] = await Promise.all([
    runGit(worktreePath, [...NO_EXEC_CONFIG, 'rev-parse', '--show-toplevel']),
    runGit(worktreePath, [
      ...NO_EXEC_CONFIG,
      'rev-parse',
      '--absolute-git-dir',
    ]),
  ]);
  if (
    (await fs.realpath(topLevel.trim())) !== (await fs.realpath(worktreePath))
  ) {
    throw new Error(`retention claim checkout is not a worktree root`);
  }
  return fs.realpath(gitDir.trim());
}

function markerPath(
  gitDir: string,
  workspaceCwd: string,
  sessionId: string,
  nonce: string,
  sidecarDirs: readonly string[],
): string {
  const key = createHash('sha256')
    .update(workspaceCwd)
    .update('\0')
    .update(sessionId)
    .update('\0')
    .update(nonce)
    .digest('hex');
  const dirsKey = createHash('sha256')
    .update(sidecarDirs.join('\0'))
    .digest('hex');
  return path.join(
    gitDir,
    REMOVED_WORKSPACE_CLAIM_DIR,
    `${key}-${dirsKey}.json`,
  );
}

async function readClaim(
  filePath: string,
  openedDirectory?: RetentionClaimDirectory,
): Promise<RemovedWorkspaceClaim> {
  const directory =
    openedDirectory ??
    (await RetentionClaimDirectory.open(path.dirname(filePath)));
  try {
    const before = await fs.lstat(directory.file(filePath), { bigint: true });
    if (
      before.isSymbolicLink() ||
      !before.isFile() ||
      before.nlink !== 1n ||
      before.ino === 0n ||
      before.size > BigInt(MAX_CLAIM_BYTES)
    ) {
      throw new Error(`unsafe retention claim ${filePath}`);
    }
    const handle = await openNoFollow(directory.file(filePath), {
      nonBlocking: true,
    });
    try {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        opened.dev !== before.dev ||
        opened.ino !== before.ino
      ) {
        throw new Error(`retention claim changed before read`);
      }
      const buffer = Buffer.alloc(MAX_CLAIM_BYTES + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const chunk = await handle.read(
          buffer,
          bytesRead,
          buffer.length - bytesRead,
          bytesRead,
        );
        if (chunk.bytesRead === 0) break;
        bytesRead += chunk.bytesRead;
      }
      if (bytesRead > MAX_CLAIM_BYTES) {
        throw new Error(`retention claim exceeds ${MAX_CLAIM_BYTES} bytes`);
      }
      const after = await handle.stat({ bigint: true });
      if (after.dev !== opened.dev || after.ino !== opened.ino) {
        throw new Error(`retention claim changed during read`);
      }
      const parsed: unknown = JSON.parse(
        buffer.subarray(0, bytesRead).toString('utf8'),
      );
      if (
        !isClaim(parsed) ||
        path.basename(
          markerPath(
            '',
            parsed.workspaceCwd,
            parsed.sessionId,
            parsed.nonce,
            parsed.sidecarDirs,
          ),
        ) !== path.basename(filePath)
      ) {
        throw new Error(`invalid retention claim`);
      }
      await directory.assertIntact();
      return parsed;
    } finally {
      await handle.close();
    }
  } finally {
    if (openedDirectory === undefined) await directory.close();
  }
}

async function rollbackMarkers(
  nonce: string,
  paths: readonly string[],
): Promise<void> {
  const failures: unknown[] = [];
  for (const filePath of paths) {
    const directory = await RetentionClaimDirectory.open(
      path.dirname(filePath),
    ).catch((error: unknown) => {
      failures.push(error);
      return undefined;
    });
    if (!directory) continue;
    try {
      const claim = await readClaim(filePath, directory);
      if (claim.nonce === nonce) {
        await directory.assertIntact();
        await fs.unlink(directory.file(filePath));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      failures.push(error);
    } finally {
      await directory.close().catch((error: unknown) => failures.push(error));
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      'rollback left retention claims protected for manual recovery',
    );
  }
}

async function readStableSnapshotCandidates(
  sidecarDirs: readonly string[],
): Promise<Map<string, WorktreeSession>> {
  const snapshot = new Map<string, WorktreeSession>();
  for (const directory of sidecarDirs) {
    let entries: string[];
    try {
      entries = (await fs.readdir(directory)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.endsWith(SIDECAR_SUFFIX)) continue;
      const sidecarPath = path.join(directory, entry);
      const record = await readSidecarForDaemonDecision(sidecarPath);
      if (record.state === 'missing') continue;
      if (record.state !== 'valid') {
        throw new Error(
          `unreadable worktree record (${sidecarPath}): ${record.reason}`,
        );
      }
      snapshot.set(sidecarPath, record.session);
    }
  }
  return snapshot;
}

function snapshotSignature(snapshot: Map<string, WorktreeSession>): string {
  return JSON.stringify([...snapshot]);
}

/**
 * Before a workspace can be removed, preserve every worktree reference from
 * both archive states in the referenced checkout's own gitdir. The async
 * removal routes finish this write before completing the registry drain.
 */
export async function persistRemovedWorkspaceRetentionClaims(
  runtime: WorkspaceRuntime,
): Promise<RemovedWorkspaceRetentionDrain> {
  const nonce = randomUUID();
  const paths = new Set<string>();
  const rollback = () => rollbackMarkers(nonce, [...paths]);
  const service = new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
  });
  const sidecarDirs = (['active', 'archived'] as const).map((archiveState) =>
    path.dirname(
      service.getWorktreeSessionPathForArchiveState('', archiveState),
    ),
  );
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const snapshot = await readStableSnapshotCandidates(sidecarDirs);
      const releases: Array<() => void> = [];
      let stable = false;
      try {
        const lockKeys = [
          ...new Set(
            [...snapshot.values()].map((session) =>
              canonicalPath(session.worktreePath),
            ),
          ),
        ].sort();
        for (const key of lockKeys) {
          releases.push(await acquireWorktreeOwnershipOp(key));
        }
        for (const [sidecarPath, session] of snapshot) {
          const entry = path.basename(sidecarPath);
          const sessionId = entry.slice(0, -SIDECAR_SUFFIX.length);
          const worktreePath = session.worktreePath;
          let gitDir: string;
          try {
            gitDir = await resolveCheckoutGitDir(worktreePath);
          } catch (error) {
            // A `git` the daemon cannot spawn rejects with the same ENOENT a
            // vanished checkout produces, so decide the skip on the checkout
            // itself. Anything else aborts the capture: resolving successfully
            // with an empty claim set would commit a removal that protects
            // nothing.
            let gone = false;
            try {
              await fs.lstat(worktreePath);
            } catch (statError) {
              const code = (statError as NodeJS.ErrnoException).code;
              gone = code === 'ENOENT' || code === 'ENOTDIR';
            }
            if (gone) continue;
            throw error;
          }
          const directoryPath = path.join(gitDir, REMOVED_WORKSPACE_CLAIM_DIR);
          await fs.mkdir(directoryPath, { recursive: true });
          const directory = await RetentionClaimDirectory.open(directoryPath);
          try {
            const filePath = markerPath(
              gitDir,
              runtime.workspaceCwd,
              sessionId,
              nonce,
              sidecarDirs,
            );
            await atomicWriteJSON(
              directory.file(filePath),
              {
                version: 1,
                nonce,
                workspaceCwd: runtime.workspaceCwd,
                sessionId,
                worktreePath: await fs.realpath(worktreePath),
                sidecarDirs,
              } satisfies RemovedWorkspaceClaim,
              { mode: 0o600, noFollow: true },
            );
            await directory.assertIntact();
            paths.add(filePath);
          } finally {
            await directory.close();
          }
        }
        const confirmed = await readStableSnapshotCandidates(sidecarDirs);
        stable = snapshotSignature(snapshot) === snapshotSignature(confirmed);
      } finally {
        for (let index = releases.length - 1; index >= 0; index -= 1) {
          releases[index]!();
        }
      }
      if (stable) return { rollback };
    }
    // An archive move between directory reads must not vanish into a false
    // empty capture. Continuing churn blocks the removal instead.
    throw new Error('worktree records changed during claim capture');
  } catch (error) {
    await rollback().catch((rollbackError: unknown) => {
      if (error instanceof Error && error.cause === undefined) {
        error.cause = rollbackError;
      }
    });
    throw error;
  }
  return { rollback };
}

/**
 * Re-registering a forgotten workspace retires its own removal claims: the
 * live workspace again owns its sidecars, so the claims must not outlatch it.
 */
export async function clearRemovedWorkspaceRetentionClaimsForWorkspace(
  runtime: WorkspaceRuntime,
): Promise<void> {
  const service = new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
  });
  const sidecarDirs = (['active', 'archived'] as const).map((archiveState) =>
    path.dirname(
      service.getWorktreeSessionPathForArchiveState('', archiveState),
    ),
  );
  const snapshot = await readStableSnapshotCandidates(sidecarDirs);
  const failures: unknown[] = [];
  const workspaceKey = canonicalPath(runtime.workspaceCwd);
  const uniqueWorktrees = new Map<string, string>();
  for (const session of snapshot.values()) {
    const lockKey = canonicalPath(session.worktreePath);
    if (!uniqueWorktrees.has(lockKey)) {
      uniqueWorktrees.set(lockKey, session.worktreePath);
    }
  }
  const releases: Array<() => void> = [];
  try {
    const lockKeys = [...uniqueWorktrees.keys()].sort();
    for (const key of lockKeys) {
      releases.push(await acquireWorktreeOwnershipOp(key));
    }
    for (const key of lockKeys) {
      const worktreePath = uniqueWorktrees.get(key)!;
      let gitDir: string;
      try {
        gitDir = await resolveCheckoutGitDir(worktreePath);
      } catch {
        // Retirement is best-effort: a checkout whose gitdir cannot be resolved
        // has nothing to retire here. Only a claim directory that exists but
        // cannot be read is worth a loud failure.
        continue;
      }
      const directoryPath = path.join(gitDir, REMOVED_WORKSPACE_CLAIM_DIR);
      let directory: RetentionClaimDirectory;
      try {
        directory = await RetentionClaimDirectory.open(directoryPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        failures.push(error);
        continue;
      }
      try {
        for (const entry of await directory.entries()) {
          if (!entry.endsWith('.json')) continue;
          const filePath = path.join(directoryPath, entry);
          try {
            const claim = await readClaim(filePath, directory);
            if (canonicalPath(claim.workspaceCwd) !== workspaceKey) continue;
            await directory.assertIntact();
            await fs.unlink(directory.file(filePath));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            failures.push(error);
          }
        }
      } finally {
        await directory.close().catch((error: unknown) => failures.push(error));
      }
    }
  } finally {
    for (let index = releases.length - 1; index >= 0; index -= 1) {
      releases[index]!();
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      'failed to retire re-registered workspace retention claims',
    );
  }
}

/**
 * A fully stale claim is collectible. Every source directory is foreign, so
 * even a supersession tombstone continues to protect rather than being
 * discounted as a direct predecessor of the current workspace.
 */
export async function evaluateRemovedWorkspaceRetentionClaim(
  worktreePath: string,
  isClaimWorkspaceActive: (workspaceCwd: string) => boolean = () => false,
  currentWorkspaceCwd?: string,
  exemptSidecarPaths?: readonly string[],
): Promise<string | undefined> {
  let gitDir: string;
  try {
    gitDir = await resolveCheckoutGitDir(worktreePath);
  } catch (error) {
    return `retention claims unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  const directory = path.join(gitDir, REMOVED_WORKSPACE_CLAIM_DIR);
  let claimDirectory: RetentionClaimDirectory;
  try {
    claimDirectory = await RetentionClaimDirectory.open(directory);
  } catch (error) {
    if (
      !(error instanceof RetentionClaimDirectoryChangedError) &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return undefined;
    }
    return `retention claim directory is unsafe: ${error instanceof Error ? error.message : String(error)}`;
  }
  try {
    let entries: string[];
    try {
      entries = (await claimDirectory.entries()).sort();
    } catch (error) {
      return `retention claim directory is unsafe: ${error instanceof Error ? error.message : String(error)}`;
    }
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const filePath = path.join(directory, entry);
      let claim: RemovedWorkspaceClaim;
      try {
        claim = await readClaim(filePath, claimDirectory);
      } catch (error) {
        return `unreadable removed-workspace claim: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (canonicalPath(claim.worktreePath) !== canonicalPath(worktreePath)) {
        return `retention claim is bound to another checkout`;
      }
      if (
        currentWorkspaceCwd !== undefined &&
        canonicalPath(claim.workspaceCwd) ===
          canonicalPath(currentWorkspaceCwd) &&
        isClaimWorkspaceActive(claim.workspaceCwd)
      ) {
        continue;
      }
      const exempt = new Set(
        (exemptSidecarPaths ?? []).map((sidecarPath) =>
          path.resolve(sidecarPath),
        ),
      );
      const referencesCheckout = (
        index: Awaited<ReturnType<typeof buildWorktreeSidecarIndex>>,
      ): boolean =>
        (index.byLockKey.get(canonicalPath(claim.worktreePath)) ?? []).some(
          (entry) => !exempt.has(entry.resolvedPath),
        );
      const index = await buildWorktreeSidecarIndex(claim.sidecarDirs);
      if (index.scanErrors.size > 0 || index.invalidFiles.size > 0) {
        return `removed-workspace claim has unreadable sidecars`;
      }
      if (referencesCheckout(index)) {
        return `checkout retained by removed workspace ${claim.workspaceCwd}`;
      }
      // A record moving between active/ and archived/ can be missed by one
      // sequential scan. Only a confirming second scan in reverse directory
      // order may retire the claim.
      const confirmed = await buildWorktreeSidecarIndex(
        [...claim.sidecarDirs].reverse(),
      );
      if (confirmed.scanErrors.size > 0 || confirmed.invalidFiles.size > 0) {
        return `removed-workspace claim has unreadable sidecars`;
      }
      if (referencesCheckout(confirmed)) {
        return `removed-workspace claim references changed during verification`;
      }
      try {
        await claimDirectory.assertIntact();
        await fs.unlink(claimDirectory.file(filePath));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return `stale removed-workspace claim cannot be cleared`;
        }
      }
    }
    await claimDirectory.assertIntact();
    return undefined;
  } finally {
    await claimDirectory.close();
  }
}
