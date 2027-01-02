/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { DurableCronTask } from '@qwen-code/qwen-code-core';
import {
  CronScheduler,
  DEFAULT_RECURRING_MAX_AGE_DAYS,
  normalizeRecurringMaxAge,
  type CronJob,
} from '@qwen-code/qwen-code-core/services/cronScheduler.js';
import {
  appendCronRun,
  getCronTaskDeliveries,
  isValidCronTaskRoutingId,
  readCronTasks,
  updateCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import {
  bindUnboundScheduledTask,
  type KeepaliveBridge,
  type KeepaliveSessionResumeRequest,
} from './scheduled-task-keepalive.js';
import {
  dispatchTaskToFreshSession,
  scheduledTaskSessionName,
  type ScheduledTasksSessionBridge,
} from './routes/scheduled-tasks.js';
import { writeStderrLine } from './support/utils/stdioHelpers.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
const LOOP_SENTINEL_PROMPTS = new Set([
  '<<loop.md>>',
  '<<loop.md-dynamic>>',
  '<<autonomous-loop>>',
  '<<autonomous-loop-dynamic>>',
]);

export type DaemonScheduledTaskBridge = KeepaliveBridge &
  ScheduledTasksSessionBridge & {
    sendPrompt: NonNullable<ScheduledTasksSessionBridge['sendPrompt']>;
  };

export interface StartDaemonScheduledTaskSchedulerOptions {
  workspaceCwd: string;
  runtimeBaseDir?: string;
  bridge: DaemonScheduledTaskBridge;
  restoreSession: (request: KeepaliveSessionResumeRequest) => Promise<unknown>;
  getWorktreeRoot?: () => string | undefined;
  cleanupSession?: (sessionId: string) => Promise<unknown>;
  assertGenerationOpen?: () => void;
  runtimeEnv?: Readonly<NodeJS.ProcessEnv>;
  recurringMaxAgeMs?: number;
  drainTimeoutMs?: number;
  sharedBinding?: Map<string, Promise<string | undefined>>;
  onChannelDeliveryUnsupported?: (info: {
    taskId: string;
    sessionId: string;
    targets: string[];
  }) => void;
  onDispatchError?: (taskId: string, error: unknown) => void;
}

export interface DaemonScheduledTaskScheduler {
  readonly activeWork: boolean;
  readonly ready: Promise<void>;
  readonly scheduler: CronScheduler;
  stop(): void;
  stopAndRelease(): Promise<void>;
}

function resolveRecurringMaxAgeMs(
  overrideMs?: number,
  runtimeEnv?: Readonly<NodeJS.ProcessEnv>,
): number {
  const defaultMs = DEFAULT_RECURRING_MAX_AGE_DAYS * DAY_MS;
  const raw = runtimeEnv?.['QWEN_CODE_CRON_MAX_AGE_DAYS'];
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return normalizeRecurringMaxAge(
        parsed === 0 ? 0 : parsed * DAY_MS,
        defaultMs,
      );
    }
    writeStderrLine(
      `qwen serve: QWEN_CODE_CRON_MAX_AGE_DAYS="${raw}" is invalid; recurring cron jobs will expire after the ${DEFAULT_RECURRING_MAX_AGE_DAYS}-day default.`,
    );
    return defaultMs;
  }
  if (overrideMs !== undefined) {
    return normalizeRecurringMaxAge(overrideMs, defaultMs);
  }
  return defaultMs;
}

function combineSignals(
  stopSignal: AbortSignal,
  cancelSignal: AbortSignal | undefined,
): AbortSignal {
  if (!cancelSignal) return stopSignal;
  return AbortSignal.any([stopSignal, cancelSignal]);
}

function formatChannelDeliveryTargets(
  deliveries: ReturnType<typeof getCronTaskDeliveries>,
): string[] {
  return deliveries.map(
    ({ target }) => `${target.channelName} (${target.type}:${target.id})`,
  );
}

function buildChannelDeliveryUnsupportedPrompt(
  prompt: string,
  targets: readonly string[],
): string {
  return (
    `[Scheduled task notice: Channel delivery to ${targets.join(', ')} is not yet supported in this runtime. ` +
    'Run the task as usual; the result will remain in this session and will not be sent to the channel.]\n\n' +
    prompt
  );
}

function isSessionResident(
  bridge: Pick<DaemonScheduledTaskBridge, 'getSessionSummary'>,
  sessionId: string,
): boolean {
  try {
    bridge.getSessionSummary(sessionId);
    return true;
  } catch (error) {
    if (error instanceof SessionNotFoundError) return false;
    throw error;
  }
}

export function startDaemonScheduledTaskScheduler(
  opts: StartDaemonScheduledTaskSchedulerOptions,
): DaemonScheduledTaskScheduler {
  const {
    workspaceCwd,
    runtimeBaseDir,
    bridge,
    restoreSession,
    getWorktreeRoot,
    assertGenerationOpen,
  } = opts;
  const cleanupSession =
    opts.cleanupSession ??
    (async (sessionId: string) => {
      await bridge.closeSession(sessionId);
      const worktreeRoot = getWorktreeRoot?.();
      const removed = await new SessionService(workspaceCwd, {
        runtimeBaseDir,
        ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
      }).removeSession(sessionId);
      if (removed) bridge.markSessionCatalogChanged?.();
    });
  const sharedBinding =
    opts.sharedBinding ?? new Map<string, Promise<string | undefined>>();
  const renamed = new Set<string>();
  const stopController = new AbortController();
  const holderId = `daemon:${process.pid}:${randomUUID()}`;
  const recurringMaxAgeMs = resolveRecurringMaxAgeMs(
    opts.recurringMaxAgeMs,
    opts.runtimeEnv,
  );

  const runInRuntime = <T>(fn: () => T): T =>
    runtimeBaseDir === undefined
      ? fn()
      : Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, fn);

  const scheduler = new CronScheduler(workspaceCwd, recurringMaxAgeMs, {
    durableOwnerMode: 'workspace',
    confirmBeforeFire: true,
  });
  // Gated tasks and legacy /loop sentinel tasks are not triggered
  // automatically by serve: skip before stamping lastFiredAt or removing.
  scheduler.setSkipDurableFire(
    (job) => Boolean(job.gate) || LOOP_SENTINEL_PROMPTS.has(job.prompt.trim()),
  );

  let stopped = false;
  let activeDispatches = 0;

  const isCancelled = (signal: AbortSignal): boolean => {
    if (stopped || signal.aborted) return true;
    try {
      assertGenerationOpen?.();
      return false;
    } catch {
      return true;
    }
  };

  const restoreTargetSession = async (sessionId: string): Promise<void> => {
    const worktreeRoot = getWorktreeRoot?.();
    const metadata = await runInRuntime(() =>
      new SessionService(workspaceCwd, {
        runtimeBaseDir,
        ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
      }).readCreationMetadata(sessionId),
    );
    await restoreSession({
      sessionId,
      workspaceCwd,
      ...metadata,
    });
  };

  const sendToPersistentSession = async (
    sessionId: string,
    promptText: string,
    signal: AbortSignal,
    onAdmitted?: () => void,
  ): Promise<void> => {
    if (isCancelled(signal)) return;
    if (!isSessionResident(bridge, sessionId)) {
      await restoreTargetSession(sessionId);
    }
    if (isCancelled(signal)) return;

    const sendOnce = async (): Promise<void> => {
      let admittedFired = false;
      let markAdmitted!: () => void;
      const admitted = new Promise<void>((resolve) => {
        markAdmitted = () => {
          if (admittedFired) return;
          admittedFired = true;
          onAdmitted?.();
          resolve();
        };
      });
      const turn = bridge.sendPrompt(
        sessionId,
        {
          sessionId,
          _meta: { [META_KEYS.followupSuggestionCount]: 0 },
          prompt: [{ type: 'text', text: promptText }],
        },
        signal,
        { onPromptAdmitted: markAdmitted },
      );
      void turn.catch((error) => {
        if (signal.aborted || stopped) return;
        writeStderrLine(
          `qwen serve: scheduled task prompt failed for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      await Promise.race([
        admitted,
        turn.then(
          () => {
            markAdmitted();
          },
          (error) => Promise.reject(error),
        ),
      ]);
    };

    try {
      await sendOnce();
    } catch (error) {
      if (!(error instanceof SessionNotFoundError) || isCancelled(signal)) {
        throw error;
      }
      await restoreTargetSession(sessionId);
      if (isCancelled(signal)) return;
      await sendOnce();
    }
  };

  const resolveOrBindSession = async (
    job: CronJob,
    signal: AbortSignal,
  ): Promise<{ sessionId: string; boundNow: boolean } | undefined> => {
    if (job.boundSessionId) {
      return { sessionId: job.boundSessionId, boundNow: false };
    }
    if (isCancelled(signal)) return undefined;

    const onDisk = await runInRuntime(() => readCronTasks(workspaceCwd)).catch(
      () => [] as DurableCronTask[],
    );
    const existing =
      onDisk.find((t) => t.id === job.id && !t.sessionId) ??
      onDisk.find((t) => t.id === job.id);
    if (existing) {
      if (existing.sessionId) {
        return { sessionId: existing.sessionId, boundNow: false };
      }
      if (existing.enabled === false) {
        return undefined;
      }
      const boundId = await runInRuntime(() =>
        bindUnboundScheduledTask({
          bridge,
          boundWorkspace: workspaceCwd,
          task: {
            id: existing.id,
            prompt: existing.prompt,
            name: existing.name,
          },
          renamed,
          binding: sharedBinding,
          cleanupSession,
        }),
      );
      return boundId ? { sessionId: boundId, boundNow: true } : undefined;
    }

    if (isCancelled(signal)) return undefined;
    if (job.recurring !== false && !job.missed && !job.final) {
      // Recurring task was deleted from disk before dispatch started.
      return undefined;
    }
    // One-shot or missed notification already removed from disk: mint a
    // dedicated session so its run/confirmation still lands in a visible chat.
    const spawned = await runInRuntime(() =>
      bridge.spawnOrAttach({
        workspaceCwd,
        sessionScope: 'thread',
        sourceType: 'scheduled_task',
        sourceId: job.id,
      }),
    );
    try {
      bridge.updateSessionMetadata(spawned.sessionId, {
        displayName: scheduledTaskSessionName(job.name ?? job.prompt),
        titleSource: 'auto',
      });
      renamed.add(spawned.sessionId);
    } catch {
      // Naming is non-critical.
    }
    return { sessionId: spawned.sessionId, boundNow: true };
  };

  const restoreRemovedTasksPaused = async (
    tasksToRestore: readonly DurableCronTask[],
    firedAt: number,
  ): Promise<void> => {
    if (tasksToRestore.length === 0) return;
    await runInRuntime(() =>
      updateCronTasks(workspaceCwd, (tasks) => {
        const existingKeys = new Set(
          tasks.map((t) => `${t.sessionId ?? ''}\0${t.id}`),
        );
        const restored = tasksToRestore
          .filter((t) => !existingKeys.has(`${t.sessionId ?? ''}\0${t.id}`))
          .map((t) => ({
            ...t,
            enabled: false,
            runs: appendCronRun(t.runs, {
              at: firedAt,
              kind: 'scheduled',
              sessionDispatchFailed: true,
            }),
          }));
        return restored.length > 0 ? [...tasks, ...restored] : tasks;
      }),
    ).catch((error) => {
      writeStderrLine(
        `qwen serve: could not restore failed scheduled task(s): ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  };

  const dispatchPerRun = async (
    job: CronJob,
    ownerSessionId: string,
    originalBoundSessionId: string | null,
    signal: AbortSignal,
  ): Promise<void> => {
    const firedAt = job.lastFiredAt;
    const runId = job.runId;
    const triggeredAt = firedAt ?? Date.now();
    const recordOwnerSessionId = job.recurring
      ? ownerSessionId
      : originalBoundSessionId;
    const record = async (outcome: {
      sessionId?: string;
      dispatchFailed?: boolean;
    }): Promise<void> => {
      if (firedAt === undefined) return;
      await runInRuntime(() =>
        scheduler.annotateRunSession(
          job.id,
          firedAt,
          outcome,
          recordOwnerSessionId,
          runId,
        ),
      ).catch((error) => {
        writeStderrLine(
          `qwen serve: scheduled task ${job.id} could not record run session: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    };
    const restoreRemovedOnFailure = async (): Promise<void> => {
      if (job.recurring === false) {
        const restored = await runInRuntime(() =>
          scheduler.restoreConsumedOneShot(job.id, originalBoundSessionId),
        ).catch((error) => {
          writeStderrLine(
            `qwen serve: scheduled task ${job.id} could not restore consumed one-shot: ${error instanceof Error ? error.message : String(error)}`,
          );
          return undefined;
        });
        if (restored === false) {
          writeStderrLine(
            `qwen serve: scheduled task ${job.id} could not restore consumed one-shot (declined by deletion guard or task already changed)`,
          );
        }
        return;
      }
      if (job.final && job.finalTask) {
        await restoreRemovedTasksPaused([job.finalTask], triggeredAt);
      }
    };

    if (
      (job.modelServiceId !== undefined &&
        !isValidCronTaskRoutingId(job.modelServiceId)) ||
      (job.groupId !== undefined && !isValidCronTaskRoutingId(job.groupId))
    ) {
      await record({ dispatchFailed: true });
      await restoreRemovedOnFailure();
      return;
    }

    const taskSnapshot: DurableCronTask = {
      id: job.id,
      cron: job.cronExpr,
      prompt: job.taskPrompt ?? job.prompt,
      recurring: job.recurring,
      createdAt: job.createdAt,
      lastFiredAt: triggeredAt,
      sessionId: ownerSessionId,
      sessionMode: 'per_run',
      ...(job.name ? { name: job.name } : {}),
      ...(job.modelServiceId ? { modelServiceId: job.modelServiceId } : {}),
      ...(job.groupId ? { groupId: job.groupId } : {}),
    };

    try {
      const childSessionId = await dispatchTaskToFreshSession(
        {
          workspaceCwd,
          runtimeBaseDir,
          bridge,
          cleanupSession,
          assertGenerationOpen,
        },
        taskSnapshot,
        {
          triggeredAt,
          trigger: 'scheduled',
          signal,
        },
      );
      await record({ sessionId: childSessionId });
    } catch (error) {
      const requiresFreshSessionRouting =
        job.modelServiceId !== undefined || job.groupId !== undefined;
      const cancelled = isCancelled(signal);
      if (!cancelled) {
        writeStderrLine(
          requiresFreshSessionRouting
            ? `qwen serve: scheduled task ${job.id} could not create a fresh session with requested routing: ${error instanceof Error ? error.message : String(error)}`
            : `qwen serve: scheduled task ${job.id} could not create a fresh session, falling back to bound session: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (requiresFreshSessionRouting || cancelled) {
        await record({ dispatchFailed: true });
        await restoreRemovedOnFailure();
        return;
      }
      let fallbackAdmitted = false;
      try {
        await sendToPersistentSession(
          ownerSessionId,
          job.prompt,
          signal,
          () => {
            fallbackAdmitted = true;
            scheduler.clearConsumedOneShot(job.id, originalBoundSessionId);
          },
        );
      } finally {
        if (fallbackAdmitted) {
          await record({ sessionId: ownerSessionId, dispatchFailed: true });
        } else {
          await record({ dispatchFailed: true });
          await restoreRemovedOnFailure();
        }
      }
    }
  };

  const recordDispatchFailure = async (
    job: CronJob,
    originalBoundSessionId: string | null,
    sessionId: string | undefined,
  ): Promise<void> => {
    if (job.missed) {
      if (job.missedTasks && job.missedTasks.length > 0) {
        await restoreRemovedTasksPaused(
          job.missedTasks,
          job.lastFiredAt ?? Date.now(),
        );
      }
      return;
    }
    if (job.final) {
      if (job.finalTask) {
        await restoreRemovedTasksPaused(
          [job.finalTask],
          job.lastFiredAt ?? Date.now(),
        );
      }
      return;
    }
    if (job.recurring === false) {
      const restored = await runInRuntime(() =>
        scheduler.restoreConsumedOneShot(job.id, originalBoundSessionId),
      ).catch((error) => {
        writeStderrLine(
          `qwen serve: scheduled task ${job.id} could not restore consumed one-shot: ${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
      });
      if (restored === false) {
        writeStderrLine(
          `qwen serve: scheduled task ${job.id} could not restore consumed one-shot (declined by deletion guard or task already changed)`,
        );
      }
      return;
    }
    if (job.lastFiredAt !== undefined) {
      const targetOwner = sessionId ?? originalBoundSessionId;
      await runInRuntime(() =>
        scheduler.annotateRunSession(
          job.id,
          job.lastFiredAt!,
          { dispatchFailed: true },
          targetOwner,
          job.runId,
        ),
      ).catch((error) => {
        writeStderrLine(
          `qwen serve: scheduled task ${job.id} could not record dispatch failure: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  };

  const handleFire = async (job: CronJob): Promise<void> => {
    const signal = combineSignals(stopController.signal, job.cancelSignal);
    if (job.gate) return; // Defense-in-depth: never execute a gated task.

    const originalBoundSessionId = job.boundSessionId ?? null;
    if (isCancelled(signal)) {
      await recordDispatchFailure(
        job,
        originalBoundSessionId,
        originalBoundSessionId ?? undefined,
      );
      return;
    }

    let resolvedSessionId: string | undefined =
      originalBoundSessionId ?? undefined;
    let promptAdmitted = false;
    let delegatedToPerRun = false;

    try {
      const bound = await resolveOrBindSession(job, signal);
      if (!bound) return;
      const { sessionId } = bound;
      resolvedSessionId = sessionId;
      if (isCancelled(signal)) return;

      if (
        originalBoundSessionId === null &&
        job.recurring &&
        job.sessionMode !== 'per_run' &&
        job.lastFiredAt !== undefined
      ) {
        await runInRuntime(() =>
          scheduler.annotateRunSession(
            job.id,
            job.lastFiredAt!,
            { sessionId },
            sessionId,
            job.runId,
          ),
        ).catch(() => {});
      }

      const deliveries = job.missed ? [] : getCronTaskDeliveries(job);
      if (
        !job.missed &&
        job.sessionMode === 'per_run' &&
        deliveries.length === 0
      ) {
        delegatedToPerRun = true;
        await dispatchPerRun(job, sessionId, originalBoundSessionId, signal);
        return;
      }

      let promptText = job.prompt;
      if (deliveries.length > 0) {
        const targets = formatChannelDeliveryTargets(deliveries);
        writeStderrLine(
          `qwen serve: scheduled task ${job.id} ran in session ${sessionId}, but channel delivery (${targets.join(', ')}) is not yet supported on this runtime; result was not sent to the channel.`,
        );
        opts.onChannelDeliveryUnsupported?.({
          taskId: job.id,
          sessionId,
          targets,
        });
        promptText = buildChannelDeliveryUnsupportedPrompt(job.prompt, targets);
      }

      await sendToPersistentSession(sessionId, promptText, signal, () => {
        promptAdmitted = true;
        scheduler.clearConsumedOneShot(job.id, originalBoundSessionId);
      });
    } finally {
      if (!delegatedToPerRun && !promptAdmitted) {
        await recordDispatchFailure(
          job,
          originalBoundSessionId,
          resolvedSessionId,
        );
      }
    }
  };

  const inFlightDispatches = new Set<Promise<void>>();
  const onFire = (job: CronJob): void => {
    activeDispatches++;
    const dispatch = handleFire(job)
      .catch((error) => {
        if (stopped || stopController.signal.aborted) return;
        writeStderrLine(
          `qwen serve: scheduled task ${job.id} dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        opts.onDispatchError?.(job.id, error);
      })
      .finally(() => {
        activeDispatches--;
        inFlightDispatches.delete(dispatch);
      });
    inFlightDispatches.add(dispatch);
  };

  const drainInFlightDispatches = async (): Promise<void> => {
    if (inFlightDispatches.size === 0) return;
    const drainTimeoutMs = opts.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...inFlightDispatches]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, drainTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  // Start inside the workspace's runtimeBaseDir AsyncLocalStorage context so
  // the scheduler's tick interval, lock probe timer, and file watcher inherit
  // the right runtime directory.
  const ready = runInRuntime(async () => {
    if (stopped) return;
    await scheduler.enableDurable(holderId);
    if (stopped) {
      await scheduler.stopAndRelease();
      return;
    }
    scheduler.start(onFire);
  }).catch((error) => {
    if (!stopped) {
      writeStderrLine(
        `qwen serve: failed to start durable scheduled-task scheduler for ${workspaceCwd}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  return {
    get activeWork() {
      return activeDispatches > 0;
    },
    ready,
    scheduler,
    stop() {
      if (stopped) return;
      stopped = true;
      stopController.abort();
      runInRuntime(() => {
        scheduler.stop();
      });
    },
    async stopAndRelease() {
      if (!stopped) {
        stopped = true;
        stopController.abort();
      }
      await ready;
      await runInRuntime(() => scheduler.stopAndRelease());
      await drainInFlightDispatches();
    },
  };
}
