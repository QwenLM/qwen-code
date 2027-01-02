/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sameSessionId } from '@qwen-code/qwen-code-core/utils/session-id.js';
import {
  MAX_RETAINED_SNAPSHOTS,
  snapshotArgsUnavailable,
  type WorkflowSnapshot,
} from '@qwen-code/qwen-code-core/agents/workflow-snapshot.js';
import type {
  SessionTasksResponseWithAnchor,
  WorkflowHistoryStorageAnchor,
} from '@qwen-code/acp-protocol/child/families/tasks.js';
import type {
  ServeSessionTaskStatus,
  ServeSessionTasksStatus,
  ServeSessionWorkflowTaskStatus,
} from '../status.js';

export type { SessionTasksResponseWithAnchor, WorkflowHistoryStorageAnchor };

export function stripWorkflowHistoryAnchor(
  status: SessionTasksResponseWithAnchor,
): {
  clean: ServeSessionTasksStatus;
  anchor: WorkflowHistoryStorageAnchor | undefined;
  deletedRunIds: readonly string[];
} {
  const rawAnchor = status.workflowHistoryAnchor;
  const anchor =
    rawAnchor === 'workspace' || rawAnchor === 'effective'
      ? rawAnchor
      : undefined;
  const rawDeleted = status.deletedWorkflowRunIds;
  const deletedRunIds = Array.isArray(rawDeleted)
    ? rawDeleted.filter((id): id is string => typeof id === 'string')
    : [];
  const hasAnchorKey = Object.hasOwn(status, 'workflowHistoryAnchor');
  const hasDeletedKey = Object.hasOwn(status, 'deletedWorkflowRunIds');
  if (!hasAnchorKey && !hasDeletedKey) {
    return { clean: status, anchor, deletedRunIds };
  }
  const {
    workflowHistoryAnchor: _omittedAnchor,
    deletedWorkflowRunIds: _omittedDeleted,
    ...clean
  } = status;
  return { clean, anchor, deletedRunIds };
}

/**
 * Turns the child's `sessionTasks` response into the caller-facing status,
 * reading persisted history daemon-locally when the child omitted it.
 */
export async function resolveSessionTasksStatus(params: {
  includeWorkflows: boolean;
  includeMonitorEvents?: boolean;
  request: (payload: {
    includeWorkflows: boolean;
    includeWorkflowHistory?: boolean;
    includeMonitorEvents?: boolean;
  }) => Promise<SessionTasksResponseWithAnchor>;
  readLocalWorkflowHistory:
    | ((p: {
        workspaceCwd: string;
        effectiveCwd: string;
        anchor: WorkflowHistoryStorageAnchor;
      }) => Promise<ServeSessionWorkflowTaskStatus[]>)
    | undefined;
  /** Read the request's captured entry after the round trip, reflecting an
   * in-place `session/cd`. A new entry registered under the same id must not
   * replace that request's workspace during close/recreation. */
  lookupEntry: () =>
    | { workspaceCwd?: string; effectiveCwd?: string }
    | undefined;
  fallbackCwd: string;
}): Promise<ServeSessionTasksStatus> {
  const omitWorkflowHistory =
    params.includeWorkflows && params.readLocalWorkflowHistory !== undefined;
  const monitorEventsPayload = params.includeMonitorEvents
    ? { includeMonitorEvents: true as const }
    : {};
  const raw = await params.request(
    omitWorkflowHistory
      ? {
          includeWorkflows: true,
          includeWorkflowHistory: false,
          ...monitorEventsPayload,
        }
      : { includeWorkflows: params.includeWorkflows, ...monitorEventsPayload },
  );
  const { clean, anchor, deletedRunIds } = stripWorkflowHistoryAnchor(raw);
  if (!omitWorkflowHistory || !anchor || !params.readLocalWorkflowHistory) {
    return scopeWorkflowCaptureTasks(clean);
  }
  const entry = params.lookupEntry();
  const persisted = await params.readLocalWorkflowHistory({
    workspaceCwd: entry?.workspaceCwd ?? params.fallbackCwd,
    effectiveCwd: entry?.effectiveCwd ?? params.fallbackCwd,
    anchor,
  });
  return mergeLocalWorkflowHistoryTasks(clean, persisted, deletedRunIds);
}

export function mergeLocalWorkflowHistoryTasks(
  status: ServeSessionTasksStatus,
  persistedHistory: readonly ServeSessionWorkflowTaskStatus[],
  deletedRunIds: readonly string[] = [],
): ServeSessionTasksStatus {
  const deletedSet = deletedRunIds.length > 0 ? new Set(deletedRunIds) : null;
  const nonHistoricalTasks: ServeSessionTaskStatus[] = [];
  const unpersistedHistorical: ServeSessionWorkflowTaskStatus[] = [];
  const liveWorkflowIds = new Set<string>();
  for (const task of status.tasks) {
    if (task.kind === 'workflow' && task.isHistorical === true) {
      if (!deletedSet?.has(task.id)) {
        unpersistedHistorical.push(task);
      }
    } else {
      nonHistoricalTasks.push(task);
      if (task.kind === 'workflow') {
        liveWorkflowIds.add(task.id);
      }
    }
  }
  const byRunId = new Map<string, ServeSessionWorkflowTaskStatus>();
  for (const snapshot of persistedHistory) {
    if (deletedSet?.has(snapshot.id)) continue;
    byRunId.set(snapshot.id, snapshot);
  }
  for (const snapshot of unpersistedHistorical) {
    if (!byRunId.has(snapshot.id)) {
      byRunId.set(snapshot.id, snapshot);
    }
  }
  const retainedHistory = [...byRunId.values()]
    .sort((a, b) => b.startTime - a.startTime)
    .slice(0, MAX_RETAINED_SNAPSHOTS)
    .filter((snapshot) => !liveWorkflowIds.has(snapshot.id));
  const mergedTasks = [...nonHistoricalTasks, ...retainedHistory].sort(
    (a, b) => a.startTime - b.startTime,
  );
  return scopeWorkflowCaptureTasks({ ...status, tasks: mergedTasks });
}

function scopeWorkflowCaptureTasks(
  status: ServeSessionTasksStatus,
): ServeSessionTasksStatus {
  return {
    ...status,
    tasks: status.tasks.map((task) =>
      task.kind === 'workflow'
        ? scopeWorkflowCapture(task, status.sessionId)
        : task,
    ),
  };
}

function optionalField<K extends string, V>(
  key: K,
  value: V | undefined,
): { [P in K]: V } | Record<string, never> {
  return value !== undefined
    ? ({ [key]: value } as { [P in K]: V })
    : ({} as Record<string, never>);
}

function plannedPhasesFromMeta(
  meta: WorkflowSnapshot['meta'] | undefined,
): ServeSessionWorkflowTaskStatus['plannedPhases'] {
  if (!meta?.phases?.length) return undefined;
  return meta.phases.map(({ title, detail }) =>
    detail === undefined ? { title } : { title, detail },
  );
}

// Serve shares serialized history by directory. Never mutate a cached row.
export function scopeWorkflowCapture(
  task: ServeSessionWorkflowTaskStatus,
  sessionId: string,
): ServeSessionWorkflowTaskStatus {
  if (!task.captureAvailable || sameSessionId(task.parentSessionId, sessionId))
    return task;
  const { captureAvailable: _omitted, ...rest } = task;
  return rest;
}

export function serializeWorkflowSnapshot(
  snapshot: WorkflowSnapshot,
  sessionId?: string,
): ServeSessionWorkflowTaskStatus {
  const end = snapshot.endTime ?? snapshot.startTime;
  return {
    kind: 'workflow',
    id: snapshot.runId,
    ...(snapshot.status === 'completed' &&
    sameSessionId(snapshot.parentSessionId, sessionId) &&
    !snapshot.workflowName &&
    snapshot.script?.trim()
      ? { captureAvailable: true as const }
      : {}),
    ...optionalField('parentSessionId', snapshot.parentSessionId),
    isHistorical: true,
    ...optionalField('argsOmitted', snapshot.argsOmitted),
    ...optionalField(
      'argsUnavailable',
      snapshotArgsUnavailable(snapshot) === undefined
        ? undefined
        : (true as const),
    ),
    ...optionalField('toolUseId', snapshot.toolUseId),
    ...optionalField('workflowName', snapshot.workflowName),
    ...optionalField(
      'sourceRef',
      snapshot.sourceRef && { ...snapshot.sourceRef },
    ),
    ...optionalField(
      'workflowCalls',
      snapshot.workflowCalls?.map((call) => ({ ...call })),
    ),
    ...optionalField('workflowCallsTruncated', snapshot.workflowCallsTruncated),
    ...optionalField('sourceRunId', snapshot.sourceRunId),
    ...optionalField('startMode', snapshot.startMode),
    label:
      snapshot.meta?.name ??
      snapshot.workflowName ??
      snapshot.description ??
      snapshot.runId,
    description:
      snapshot.meta?.description ?? snapshot.description ?? snapshot.runId,
    status: snapshot.status,
    startTime: snapshot.startTime,
    ...optionalField('endTime', snapshot.endTime),
    runtimeMs: Math.max(0, end - snapshot.startTime),
    isBackgrounded: false,
    currentPhase: snapshot.phases.at(-1) ?? null,
    phaseVisits: (snapshot.phaseVisits ?? []).map((visit) => ({ ...visit })),
    ...optionalField('plannedPhases', plannedPhasesFromMeta(snapshot.meta)),
    dispatches: (snapshot.dispatches ?? []).map((dispatch) => ({
      ...dispatch,
      dependsOn: [...dispatch.dependsOn],
    })),
    agentsDispatched: snapshot.agentsDispatched,
    agentsCompleted: snapshot.agentsCompleted,
    agentsRespawned: snapshot.agentsRespawned ?? 0,
    ...optionalField(
      'sizeWarning',
      snapshot.sizeWarning ? { ...snapshot.sizeWarning } : undefined,
    ),
    tokensSpent: snapshot.tokensSpent,
    tokenBudgetTotal: snapshot.tokenBudgetTotal,
    recentLogs: [...snapshot.recentLogs],
    ...optionalField(
      'events',
      snapshot.events?.map((event) => ({ ...event })),
    ),
    pendingApprovalCount: 0,
    ...optionalField('error', snapshot.error),
  };
}
