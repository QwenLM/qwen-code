/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { getSubagentsRootDir } from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import {
  cleanupEmptyProjectDirs,
  DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS,
} from '@qwen-code/qwen-code-core/services/project-dir-cleanup.js';
import { cleanupStaleAgentWorktreesWithStats } from '@qwen-code/qwen-code-core/services/worktreeCleanup.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { cleanupOldToolResults } from '@qwen-code/qwen-code-core/utils/toolResultCleanup.js';
import {
  DEFAULT_CLEANUP_PERIOD_DAYS,
  DEFAULT_MANAGED_NPM_KEEP_VERSIONS,
  DEFAULT_SERVE_CLEANUP_INTERVAL_HOURS,
  DEFAULT_STALE_AGENT_WORKTREE_DAYS,
} from '@qwen-code/serve/support/config/serve-cleanup-defaults.js';
import { isDebugLogSessionStem } from '@qwen-code/serve/support/config/session-id.js';
import {
  cleanupOldDebugLogs,
  cleanupOldFileHistoryBackups,
  cleanupOldSubagentTranscripts,
  getCutoffDate,
} from '@qwen-code/serve/support/utils/housekeeping/cleanup.js';
import { runThrottledOnce } from '@qwen-code/serve/support/utils/housekeeping/throttledOnce.js';
import { loadSettings } from '../config/settings.js';
import { pruneManagedNpmUpdateVersions } from '../utils/managed-npm-update.js';
import type { DiskSpaceSnapshot } from './disk-space-monitor.js';
import type { DaemonLogger } from './daemon-logger.js';
import {
  INVALID_WORKTREE_ROOT_SENTINEL,
  readRuntimeWorktreeRootForRoute,
} from './server/worktree-root.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from './workspace-runtime-storage.js';

const debugLogger = createDebugLogger('DAEMON_HOUSEKEEPING');

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
// Node clamps setTimeout/setInterval delays above 2^31-1 ms to 1 ms, which
// would turn a large configured interval into a busy loop. Cap the derived
// delay so any schema-valid intervalHours stays a real timer.
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DEFAULT_TOOL_RESULT_MAX_AGE_MS = 24 * MS_PER_HOUR;
const DEFAULT_STARTUP_DELAY_MS = 60 * 1000;
const DEFAULT_PRESSURE_COOLDOWN_MS = 30 * 60 * 1000;
const SETTINGS_CACHE_TTL_MS = 60 * 1000;
const DAEMON_HOUSEKEEPING_MARKER = '.daemon-housekeeping';

// The throttle marker is keyed per daemon (by its bound primary workspace) so
// that two daemons sharing one $HOME/.qwen do not starve each other's scheduled
// housekeeping: a machine-global marker plus completion-phase re-arming would
// leave every later daemon permanently `throttled_fresh`. Processes of the SAME
// daemon share the key, so cross-process single-flight and the freshness window
// are preserved.
export function daemonHousekeepingMarkerPath(primaryWorkspace: string): string {
  const key = createHash('sha256')
    .update(primaryWorkspace)
    .digest('hex')
    .slice(0, 16);
  return path.join(
    Storage.getGlobalQwenDir(),
    `${DAEMON_HOUSEKEEPING_MARKER}-${key}`,
  );
}

export const DAEMON_CLEANUP_CATEGORIES = [
  'empty-projects',
  'file-history',
  'debug-logs',
  'subagents',
  'tool-results',
  'updates',
  'agent-worktrees',
] as const;

export type DaemonCleanupCategory = (typeof DAEMON_CLEANUP_CATEGORIES)[number];
export type DaemonCleanupReason = 'scheduled' | 'pressure' | 'manual';

const CATEGORY_SET: ReadonlySet<string> = new Set(DAEMON_CLEANUP_CATEGORIES);

// These delete per-session data, so they require a complete live-session
// exclusion set across every registered workspace.
const SESSION_SCOPED_CATEGORIES: ReadonlySet<DaemonCleanupCategory> = new Set([
  'file-history',
  'debug-logs',
  'subagents',
]);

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
  cleanupPeriodDays: number;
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

export interface DaemonHousekeepingLastRunSummary {
  reason: DaemonCleanupReason;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  totalRemoved: number;
  totalReclaimedBytes: number;
  totalErrors: number;
}

export interface DaemonHousekeepingSnapshot {
  enabled: boolean;
  running: boolean;
  intervalMs: number;
  lastRun: DaemonHousekeepingLastRunSummary | null;
}

export interface RunDaemonCleanupOptions {
  dryRun?: boolean;
  categories?: readonly DaemonCleanupCategory[];
  reason?: DaemonCleanupReason;
  /** Skip cross-process throttle marker (used for manual and pressure runs). */
  force?: boolean;
}

export interface DaemonHousekeepingController {
  start(): void;
  stop(): Promise<void>;
  runCleanup(options?: RunDaemonCleanupOptions): Promise<DaemonCleanupReport>;
  notifyDiskPressure(snapshot: DiskSpaceSnapshot): void;
  getSettings(): ResolvedDaemonCleanupSettings;
  getStatus(): DaemonHousekeepingSnapshot;
}

export interface CreateDaemonHousekeepingOptions {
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
      Number.isFinite(cleanup.intervalHours) &&
      cleanup.intervalHours >= 1
        ? cleanup.intervalHours
        : DEFAULT_SERVE_CLEANUP_INTERVAL_HOURS;
    const cleanupPeriodDays =
      typeof merged.general?.cleanupPeriodDays === 'number' &&
      Number.isFinite(merged.general.cleanupPeriodDays)
        ? merged.general.cleanupPeriodDays
        : DEFAULT_CLEANUP_PERIOD_DAYS;
    const keepUpdateVersions =
      typeof cleanup?.keepUpdateVersions === 'number' &&
      Number.isFinite(cleanup.keepUpdateVersions) &&
      cleanup.keepUpdateVersions >= 1
        ? Math.floor(cleanup.keepUpdateVersions)
        : DEFAULT_MANAGED_NPM_KEEP_VERSIONS;
    const staleAgentWorktreeDays =
      typeof cleanup?.staleAgentWorktreeDays === 'number' &&
      Number.isFinite(cleanup.staleAgentWorktreeDays) &&
      cleanup.staleAgentWorktreeDays >= 1
        ? cleanup.staleAgentWorktreeDays
        : DEFAULT_STALE_AGENT_WORKTREE_DAYS;
    return {
      enabled,
      intervalMs: Math.min(
        Math.round(intervalHours * MS_PER_HOUR),
        MAX_TIMER_DELAY_MS,
      ),
      cleanupPeriodDays,
      keepUpdateVersions,
      staleAgentWorktreeMs: Math.round(staleAgentWorktreeDays * MS_PER_DAY),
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
      cleanupPeriodDays: DEFAULT_CLEANUP_PERIOD_DAYS,
      keepUpdateVersions: DEFAULT_MANAGED_NPM_KEEP_VERSIONS,
      staleAgentWorktreeMs: DEFAULT_STALE_AGENT_WORKTREE_DAYS * MS_PER_DAY,
    };
  }
}

// Use the same canonical filename, complete record validation, host/PID
// namespace fencing, and process-start identity checks as the writer itself.
// A failed inspection means the live set cannot be trusted; skip session
// deletions rather than guessing which stale-looking record is safe.
async function collectCrossProcessActiveSessionIds(
  runtimeBaseDirs: ReadonlySet<string>,
): Promise<{ ids: Set<string>; complete: boolean }> {
  const ids = new Set<string>();
  let complete = true;
  for (const baseDir of runtimeBaseDirs) {
    const lockDir = path.join(baseDir, 'tmp', 'session-writer-locks');
    let entries: string[];
    try {
      entries = fs.readdirSync(lockDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') complete = false;
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith('.lock')) continue;
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(entry.slice(0, -'.lock'.length));
      } catch {
        continue;
      }
      try {
        if (await SessionWriterLease.isLockLive(baseDir, sessionId)) {
          ids.add(sessionId);
        }
      } catch {
        complete = false;
      }
    }
  }
  return { ids, complete };
}

async function collectRuntimeContext(
  primaryWorkspace: string,
  workspaceRegistry: WorkspaceRegistry,
  isPrimaryWorkspaceTrusted: () => boolean,
): Promise<{
  runtimes: readonly WorkspaceRuntime[];
  trustedRuntimes: WorkspaceRuntime[];
  activeSessionIds: Set<string>;
  workspaceCwds: Set<string>;
  projectDirs: Set<string>;
  projectsDirsByBase: Set<string>;
  runtimeBaseDirs: Set<string>;
  sessionEnumerationComplete: boolean;
}> {
  const runtimes = workspaceRegistry.listAll?.() ?? workspaceRegistry.list();
  const trustedRuntimes: WorkspaceRuntime[] = [];
  const activeSessionIds = new Set<string>();
  const workspaceCwds = new Set<string>([primaryWorkspace]);
  const projectDirs = new Set<string>();
  const projectsDirsByBase = new Set<string>([Storage.getProjectsDir()]);
  // Debug logs and tool results are runtime-base scoped, so every distinct
  // workspace runtime root (plus the daemon's own) must be swept separately.
  const runtimeBaseDirs = new Set<string>([Storage.getRuntimeBaseDir()]);
  let sessionEnumerationComplete = true;

  // listAll() only yields active runtimes. Any other registered entry may
  // still own live sessions (including a blocked entry's retained runtime),
  // so treat its session enumeration as incomplete rather than sweeping with
  // partial protection.
  for (const entry of workspaceRegistry.listAllEntries?.() ?? []) {
    workspaceCwds.add(entry.workspaceCwd);
    if (entry.state !== 'active') {
      sessionEnumerationComplete = false;
    }
  }

  for (const runtime of runtimes) {
    workspaceCwds.add(runtime.workspaceCwd);
    const trusted = runtime.primary
      ? isPrimaryWorkspaceTrusted()
      : runtime.trusted;
    if (trusted) {
      trustedRuntimes.push(runtime);
    }
    try {
      const snap = runtime.bridge.getDaemonStatusSnapshot();
      for (const session of snap.sessions) {
        if (session.sessionId) {
          activeSessionIds.add(session.sessionId);
        }
      }
    } catch {
      // Without this workspace's live session ids the exclusion set is
      // incomplete, so session-scoped sweeps must not run at all.
      sessionEnumerationComplete = false;
    }
    try {
      runWithWorkspaceRuntimeStorage(runtime, () => {
        projectsDirsByBase.add(Storage.getProjectsDir());
        runtimeBaseDirs.add(Storage.getRuntimeBaseDir());
        projectDirs.add(new Storage(runtime.workspaceCwd).getProjectDir());
      });
    } catch {
      // Ignore storage derivation failures for unavailable workspaces.
    }
  }

  try {
    projectDirs.add(new Storage(primaryWorkspace).getProjectDir());
  } catch {
    // Ignore if primary workspace path cannot be hashed.
  }

  // Union in live sessions owned by other daemons or interactive/ACP processes
  // sharing this home, so a foreign live session's rewind snapshots and debug
  // log are never deleted mid-conversation by this daemon's pass.
  const crossProcess =
    await collectCrossProcessActiveSessionIds(runtimeBaseDirs);
  for (const sessionId of crossProcess.ids) {
    activeSessionIds.add(sessionId);
  }
  if (!crossProcess.complete) sessionEnumerationComplete = false;

  return {
    runtimes,
    trustedRuntimes,
    activeSessionIds,
    workspaceCwds,
    projectDirs,
    projectsDirsByBase,
    runtimeBaseDirs,
    sessionEnumerationComplete,
  };
}

export function createDaemonHousekeepingController(
  options: CreateDaemonHousekeepingOptions,
): DaemonHousekeepingController {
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
  let lastRun: DaemonHousekeepingLastRunSummary | null = null;
  let lastPressureTriggerAt = 0;
  const createdAtMs = nowFn();
  let cachedSettings:
    | { value: ResolvedDaemonCleanupSettings; readAtMs: number }
    | undefined;
  let warnedIncompleteSessionEnumeration = false;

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
    const ctx = await collectRuntimeContext(
      options.primaryWorkspace,
      options.workspaceRegistry,
      options.isPrimaryWorkspaceTrusted,
    );
    if (
      !ctx.sessionEnumerationComplete &&
      !warnedIncompleteSessionEnumeration
    ) {
      debugLogger.warn(
        'session_enumeration_unavailable: deferring file-history, debug-logs and subagents until every workspace and writer lock can be inspected',
      );
      warnedIncompleteSessionEnumeration = true;
    } else if (ctx.sessionEnumerationComplete) {
      warnedIncompleteSessionEnumeration = false;
    }
    const cutoffDate = getCutoffDate(settings.cleanupPeriodDays, nowFn());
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

      if (
        SESSION_SCOPED_CATEGORIES.has(category) &&
        (!ctx.sessionEnumerationComplete || settings.cleanupPeriodDays < 1)
      ) {
        reports.push({
          category,
          removed: 0,
          reclaimedBytes: 0,
          errors: 0,
          skipped: true,
          skipReason: ctx.sessionEnumerationComplete
            ? 'session_retention_too_short'
            : 'session_enumeration_unavailable',
        });
        continue;
      }

      try {
        switch (category) {
          case 'empty-projects': {
            let removed = 0;
            let errors = 0;
            let completed = true;
            for (const projectsDir of ctx.projectsDirsByBase) {
              const res = await cleanupEmptyProjectDirs({
                projectsDir,
                cutoffDate: new Date(
                  nowFn() - DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS,
                ),
                excludeProjectDirs: ctx.projectDirs,
                excludeProjectRoots: ctx.workspaceCwds,
                dryRun,
              });
              removed += res.removed;
              errors += res.errors;
              if (res.completed === false) completed = false;
            }
            // A root-level enumeration failure (unreadable projectsDir) must
            // mark the pass incomplete so the throttle marker is not stamped
            // and the sweep is retried on the next tick.
            reports.push(
              completed
                ? { category, removed, reclaimedBytes: 0, errors }
                : {
                    category,
                    removed,
                    reclaimedBytes: 0,
                    errors,
                    skipped: true,
                    skipReason: 'enumeration_incomplete',
                  },
            );
            break;
          }

          case 'file-history': {
            const res = await cleanupOldFileHistoryBackups({
              cutoffDate,
              excludeSessionIds: ctx.activeSessionIds,
              dryRun,
              measureBytes: true,
            });
            reports.push({
              category,
              removed: res.removed,
              reclaimedBytes: res.reclaimedBytes ?? 0,
              errors: res.errors,
            });
            break;
          }

          case 'debug-logs': {
            let removed = 0;
            let reclaimedBytes = 0;
            let errors = 0;
            for (const baseDir of ctx.runtimeBaseDirs) {
              const res = await Storage.runWithResolvedRuntimeBaseDir(
                baseDir,
                () =>
                  cleanupOldDebugLogs({
                    cutoffDate,
                    excludeSessionIds: ctx.activeSessionIds,
                    isValidSessionId: isDebugLogSessionStem,
                    dryRun,
                    measureBytes: true,
                  }),
              );
              removed += res.removed;
              reclaimedBytes += res.reclaimedBytes ?? 0;
              errors += res.errors;
            }
            reports.push({ category, removed, reclaimedBytes, errors });
            break;
          }

          case 'subagents': {
            const seenRoots = new Set<string>();
            let removed = 0;
            let reclaimedBytes = 0;
            let errors = 0;
            for (const projectDir of ctx.projectDirs) {
              const subagentsRoot = getSubagentsRootDir(projectDir);
              if (seenRoots.has(subagentsRoot)) continue;
              seenRoots.add(subagentsRoot);
              const res = await cleanupOldSubagentTranscripts({
                subagentsRoot,
                cutoffDate,
                excludeSessionIds: ctx.activeSessionIds,
                dryRun,
                measureBytes: true,
              });
              removed += res.removed;
              reclaimedBytes += res.reclaimedBytes ?? 0;
              errors += res.errors;
            }
            reports.push({
              category,
              removed,
              reclaimedBytes,
              errors,
            });
            break;
          }

          case 'tool-results': {
            let removed = 0;
            let reclaimedBytes = 0;
            let errors = 0;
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
            }
            reports.push({ category, removed, reclaimedBytes, errors });
            break;
          }

          case 'updates': {
            const res = await pruneManagedNpmUpdateVersions({
              keepVersions: settings.keepUpdateVersions,
              dryRun,
              now: nowFn,
            });
            reports.push({
              category,
              removed: res.removed + res.orphanedStagingRemoved,
              reclaimedBytes: res.reclaimedBytes,
              errors: res.errors,
            });
            break;
          }

          case 'agent-worktrees': {
            const seenCwds = new Set<string>();
            let removed = 0;
            let reclaimedBytes = 0;
            let errors = 0;
            for (const runtime of ctx.trustedRuntimes) {
              if (seenCwds.has(runtime.workspaceCwd)) continue;
              seenCwds.add(runtime.workspaceCwd);
              try {
                let worktreeRoot: string;
                try {
                  worktreeRoot =
                    readRuntimeWorktreeRootForRoute(runtime).normalized;
                } catch {
                  worktreeRoot = INVALID_WORKTREE_ROOT_SENTINEL;
                }
                const stats = await cleanupStaleAgentWorktreesWithStats(
                  runtime.workspaceCwd,
                  {
                    cutoffMs: settings.staleAgentWorktreeMs,
                    worktreeRoot,
                    dryRun,
                    measureBytes: true,
                    protectedWorkspaceCwds: [...ctx.workspaceCwds],
                  },
                );
                removed += stats.removed;
                reclaimedBytes += stats.reclaimedBytes;
              } catch (err) {
                errors++;
                debugLogger.warn(
                  `Stale agent worktree cleanup failed for ${runtime.workspaceCwd}:`,
                  err,
                );
              }
            }
            reports.push({
              category,
              removed,
              reclaimedBytes,
              errors,
            });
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

    if (running) {
      throw new DaemonCleanupInProgressError();
    }

    running = true;
    const run = (async (): Promise<DaemonCleanupReport> => {
      const startedAtMs = nowFn();
      let categoryReports: DaemonCleanupCategoryReport[] | undefined;

      if (!force) {
        const markerPath = daemonHousekeepingMarkerPath(
          options.primaryWorkspace,
        );
        const throttled = await runThrottledOnce(
          {
            name: 'daemon-housekeeping',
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
            // Signal an incomplete pass so runThrottledOnce does not stamp the
            // marker: skipped categories (e.g. session enumeration unavailable)
            // must be retried on the next tick instead of waiting a full
            // interval. The forced branch applies the same rule before stamping.
            const complete =
              categories.length === DAEMON_CLEANUP_CATEGORIES.length &&
              categoryReports.every((entry) => entry.skipped !== true);
            return complete ? undefined : false;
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
        if (
          categories.length === DAEMON_CLEANUP_CATEGORIES.length &&
          categoryReports.every((entry) => entry.skipped !== true)
        ) {
          const markerPath = daemonHousekeepingMarkerPath(
            options.primaryWorkspace,
          );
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
      const ranWork = report.categories.some((entry) => entry.skipped !== true);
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
            `daemon housekeeping (${report.reason}) removed=${report.totalRemoved} reclaimedBytes=${report.totalReclaimedBytes} errors=${report.totalErrors} durationMs=${report.durationMs}`,
          );
        }
        options.onCleanupFinished?.(report);
      }
      return report;
    })().finally(() => {
      running = false;
      if (activeRunPromise === run) {
        activeRunPromise = undefined;
      }
    });

    activeRunPromise = run;
    return run;
  };

  const scheduleNextPass = (delayMs: number) => {
    if (stopped) return;
    if (scheduledTimer) {
      clearTimeout(scheduledTimer);
    }
    scheduledTimer = setTimeout(() => {
      scheduledTimer = undefined;
      triggerBackgroundPass('scheduled');
    }, delayMs);
    scheduledTimer.unref?.();
  };

  const triggerBackgroundPass = (reason: 'scheduled' | 'pressure') => {
    if (stopped) return;
    // Re-arm the scheduled chain even when this tick cannot run, so a busy or
    // disabled daemon still resumes housekeeping on a later interval.
    if (running) {
      if (reason === 'scheduled') {
        scheduleNextPass(getCachedSettings().intervalMs);
      }
      return;
    }
    const settings = getCachedSettings(true);
    if (!settings.enabled) {
      if (reason === 'scheduled') {
        scheduleNextPass(settings.intervalMs);
      }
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
          `Background daemon housekeeping (${reason}) failed:`,
          error,
        );
      })
      .finally(() => {
        // Re-arm from completion rather than a fixed setInterval: a fixed
        // period equal to the throttle freshness window would always skip the
        // tick right after a completed pass (marker age < interval), halving
        // the effective cleanup frequency.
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
      if (activeRunPromise) {
        await activeRunPromise.catch(() => {});
      }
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
      const settings = getCachedSettings(true);
      if (!settings.enabled) return;
      lastPressureTriggerAt = now;
      triggerBackgroundPass('pressure');
    },

    getSettings() {
      return getCachedSettings();
    },

    getStatus(): DaemonHousekeepingSnapshot {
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
