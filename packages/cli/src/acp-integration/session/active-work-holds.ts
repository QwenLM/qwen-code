/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ActiveWorkHoldV1 } from '@qwen-code/acp-bridge/bridgeTypes';

export interface CollectActiveWorkHoldsOptions {
  includeDisposed?: boolean;
  includeScheduledTasks?: boolean;
  /**
   * When true, running background shells (`backgroundShellRegistry.hasRunningEntries()`)
   * do not hold conditional close, while queued/active shell completion
   * notifications (`kind === 'shell'` / `currentShellNotificationActive`) and
   * all non-shell holds still retain the session.
   */
  ignoreRunningBackgroundShells?: boolean;
}

export interface SessionActiveWorkHoldState {
  readonly sessionId: string;
  readonly disposed: boolean;
  readonly notificationQueue: ReadonlyArray<
    | { kind: 'agent' | 'workflow'; taskId: string }
    | { kind: 'shell' | 'monitor' | 'peer' }
  >;
  readonly activeNotificationAcceptances: ReadonlySet<string>;
  readonly currentAgentNotificationTaskId: string | null;
  readonly currentWorkflowNotificationTaskId: string | null;
  readonly currentShellNotificationActive: boolean;
  readonly mcpAppCallsSize: number;
  readonly cwdRestorePending: boolean;
  readonly historyMutationActive: boolean;
  readonly goalProcessing: boolean;
  readonly cronProcessing: boolean;
  readonly pendingCronChildren: number;
  readonly hasCronAbortController: boolean;
  readonly hasCronCompletion: boolean;
  readonly hasNotificationCompletion: boolean;
  readonly cronQueueLength: number;
  readonly config: {
    getBackgroundTaskRegistry(): {
      listUnfinalizedBackgroundAgentIds(): Iterable<string>;
    };
    getBackgroundShellRegistry(): {
      hasRunningEntries(): boolean;
    };
    getWorkflowRunRegistry(): {
      listStartingRunIds?: () => Iterable<string>;
      list(): Iterable<{ runId: string; status: string }>;
    };
    isCronEnabled?: () => boolean;
    getCronScheduler?: () =>
      | {
          disabled?: boolean;
          hasGatesInFlight?: (sessionId: string) => boolean;
        }
      | undefined;
  };
}

export function collectSessionActiveWorkHolds(
  state: SessionActiveWorkHoldState,
  options?: boolean | CollectActiveWorkHoldsOptions,
): ActiveWorkHoldV1[] {
  const includeDisposed =
    typeof options === 'boolean' ? options : options?.includeDisposed === true;
  const includeScheduledTasks =
    typeof options === 'object' && options.includeScheduledTasks === true;
  const ignoreRunningBackgroundShells =
    typeof options === 'object' &&
    options.ignoreRunningBackgroundShells === true;
  if (state.disposed && !includeDisposed) return [];

  const holds: ActiveWorkHoldV1[] = [];
  for (const agentId of state.config
    .getBackgroundTaskRegistry()
    .listUnfinalizedBackgroundAgentIds()) {
    holds.push({ category: 'agent', id: agentId });
  }
  const notificationIds = new Set<string>();
  for (const item of state.notificationQueue) {
    if (item.kind === 'agent' || item.kind === 'workflow') {
      notificationIds.add(item.taskId);
    }
  }
  for (const taskId of state.activeNotificationAcceptances) {
    notificationIds.add(taskId);
  }
  if (state.currentAgentNotificationTaskId !== null) {
    notificationIds.add(state.currentAgentNotificationTaskId);
  }
  if (state.currentWorkflowNotificationTaskId !== null) {
    notificationIds.add(state.currentWorkflowNotificationTaskId);
  }
  for (const taskId of notificationIds) {
    holds.push({ category: 'notification', id: taskId });
  }

  const shellActive =
    (!ignoreRunningBackgroundShells &&
      state.config.getBackgroundShellRegistry().hasRunningEntries()) ||
    state.notificationQueue.some((item) => item.kind === 'shell') ||
    state.currentShellNotificationActive;
  if (shellActive) {
    holds.push({ category: 'shell', id: 'background-shells' });
  }

  const workflowRegistry = state.config.getWorkflowRunRegistry();
  for (const runId of workflowRegistry.listStartingRunIds?.() ?? []) {
    holds.push({ category: 'workflow', id: runId });
  }
  for (const task of workflowRegistry.list()) {
    if (task.status === 'running' || task.status === 'pausing') {
      holds.push({ category: 'workflow', id: task.runId });
    }
  }

  if (
    state.mcpAppCallsSize > 0 ||
    state.cwdRestorePending ||
    state.historyMutationActive ||
    state.goalProcessing ||
    state.cronProcessing ||
    state.pendingCronChildren > 0 ||
    state.hasCronAbortController ||
    state.hasCronCompletion ||
    state.notificationQueue.some(
      (item) => item.kind === 'monitor' || item.kind === 'peer',
    ) ||
    (state.hasNotificationCompletion &&
      state.currentAgentNotificationTaskId === null &&
      state.currentWorkflowNotificationTaskId === null &&
      !state.currentShellNotificationActive)
  ) {
    holds.push({ category: 'session', id: 'session:active-turn' });
  }

  if (includeScheduledTasks && state.config.isCronEnabled?.() !== false) {
    const scheduler = state.config.getCronScheduler?.();
    const hasScheduledWork =
      state.cronQueueLength > 0 ||
      state.pendingCronChildren > 0 ||
      (scheduler !== undefined &&
        scheduler.disabled !== true &&
        Boolean(scheduler.hasGatesInFlight?.(state.sessionId)));
    if (hasScheduledWork) {
      holds.push({ category: 'session', id: 'scheduled-tasks' });
    }
  }
  return holds;
}
