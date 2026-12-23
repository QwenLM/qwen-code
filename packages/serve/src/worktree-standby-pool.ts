/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
  GitWorktreeService,
  STANDBY_WORKTREE_PREFIX,
  isStandbyWorktreeName,
  worktreeBranchForSlug,
  type CarriedEntry,
  type WorktreeInfo,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { probeWorktreeCarryPreflightRefusal } from '@qwen-code/qwen-code-core/services/git-index-lock.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { fileExists } from '@qwen-code/qwen-code-core/utils/fileUtils.js';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import {
  assertWorktreeRootContainment,
  parseWorktreeRoot,
  type ParsedWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';

const debugLogger = createDebugLogger('WORKTREE_STANDBY_POOL');

const execFileAsync = promisify(execFile);

export const DEFAULT_WORKTREE_STANDBY_POOL_SIZE = 1;
const DEFAULT_BACKOFF_BASE_MS = 10_000;
const DEFAULT_BACKOFF_MAX_MS = 5 * 60_000;
const DEFAULT_ADD_TIMEOUT_MS = 120_000;
const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

interface StandbyEntry {
  readonly name: string;
  readonly path: string;
  readonly headCommit: string;
  readonly createdAt: number;
  readonly customExcludeRuleAdded: boolean;
}

export interface WorktreeStandbyPoolOptions {
  /** Maximum standby worktrees to keep warm (default 1; 0 disables pool). */
  size?: number;
  /** Optional custom `worktree.root` setting. */
  worktreeRoot?: string;
  /** Overload gate: skip background refill when returning true. */
  isOverloaded?: () => boolean;
  /** Disk headroom gate: skip background refill when returning true. */
  isDiskConstrained?: () => boolean;
  env?: Readonly<NodeJS.ProcessEnv>;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}

export interface ClaimStandbyWorktreeOptions {
  slug: string;
  baseBranch?: string;
  baseCommit?: string;
  detached?: boolean;
  symlinkDirectories?: readonly string[];
  carryDirtyState?: boolean;
  dirtyStateSource?: string;
  signal?: AbortSignal;
}

export interface ClaimStandbyWorktreeResult {
  worktree: WorktreeInfo;
  carriedPaths?: string[];
  carriedEntries?: CarriedEntry[];
}

export interface WarmStandbyWorktreeOptions {
  baseCommit?: string;
}

function normalizeStandbyPoolSize(rawSize: number | undefined): number {
  const value = rawSize ?? DEFAULT_WORKTREE_STANDBY_POOL_SIZE;
  return Number.isInteger(value) && value > 0
    ? value
    : value <= 0
      ? 0
      : DEFAULT_WORKTREE_STANDBY_POOL_SIZE;
}

async function readWorktreeGitDir(
  worktreePath: string,
): Promise<string | null> {
  try {
    const content = await fs.readFile(path.join(worktreePath, '.git'), 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (!match) return null;
    const raw = match[1].trim();
    if (!raw) return null;
    return path.isAbsolute(raw) ? raw : path.resolve(worktreePath, raw);
  } catch {
    return null;
  }
}

async function sameCanonicalPath(a: string, b: string): Promise<boolean> {
  const [realA, realB] = await Promise.all([
    fs.realpath(a).catch(() => path.resolve(a)),
    fs.realpath(b).catch(() => path.resolve(b)),
  ]);
  return realA === realB;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' ||
      (error as NodeJS.ErrnoException).code === 'ABORT_ERR')
  );
}

async function execGit(
  cwd: string,
  args: string[],
  options: {
    env?: Readonly<NodeJS.ProcessEnv>;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const { stdout } = await execFileAsync('git', [...NO_EXEC_CONFIG, ...args], {
    cwd,
    env: gitEnv(options.env),
    timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    encoding: 'utf8',
    windowsHide: true,
    signal: options.signal,
  });
  return stdout;
}

/**
 * Bounded, lazy background pool of detached standby git worktrees for a single
 * trusted workspace.
 *
 * Pre-warming runs only after the first worktree request (or explicit `warm()`)
 * and never blocks daemon startup. Every claim failure is fail-open: damaged
 * standby checkouts are cleaned up and `claim()` returns `null` so callers fall
 * back transparently to `GitWorktreeService.createUserWorktree()`.
 */
export class WorktreeStandbyPool {
  readonly workspaceCwd: string;
  readonly size: number;
  readonly worktreeRoot: string | undefined;

  private readonly parsedWorktreeRoot: ParsedWorktreeRoot;
  private readonly isOverloaded?: () => boolean;
  private readonly isDiskConstrained?: () => boolean;
  private readonly env?: Readonly<NodeJS.ProcessEnv>;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;

  private readonly entries: StandbyEntry[] = [];
  private readonly inFlightStandbyPaths = new Set<string>();
  private readonly claimingSlugs = new Set<string>();
  private readonly activeClaimPromises = new Set<Promise<unknown>>();

  private refillPromise: Promise<void> | null = null;
  private refillAbortController: AbortController | null = null;
  private warmBaseCommit: string | undefined;
  private orphanSweepDone = false;
  private consecutiveFailures = 0;
  private nextAllowedWarmAt = 0;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(workspaceCwd: string, options: WorktreeStandbyPoolOptions = {}) {
    this.workspaceCwd = workspaceCwd;
    this.size = normalizeStandbyPoolSize(options.size);
    this.worktreeRoot = options.worktreeRoot;
    this.parsedWorktreeRoot = parseWorktreeRoot(options.worktreeRoot);
    this.isOverloaded = options.isOverloaded;
    this.isDiskConstrained = options.isDiskConstrained;
    this.env = options.env;
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  }

  get readyCount(): number {
    return this.entries.length;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Triggers background replenishment up to `this.size` when healthy and not
   * in failure backoff. Safe to call repeatedly; concurrent calls share the
   * in-flight refill promise.
   */
  warm(options?: WarmStandbyWorktreeOptions): Promise<void> {
    if (options?.baseCommit !== undefined) {
      const normalized = options.baseCommit.trim();
      this.warmBaseCommit = normalized.length > 0 ? normalized : undefined;
    }
    if (this.disposed || this.size <= 0) {
      return Promise.resolve();
    }
    if (this.entries.length >= this.size) {
      return Promise.resolve();
    }
    if (this.refillPromise) {
      return this.refillPromise;
    }
    if (Date.now() < this.nextAllowedWarmAt) {
      return Promise.resolve();
    }
    if (this.isOverloaded?.()) {
      debugLogger.debug(
        `worktree standby warm skipped (overloaded): ${this.workspaceCwd}`,
      );
      return Promise.resolve();
    }
    if (this.isDiskConstrained?.()) {
      debugLogger.debug(
        `worktree standby warm skipped (disk constrained): ${this.workspaceCwd}`,
      );
      return Promise.resolve();
    }

    const abortController = new AbortController();
    this.refillAbortController = abortController;
    const run = this.runRefill(abortController.signal).finally(() => {
      if (this.refillPromise === run) {
        this.refillPromise = null;
      }
      if (this.refillAbortController === abortController) {
        this.refillAbortController = null;
      }
    });
    this.refillPromise = run;
    return run;
  }

  /**
   * Attempts to claim a warm standby worktree for `options.slug`.
   *
   * Returns `null` on pool miss, pre-existing target branch/directory, or any
   * git/filesystem failure (after best-effort cleanup of a damaged standby),
   * allowing callers to fall back seamlessly to `createUserWorktree`.
   */
  async claim(
    options: ClaimStandbyWorktreeOptions,
  ): Promise<ClaimStandbyWorktreeResult | null> {
    if (this.disposed || this.size <= 0 || this.entries.length === 0) {
      return null;
    }
    options.signal?.throwIfAborted();

    const { slug } = options;
    const validationError = GitWorktreeService.validateUserWorktreeSlug(slug);
    if (validationError) {
      return null;
    }

    if (this.claimingSlugs.has(slug)) {
      return null;
    }
    this.claimingSlugs.add(slug);

    const claimWork = this.executeClaim(options).finally(() => {
      this.claimingSlugs.delete(slug);
    });
    this.activeClaimPromises.add(claimWork);
    try {
      return await claimWork;
    } finally {
      this.activeClaimPromises.delete(claimWork);
    }
  }

  /**
   * Disposes this pool: cancels any in-flight warm, waits for active claims to
   * finish, and removes all tracked and leftover `.standby-*` worktrees.
   */
  dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise;
    }
    this.disposed = true;
    this.refillAbortController?.abort();

    this.disposePromise = (async () => {
      await Promise.allSettled([
        ...(this.refillPromise ? [this.refillPromise] : []),
        ...this.activeClaimPromises,
      ]);

      const service = this.createWorktreeService();
      const tracked = this.entries.splice(0, this.entries.length);
      for (const entry of tracked) {
        await this.removeStandbyPath(
          service,
          entry.path,
          entry.name,
          entry.customExcludeRuleAdded,
        );
      }
      await this.sweepStandbyDirectories(service);
    })();
    return this.disposePromise;
  }

  private createWorktreeService(): GitWorktreeService {
    return new GitWorktreeService(this.workspaceCwd, {
      worktreeRoot: this.parsedWorktreeRoot.normalized,
    });
  }

  private recordWarmFailure(reason: unknown): void {
    if (this.disposed || isAbortError(reason)) {
      return;
    }
    this.consecutiveFailures += 1;
    const delay = Math.min(
      this.backoffBaseMs * 2 ** (this.consecutiveFailures - 1),
      this.backoffMaxMs,
    );
    this.nextAllowedWarmAt = Date.now() + delay;
    debugLogger.debug(
      `worktree standby warm failed for ${this.workspaceCwd} (failures=${this.consecutiveFailures}, backoffMs=${delay}): ${
        reason instanceof Error ? reason.message : String(reason)
      }`,
    );
  }

  private resetWarmBackoff(): void {
    this.consecutiveFailures = 0;
    this.nextAllowedWarmAt = 0;
  }

  private async runRefill(signal: AbortSignal): Promise<void> {
    let service: GitWorktreeService;
    try {
      service = this.createWorktreeService();
    } catch (error) {
      this.recordWarmFailure(error);
      return;
    }

    let isRepo = false;
    try {
      isRepo = await service.isGitRepository();
    } catch {
      isRepo = false;
    }
    if (!isRepo || this.disposed || signal.aborted) {
      if (!isRepo) {
        this.recordWarmFailure(new Error('Workspace is not a git repository'));
      }
      return;
    }

    const worktreesDir = service.getUserWorktreesDir();
    let rawGitDir = '';
    try {
      rawGitDir = (
        await execGit(this.workspaceCwd, ['rev-parse', '--absolute-git-dir'], {
          env: this.env,
          signal,
        })
      ).trim();
    } catch (error) {
      this.recordWarmFailure(error);
      return;
    }
    try {
      await assertWorktreeRootContainment(
        this.workspaceCwd,
        worktreesDir,
        this.parsedWorktreeRoot,
        rawGitDir || undefined,
      );
    } catch (error) {
      this.recordWarmFailure(error);
      return;
    }

    if (!this.orphanSweepDone && !this.disposed && !signal.aborted) {
      this.orphanSweepDone = true;
      await this.sweepStandbyDirectories(service);
    }

    while (
      !this.disposed &&
      !signal.aborted &&
      this.entries.length < this.size
    ) {
      if (this.isOverloaded?.() || this.isDiskConstrained?.()) {
        break;
      }

      let headCommit: string | undefined;
      const requestedBase = this.warmBaseCommit;
      if (requestedBase) {
        try {
          headCommit = (
            await execGit(
              this.workspaceCwd,
              [
                'rev-parse',
                '--verify',
                '--end-of-options',
                `${requestedBase}^{commit}`,
              ],
              {
                env: this.env,
                signal,
              },
            )
          ).trim();
        } catch (error) {
          if (this.disposed || isAbortError(error)) {
            return;
          }
          if (this.warmBaseCommit === requestedBase) {
            this.warmBaseCommit = undefined;
          }
        }
      }
      if (!headCommit) {
        try {
          headCommit = (
            await execGit(
              this.workspaceCwd,
              ['rev-parse', '--verify', 'HEAD'],
              {
                env: this.env,
                signal,
              },
            )
          ).trim();
        } catch (error) {
          this.recordWarmFailure(error);
          return;
        }
      }
      if (!headCommit || this.disposed || signal.aborted) {
        return;
      }

      const standbyName = `${STANDBY_WORKTREE_PREFIX}${randomBytes(4).toString('hex')}`;
      const standbyPath = path.join(worktreesDir, standbyName);
      let customExcludeRuleAdded = false;
      this.inFlightStandbyPaths.add(standbyPath);
      try {
        await fs.mkdir(worktreesDir, { recursive: true });
        if (this.disposed || signal.aborted) {
          return;
        }
        customExcludeRuleAdded =
          await service.ensureWorktreesGitignored(standbyName);
        if (this.disposed || signal.aborted) {
          if (customExcludeRuleAdded) {
            await service
              .removeCustomWorktreeExcludeRule(standbyName)
              .catch(() => undefined);
          }
          return;
        }
        await execGit(
          this.workspaceCwd,
          ['worktree', 'add', '--detach', standbyPath, headCommit],
          {
            env: this.env,
            timeoutMs: DEFAULT_ADD_TIMEOUT_MS,
            signal,
          },
        );
        if (
          this.disposed ||
          signal.aborted ||
          this.entries.length >= this.size
        ) {
          await this.removeStandbyPath(
            service,
            standbyPath,
            standbyName,
            customExcludeRuleAdded,
          );
          return;
        }
        this.entries.push({
          name: standbyName,
          path: standbyPath,
          headCommit,
          createdAt: Date.now(),
          customExcludeRuleAdded,
        });
        this.resetWarmBackoff();
      } catch (error) {
        await this.removeStandbyPath(
          service,
          standbyPath,
          standbyName,
          customExcludeRuleAdded,
        );
        this.recordWarmFailure(error);
        return;
      } finally {
        this.inFlightStandbyPaths.delete(standbyPath);
      }
    }
  }

  private async executeClaim(
    options: ClaimStandbyWorktreeOptions,
  ): Promise<ClaimStandbyWorktreeResult | null> {
    const { slug } = options;
    const detached = options.detached === true;
    const branchName = detached ? '' : worktreeBranchForSlug(slug);

    let service: GitWorktreeService;
    try {
      service = this.createWorktreeService();
    } catch {
      return null;
    }

    const worktreesDir = service.getUserWorktreesDir();
    const finalPath = path.join(worktreesDir, slug);

    // Pre-claim checks BEFORE taking a standby slot so invalid/conflicting
    // requests never waste or damage a healthy standby.
    let rawGitDir = '';
    try {
      rawGitDir = (
        await execGit(this.workspaceCwd, ['rev-parse', '--absolute-git-dir'], {
          env: this.env,
          signal: options.signal,
        })
      ).trim();
      await assertWorktreeRootContainment(
        this.workspaceCwd,
        worktreesDir,
        this.parsedWorktreeRoot,
        rawGitDir || undefined,
      );
    } catch {
      return null;
    }

    if (await fileExists(finalPath)) {
      return null;
    }
    if (!detached && (await service.localBranchExists(branchName))) {
      return null;
    }
    if (options.carryDirtyState === true) {
      const dirtySource = options.dirtyStateSource ?? this.workspaceCwd;
      const preflightRefusal = await probeWorktreeCarryPreflightRefusal(
        dirtySource,
        {
          knownGitDir:
            dirtySource === this.workspaceCwd && rawGitDir
              ? rawGitDir
              : undefined,
        },
      );
      if (preflightRefusal !== null) {
        return null;
      }
    }

    options.signal?.throwIfAborted();

    // Synchronous pop guarantees no two concurrent claims can receive the same
    // standby entry.
    const entry = this.entries.shift();
    if (!entry) {
      return null;
    }

    this.inFlightStandbyPaths.add(entry.path);
    let moved = false;
    let moveAttempted = false;
    let standbyGitDir: string | null = null;
    let branchCreated = false;
    let targetExcludeRuleAdded = false;

    try {
      // Verify the standby is still a clean, registered linked worktree.
      const registered = await service.isRegisteredLinkedWorktree(entry.path);
      if (!registered) {
        throw new Error('Standby worktree is no longer registered');
      }
      const statusOut = await execGit(
        entry.path,
        [
          '--no-optional-locks',
          'status',
          '--porcelain',
          '--untracked-files=all',
        ],
        { env: this.env, signal: options.signal },
      );
      if (statusOut.trim().length > 0) {
        throw new Error('Standby worktree is not clean');
      }

      // Resolve exact target commit.
      const baseRef = options.baseCommit ?? options.baseBranch ?? 'HEAD';
      const targetCommit = (
        await execGit(
          this.workspaceCwd,
          ['rev-parse', '--verify', `${baseRef}^{commit}`],
          { env: this.env, signal: options.signal },
        )
      ).trim();
      if (!targetCommit) {
        throw new Error(`Unable to resolve base commit for ${baseRef}`);
      }

      // Re-check target existence right before mutating refs or moving.
      if (await fileExists(finalPath)) {
        // Target appeared concurrently before we mutated the standby; put the
        // healthy standby back if there is still room.
        if (!this.disposed && this.entries.length < this.size) {
          this.entries.unshift(entry);
          return null;
        }
        await this.removeStandbyPath(
          service,
          entry.path,
          entry.name,
          entry.customExcludeRuleAdded,
        );
        return null;
      }

      if (!detached) {
        if (await service.localBranchExists(branchName)) {
          if (!this.disposed && this.entries.length < this.size) {
            this.entries.unshift(entry);
            return null;
          }
          await this.removeStandbyPath(
            service,
            entry.path,
            entry.name,
            entry.customExcludeRuleAdded,
          );
          return null;
        }
        await execGit(
          entry.path,
          ['checkout', '-b', branchName, targetCommit],
          {
            env: this.env,
            signal: options.signal,
          },
        );
        branchCreated = true;
      } else {
        const standbyHead = (
          await execGit(entry.path, ['rev-parse', 'HEAD'], {
            env: this.env,
            signal: options.signal,
          })
        ).trim();
        const onBranch = await execGit(
          entry.path,
          ['symbolic-ref', '-q', 'HEAD'],
          { env: this.env, signal: options.signal },
        )
          .then(() => true)
          .catch(() => false);
        if (standbyHead !== targetCommit || onBranch) {
          await execGit(entry.path, ['checkout', '--detach', targetCommit], {
            env: this.env,
            signal: options.signal,
          });
        }
      }

      targetExcludeRuleAdded = await service.ensureWorktreesGitignored(slug);

      // Record the standby's admin gitdir pointer before moving so both a
      // partial `git worktree move` (directory renamed, pointer write failed)
      // and git's `mv`-style nesting into a concurrently created `finalPath`
      // directory can be detected without ever deleting a user directory.
      standbyGitDir = await readWorktreeGitDir(entry.path);
      moveAttempted = true;
      await execGit(
        this.workspaceCwd,
        ['worktree', 'move', entry.path, finalPath],
        {
          env: this.env,
          signal: options.signal,
        },
      );
      const movedGitDir = await readWorktreeGitDir(finalPath);
      if (
        standbyGitDir === null ||
        movedGitDir === null ||
        !(await sameCanonicalPath(movedGitDir, standbyGitDir))
      ) {
        throw new Error(
          `Standby move did not land directly at ${finalPath} (concurrent destination collision)`,
        );
      }
      moved = true;

      if (entry.customExcludeRuleAdded) {
        await service
          .removeCustomWorktreeExcludeRule(entry.name)
          .catch(() => undefined);
      }

      await service.configureHooksPath(finalPath).catch((error) => {
        debugLogger.debug(
          `standby claim configureHooksPath failed (${this.workspaceCwd}/${slug}): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });

      const symlinkPaths = options.symlinkDirectories ?? [];
      if (symlinkPaths.length > 0) {
        await service
          .symlinkConfiguredDirectories(finalPath, symlinkPaths)
          .catch((error) => {
            debugLogger.debug(
              `standby claim symlinkConfiguredDirectories failed (${this.workspaceCwd}/${slug}): ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          });
      }

      let carriedPaths: string[] | undefined;
      let carriedEntries: CarriedEntry[] | undefined;
      if (options.carryDirtyState === true) {
        const carryOutcome = await service.carryDirtyStateToWorktree(
          finalPath,
          {
            slug,
            dirtyStateSource: options.dirtyStateSource,
          },
        );
        if (!carryOutcome.success) {
          throw new Error(carryOutcome.error);
        }
        carriedPaths = carryOutcome.carriedPaths;
        carriedEntries = carryOutcome.carriedEntries;
      }

      const worktree: WorktreeInfo = {
        id: slug,
        name: slug,
        path: finalPath,
        branch: branchName,
        isActive: true,
        createdAt: Date.now(),
      };

      this.resetWarmBackoff();
      if (!this.disposed) {
        if (options.baseCommit !== undefined) {
          void this.warm({ baseCommit: targetCommit });
        } else {
          this.warmBaseCommit = undefined;
          void this.warm();
        }
      }
      return { worktree, carriedPaths, carriedEntries };
    } catch (error) {
      debugLogger.debug(
        `worktree standby claim failed (${this.workspaceCwd}/${slug}, moved=${moved}); falling back to cold create: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      if (moved) {
        await this.removeStandbyPath(
          service,
          finalPath,
          slug,
          targetExcludeRuleAdded,
        );
        if (entry.customExcludeRuleAdded) {
          await service
            .removeCustomWorktreeExcludeRule(entry.name)
            .catch(() => undefined);
        }
      } else {
        const entryGone = moveAttempted && !(await fileExists(entry.path));
        const nestedPath = path.join(finalPath, entry.name);
        const directGitDir =
          entryGone && standbyGitDir !== null
            ? await readWorktreeGitDir(finalPath)
            : null;
        const partiallyMovedDirect =
          directGitDir !== null &&
          standbyGitDir !== null &&
          (await sameCanonicalPath(directGitDir, standbyGitDir));
        const nestedGitDir =
          entryGone && !partiallyMovedDirect && standbyGitDir !== null
            ? await readWorktreeGitDir(nestedPath)
            : null;
        const movedNested =
          nestedGitDir !== null &&
          standbyGitDir !== null &&
          (await sameCanonicalPath(nestedGitDir, standbyGitDir));
        if (partiallyMovedDirect) {
          await this.removeStandbyPath(
            service,
            finalPath,
            slug,
            targetExcludeRuleAdded,
          );
          if (entry.customExcludeRuleAdded) {
            await service
              .removeCustomWorktreeExcludeRule(entry.name)
              .catch(() => undefined);
          }
        } else if (movedNested) {
          await this.removeStandbyPath(
            service,
            nestedPath,
            entry.name,
            entry.customExcludeRuleAdded,
          );
          if (targetExcludeRuleAdded) {
            await service
              .removeCustomWorktreeExcludeRule(slug)
              .catch(() => undefined);
          }
        } else {
          await this.removeStandbyPath(
            service,
            entry.path,
            entry.name,
            entry.customExcludeRuleAdded,
          );
          if (targetExcludeRuleAdded) {
            await service
              .removeCustomWorktreeExcludeRule(slug)
              .catch(() => undefined);
          }
        }
      }
      if (branchCreated && branchName) {
        await execGit(this.workspaceCwd, ['branch', '-D', branchName], {
          env: this.env,
        }).catch(() => undefined);
      }
      if (options.signal?.aborted) {
        throw error;
      }
      if (!this.disposed) {
        void this.warm();
      }
      return null;
    } finally {
      this.inFlightStandbyPaths.delete(entry.path);
    }
  }

  private async removeStandbyPath(
    service: GitWorktreeService,
    targetPath: string,
    name: string,
    customExcludeRuleAdded: boolean,
  ): Promise<void> {
    try {
      await execGit(
        this.workspaceCwd,
        ['worktree', 'remove', '--force', targetPath],
        { env: this.env },
      );
    } catch {
      await fs
        .rm(targetPath, { recursive: true, force: true })
        .catch(() => undefined);
      await execGit(this.workspaceCwd, ['worktree', 'prune'], {
        env: this.env,
      }).catch(() => undefined);
    }
    if (customExcludeRuleAdded || !this.parsedWorktreeRoot.isDefault) {
      await service
        .removeCustomWorktreeExcludeRule(name)
        .catch(() => undefined);
    }
  }

  private async sweepStandbyDirectories(
    service: GitWorktreeService,
  ): Promise<void> {
    let worktreesDir: string;
    try {
      worktreesDir = service.getUserWorktreesDir();
    } catch {
      return;
    }
    let dirEntries;
    try {
      dirEntries = await fs.readdir(worktreesDir, { withFileTypes: true });
    } catch {
      return;
    }
    const activePaths = new Set<string>([
      ...this.entries.map((entry) => entry.path),
      ...this.inFlightStandbyPaths,
    ]);
    for (const dirEntry of dirEntries) {
      if (!isStandbyWorktreeName(dirEntry.name)) continue;
      const fullPath = path.join(worktreesDir, dirEntry.name);
      if (activePaths.has(fullPath)) continue;
      await this.removeStandbyPath(
        service,
        fullPath,
        dirEntry.name,
        !this.parsedWorktreeRoot.isDefault,
      );
    }
  }
}

export interface WorktreeStandbyPoolManagerOptions {
  size?: number;
  isOverloaded?: () => boolean;
  isDiskConstrained?: () => boolean;
}

/**
 * Manages lazy per-workspace {@link WorktreeStandbyPool} instances across a
 * daemon's registered workspaces.
 */
export class WorktreeStandbyPoolManager {
  readonly size: number;
  private readonly isOverloaded?: () => boolean;
  private readonly isDiskConstrained?: () => boolean;
  private readonly pools = new Map<string, WorktreeStandbyPool>();
  private readonly pendingDisposals = new Map<string, Promise<void>>();
  private readonly queuedWarms = new Map<string, Set<{ cancelled: boolean }>>();
  private disposed = false;

  constructor(options: WorktreeStandbyPoolManagerOptions = {}) {
    this.size = normalizeStandbyPoolSize(options.size);
    this.isOverloaded = options.isOverloaded;
    this.isDiskConstrained = options.isDiskConstrained;
  }

  private poolKey(workspaceCwd: string, worktreeRoot?: string): string {
    let normalizedRoot = worktreeRoot ?? '';
    try {
      normalizedRoot = parseWorktreeRoot(worktreeRoot).normalized;
    } catch {
      // Keep raw key when invalid; pool construction will reject it safely.
    }
    return `${workspaceCwd}\0${normalizedRoot}`;
  }

  /** @internal Exposed for lifecycle inspection in tests. */
  getPool(
    workspaceCwd: string,
    worktreeRoot?: string,
  ): WorktreeStandbyPool | undefined {
    return this.pools.get(this.poolKey(workspaceCwd, worktreeRoot));
  }

  private getOrCreatePool(
    workspaceCwd: string,
    worktreeRoot?: string,
    env?: Readonly<NodeJS.ProcessEnv>,
  ): WorktreeStandbyPool | null {
    if (this.disposed || this.size <= 0) {
      return null;
    }
    const key = this.poolKey(workspaceCwd, worktreeRoot);
    let pool = this.pools.get(key);
    if (!pool || pool.isDisposed) {
      pool = new WorktreeStandbyPool(workspaceCwd, {
        size: this.size,
        worktreeRoot,
        isOverloaded: this.isOverloaded,
        isDiskConstrained: this.isDiskConstrained,
        env,
      });
      this.pools.set(key, pool);
    }
    return pool;
  }

  async claimForWorkspace(
    workspaceCwd: string,
    options: ClaimStandbyWorktreeOptions & {
      worktreeRoot?: string;
    },
  ): Promise<ClaimStandbyWorktreeResult | null> {
    if (this.disposed || this.size <= 0) {
      return null;
    }
    const pool = this.pools.get(
      this.poolKey(workspaceCwd, options.worktreeRoot),
    );
    if (!pool || pool.readyCount === 0) {
      return null;
    }
    return pool.claim(options);
  }

  warmForWorkspace(
    workspaceCwd: string,
    options?: {
      worktreeRoot?: string;
      env?: Readonly<NodeJS.ProcessEnv>;
      baseCommit?: string;
    },
  ): Promise<void> {
    const key = this.poolKey(workspaceCwd, options?.worktreeRoot);
    const pending = this.pendingDisposals.get(key);
    if (pending) {
      const token = { cancelled: false };
      let parked = this.queuedWarms.get(workspaceCwd);
      if (!parked) {
        parked = new Set();
        this.queuedWarms.set(workspaceCwd, parked);
      }
      parked.add(token);
      return pending.then(() => {
        parked.delete(token);
        if (
          parked.size === 0 &&
          this.queuedWarms.get(workspaceCwd) === parked
        ) {
          this.queuedWarms.delete(workspaceCwd);
        }
        if (this.pendingDisposals.get(key) === pending) {
          this.pendingDisposals.delete(key);
        }
        if (this.disposed || token.cancelled) {
          return;
        }
        return this.warmForWorkspace(workspaceCwd, options);
      });
    }
    const pool = this.getOrCreatePool(
      workspaceCwd,
      options?.worktreeRoot,
      options?.env,
    );
    if (!pool) {
      return Promise.resolve();
    }
    return pool.warm(
      options?.baseCommit !== undefined
        ? { baseCommit: options.baseCommit }
        : undefined,
    );
  }

  async disposeWorkspace(workspaceCwd: string): Promise<void> {
    const parked = this.queuedWarms.get(workspaceCwd);
    if (parked) {
      for (const token of parked) {
        token.cancelled = true;
      }
    }
    const prefix = `${workspaceCwd}\0`;
    const toDispose: Array<{ key: string; pool: WorktreeStandbyPool }> = [];
    for (const [key, pool] of this.pools.entries()) {
      if (key.startsWith(prefix)) {
        this.pools.delete(key);
        toDispose.push({ key, pool });
      }
    }
    const pending = [...this.pendingDisposals.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, disposal]) => disposal);
    const work = Promise.allSettled(
      toDispose.map(({ pool }) => pool.dispose()),
    ).then(() => undefined);
    for (const { key } of toDispose) {
      const previous = this.pendingDisposals.get(key);
      const settled = previous
        ? Promise.all([previous, work]).then(() => undefined)
        : work;
      this.pendingDisposals.set(key, settled);
      void settled.finally(() => {
        if (this.pendingDisposals.get(key) === settled) {
          this.pendingDisposals.delete(key);
        }
      });
    }
    await Promise.all([work, ...pending]);
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    const all = [...this.pools.values()];
    this.pools.clear();
    const pending = [...this.pendingDisposals.values()];
    await Promise.allSettled([
      ...all.map((pool) => pool.dispose()),
      ...pending,
    ]);
  }
}

export function createServeWorktreeStandbyPools(options: {
  residentDaemon: boolean;
  getLoadAdmissionSnapshot?: () => { overloaded: boolean };
  getDiskSpaceSnapshot?: () => { enabled: boolean; level: string };
}): WorktreeStandbyPoolManager {
  return new WorktreeStandbyPoolManager({
    size: options.residentDaemon ? DEFAULT_WORKTREE_STANDBY_POOL_SIZE : 0,
    isOverloaded: () =>
      options.getLoadAdmissionSnapshot?.().overloaded === true,
    isDiskConstrained: () => {
      const snapshot = options.getDiskSpaceSnapshot?.();
      return (
        snapshot !== undefined && snapshot.enabled && snapshot.level !== 'ok'
      );
    },
  });
}
