/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { cleanupStaleAgentWorktreesWithStats } from '@qwen-code/qwen-code-core/services/worktreeCleanup.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { findGitRoot } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { cleanupOldToolResults } from '@qwen-code/qwen-code-core/utils/toolResultCleanup.js';
import { InvalidWorktreeRootError } from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import {
  DEFAULT_MANAGED_NPM_KEEP_VERSIONS,
  DEFAULT_SERVE_CLEANUP_INTERVAL_HOURS,
  DEFAULT_STALE_AGENT_WORKTREE_DAYS,
  MAX_SERVE_CLEANUP_INTERVAL_HOURS,
} from '@qwen-code/settings/config/serve-cleanup-defaults.js';
import { runThrottledOnce } from '@qwen-code/serve/support/utils/housekeeping/throttledOnce.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { getServeHost } from '@qwen-code/serve/host.js';
import type { DiskSpaceSnapshot } from './disk-space-monitor.js';
import type { DaemonLogger } from './daemon-logger.js';
import { readRuntimeWorktreeRootForRoute } from './server/worktree-root.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from './workspace-runtime-storage.js';

const debugLogger = createDebugLogger('DAEMON_CLEANUP');

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const DEFAULT_TOOL_RESULT_MAX_AGE_MS = 24 * MS_PER_HOUR;
const DEFAULT_STARTUP_DELAY_MS = 60 * 1000;
const DEFAULT_PRESSURE_COOLDOWN_MS = 30 * 60 * 1000;
const SETTINGS_CACHE_TTL_MS = 60 * 1000;
const DAEMON_CLEANUP_MARKER = '.daemon-cleanup';

// Session-scoped sweeps (file-history, debug-logs, subagents, empty-projects,
// openai-logs) belong to the daemon housekeeping engine in
// `daemon-housekeeping.ts`. This controller owns only the categories that
// engine does not cover, so the two never sweep the same directory.
export const DAEMON_CLEANUP_CATEGORIES = [
  'tool-results',
  'updates',
  'agent-worktrees',
] as const;

export type DaemonCleanupCategory = (typeof DAEMON_CLEANUP_CATEGORIES)[number];
export type DaemonCleanupReason = 'scheduled' | 'pressure' | 'manual';

const CATEGORY_SET: ReadonlySet<string> = new Set(DAEMON_CLEANUP_CATEGORIES);

// The throttle marker is keyed per daemon (by its bound primary workspace) so
// two daemons sharing one $HOME/.qwen do not starve each other's scheduled
// passes. Processes of the SAME daemon share the key, so cross-process
// single-flight and the freshness window are preserved.
export function daemonCleanupMarkerPath(primaryWorkspace: string): string {
  const key = createHash('sha256')
    .update(primaryWorkspace)
    .digest('hex')
    .slice(0, 16);
  return path.join(
    Storage.getGlobalQwenDir(),
    `${DAEMON_CLEANUP_MARKER}-${key}`,
  );
}

export function isDaemonCleanupCategory(
  value: unknown,
): value is DaemonCleanupCategory {
  return typeof value === 'string' && CATEGORY_SET.has(value);
}

export class DaemonCleanupInProgressError extends Error {
  override readonly name = 'DaemonCleanupInProgressError';
  readonly code = 'cleanup_in_progress';

  constructor() {
    super('A daemon cleanup pass is already in progress.');
  }
}

export interface ResolvedDaemonCleanupSettings {
  enabled: boolean;
  intervalMs: number;
  keepUpdateVersions: number;
  staleAgentWorktreeMs: number;
}

export interface DaemonCleanupCategoryReport {
  category: DaemonCleanupCategory;
  removed: number;
  reclaimedBytes: number;
  errors: number;
  skipped?: boolean;
  skipReason?: string;
}

export interface DaemonCleanupReport {
  dryRun: boolean;
  reason: DaemonCleanupReason;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  totalRemoved: number;
  totalReclaimedBytes: number;
  totalErrors: number;
  categories: DaemonCleanupCategoryReport[];
}

export interface DaemonCleanupLastRunSummary {
  reason: DaemonCleanupReason;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  totalRemoved: number;
  totalReclaimedBytes: number;
  totalErrors: number;
}

export interface DaemonCleanupSnapshot {
  enabled: boolean;
  running: boolean;
  intervalMs: number;
  lastRun: DaemonCleanupLastRunSummary | null;
}

export interface RunDaemonCleanupOptions {
  dryRun?: boolean;
  categories?: readonly DaemonCleanupCategory[];
  reason?: DaemonCleanupReason;
  /** Skip the cross-process throttle marker (manual and pressure runs). */
  force?: boolean;
}

export interface DaemonCleanupController {
  start(): void;
  stop(): Promise<void>;
  runCleanup(options?: RunDaemonCleanupOptions): Promise<DaemonCleanupReport>;
  notifyDiskPressure(snapshot: DiskSpaceSnapshot): void;
  getStatus(): DaemonCleanupSnapshot;
}

export interface CreateDaemonCleanupOptions {
  primaryWorkspace: string;
  workspaceRegistry: WorkspaceRegistry;
  isPrimaryWorkspaceTrusted: () => boolean;
  daemonLog?: DaemonLogger;
  startupDelayMs?: number;
  pressureCooldownMs?: number;
  readSettings?: () => ResolvedDaemonCleanupSettings;
  now?: () => number;
  onCleanupFinished?: (report: DaemonCleanupReport) => void;
}

export function resolveDaemonCleanupSettings(
  primaryWorkspace: string,
): ResolvedDaemonCleanupSettings {
  try {
    const merged = loadSettings(primaryWorkspace, {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: true,
    }).merged;
    const cleanup = merged.serve?.cleanup;
    const enabled = cleanup?.enabled !== false;
    const intervalHours =
      typeof cleanup?.intervalHours === 'number' &&
      Number.isInteger(cleanup.intervalHours) &&
      cleanup.intervalHours >= 1 &&
      cleanup.intervalHours <= MAX_SERVE_CLEANUP_INTERVAL_HOURS
        ? cleanup.intervalHours
        : DEFAULT_SERVE_CLEANUP_INTERVAL_HOURS;
    const keepUpdateVersions =
      typeof cleanup?.keepUpdateVersions === 'number' &&
      Number.isInteger(cleanup.keepUpdateVersions) &&
      cleanup.keepUpdateVersions >= 1
        ? cleanup.keepUpdateVersions
        : DEFAULT_MANAGED_NPM_KEEP_VERSIONS;
    const staleAgentWorktreeDays =
      typeof cleanup?.staleAgentWorktreeDays === 'number' &&
      Number.isInteger(cleanup.staleAgentWorktreeDays) &&
      cleanup.staleAgentWorktreeDays >= 1
        ? cleanup.staleAgentWorktreeDays
        : DEFAULT_STALE_AGENT_WORKTREE_DAYS;
    return {
      enabled,
      intervalMs: intervalHours * MS_PER_HOUR,
      keepUpdateVersions,
      staleAgentWorktreeMs: staleAgentWorktreeDays * MS_PER_DAY,
    };
  } catch (error) {
    // Fail-closed: if user/system settings cannot be loaded or parsed, disable
    // automatic background deletion instead of falling back to enabled=true.
    debugLogger.warn(
      'Failed to load serve.cleanup settings; disabling automatic cleanup:',
      error,
    );
    return {
      enabled: false,
      intervalMs: DEFAULT_SERVE_CLEANUP_INTERVAL_HOURS * MS_PER_HOUR,
      keepUpdateVersions: DEFAULT_MANAGED_NPM_KEEP_VERSIONS,
      staleAgentWorktreeMs: DEFAULT_STALE_AGENT_WORKTREE_DAYS * MS_PER_DAY,
    };
  }
}

interface CleanupRuntimeContext {
  trustedRuntimes: WorkspaceRuntime[];
  workspaceCwds: Set<string>;
  runtimeBaseDirs: Set<string>;
}

function collectRuntimeContext(
  primaryWorkspace: string,
  workspaceRegistry: WorkspaceRegistry,
  isPrimaryWorkspaceTrusted: () => boolean,
): CleanupRuntimeContext {
  const runtimes = workspaceRegistry.listAll?.() ?? workspaceRegistry.list();
  const trustedRuntimes: WorkspaceRuntime[] = [];
  const workspaceCwds = new Set<string>([primaryWorkspace]);
  // Tool results are runtime-base scoped, so every distinct workspace runtime
  // root (plus the daemon's own) must be swept separately.
  const runtimeBaseDirs = new Set<string>([Storage.getRuntimeBaseDir()]);

  // Registered-but-not-active entries may still own a live checkout, so their
  // roots stay protected from the worktree sweep.
  for (const entry of workspaceRegistry.listAllEntries?.() ?? []) {
    workspaceCwds.add(entry.workspaceCwd);
  }

  for (const runtime of runtimes) {
    workspaceCwds.add(runtime.workspaceCwd);
    const trusted = runtime.primary
      ? isPrimaryWorkspaceTrusted()
      : runtime.trusted;
    if (trusted) trustedRuntimes.push(runtime);
    try {
      runWithWorkspaceRuntimeStorage(runtime, () => {
        runtimeBaseDirs.add(Storage.getRuntimeBaseDir());
      });
    } catch {
      // Ignore storage derivation failures for unavailable workspaces.
    }
  }

  return { trustedRuntimes, workspaceCwds, runtimeBaseDirs };
}

export function createDaemonCleanupController(
  options: CreateDaemonCleanupOptions,
): DaemonCleanupController {
  const nowFn = options.now ?? Date.now;
  const startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
  const pressureCooldownMs =
    options.pressureCooldownMs ?? DEFAULT_PRESSURE_COOLDOWN_MS;
  const readSettings =
    options.readSettings ??
    (() => resolveDaemonCleanupSettings(options.primaryWorkspace));

  let stopped = false;
  let running = false;
  let activeRunPromise: Promise<DaemonCleanupReport> | undefined;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let scheduledTimer: ReturnType<typeof setTimeout> | undefined;
  let lastRun: DaemonCleanupLastRunSummary | null = null;
  let lastPressureTriggerAt = 0;
  const createdAtMs = nowFn();
  let cachedSettings:
    | { value: ResolvedDaemonCleanupSettings; readAtMs: number }
    | undefined;

  const getCachedSettings = (
    forceFresh = false,
  ): ResolvedDaemonCleanupSettings => {
    const now = nowFn();
    if (
      !forceFresh &&
      cachedSettings &&
      now - cachedSettings.readAtMs >= 0 &&
      now - cachedSettings.readAtMs < SETTINGS_CACHE_TTL_MS
    ) {
      return cachedSettings.value;
    }
    const value = readSettings();
    cachedSettings = { value, readAtMs: now };
    return value;
  };

  const executeCategories = async (
    categories: readonly DaemonCleanupCategory[],
    dryRun: boolean,
    settings: ResolvedDaemonCleanupSettings,
  ): Promise<DaemonCleanupCategoryReport[]> => {
    const ctx = collectRuntimeContext(
      options.primaryWorkspace,
      options.workspaceRegistry,
      options.isPrimaryWorkspaceTrusted,
    );
    const reports: DaemonCleanupCategoryReport[] = [];

    for (const category of categories) {
      if (stopped && !dryRun) {
        reports.push({
          category,
          removed: 0,
          reclaimedBytes: 0,
          errors: 0,
          skipped: true,
          skipReason: 'daemon_stopping',
        });
        continue;
      }

      try {
        switch (category) {
          case 'tool-results': {
            let removed = 0;
            let reclaimedBytes = 0;
            let errors = 0;
            let completed = true;
            for (const baseDir of ctx.runtimeBaseDirs) {
              const tempDir = Storage.runWithResolvedRuntimeBaseDir(
                baseDir,
                () => Storage.getGlobalTempDir(),
              );
              const res = await cleanupOldToolResults(
                tempDir,
                DEFAULT_TOOL_RESULT_MAX_AGE_MS,
                { dryRun },
              );
              removed += res.filesDeleted + res.dirsRemoved;
              reclaimedBytes += res.bytesFreed;
              errors += res.errors;
              if (res.completed === false) completed = false;
            }
            // `completed` is root-scoped, so a per-project failure surfaces only
            // as `errors`; either one means the sweep did not finish cleanly.
            reports.push(
              completed && errors === 0
                ? { category, removed, reclaimedBytes, errors }
                : {
                    category,
                    removed,
                    reclaimedBytes,
                    errors,
                    skipped: true,
                    skipReason: 'enumeration_incomplete',
                  },
            );
            break;
          }

          case 'updates': {
            // A host without self-update manages no npm versions: nothing to
            // prune.
            const res =
              (await getServeHost().selfUpdate?.pruneManagedNpmVersions({
                keepVersions: settings.keepUpdateVersions,
                dryRun,
                now: nowFn,
                // The pruner's own debug logger is silent without an active
                // session, so a condition that holds this category incomplete
                // would otherwise never reach the operator.
                onWarning: (message) => options.daemonLog?.warn(message),
              })) ?? {
                removed: 0,
                orphanedStagingRemoved: 0,
                reclaimedBytes: 0,
                errors: 0,
              };
            reports.push(
              res.incomplete
                ? {
                    category,
                    removed: res.removed + res.orphanedStagingRemoved,
                    reclaimedBytes: res.reclaimedBytes,
                    errors: res.errors,
                    skipped: true,
                    skipReason:
                      res.incompleteReason ?? 'managed_updates_incomplete',
                  }
                : {
                    category,
                    removed: res.removed + res.orphanedStagingRemoved,
                    reclaimedBytes: res.reclaimedBytes,
                    errors: res.errors,
                  },
            );
            break;
          }

          case 'agent-worktrees': {
            let removed = 0;
            let reclaimedBytes = 0;
            let errors = 0;
            for (const runtime of ctx.trustedRuntimes) {
              try {
                const root = runWithWorkspaceRuntimeStorage(runtime, () =>
                  readRuntimeWorktreeRootForRoute(runtime),
                );
                // The worktree creators anchor at the git top level, so a
                // workspace registered at a monorepo subdirectory must sweep
                // the directory they actually write to — otherwise the sweep
                // reads a path that never exists and certifies a clean pass.
                const projectRoot =
                  findGitRoot(runtime.workspaceCwd) ?? runtime.workspaceCwd;
                const res = await cleanupStaleAgentWorktreesWithStats(
                  projectRoot,
                  {
                    cutoffMs: settings.staleAgentWorktreeMs,
                    worktreeRoot: root.normalized,
                    dryRun,
                    measureBytes: true,
                    protectedWorkspaceCwds: [...ctx.workspaceCwds],
                    // The sweeper's debug logger is silent without an active
                    // session; forward its warnings to the daemon log.
                    onWarning: (message) => options.daemonLog?.warn(message),
                  },
                );
                removed += res.removed;
                reclaimedBytes += res.reclaimedBytes;
                // A sweep that could not enumerate returns the same zero counts
                // as a workspace that never used worktrees; only this flag tells
                // them apart, so it must fail the pass rather than certify it.
                if (res.completed === false) {
                  errors++;
                  debugLogger.warn(
                    `agent-worktrees sweep could not enumerate ${runtime.workspaceCwd}`,
                  );
                }
              } catch (error) {
                // Refuse to sweep this workspace, but never certify the pass: an
                // unreadable or malformed worktree.root would otherwise seal the
                // retry for a full interval while reporting errors: 0.
                errors++;
                debugLogger.warn(
                  error instanceof InvalidWorktreeRootError
                    ? `agent-worktrees sweep refused for ${runtime.workspaceCwd}: unusable worktree.root`
                    : `agent-worktrees cleanup failed for ${runtime.workspaceCwd}:`,
                  error,
                );
              }
            }
            reports.push(
              errors > 0
                ? {
                    category,
                    removed,
                    reclaimedBytes,
                    errors,
                    skipped: true,
                    skipReason: 'enumeration_incomplete',
                  }
                : { category, removed, reclaimedBytes, errors },
            );
            break;
          }

          default: {
            const exhaustiveCheck: never = category;
            throw new Error(
              `Unhandled cleanup category: ${String(exhaustiveCheck)}`,
            );
          }
        }
      } catch (error) {
        debugLogger.warn(`Daemon cleanup category ${category} failed:`, error);
        reports.push({
          category,
          removed: 0,
          reclaimedBytes: 0,
          errors: 1,
          skipped: true,
          skipReason: 'category_failed',
        });
      }
    }

    return reports;
  };

  const buildReport = (
    dryRun: boolean,
    reason: DaemonCleanupReason,
    startedAtMs: number,
    categories: DaemonCleanupCategoryReport[],
  ): DaemonCleanupReport => {
    const finishedAtMs = nowFn();
    let totalRemoved = 0;
    let totalReclaimedBytes = 0;
    let totalErrors = 0;
    for (const entry of categories) {
      totalRemoved += entry.removed;
      totalReclaimedBytes += entry.reclaimedBytes;
      totalErrors += entry.errors;
    }
    return {
      dryRun,
      reason,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: Math.max(0, finishedAtMs - startedAtMs),
      totalRemoved,
      totalReclaimedBytes,
      totalErrors,
      categories,
    };
  };

  const runCleanup = async (
    runOpts: RunDaemonCleanupOptions = {},
  ): Promise<DaemonCleanupReport> => {
    const dryRun = runOpts.dryRun === true;
    const reason: DaemonCleanupReason = runOpts.reason ?? 'manual';
    const force = runOpts.force ?? reason !== 'scheduled';
    const categories =
      runOpts.categories && runOpts.categories.length > 0
        ? [...new Set(runOpts.categories)]
        : [...DAEMON_CLEANUP_CATEGORIES];
    const settings = getCachedSettings(true);

    if (dryRun) {
      const startedAtMs = nowFn();
      const results = await executeCategories(categories, true, settings);
      return buildReport(true, reason, startedAtMs, results);
    }

    if (running) throw new DaemonCleanupInProgressError();

    running = true;
    const run = (async (): Promise<DaemonCleanupReport> => {
      const startedAtMs = nowFn();
      let categoryReports: DaemonCleanupCategoryReport[] | undefined;
      const isFullPass = (entries: DaemonCleanupCategoryReport[]) =>
        categories.length === DAEMON_CLEANUP_CATEGORIES.length &&
        entries.every((entry) => entry.skipped !== true);

      if (!force) {
        const markerPath = daemonCleanupMarkerPath(options.primaryWorkspace);
        const throttled = await runThrottledOnce(
          {
            name: 'daemon-cleanup',
            markerPath,
            lockPath: `${markerPath}.lock`,
            minIntervalMs: settings.intervalMs,
          },
          async () => {
            categoryReports = await executeCategories(
              categories,
              false,
              settings,
            );
            // A skipped category must be retried on the next tick instead of
            // waiting a full interval, so do not stamp the marker.
            return isFullPass(categoryReports) ? undefined : false;
          },
        );
        if (throttled.status === 'fresh' || throttled.status === 'locked') {
          const skipReason =
            throttled.status === 'fresh'
              ? 'throttled_fresh'
              : 'throttled_locked';
          categoryReports = categories.map((category) => ({
            category,
            removed: 0,
            reclaimedBytes: 0,
            errors: 0,
            skipped: true,
            skipReason,
          }));
        }
      } else {
        categoryReports = await executeCategories(categories, false, settings);
        if (isFullPass(categoryReports)) {
          const markerPath = daemonCleanupMarkerPath(options.primaryWorkspace);
          await writeFile(markerPath, new Date(nowFn()).toISOString()).catch(
            () => {},
          );
        }
      }

      const report = buildReport(
        false,
        reason,
        startedAtMs,
        categoryReports ?? [],
      );
      const ranWork =
        report.categories.some((entry) => entry.skipped !== true) ||
        report.totalErrors > 0;
      if (ranWork) {
        lastRun = {
          reason: report.reason,
          startedAt: report.startedAt,
          finishedAt: report.finishedAt,
          durationMs: report.durationMs,
          totalRemoved: report.totalRemoved,
          totalReclaimedBytes: report.totalReclaimedBytes,
          totalErrors: report.totalErrors,
        };
        if (report.totalRemoved > 0 || report.totalErrors > 0) {
          options.daemonLog?.info(
            `daemon cleanup (${report.reason}) removed=${report.totalRemoved} reclaimedBytes=${report.totalReclaimedBytes} errors=${report.totalErrors} durationMs=${report.durationMs}`,
          );
        }
        options.onCleanupFinished?.(report);
      }
      return report;
    })().finally(() => {
      running = false;
      if (activeRunPromise === run) activeRunPromise = undefined;
    });

    activeRunPromise = run;
    return run;
  };

  const scheduleNextPass = (delayMs: number) => {
    if (stopped) return;
    if (scheduledTimer) clearTimeout(scheduledTimer);
    scheduledTimer = setTimeout(() => {
      scheduledTimer = undefined;
      triggerBackgroundPass('scheduled');
    }, delayMs);
    scheduledTimer.unref?.();
  };

  const triggerBackgroundPass = (reason: 'scheduled' | 'pressure') => {
    if (stopped) return;
    // Re-arm even when this tick cannot run, so a busy or disabled daemon
    // still resumes cleanup on a later interval.
    if (running) {
      if (reason === 'scheduled') {
        scheduleNextPass(getCachedSettings().intervalMs);
      }
      return;
    }
    const settings = getCachedSettings(true);
    if (!settings.enabled) {
      if (reason === 'scheduled') scheduleNextPass(settings.intervalMs);
      return;
    }
    void runCleanup({
      dryRun: false,
      reason,
      force: reason === 'pressure',
    })
      .catch((error) => {
        if (error instanceof DaemonCleanupInProgressError) return;
        debugLogger.warn(
          `Background daemon cleanup (${reason}) failed:`,
          error,
        );
      })
      .finally(() => {
        // Re-arm from completion rather than a fixed setInterval: a fixed
        // period equal to the throttle freshness window would always skip the
        // tick right after a completed pass, halving the effective frequency.
        if (reason === 'scheduled' && !stopped) {
          scheduleNextPass(getCachedSettings().intervalMs);
        }
      });
  };

  return {
    start() {
      if (stopped || startupTimer || scheduledTimer) return;
      startupTimer = setTimeout(() => {
        startupTimer = undefined;
        triggerBackgroundPass('scheduled');
      }, startupDelayMs);
      startupTimer.unref?.();
    },

    async stop() {
      stopped = true;
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
      if (scheduledTimer) {
        clearTimeout(scheduledTimer);
        scheduledTimer = undefined;
      }
      if (activeRunPromise) await activeRunPromise.catch(() => {});
    },

    runCleanup,

    notifyDiskPressure(snapshot: DiskSpaceSnapshot) {
      if (stopped || running) return;
      if (!snapshot.enabled || snapshot.level === 'ok') return;
      const now = nowFn();
      if (now - createdAtMs < startupDelayMs) return;
      // Cheap cooldown test before the forced settings read so a blocked
      // trigger does not pay for a settings reload.
      if (now - lastPressureTriggerAt < pressureCooldownMs) return;
      // Stamp before the forced settings read: a daemon with cleanup disabled
      // must not re-read and re-parse the settings files on every pressure
      // event, which is exactly when the disk is already struggling.
      lastPressureTriggerAt = now;
      const settings = getCachedSettings(true);
      if (!settings.enabled) return;
      triggerBackgroundPass('pressure');
    },

    getStatus(): DaemonCleanupSnapshot {
      const settings = getCachedSettings();
      return {
        enabled: settings.enabled,
        running,
        intervalMs: settings.intervalMs,
        lastRun: lastRun ? { ...lastRun } : null,
      };
    },
  };
}
