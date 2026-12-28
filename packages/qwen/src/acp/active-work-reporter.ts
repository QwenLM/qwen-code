/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_LEGACY_HOLD_CATEGORIES,
  ACTIVE_WORK_MAX_SESSION_HOLDS,
  ACTIVE_WORK_MAX_SNAPSHOT_SESSIONS,
  clampActiveWorkIntervalMs,
  type ActiveWorkHeartbeatCapabilityV1,
  type ActiveWorkHoldCategory,
  type ActiveWorkHoldV1,
  type ActiveWorkSessionSnapshotV1,
  type ActiveWorkSnapshotV1,
} from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import { ACTIVE_WORK_NOTIFICATION_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import {
  IN_PROCESS_TEAMMATE_TASK_TYPE,
  isActiveStatus,
  isAgentTask,
  isBashTask,
  isInternalAgentTask,
  isTerminalStatus,
  isVideoGenTask,
  isWorkflowTask,
  type AgentUnifiedTask,
  type CronTask,
  type QueuedCommand,
  type UnifiedTask,
} from '@qwen-code/core';

export interface ActiveWorkCronManagerLike {
  getLoopStatus?(): { pendingWakeup: boolean; nextFireMs: number | null };
  getPendingWakeupTime?(): number | null;
  getWakeupDetails?(): { scheduledAt: number; prompt: string } | null;
  getSessionTasks?(): readonly CronTask[];
}

export interface SessionActiveWorkInput {
  readonly sessionId: string;
  readonly hasActivePrompt: boolean;
  readonly isTurnRunning: boolean;
  readonly tasks: readonly UnifiedTask[];
  readonly supersededNotifications?: readonly AgentUnifiedTask[];
  readonly isWaitingForBackgroundShell?: (task: UnifiedTask) => boolean;
  readonly queuedCommands?: readonly QueuedCommand[];
  readonly cronManager?: ActiveWorkCronManagerLike;
}

export interface CollectActiveWorkOptions {
  readonly includeScheduledTasks?: boolean;
}

export interface SessionActiveWorkEvaluation {
  readonly holds: ActiveWorkHoldV1[];
  readonly hasRunningBackgroundTasks: boolean;
}

export interface ActiveWorkSource {
  readonly sessionId: string;
  evaluate(options?: CollectActiveWorkOptions): SessionActiveWorkEvaluation;
}

type SendNotification = (
  method: string,
  params: Record<string, unknown>,
) => Promise<void>;

export function negotiateActiveWorkHeartbeat(
  rawMeta: unknown,
): ActiveWorkHeartbeatCapabilityV1 | undefined {
  if (
    rawMeta === null ||
    typeof rawMeta !== 'object' ||
    Array.isArray(rawMeta)
  ) {
    return undefined;
  }
  const record = rawMeta as Record<string, unknown>;
  if (record['v'] !== ACTIVE_WORK_HEARTBEAT_VERSION) {
    return undefined;
  }
  const intervalMs = clampActiveWorkIntervalMs(record['intervalMs']);
  const requestedCategories = record['categories'];
  const categories = Array.isArray(requestedCategories)
    ? ACTIVE_WORK_HOLD_CATEGORIES.filter((category) =>
        requestedCategories.includes(category),
      )
    : [...ACTIVE_WORK_LEGACY_HOLD_CATEGORIES];
  return {
    v: ACTIVE_WORK_HEARTBEAT_VERSION,
    intervalMs,
    categories,
  };
}

export function evaluateSessionActiveWork(
  input: SessionActiveWorkInput,
  options?: CollectActiveWorkOptions,
): SessionActiveWorkEvaluation {
  const holds: ActiveWorkHoldV1[] = [];
  const seen = new Set<string>();
  let hasRunningBackgroundTasks = false;

  const addHold = (category: ActiveWorkHoldCategory, id: string): void => {
    if (holds.length >= ACTIVE_WORK_MAX_SESSION_HOLDS) return;
    const key = `${category}\0${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    holds.push({ category, id });
  };

  if (input.hasActivePrompt || input.isTurnRunning) {
    addHold('session', 'session:active-turn');
  }

  for (const task of input.tasks) {
    const active = isActiveStatus(task.status);
    const unnotifiedTerminal =
      isTerminalStatus(task.status) &&
      !task.notified &&
      task.completionBehavior !== 'silent';

    if (isAgentTask(task)) {
      const isIdleTeammate =
        task.type === IN_PROCESS_TEAMMATE_TASK_TYPE && task.isIdle === true;
      const activelyRunning = active && !isIdleTeammate;
      if (activelyRunning && task.isBackgrounded) {
        hasRunningBackgroundTasks = true;
      }
      if (
        activelyRunning ||
        input.isWaitingForBackgroundShell?.(task) === true ||
        (task.isBackgrounded && unnotifiedTerminal)
      ) {
        addHold('agent', task.agentId || task.id);
      }
      continue;
    }

    if (isInternalAgentTask(task)) {
      if (active) {
        addHold('agent', task.publicId ?? task.id);
      }
      continue;
    }

    if (isBashTask(task)) {
      const id = task.publicId ?? task.id;
      if (task.kind === 'monitor') {
        if (active) {
          addHold('monitor', id);
          if (task.isBackgrounded) hasRunningBackgroundTasks = true;
        } else if (task.isBackgrounded && unnotifiedTerminal) {
          addHold('notification', id);
        }
      } else {
        if (active && task.isBackgrounded) {
          addHold('shell', id);
          hasRunningBackgroundTasks = true;
        } else if (task.isBackgrounded && unnotifiedTerminal) {
          addHold('notification', id);
        }
      }
      continue;
    }

    if (task.type === 'monitor_ws') {
      const id = task.publicId ?? task.id;
      if (active) {
        addHold('monitor', id);
        hasRunningBackgroundTasks = true;
      } else if (unnotifiedTerminal) {
        addHold('notification', id);
      }
      continue;
    }

    if (isWorkflowTask(task)) {
      const id = task.workflowRunId || task.id;
      if (active) {
        addHold('workflow', id);
        hasRunningBackgroundTasks = true;
      } else if (unnotifiedTerminal) {
        addHold('notification', id);
      }
      continue;
    }

    if (isVideoGenTask(task)) {
      if (active) {
        addHold('session', `video:${task.videoId || task.id}`);
        hasRunningBackgroundTasks = true;
      }
      continue;
    }
  }

  for (const superseded of input.supersededNotifications ?? []) {
    if (!superseded.notified && superseded.completionBehavior !== 'silent') {
      addHold('notification', superseded.agentId || superseded.id);
    }
  }

  for (const [index, cmd] of (input.queuedCommands ?? []).entries()) {
    if (
      cmd.commandMode === 'task-notification' ||
      cmd.origin?.kind === 'peer'
    ) {
      addHold('notification', cmd.uuid ?? `queued-notification:${index}`);
    }
  }

  const cronManager = input.cronManager;
  if (cronManager) {
    const hasPendingWakeup =
      cronManager.getLoopStatus?.().pendingWakeup === true ||
      cronManager.getPendingWakeupTime?.() != null ||
      cronManager.getWakeupDetails?.() != null;
    if (hasPendingWakeup) {
      addHold('session', 'loop-wakeup');
    }
    if (
      options?.includeScheduledTasks === true &&
      (cronManager.getSessionTasks?.().length ?? 0) > 0
    ) {
      addHold('session', 'scheduled-tasks');
    }
  }

  return { holds, hasRunningBackgroundTasks };
}

/**
 * Publishes channel-wide full `ActiveWorkSnapshotV1` notifications to the
 * daemon on a fixed cadence and on microtask-coalesced state changes.
 */
export class ActiveWorkReporter {
  #seq = 0;
  #tail: Promise<void> = Promise.resolve();
  #coalescing = false;
  #timer: ReturnType<typeof setInterval> | undefined;
  #disposed = false;
  readonly #enabledCategories: ReadonlySet<ActiveWorkHoldCategory>;

  constructor(
    private readonly send: SendNotification,
    private readonly listSources: () => Iterable<ActiveWorkSource>,
    readonly intervalMs: number,
    enabledCategories: readonly ActiveWorkHoldCategory[],
  ) {
    this.#enabledCategories = new Set(enabledCategories);
    this.#timer = setInterval(() => {
      this.#publish();
    }, intervalMs);
    this.#timer.unref?.();
    this.#publish();
  }

  notifyChanged(): void {
    if (this.#disposed || this.#coalescing) return;
    this.#coalescing = true;
    queueMicrotask(() => {
      if (!this.#coalescing) return;
      this.#coalescing = false;
      this.#publish();
    });
  }

  async flush(): Promise<void> {
    if (this.#disposed) return;
    this.#coalescing = false;
    this.#publish();
    await this.#tail.catch(() => undefined);
  }

  dispose(): void {
    this.#disposed = true;
    this.#coalescing = false;
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  #publish(): void {
    if (this.#disposed) return;
    let sessions: ActiveWorkSessionSnapshotV1[];
    try {
      sessions = [];
      for (const source of this.listSources()) {
        if (sessions.length >= ACTIVE_WORK_MAX_SNAPSHOT_SESSIONS) {
          // Abandon the whole snapshot rather than publish a partial one:
          // omitting live sessions past the cap would tell the daemon the
          // child released them.
          return;
        }
        const { holds, hasRunningBackgroundTasks } = source.evaluate();
        sessions.push({
          sessionId: source.sessionId,
          hasRunningBackgroundTasks,
          holds: holds.filter((hold) =>
            this.#enabledCategories.has(hold.category),
          ),
        });
      }
    } catch {
      // Abandon the whole snapshot rather than publish a partial one: omitting
      // a live session would tell the daemon the child released it.
      return;
    }
    const snapshot: ActiveWorkSnapshotV1 = {
      v: ACTIVE_WORK_HEARTBEAT_VERSION,
      seq: ++this.#seq,
      sessions,
    };
    this.#tail = this.#tail
      .then(() =>
        this.#disposed
          ? undefined
          : this.send(
              ACTIVE_WORK_NOTIFICATION_METHOD,
              snapshot as unknown as Record<string, unknown>,
            ),
      )
      .catch(() => undefined);
  }
}
