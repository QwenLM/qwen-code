/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { sessionIdContext } from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import { getSubagentsRootDir } from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import { cleanupEmptyProjectDirs } from '@qwen-code/qwen-code-core/services/project-dir-cleanup.js';
import { resolveOpenAILogDir } from '@qwen-code/qwen-code-core/utils/openaiLogger.js';
import {
  cleanupOldDebugLogs,
  cleanupOldFileHistoryBackups,
  cleanupOldSubagentTranscripts,
  getCutoffDate,
} from '@qwen-code/serve/support/utils/housekeeping/cleanup.js';
import { runThrottledOnce } from '@qwen-code/serve/support/utils/housekeeping/throttledOnce.js';
import {
  FILE_HISTORY_MARKER,
  RECURRING_INTERVAL_MS,
  STARTUP_DELAY_CATCHUP_MS,
  STARTUP_DELAY_MS,
  canonicalizePath,
  getDebugLogsMarkerPath,
  getEmptyProjectsCutoffDate,
  getEmptyProjectsMarkerPath,
  getOpenAILogsMarkerPath,
  getSubagentMarkerPath,
  isHousekeepingDebugLogSessionStem,
  needsCatchUp,
  resolveOpenAILogCleanupTarget,
  runOpenAILogCleanup,
  type OpenAILogCleanupTarget,
} from '@qwen-code/serve/support/utils/housekeeping/shared.js';
import type {
  GlobalSettingsLayersSnapshot,
  LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import {
  cleanupOldRunLogDirs,
  cleanupStaleDaemonDiscoveryFiles,
  cleanupStaleUpdateLeases,
} from './daemon-runtime-hygiene.js';
import {
  getTranscriptCompactMarkerPath,
  runTranscriptCompactSweep,
} from './transcript-compact-housekeeping.js';
import type { ServeAppLifecycleController } from './serve-app-lifecycle.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

const debugLogger = createDebugLogger('HOUSEKEEPING');
const DEFAULT_CLEANUP_PERIOD_DAYS = 30;
const DAEMON_STOP_GRACE_MS = 250;
const RUNTIME_HYGIENE_DISCOVERY_MARKER = '.daemon-runtime-hygiene-discovery';
const RUNTIME_HYGIENE_LEASES_MARKER = '.daemon-runtime-hygiene-leases';
const RUNTIME_HYGIENE_RUN_LOGS_MARKER = '.daemon-runtime-hygiene-run-logs';

export interface DaemonHousekeepingWorkspace {
  readonly workspaceCwd: string;
  readonly trusted: boolean;
  readonly sessionRuntimeBaseDir: string;
  readonly openAILoggingDir?: string;
  readonly liveSessionIds?: () => Iterable<string>;
}

export interface DaemonHousekeepingOptions {
  /** Reused only for the initial delay computation, not for cleanup passes. */
  readonly initialGlobalLayersSnapshot?: GlobalSettingsLayersSnapshot;
  readonly getWorkspaces: () => readonly DaemonHousekeepingWorkspace[];
  readonly loadSettings: (
    workspaceCwd: string,
    options: {
      workspaceTrusted: boolean;
      skipLoadEnvironment: boolean;
      skipWorkspaceSettings?: boolean;
      preserveInvalidWorkspaceSettings?: boolean;
      globalLayersSnapshot?: GlobalSettingsLayersSnapshot;
    },
  ) => LoadedSettings;
}

export interface DaemonHousekeepingController {
  stop(): Promise<void>;
}

interface RuntimeBaseGroup {
  readonly runtimeBaseDir: string;
  readonly projectDirs: Set<string>;
  readonly projectRoots: Set<string>;
}

interface SubagentTarget {
  readonly projectDir: string;
  cutoffDate: Date;
}

function safeLoadSettings(
  loadSettings: DaemonHousekeepingOptions['loadSettings'],
  workspaceCwd: string,
  workspaceTrusted: boolean,
  skipWorkspaceSettings = false,
  globalLayersSnapshot?: GlobalSettingsLayersSnapshot,
): LoadedSettings | undefined {
  try {
    return loadSettings(workspaceCwd, {
      workspaceTrusted,
      skipLoadEnvironment: true,
      skipWorkspaceSettings,
      preserveInvalidWorkspaceSettings: true,
      ...(globalLayersSnapshot !== undefined ? { globalLayersSnapshot } : {}),
    });
  } catch (err) {
    debugLogger.error(
      `daemon housekeeping failed to load settings for ${workspaceCwd}`,
      err,
    );
    return undefined;
  }
}

function collectRuntimeGroups(
  workspaces: readonly DaemonHousekeepingWorkspace[],
): Map<string, RuntimeBaseGroup> {
  const groups = new Map<string, RuntimeBaseGroup>();
  for (const ws of workspaces) {
    let runtimeBaseDir = resolve(ws.sessionRuntimeBaseDir);
    try {
      runtimeBaseDir = realpathSync.native(runtimeBaseDir);
    } catch {
      // A missing root has nothing to reclaim yet; its path remains scoped.
    }
    let group = groups.get(runtimeBaseDir);
    if (!group) {
      group = {
        runtimeBaseDir,
        projectDirs: new Set<string>(),
        projectRoots: new Set<string>(),
      };
      groups.set(runtimeBaseDir, group);
    }
    group.projectDirs.add(
      new Storage(ws.workspaceCwd, runtimeBaseDir).getProjectDir(),
    );
    group.projectRoots.add(ws.workspaceCwd);
  }
  return groups;
}

function collectLiveSessionIds(
  workspaces: readonly DaemonHousekeepingWorkspace[],
): Set<string> {
  const ids = new Set<string>();
  for (const ws of workspaces) {
    if (!ws.liveSessionIds) continue;
    // Let a throwing reader propagate: the caller runs inside runIsolatedSweep,
    // so the sweep is skipped and its marker stays absent. Sweeping with a
    // partial exclusion set would delete a live session's auxiliary data.
    for (const id of ws.liveSessionIds()) {
      if (id) ids.add(id);
    }
  }
  return ids;
}

async function getDaemonFirstPassDelay(
  options: DaemonHousekeepingOptions,
): Promise<number> {
  const qwenDir = Storage.getGlobalQwenDir();
  const markerPaths = new Set<string>([join(qwenDir, FILE_HISTORY_MARKER)]);
  const workspaces = options.getWorkspaces();
  const runtimeGroups = collectRuntimeGroups(workspaces);

  for (const group of runtimeGroups.values()) {
    markerPaths.add(
      getTranscriptCompactMarkerPath(qwenDir, group.runtimeBaseDir),
    );
    Storage.runWithResolvedRuntimeBaseDir(group.runtimeBaseDir, () => {
      markerPaths.add(
        getDebugLogsMarkerPath(qwenDir, Storage.getGlobalDebugDir()),
      );
      markerPaths.add(
        getEmptyProjectsMarkerPath(qwenDir, Storage.getProjectsDir()),
      );
    });
  }

  for (const ws of workspaces) {
    const wsSettings = safeLoadSettings(
      options.loadSettings,
      ws.workspaceCwd,
      ws.trusted,
      !ws.trusted,
      options.initialGlobalLayersSnapshot,
    );
    if (!wsSettings) continue;
    const target = resolveOpenAILogCleanupTarget(
      wsSettings,
      ws.workspaceCwd,
      ws.openAILoggingDir,
    );
    if (target) {
      markerPaths.add(getOpenAILogsMarkerPath(qwenDir, target.logDir));
    }
  }

  const catchUpStates = await Promise.all([...markerPaths].map(needsCatchUp));
  return catchUpStates.some(Boolean)
    ? STARTUP_DELAY_CATCHUP_MS
    : STARTUP_DELAY_MS;
}

async function runIsolatedSweep(
  label: string,
  fn: () => Promise<void>,
): Promise<void> {
  try {
    await fn();
  } catch (err) {
    debugLogger.error(`daemon ${label}: sweep failed`, err);
  }
}

async function runRuntimeHygieneSweeps(
  qwenDir: string,
  cutoffDate: Date,
  signal: AbortSignal,
): Promise<void> {
  await runIsolatedSweep('runtime-hygiene-daemon-discovery', async () => {
    const markerPath = join(qwenDir, RUNTIME_HYGIENE_DISCOVERY_MARKER);
    await runThrottledOnce(
      {
        name: 'runtime-hygiene-daemon-discovery',
        markerPath,
        lockPath: markerPath + '.lock',
      },
      async () => {
        const r = await cleanupStaleDaemonDiscoveryFiles({
          daemonDir: join(qwenDir, 'daemon'),
          currentPid: process.pid,
          signal,
        });
        debugLogger.debug(
          `daemon runtime-hygiene discovery: scanned=${r.scanned} removed=${r.removed} skipped=${r.skipped} errors=${r.errors} completed=${r.completed}`,
        );
        return !r.completed || signal.aborted ? false : undefined;
      },
    );
  });

  if (signal.aborted) return;
  await runIsolatedSweep('runtime-hygiene-update-leases', async () => {
    const markerPath = join(qwenDir, RUNTIME_HYGIENE_LEASES_MARKER);
    await runThrottledOnce(
      {
        name: 'runtime-hygiene-update-leases',
        markerPath,
        lockPath: markerPath + '.lock',
      },
      async () => {
        const r = await cleanupStaleUpdateLeases({
          updatesDir: join(qwenDir, 'updates', 'npm'),
          managedRoot: qwenDir,
          currentPid: process.pid,
          signal,
        });
        debugLogger.debug(
          `daemon runtime-hygiene update-leases: scanned=${r.scanned} removed=${r.removed} skipped=${r.skipped} errors=${r.errors} completed=${r.completed}`,
        );
        return !r.completed || signal.aborted ? false : undefined;
      },
    );
  });

  if (signal.aborted) return;
  await runIsolatedSweep('runtime-hygiene-run-logs', async () => {
    const markerPath = join(qwenDir, RUNTIME_HYGIENE_RUN_LOGS_MARKER);
    await runThrottledOnce(
      {
        name: 'runtime-hygiene-run-logs',
        markerPath,
        lockPath: markerPath + '.lock',
      },
      async () => {
        const r = await cleanupOldRunLogDirs({
          logsDir: join(qwenDir, 'logs'),
          cutoffDate,
          signal,
        });
        debugLogger.debug(
          `daemon runtime-hygiene run-logs: scanned=${r.scanned} removed=${r.removed} skipped=${r.skipped} errors=${r.errors} completed=${r.completed}`,
        );
        return !r.completed || signal.aborted ? false : undefined;
      },
    );
  });
}

export async function runDaemonHousekeepingPass(
  options: DaemonHousekeepingOptions,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const workspaces = options.getWorkspaces();
  if (workspaces.length === 0) return;

  const qwenDir = Storage.getGlobalQwenDir();
  // Re-collected immediately before each destructive sweep, from the current
  // registry: a restore that registers mid-pass reuses an old sessionId whose
  // backup/transcript dir mtime is already past retention, and a workspace
  // added mid-pass owns live sessions the pass-start snapshot never saw.
  const liveSessionIds = () => collectLiveSessionIds(options.getWorkspaces());
  const runtimeGroups = collectRuntimeGroups(workspaces);

  // Global/runtime-base tasks (file-history, shared debug logs, empty project
  // dirs) use user/system retention only so an untrusted or single workspace
  // cannot shorten retention across sibling workspaces.
  const globalSettings = safeLoadSettings(
    options.loadSettings,
    workspaces[0]!.workspaceCwd,
    false,
    true,
  );
  if (!globalSettings) return;
  const globalDays =
    globalSettings.merged.general?.cleanupPeriodDays ??
    DEFAULT_CLEANUP_PERIOD_DAYS;
  const globalCutoff = getCutoffDate(globalDays);

  if (signal.aborted) return;
  await runIsolatedSweep('file-history', async () => {
    await runThrottledOnce(
      {
        name: 'file-history-cleanup',
        markerPath: join(qwenDir, FILE_HISTORY_MARKER),
        lockPath: join(qwenDir, FILE_HISTORY_MARKER + '.lock'),
      },
      async () => {
        const r = await cleanupOldFileHistoryBackups({
          cutoffDate: globalCutoff,
          excludeSessionIds: liveSessionIds(),
          signal,
        });
        debugLogger.debug(
          `daemon file-history: removed=${r.removed} errors=${r.errors} completed=${r.completed}`,
        );
        return !r.completed || signal.aborted ? false : undefined;
      },
    );
  });

  if (signal.aborted) return;
  await runRuntimeHygieneSweeps(qwenDir, globalCutoff, signal);
  if (signal.aborted) return;

  for (const group of runtimeGroups.values()) {
    if (signal.aborted) return;
    await Storage.runWithResolvedRuntimeBaseDir(
      group.runtimeBaseDir,
      async () => {
        if (signal.aborted) return;
        const debugDir = Storage.getGlobalDebugDir();
        const debugMarkerPath = getDebugLogsMarkerPath(qwenDir, debugDir);
        await runIsolatedSweep(`debug-logs (${debugDir})`, async () => {
          await runThrottledOnce(
            {
              name: 'debug-logs-cleanup',
              markerPath: debugMarkerPath,
              lockPath: debugMarkerPath + '.lock',
            },
            async () => {
              const r = await cleanupOldDebugLogs({
                cutoffDate: globalCutoff,
                excludeSessionIds: liveSessionIds(),
                isValidSessionId: isHousekeepingDebugLogSessionStem,
                signal,
              });
              debugLogger.debug(
                `daemon debug-logs (${debugDir}): removed=${r.removed} errors=${r.errors} completed=${r.completed}`,
              );
              return !r.completed || signal.aborted ? false : undefined;
            },
          );
        });

        if (signal.aborted) return;
        const projectsDir = Storage.getProjectsDir();
        const emptyProjectsMarkerPath = getEmptyProjectsMarkerPath(
          qwenDir,
          projectsDir,
        );
        const emptyProjectCutoff = getEmptyProjectsCutoffDate(globalDays);
        await runIsolatedSweep(`empty-projects (${projectsDir})`, async () => {
          await runThrottledOnce(
            {
              name: 'empty-projects-cleanup',
              markerPath: emptyProjectsMarkerPath,
              lockPath: emptyProjectsMarkerPath + '.lock',
            },
            async () => {
              // Re-read the registry: a workspace registered after the pass
              // started must not have its project dir reclaimed as empty.
              const fresh = collectRuntimeGroups(options.getWorkspaces()).get(
                group.runtimeBaseDir,
              );
              const r = await cleanupEmptyProjectDirs({
                projectsDir,
                cutoffDate: emptyProjectCutoff,
                excludeProjectDirs: [
                  ...(fresh?.projectDirs ?? group.projectDirs),
                ],
                excludeProjectRoots: [
                  ...(fresh?.projectRoots ?? group.projectRoots),
                ],
                signal,
              });
              debugLogger.debug(
                `daemon empty-projects (${projectsDir}): scanned=${r.scanned} removed=${r.removed} skipped=${r.skipped} errors=${r.errors} completed=${r.completed}`,
              );
              return !r.completed || signal.aborted ? false : undefined;
            },
          );
        });
      },
    );

    if (signal.aborted) return;
    await runIsolatedSweep(
      `transcript-compact (${group.runtimeBaseDir})`,
      async () => {
        const markerPath = getTranscriptCompactMarkerPath(
          qwenDir,
          group.runtimeBaseDir,
        );
        await runThrottledOnce(
          {
            name: 'transcript-compact',
            markerPath,
            lockPath: markerPath + '.lock',
          },
          async () => {
            const r = await runTranscriptCompactSweep({
              chatsDirs: [...group.projectDirs].flatMap((projectDir) => [
                join(projectDir, 'chats'),
                join(projectDir, 'chats', 'archive'),
              ]),
              runtimeBaseDir: group.runtimeBaseDir,
              liveSessionIds: liveSessionIds(),
              signal,
              onWarning: (message) => debugLogger.warn(message),
            });
            debugLogger.debug(
              `daemon transcript-compact (${group.runtimeBaseDir}): scanned=${r.scanned} compacted=${r.compacted} savedBytes=${r.savedBytes}`,
            );
            return signal.aborted ? false : undefined;
          },
        );
      },
    );
  }

  const subagentTargets = new Map<string, SubagentTarget>();
  const skippedSubagentProjectDirs = new Set<string>();
  const openAILogTargets = new Map<string, OpenAILogCleanupTarget>();
  const skippedOpenAILogDirs = new Set<string>();

  for (const ws of workspaces) {
    if (signal.aborted) return;
    let runtimeBaseDir = resolve(ws.sessionRuntimeBaseDir);
    try {
      runtimeBaseDir = realpathSync.native(runtimeBaseDir);
    } catch {
      // A missing root has nothing to reclaim yet; its path remains scoped.
    }
    const projectDir = new Storage(
      ws.workspaceCwd,
      runtimeBaseDir,
    ).getProjectDir();
    const wsSettings = safeLoadSettings(
      options.loadSettings,
      ws.workspaceCwd,
      ws.trusted,
      !ws.trusted,
    );

    if (!wsSettings) {
      // Fail closed across every colliding target: a sibling workspace mapping
      // to the same slugged projectDir (or a draining twin during a trust
      // transition) must not sweep shared subagents or known OpenAI logs with a
      // shorter retention when this workspace's settings are unreadable.
      skippedSubagentProjectDirs.add(projectDir);
      subagentTargets.delete(projectDir);
      const resolvedWsCwd = resolve(ws.workspaceCwd);
      let canonicalWsCwd = resolvedWsCwd;
      try {
        canonicalWsCwd = canonicalizePath(resolvedWsCwd);
      } catch {
        // Degrade like the sibling resolver instead of aborting every later
        // workspace's sweep. Keep the resolved path so the shared-target skip
        // keys below are still registered.
      }
      const rawCustomOpenAIDir =
        ws.openAILoggingDir || globalSettings.merged.model?.openAILoggingDir;
      const knownCustomOpenAIDir =
        typeof rawCustomOpenAIDir === 'string' && rawCustomOpenAIDir.length > 0
          ? rawCustomOpenAIDir
          : undefined;
      for (const candidateCustomDir of new Set([
        knownCustomOpenAIDir,
        undefined,
      ])) {
        let nominalOpenAILogDir: string;
        try {
          nominalOpenAILogDir = resolve(
            resolveOpenAILogDir(candidateCustomDir, canonicalWsCwd),
          );
        } catch {
          // Non-string config or unresolvable path: fall back to default dir
          // so the loop never aborts other workspaces' cleanup.
          nominalOpenAILogDir = resolve(canonicalWsCwd, 'logs', 'openai');
        }
        let knownOpenAILogDir = nominalOpenAILogDir;
        try {
          // canonicalizePath already tries realpath first and only then walks
          // up, so it subsumes a separate realpath attempt. It is guarded
          // because the log dir is deeper than the workspace cwd: whatever
          // made the cwd canonicalization fail can fail here too, and an
          // escaping throw would abort every later workspace's sweep.
          knownOpenAILogDir = canonicalizePath(nominalOpenAILogDir);
        } catch {
          knownOpenAILogDir = nominalOpenAILogDir;
        }
        skippedOpenAILogDirs.add(knownOpenAILogDir);
        openAILogTargets.delete(knownOpenAILogDir);
      }
      continue;
    }
    const wsDays = wsSettings.merged.general?.cleanupPeriodDays ?? globalDays;
    const wsCutoff = getCutoffDate(wsDays);
    if (!skippedSubagentProjectDirs.has(projectDir)) {
      const existingSubagent = subagentTargets.get(projectDir);
      if (
        !existingSubagent ||
        wsCutoff.getTime() < existingSubagent.cutoffDate.getTime()
      ) {
        subagentTargets.set(projectDir, { projectDir, cutoffDate: wsCutoff });
      }
    }

    const openaiTarget = resolveOpenAILogCleanupTarget(
      wsSettings,
      ws.workspaceCwd,
      ws.openAILoggingDir,
      (refusedDir) => {
        const refusedKey = resolve(refusedDir);
        skippedOpenAILogDirs.add(refusedKey);
        openAILogTargets.delete(refusedKey);
      },
    );
    if (openaiTarget) {
      const key = resolve(openaiTarget.logDir);
      if (skippedOpenAILogDirs.has(key)) continue;
      const existingOpenAI = openAILogTargets.get(key);
      const confinedToDir =
        existingOpenAI?.confinedToDir && openaiTarget.confinedToDir
          ? existingOpenAI.confinedToDir.length >=
            openaiTarget.confinedToDir.length
            ? existingOpenAI.confinedToDir
            : openaiTarget.confinedToDir
          : (existingOpenAI?.confinedToDir ?? openaiTarget.confinedToDir);
      if (
        !existingOpenAI ||
        getCutoffDate(openaiTarget.retentionDays).getTime() <
          getCutoffDate(existingOpenAI.retentionDays).getTime()
      ) {
        openAILogTargets.set(key, {
          ...openaiTarget,
          ...(confinedToDir ? { confinedToDir } : {}),
        });
      } else if (
        confinedToDir &&
        existingOpenAI.confinedToDir !== confinedToDir
      ) {
        existingOpenAI.confinedToDir = confinedToDir;
      }
    }
  }

  for (const target of subagentTargets.values()) {
    if (signal.aborted) return;
    const markerPath = getSubagentMarkerPath(qwenDir, target.projectDir);
    await runIsolatedSweep(`subagents (${target.projectDir})`, async () => {
      await runThrottledOnce(
        {
          name: 'subagent-cleanup',
          markerPath,
          lockPath: markerPath + '.lock',
        },
        async () => {
          const r = await cleanupOldSubagentTranscripts({
            cutoffDate: target.cutoffDate,
            excludeSessionIds: liveSessionIds(),
            subagentsRoot: getSubagentsRootDir(target.projectDir),
            signal,
          });
          debugLogger.debug(
            `daemon subagents (${target.projectDir}): removed=${r.removed} errors=${r.errors} completed=${r.completed}`,
          );
          return !r.completed || signal.aborted ? false : undefined;
        },
      );
    });
  }

  for (const target of openAILogTargets.values()) {
    if (signal.aborted) return;
    await runIsolatedSweep(`openai-logs (${target.logDir})`, async () => {
      await runOpenAILogCleanup(
        target,
        getOpenAILogsMarkerPath(qwenDir, target.logDir),
        signal,
      );
    });
  }
}

export function startDaemonHousekeeping(
  options: DaemonHousekeepingOptions,
): DaemonHousekeepingController {
  const abortController = new AbortController();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let activePassPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;

  const armTimer = (delayMs: number): void => {
    if (stopped || abortController.signal.aborted) return;
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      triggerPass();
    }, delayMs);
    timer.unref();
  };

  const triggerPass = (): void => {
    if (stopped || abortController.signal.aborted) return;
    // Defer entry by one microtask so activePassPromise is always assigned
    // before runDaemonHousekeepingPass runs; a stop() triggered during the
    // synchronous prefix of a pass will therefore still await its drain.
    const pass = Promise.resolve()
      .then(() =>
        sessionIdContext.exit(() =>
          runDaemonHousekeepingPass(options, abortController.signal),
        ),
      )
      .catch((err) => {
        debugLogger.error(
          'daemon housekeeping pass failed; will retry next cycle',
          err,
        );
      })
      .finally(() => {
        if (activePassPromise === pass) {
          activePassPromise = undefined;
        }
        if (!stopped && !abortController.signal.aborted) {
          armTimer(RECURRING_INTERVAL_MS);
        }
      });
    activePassPromise = pass;
  };

  const bootstrapPromise = sessionIdContext.exit(async () => {
    try {
      const delayMs = await getDaemonFirstPassDelay(options);
      if (stopped || abortController.signal.aborted) return;
      debugLogger.debug(`daemon housekeeping first pass in ${delayMs / 1000}s`);
      armTimer(delayMs);
    } catch (err) {
      debugLogger.error(
        'daemon housekeeping failed to schedule first pass; retrying with default delay',
        err,
      );
      armTimer(STARTUP_DELAY_MS);
    }
  });

  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    abortController.abort();
    let graceTimer: NodeJS.Timeout | undefined;
    let graceElapsed = false;
    const drained = Promise.allSettled([bootstrapPromise, activePassPromise]);
    const grace = new Promise<void>((resolve) => {
      graceTimer = setTimeout(() => {
        graceElapsed = true;
        resolve();
      }, DAEMON_STOP_GRACE_MS);
      graceTimer.unref();
    });
    stopPromise = Promise.race([drained, grace])
      .then(() => {
        if (graceElapsed) {
          debugLogger.warn(
            `daemon housekeeping still running after ${DAEMON_STOP_GRACE_MS}ms stop grace; continuing shutdown without cancelling its filesystem work`,
          );
        }
      })
      .finally(() => {
        if (graceTimer !== undefined) clearTimeout(graceTimer);
      });
    return stopPromise;
  };

  return { stop };
}

export function attachServeDaemonHousekeeping(
  app: { locals?: Record<string, unknown> },
  serveAppLifecycle: Pick<ServeAppLifecycleController, 'addAppDrain'>,
  workspaceRegistry: Pick<WorkspaceRegistry, 'listManaged'>,
  loadSettings: DaemonHousekeepingOptions['loadSettings'],
  openAILoggingDir?: string,
  initialGlobalLayersSnapshot?: GlobalSettingsLayersSnapshot,
): DaemonHousekeepingController {
  const controller = startDaemonHousekeeping({
    initialGlobalLayersSnapshot,
    getWorkspaces: () =>
      workspaceRegistry.listManaged().map((runtime) => ({
        workspaceCwd: runtime.workspaceCwd,
        trusted: runtime.trusted,
        sessionRuntimeBaseDir: runtime.sessionRuntimeBaseDir,
        openAILoggingDir,
        liveSessionIds: () => runtime.bridge.getLiveAndPendingSessionIds(),
      })),
    loadSettings,
  });
  const stop = () => controller.stop();
  serveAppLifecycle.addAppDrain(stop);
  if (app.locals) {
    app.locals['stopDaemonHousekeeping'] = stop;
  }
  return controller;
}
