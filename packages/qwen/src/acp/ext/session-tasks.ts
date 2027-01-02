/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';
import { lstat } from 'node:fs/promises';
import { RequestError } from '@agentclientprotocol/sdk';
import { STATUS_SCHEMA_VERSION } from '@qwen-code/acp-protocol/child/families/context-status.js';
import type {
  ServeSessionAgentTaskStatus,
  ServeSessionMonitorTaskStatus,
  ServeSessionProcessTaskLifecycleStatus,
  ServeSessionScheduledTaskStatus,
  ServeSessionShellTaskRuntime,
  ServeSessionShellTaskStatus,
  ServeSessionTaskLifecycleStatus,
  ServeSessionTaskRuntimeStatus,
  ServeSessionTaskStatus,
  ServeSessionWorkflowTaskStatus,
  SessionTaskCancelParams,
  SessionTaskCancelResult,
  SessionTaskRuntimeParams,
  SessionTasksParams,
  SessionTasksResponseWithAnchor,
  VideoTaskSnapshot,
} from '@qwen-code/acp-protocol/child/families/tasks.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import {
  IN_PROCESS_TEAMMATE_TASK_TYPE,
  isAgentTask,
  isBashTask,
  isVideoGenTask,
  isWorkflowTask,
  listWorkflowRunSnapshots,
  nextCronRunMs,
  resolveWorkflowsEnabled,
  type AgentUnifiedTask,
  type BashUnifiedTask,
  type CronTask,
  type TaskRegistry,
  type TaskStatus,
  type UnifiedTask,
  type VideoGenUnifiedTask,
  type WebSocketMonitorTask,
  type WorkflowPhaseSeed,
  type WorkflowProgressItem,
  type WorkflowRunSnapshot,
  type WorkflowUnifiedTask,
} from '@qwen-code/core';
import {
  asWireRecord,
  type ProtocolHandler,
  type ProtocolHandlerEntry,
} from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';

const DEFAULT_OUTPUT_TAIL_BYTES = 8 * 1024;
const MAX_OUTPUT_TAIL_BYTES = 64 * 1024;
const MAX_RETAINED_WORKFLOW_SNAPSHOTS = 30;

export type SessionTaskLifecycleStatus = ServeSessionTaskLifecycleStatus;
export type SessionProcessTaskLifecycleStatus =
  ServeSessionProcessTaskLifecycleStatus;
export type CancelTaskKind = SessionTaskCancelParams['taskKind'];

export type SessionTasksMethod =
  | typeof SERVE_STATUS_EXT_METHODS.sessionTasks
  | typeof SERVE_STATUS_EXT_METHODS.sessionTaskRuntime
  | typeof SERVE_CONTROL_EXT_METHODS.sessionTaskCancel;

export interface CronWakeupDetails {
  readonly scheduledAt: number;
  readonly prompt: string;
}

export interface SessionCronManagerLike {
  readonly tasks?: { remove(ids: string[]): number };
  getSessionTasks(): CronTask[];
  getWakeupDetails(): CronWakeupDetails | null;
  removeTasks(ids: string[], dir?: string): Promise<void>;
  cancelWakeup(): boolean;
  listTasks?(dir?: string): Promise<CronTask[]>;
}

export interface SessionTasksHost {
  isLive(sessionId: string): boolean;
  getTaskRegistry(sessionId: string): TaskRegistry | undefined;
  getCronManager(sessionId: string): SessionCronManagerLike | undefined;
  getWorkspaceCwd(sessionId: string): string;
  getProjectRoot(sessionId: string): string;
  getLiveTranscriptPath?(sessionId: string): string | undefined;
  isTrusted(workspaceCwd: string): boolean;
  isWorkflowsEnabled?(): boolean;
  isWorkflowToolAvailable?(sessionId: string): boolean;
  listWorkflowRunSnapshots?(
    projectRoot: string,
    sessionId: string,
    transcriptPath?: string,
  ): Promise<WorkflowRunSnapshot[]>;
  stopTask(
    sessionId: string,
    taskId: string,
  ): Promise<{ afterResponseSent?: () => void } | void>;
  isDurableScheduledTask?(sessionId: string, taskId: string): Promise<boolean>;
  now?(): number;
}

interface WakeupTimestampCacheEntry {
  scheduledAt: number;
  prompt: string;
  createdAt: number;
}

export function wakeupTaskIdForSession(sessionId: string): string {
  return `wakeup:${sessionId}`;
}

export function mapTaskLifecycleStatus(
  status: TaskStatus,
): SessionTaskLifecycleStatus {
  switch (status) {
    case 'pending':
    case 'running':
      return 'running';
    case 'paused':
      return 'paused';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'killed':
      return 'cancelled';
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

export function mapProcessTaskLifecycleStatus(
  status: TaskStatus,
): SessionProcessTaskLifecycleStatus {
  switch (status) {
    case 'pending':
    case 'running':
    case 'paused':
      return 'running';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'killed':
      return 'cancelled';
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

function computeRuntimeMs(
  startTime: number,
  endTime: number | undefined,
  now: number,
): number {
  return Math.max(0, (endTime ?? now) - startTime);
}

function isMonitorTask(
  task: UnifiedTask,
): task is (BashUnifiedTask & { kind: 'monitor' }) | WebSocketMonitorTask {
  return (
    task.type === 'monitor_ws' ||
    (task.type === 'local_bash' && task.kind === 'monitor')
  );
}

function isShellTask(task: UnifiedTask): task is BashUnifiedTask {
  return isBashTask(task) && task.kind !== 'monitor';
}

function belongsToSession(task: UnifiedTask, sessionId: string): boolean {
  return (
    task.sessionId === undefined ||
    normalizeSessionId(task.sessionId) === sessionId
  );
}

function buildAgentTaskLabel(task: AgentUnifiedTask): string {
  if (task.agentName && task.agentName !== task.agentType) {
    return task.agentName;
  }
  if (task.agentType && task.description) {
    return `${task.agentType}: ${task.description}`;
  }
  return task.description || task.agentName || task.agentType;
}

export interface AgentTaskLineage {
  readonly parentName?: string;
  readonly depth?: number;
}

export function projectAgentTask(
  task: AgentUnifiedTask,
  now: number,
  lineage?: AgentTaskLineage,
): ServeSessionAgentTaskStatus {
  const runtimeMs = computeRuntimeMs(task.startTime, task.endTime, now);
  const activityTimestamp = task.endTime ?? task.startTime;
  const recentActivities = task.progress?.recentActivity
    ?.filter((item) =>
      Boolean(item.displayName || item.description || item.content),
    )
    .map((item) => ({
      name: item.displayName || item.type,
      description: item.description || item.content,
      at: activityTimestamp,
    }));

  return {
    kind: 'agent',
    id: task.agentId || task.id,
    label: buildAgentTaskLabel(task),
    description: task.description,
    status: mapTaskLifecycleStatus(task.status),
    startTime: task.startTime,
    ...(task.endTime !== undefined ? { endTime: task.endTime } : {}),
    runtimeMs,
    ...(task.outputPath ? { outputFile: task.outputPath } : {}),
    ...(task.agentType ? { subagentType: task.agentType } : {}),
    isBackgrounded: task.isBackgrounded,
    isIdle: task.type === IN_PROCESS_TEAMMATE_TASK_TYPE && task.isIdle === true,
    ...(task.ownerAgentId ? { parentAgentId: task.ownerAgentId } : {}),
    ...(lineage?.parentName ? { parentName: lineage.parentName } : {}),
    ...(lineage?.depth !== undefined && lineage.depth > 0
      ? { depth: lineage.depth }
      : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(task.progress?.toolUseCount !== undefined
      ? {
          stats: {
            totalTokens: 0,
            toolUses: task.progress.toolUseCount,
            durationMs: runtimeMs,
          },
        }
      : {}),
    ...(recentActivities && recentActivities.length > 0
      ? { recentActivities }
      : {}),
    ...(task.prompt ? { prompt: task.prompt } : {}),
    ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
  };
}

export function projectShellTask(
  task: BashUnifiedTask,
  cwd: string,
  now: number,
): ServeSessionShellTaskStatus {
  return {
    kind: 'shell',
    isBackgrounded: task.isBackgrounded,
    id: task.id,
    label: task.description || task.command,
    description: task.description,
    status: mapProcessTaskLifecycleStatus(task.status),
    startTime: task.startTime,
    ...(task.endTime !== undefined ? { endTime: task.endTime } : {}),
    runtimeMs: computeRuntimeMs(task.startTime, task.endTime, now),
    ...(task.outputPath ? { outputFile: task.outputPath } : {}),
    command: task.command,
    cwd,
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(task.terminationError ? { error: task.terminationError } : {}),
    ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
  };
}

export function projectMonitorTask(
  task: (BashUnifiedTask & { kind: 'monitor' }) | WebSocketMonitorTask,
  cwd: string | undefined,
  now: number,
): ServeSessionMonitorTaskStatus {
  const isBashMonitor = task.type === 'local_bash';
  return {
    kind: 'monitor',
    id: task.id,
    label: task.description,
    description: task.description,
    status: mapProcessTaskLifecycleStatus(task.status),
    startTime: task.startTime,
    ...(task.endTime !== undefined ? { endTime: task.endTime } : {}),
    runtimeMs: computeRuntimeMs(task.startTime, task.endTime, now),
    command: isBashMonitor ? task.command : task.description,
    ...(isBashMonitor && cwd ? { cwd } : {}),
    eventCount: 0,
    lastEventTime: task.endTime ?? task.startTime,
    droppedLines: 0,
    ...(isBashMonitor && task.exitCode !== undefined
      ? { exitCode: task.exitCode }
      : {}),
    ...(isBashMonitor && task.terminationError
      ? { error: task.terminationError }
      : {}),
    ...(task.ownerAgentId ? { ownerAgentId: task.ownerAgentId } : {}),
    ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
  };
}

function summarizeWorkflowProgress(
  progress: readonly WorkflowProgressItem[],
  seededPhases?: readonly WorkflowPhaseSeed[],
): {
  currentPhase: string | null;
  agentsObserved: number;
  agentsCompleted: number;
} {
  const seededTitles = new Set(
    (seededPhases ?? []).map((phase) => phase.title),
  );
  const seenPhaseTitles = new Set<string>();
  let latestAgentPhase: string | null = null;
  let latestNonSeededPhase: string | null = null;
  let latestAnyPhase: string | null = null;
  const agentStateByIndex = new Map<
    number,
    Extract<WorkflowProgressItem, { type: 'workflow_agent' }>['state']
  >();
  for (const item of progress) {
    if (item.type === 'workflow_phase') {
      seenPhaseTitles.add(item.title);
      latestAnyPhase = item.title;
      if (!seededTitles.has(item.title)) {
        latestNonSeededPhase = item.title;
      }
    } else if (item.type === 'workflow_agent') {
      agentStateByIndex.set(item.index, item.state);
      if (item.phaseTitle) {
        latestAgentPhase = item.phaseTitle;
      }
    }
  }
  let agentsCompleted = 0;
  for (const state of agentStateByIndex.values()) {
    if (state === 'done' || state === 'error' || state === 'skipped') {
      agentsCompleted += 1;
    }
  }
  const allSeededEmitted =
    seededTitles.size > 1 &&
    [...seededTitles].every((title) => seenPhaseTitles.has(title));
  const currentPhase =
    latestAgentPhase ??
    latestNonSeededPhase ??
    (allSeededEmitted ? null : latestAnyPhase);
  return {
    currentPhase,
    agentsObserved: agentStateByIndex.size,
    agentsCompleted,
  };
}

function projectPlannedPhases(
  phases: readonly WorkflowPhaseSeed[] | undefined,
): Array<{ title: string; detail?: string }> | undefined {
  if (!phases || phases.length === 0) return undefined;
  return phases.map(({ title, detail }) =>
    detail === undefined ? { title } : { title, detail },
  );
}

export function projectWorkflowTask(
  task: WorkflowUnifiedTask,
  sessionId: string,
  now: number,
): ServeSessionWorkflowTaskStatus {
  const id = task.workflowRunId || task.publicId || task.id;
  const summary = summarizeWorkflowProgress(task.progress, task.phases);
  const plannedPhases = projectPlannedPhases(task.phases);
  return {
    kind: 'workflow',
    id,
    parentSessionId: task.sessionId ?? sessionId,
    ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
    ...(task.workflowName ? { workflowName: task.workflowName } : {}),
    label: task.title || task.workflowName || task.description || id,
    description: task.description,
    status: mapTaskLifecycleStatus(task.status),
    startTime: task.startTime,
    ...(task.endTime !== undefined ? { endTime: task.endTime } : {}),
    runtimeMs: computeRuntimeMs(task.startTime, task.endTime, now),
    ...(task.outputPath ? { outputFile: task.outputPath } : {}),
    isBackgrounded: true,
    currentPhase: summary.currentPhase,
    // Keep required wire arrays/defaults non-null so Web Shell's
    // WorkflowExecutionView can render without legacy dispatch/visit graphs.
    phaseVisits: [],
    ...(plannedPhases ? { plannedPhases } : {}),
    dispatches: [],
    agentsDispatched: Math.max(task.agentCount, summary.agentsObserved),
    agentsCompleted: summary.agentsCompleted,
    tokensSpent: task.totalTokens,
    tokenBudgetTotal: null,
    recentLogs: [...task.logs],
    pendingApprovalCount: 0,
    ...(task.error ? { error: task.error } : {}),
  };
}

export function projectWorkflowRunSnapshot(
  snapshot: WorkflowRunSnapshot,
  sessionId: string,
): ServeSessionWorkflowTaskStatus {
  const summary = summarizeWorkflowProgress(snapshot.progress, snapshot.phases);
  const plannedPhases = projectPlannedPhases(snapshot.phases);
  return {
    kind: 'workflow',
    id: snapshot.runId,
    parentSessionId: snapshot.sessionId || sessionId,
    isHistorical: true,
    argsUnavailable: true,
    ...(snapshot.workflowName ? { workflowName: snapshot.workflowName } : {}),
    label:
      snapshot.title ||
      snapshot.workflowName ||
      snapshot.summary ||
      snapshot.runId,
    description: snapshot.summary || snapshot.workflowName || snapshot.runId,
    status: mapTaskLifecycleStatus(snapshot.status),
    startTime: snapshot.startTime,
    endTime: snapshot.endTime,
    runtimeMs: computeRuntimeMs(
      snapshot.startTime,
      snapshot.endTime,
      snapshot.endTime,
    ),
    ...(snapshot.outputPath ? { outputFile: snapshot.outputPath } : {}),
    isBackgrounded: false,
    currentPhase: summary.currentPhase,
    phaseVisits: [],
    ...(plannedPhases ? { plannedPhases } : {}),
    dispatches: [],
    agentsDispatched: Math.max(snapshot.agentCount, summary.agentsObserved),
    agentsCompleted: summary.agentsCompleted,
    tokensSpent: snapshot.totalTokens,
    tokenBudgetTotal: null,
    recentLogs: [...snapshot.logs],
    pendingApprovalCount: 0,
    ...(snapshot.error ? { error: snapshot.error } : {}),
  };
}

export function projectVideoTask(
  task: VideoGenUnifiedTask,
  sessionId: string,
): VideoTaskSnapshot {
  const phase =
    task.status === 'completed'
      ? 'completed'
      : task.status === 'failed' || task.status === 'killed'
        ? 'failed'
        : task.serverStatus === 'queued'
          ? 'queued'
          : 'running';
  const active = task.status === 'pending' || task.status === 'running';
  return {
    taskId: task.id,
    toolCallId: task.toolUseId ?? '',
    sessionId: task.sessionId ?? sessionId,
    operation: task.description || task.prompt,
    createdAt: task.startTime,
    phase,
    ...(task.error ? { error: task.error } : {}),
    active,
    canRetry: false,
    outputs: task.filePath
      ? [{ role: 'video', state: 'saved', workspacePath: task.filePath }]
      : [],
  };
}

export function projectCronTask(
  task: CronTask,
  now: number,
): ServeSessionScheduledTaskStatus {
  const rawAnchor =
    task.recurring === true
      ? (task.lastFiredAt ?? task.createdAt)
      : task.createdAt;
  const anchor = Number.isFinite(rawAnchor) ? rawAnchor : now;
  return {
    id: task.id,
    source: 'cron',
    cronExpr: task.cron,
    prompt: task.prompt,
    recurring: task.recurring === true,
    createdAt: task.createdAt,
    expiresAt:
      typeof task.expiresAt === 'number' && Number.isFinite(task.expiresAt)
        ? task.expiresAt
        : null,
    lastFiredAt:
      typeof task.lastFiredAt === 'number' && Number.isFinite(task.lastFiredAt)
        ? task.lastFiredAt
        : null,
    nextRunAt: nextCronRunMs(task.cron, anchor),
    enabled: true,
  };
}

export function projectWakeupTask(
  sessionId: string,
  wakeup: CronWakeupDetails,
  createdAt: number,
): ServeSessionScheduledTaskStatus {
  return {
    id: wakeupTaskIdForSession(sessionId),
    source: 'wakeup',
    cronExpr: '@wakeup',
    prompt: wakeup.prompt,
    recurring: false,
    createdAt,
    expiresAt: null,
    lastFiredAt: null,
    nextRunAt: wakeup.scheduledAt,
    enabled: true,
  };
}

function isBidiControlChar(code: number): boolean {
  return (
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

export function stripOutputControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += text[i];
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      continue;
    }
    if (isBidiControlChar(code)) continue;
    out += text[i];
  }
  return out;
}

function decodeTailSlice(
  buffer: Buffer,
  truncated: boolean,
): { text: string; truncated: boolean } | undefined {
  let sliceOffset = 0;
  if (truncated) {
    while (
      sliceOffset < buffer.byteLength &&
      (buffer[sliceOffset]! & 0xc0) === 0x80
    ) {
      sliceOffset += 1;
    }
  }
  const text = stripOutputControlChars(
    buffer.subarray(sliceOffset).toString('utf8'),
  ).trimEnd();
  if (!text) return undefined;
  return { text, truncated };
}

export function sliceBufferTail(
  buffer: Buffer,
  maxBytes: number,
): { text: string; truncated: boolean } | undefined {
  if (buffer.byteLength <= 0) return undefined;
  const start = Math.max(0, buffer.byteLength - maxBytes);
  return decodeTailSlice(buffer.subarray(start), start > 0);
}

function clampTailBytes(tailBytes: number | undefined): number {
  if (tailBytes === undefined) return DEFAULT_OUTPUT_TAIL_BYTES;
  return Math.min(MAX_OUTPUT_TAIL_BYTES, Math.max(1, Math.floor(tailBytes)));
}

export function openReadOnlyNoFollow(
  filePath: string,
  noFollowFlag: number | null = fsConstants.O_NOFOLLOW ?? null,
): number {
  const baseFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  if (typeof noFollowFlag === 'number') {
    return openSync(filePath, baseFlags | noFollowFlag);
  }

  // Compensate for platforms without O_NOFOLLOW (Windows) with an
  // lstat -> open -> fstat dev/ino identity check so a planted symlink or
  // swap race cannot be followed silently.
  const before = lstatSync(filePath, { bigint: true });
  if (before.isSymbolicLink()) {
    const err = new Error(
      `Refusing to open '${filePath}' without a no-follow guarantee: symlink`,
    ) as NodeJS.ErrnoException;
    err.code = 'ELOOP';
    throw err;
  }
  const fd = openSync(filePath, baseFlags);
  try {
    const after = fstatSync(fd, { bigint: true });
    if (before.ino === 0n || after.ino === 0n) {
      const err = new Error(
        `Refusing to open '${filePath}' without a verifiable inode identity`,
      ) as NodeJS.ErrnoException;
      err.code = 'EUNVERIFIABLE';
      throw err;
    }
    if (before.dev !== after.dev || before.ino !== after.ino) {
      const err = new Error(
        `Refusing to open '${filePath}': file identity changed during open`,
      ) as NodeJS.ErrnoException;
      err.code = 'ELOOP';
      throw err;
    }
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Best-effort descriptor close before rethrowing.
    }
    throw error;
  }
  return fd;
}

function readOutputFileTail(
  outputPath: string,
  maxBytes: number,
  now: number,
):
  | {
      bytes: number;
      modifiedAt: number;
      ageMs: number;
      tail?: { text: string; truncated: boolean };
    }
  | { error: string }
  | undefined {
  let fd: number | undefined;
  try {
    fd = openReadOnlyNoFollow(outputPath);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const base = {
      bytes: stat.size,
      modifiedAt: stat.mtimeMs,
      ageMs: Math.max(0, Math.floor(now - stat.mtimeMs)),
    };
    if (stat.size <= 0) return base;

    const length = Math.min(stat.size, maxBytes);
    const start = stat.size - length;
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buffer, 0, length, start);
    const tail = decodeTailSlice(buffer.subarray(0, bytesRead), start > 0);
    return tail ? { ...base, tail } : base;
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort descriptor close.
      }
    }
  }
}

export async function readShellTaskRuntime(
  task: BashUnifiedTask,
  now: number,
  options?: { tailBytes?: number },
): Promise<ServeSessionShellTaskRuntime> {
  const maxBytes = clampTailBytes(options?.tailBytes);
  const runtime: ServeSessionShellTaskRuntime = {};
  let hasDiskFile = false;

  if (task.outputPath) {
    try {
      const stat = await lstat(task.outputPath);
      if (stat.isFile()) {
        hasDiskFile = true;
        runtime.outputBytes = stat.size;
        runtime.outputModifiedAt = stat.mtimeMs;
        runtime.outputAgeMs = Math.max(0, Math.floor(now - stat.mtimeMs));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        runtime.outputError =
          error instanceof Error ? error.message : String(error);
      }
    }

    if (hasDiskFile) {
      const read = readOutputFileTail(task.outputPath, maxBytes, now);
      if (read) {
        if ('error' in read) {
          runtime.outputError ??= read.error;
        } else {
          runtime.outputBytes = read.bytes;
          runtime.outputModifiedAt = read.modifiedAt;
          runtime.outputAgeMs = read.ageMs;
          if (read.tail) {
            runtime.outputTail = read.tail.text;
            if (read.tail.truncated) runtime.outputTailTruncated = true;
          }
        }
      }
    }
  }

  const canFallbackToMemory =
    runtime.outputError === undefined &&
    (!hasDiskFile || runtime.outputBytes === 0);
  if (
    canFallbackToMemory &&
    runtime.outputTail === undefined &&
    task.output.length > 0
  ) {
    runtime.outputBytes = Buffer.byteLength(task.output, 'utf8');
    // Each UTF-16 code unit encodes to at least 1 UTF-8 byte, so slicing the
    // last (maxBytes + 1) code units preserves at least maxBytes of UTF-8 tail
    // without allocating a multi-megabyte Buffer on every poll.
    const suffixStart = Math.max(0, task.output.length - (maxBytes + 1));
    let suffix = suffixStart > 0 ? task.output.slice(suffixStart) : task.output;
    if (suffixStart > 0 && suffix.length > 0) {
      const firstCode = suffix.charCodeAt(0);
      if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
        suffix = suffix.slice(1);
      }
    }
    const tail = sliceBufferTail(Buffer.from(suffix, 'utf8'), maxBytes);
    if (tail) {
      runtime.outputTail = tail.text;
      if (tail.truncated || suffixStart > 0) {
        runtime.outputTailTruncated = true;
      }
    }
  }

  return runtime;
}

function findRegistryTaskByKind(
  registry: TaskRegistry,
  sessionId: string,
  taskId: string,
  taskKind: Exclude<CancelTaskKind, 'cron'>,
): UnifiedTask | undefined {
  const matchesKind = (task: UnifiedTask): boolean => {
    switch (taskKind) {
      case 'agent':
        return isAgentTask(task);
      case 'shell':
        return isShellTask(task);
      case 'monitor':
        return isMonitorTask(task);
      case 'workflow':
        return isWorkflowTask(task);
      default: {
        const exhaustive: never = taskKind;
        return exhaustive;
      }
    }
  };

  const directById = registry.get(taskId);
  if (
    directById &&
    belongsToSession(directById, sessionId) &&
    matchesKind(directById)
  ) {
    return directById;
  }

  const all = registry.all();
  if (taskKind === 'agent') {
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const task = all[i]!;
      if (
        belongsToSession(task, sessionId) &&
        isAgentTask(task) &&
        task.agentId === taskId
      ) {
        return task;
      }
    }
  }

  const directByPublicId = registry.getByPublicId(taskId);
  if (
    directByPublicId &&
    belongsToSession(directByPublicId, sessionId) &&
    matchesKind(directByPublicId)
  ) {
    return directByPublicId;
  }

  for (let i = all.length - 1; i >= 0; i -= 1) {
    const task = all[i]!;
    if (!belongsToSession(task, sessionId) || !matchesKind(task)) continue;
    if (task.publicId === taskId || task.id === taskId) return task;
    if (taskKind === 'workflow' && isWorkflowTask(task)) {
      if (task.workflowRunId === taskId) return task;
    }
    if (taskKind === 'agent' && isAgentTask(task)) {
      if (task.agentId === taskId || task.agentName === taskId) return task;
    }
  }
  return undefined;
}

function requireLiveSessionId(
  params: Record<string, unknown>,
  host: SessionTasksHost,
): string {
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }
  return sessionId;
}

function isWorkflowAllowedForSession(
  host: SessionTasksHost,
  sessionId: string,
): boolean {
  const enabled = host.isWorkflowsEnabled
    ? host.isWorkflowsEnabled()
    : process.env['QWEN_CODE_DISABLE_WORKFLOWS'] !== '1' &&
      resolveWorkflowsEnabled();
  if (!enabled) return false;
  if (host.isWorkflowToolAvailable?.(sessionId) === false) return false;
  const cwd = host.getWorkspaceCwd(sessionId);
  if (!host.isTrusted(cwd)) return false;
  const projectRoot = host.getProjectRoot(sessionId);
  return projectRoot === cwd || host.isTrusted(projectRoot);
}

function resolveAgentLineage(
  task: AgentUnifiedTask,
  agentById: ReadonlyMap<string, AgentUnifiedTask>,
): AgentTaskLineage | undefined {
  if (!task.ownerAgentId) return undefined;
  const parent = agentById.get(task.ownerAgentId);
  const parentName = parent
    ? parent.agentName || parent.agentType || parent.description
    : undefined;
  let depth = 1;
  let cursor = parent;
  const visited = new Set<string>([task.agentId, task.ownerAgentId]);
  while (cursor?.ownerAgentId) {
    if (visited.has(cursor.ownerAgentId)) break;
    visited.add(cursor.ownerAgentId);
    depth += 1;
    cursor = agentById.get(cursor.ownerAgentId);
  }
  return {
    ...(parentName ? { parentName } : {}),
    depth,
  };
}

export interface SessionTaskController {
  handlers(): readonly [
    ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.sessionTasks>,
    ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.sessionTaskRuntime>,
    ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.sessionTaskCancel>,
  ];
  cleanupSession(sessionId: string): void;
}

export function createSessionTaskController(
  host: SessionTasksHost,
): SessionTaskController {
  const wakeupFirstSeen = new Map<string, WakeupTimestampCacheEntry>();
  const getNow = () => host.now?.() ?? Date.now();

  const resolveWakeupCreatedAt = (
    sessionId: string,
    wakeup: CronWakeupDetails,
    now: number,
  ): number => {
    const existing = wakeupFirstSeen.get(sessionId);
    if (
      existing &&
      existing.scheduledAt === wakeup.scheduledAt &&
      existing.prompt === wakeup.prompt
    ) {
      return existing.createdAt;
    }
    const createdAt = Math.min(now, wakeup.scheduledAt);
    wakeupFirstSeen.set(sessionId, {
      scheduledAt: wakeup.scheduledAt,
      prompt: wakeup.prompt,
      createdAt,
    });
    return createdAt;
  };

  const handleSessionTasks: ProtocolHandler<
    typeof SERVE_STATUS_EXT_METHODS.sessionTasks
  > = async (
    params: SessionTasksParams,
  ): Promise<SessionTasksResponseWithAnchor> => {
    const raw = asWireRecord(params);
    const sessionId = requireLiveSessionId(raw, host);
    const now = getNow();
    const cwd = host.getWorkspaceCwd(sessionId);
    const includeWorkflows =
      raw['includeWorkflows'] === true &&
      isWorkflowAllowedForSession(host, sessionId);
    const registry = host.getTaskRegistry(sessionId);
    const rawTasks = (registry?.all() ?? []).filter((task) =>
      belongsToSession(task, sessionId),
    );

    const tasks: ServeSessionTaskStatus[] = [];
    const videoTasks: VideoTaskSnapshot[] = [];
    const liveWorkflowRunIds = new Set<string>();
    const agentById = new Map<string, AgentUnifiedTask>();
    for (const task of rawTasks) {
      if (isAgentTask(task) && task.agentId) {
        agentById.set(task.agentId, task);
      }
    }

    for (const task of rawTasks) {
      if (isAgentTask(task)) {
        tasks.push(
          projectAgentTask(task, now, resolveAgentLineage(task, agentById)),
        );
      } else if (isShellTask(task)) {
        tasks.push(projectShellTask(task, cwd, now));
      } else if (isMonitorTask(task)) {
        tasks.push(projectMonitorTask(task, cwd, now));
      } else if (isWorkflowTask(task)) {
        if (!includeWorkflows) continue;
        const projected = projectWorkflowTask(task, sessionId, now);
        liveWorkflowRunIds.add(projected.id);
        tasks.push(projected);
      } else if (isVideoGenTask(task)) {
        videoTasks.push(projectVideoTask(task, sessionId));
      }
    }

    if (includeWorkflows) {
      const readSnapshots =
        host.listWorkflowRunSnapshots ?? listWorkflowRunSnapshots;
      try {
        const snapshots = await readSnapshots(
          host.getProjectRoot(sessionId),
          sessionId,
          host.getLiveTranscriptPath?.(sessionId),
        );
        const retained = [...snapshots]
          .sort((a, b) => b.startTime - a.startTime)
          .filter((snapshot) => !liveWorkflowRunIds.has(snapshot.runId))
          .slice(0, MAX_RETAINED_WORKFLOW_SNAPSHOTS);
        for (const snapshot of retained) {
          tasks.push(projectWorkflowRunSnapshot(snapshot, sessionId));
        }
      } catch {
        // Best-effort: unreadable history directory must not fail the tasks poll.
      }
    }

    tasks.sort((a, b) => a.startTime - b.startTime);

    const scheduledTasks: ServeSessionScheduledTaskStatus[] = [];
    const cronManager = host.getCronManager(sessionId);
    if (cronManager) {
      for (const cronTask of cronManager.getSessionTasks()) {
        scheduledTasks.push(projectCronTask(cronTask, now));
      }
      const wakeup = cronManager.getWakeupDetails();
      if (wakeup) {
        scheduledTasks.push(
          projectWakeupTask(
            sessionId,
            wakeup,
            resolveWakeupCreatedAt(sessionId, wakeup, now),
          ),
        );
      } else {
        wakeupFirstSeen.delete(sessionId);
      }
    }
    scheduledTasks.sort((a, b) => a.createdAt - b.createdAt);

    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      now,
      tasks,
      ...(videoTasks.length > 0 ? { videoTasks } : {}),
      scheduledTasks,
    };
  };

  const handleSessionTaskRuntime: ProtocolHandler<
    typeof SERVE_STATUS_EXT_METHODS.sessionTaskRuntime
  > = async (
    params: SessionTaskRuntimeParams,
  ): Promise<ServeSessionTaskRuntimeStatus> => {
    const raw = asWireRecord(params);
    const rawSessionId = raw['sessionId'];
    const rawTaskId = raw['taskId'];
    if (
      typeof rawSessionId !== 'string' ||
      rawSessionId.length === 0 ||
      typeof rawTaskId !== 'string' ||
      rawTaskId.length === 0
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing sessionId/taskId',
      );
    }
    const tailBytes = raw['tailBytes'];
    if (
      tailBytes !== undefined &&
      (typeof tailBytes !== 'number' ||
        !Number.isSafeInteger(tailBytes) ||
        tailBytes <= 0)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`tailBytes` must be a positive integer',
      );
    }
    const sessionId = normalizeSessionId(rawSessionId);
    if (!host.isLive(sessionId)) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found: ${sessionId}`,
      );
    }

    const registry = host.getTaskRegistry(sessionId);
    const task = registry
      ? findRegistryTaskByKind(registry, sessionId, rawTaskId, 'shell')
      : undefined;
    if (!task || !isShellTask(task)) {
      return {
        v: STATUS_SCHEMA_VERSION,
        sessionId,
        taskId: rawTaskId,
        runtime: null,
      };
    }

    const runtime = await readShellTaskRuntime(
      task,
      getNow(),
      tailBytes !== undefined ? { tailBytes } : undefined,
    );
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      taskId: rawTaskId,
      runtime,
    };
  };

  const handleSessionTaskCancel: ProtocolHandler<
    typeof SERVE_CONTROL_EXT_METHODS.sessionTaskCancel
  > = async (
    params: SessionTaskCancelParams,
  ): Promise<SessionTaskCancelResult> => {
    const raw = asWireRecord(params);
    const rawSessionId = raw['sessionId'];
    if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing sessionId',
      );
    }
    const taskId = raw['taskId'];
    if (typeof taskId !== 'string' || taskId.length === 0) {
      throw RequestError.invalidParams(undefined, 'Invalid or missing taskId');
    }
    const source = raw['source'];
    if (source !== undefined && source !== 'cron' && source !== 'wakeup') {
      throw RequestError.invalidParams(
        undefined,
        'source must be "cron" or "wakeup"',
      );
    }
    const taskKind = raw['taskKind'];
    if (
      taskKind !== 'agent' &&
      taskKind !== 'shell' &&
      taskKind !== 'monitor' &&
      taskKind !== 'workflow' &&
      taskKind !== 'cron'
    ) {
      throw RequestError.invalidParams(
        undefined,
        'taskKind must be "agent", "shell", "monitor", "workflow", or "cron"',
      );
    }
    if (taskKind !== 'cron' && source !== undefined) {
      throw RequestError.invalidParams(
        undefined,
        'source is valid only for taskKind "cron"',
      );
    }
    const sessionId = normalizeSessionId(rawSessionId);
    if (!host.isLive(sessionId)) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found: ${sessionId}`,
      );
    }

    if (taskKind === 'cron') {
      const cronManager = host.getCronManager(sessionId);
      if (!cronManager) {
        return { cancelled: false, reason: 'disabled' };
      }
      const expectedWakeupId = wakeupTaskIdForSession(sessionId);
      const wakeup = cronManager.getWakeupDetails();
      const matchesWakeup =
        wakeup !== null &&
        taskId === expectedWakeupId &&
        (source === 'wakeup' || source === undefined);
      if (matchesWakeup) {
        const cancelled = cronManager.cancelWakeup();
        if (cancelled) wakeupFirstSeen.delete(sessionId);
        return { cancelled };
      }
      if (source === 'wakeup') {
        return { cancelled: false, reason: 'not_found' };
      }
      const sessionCron = cronManager
        .getSessionTasks()
        .find((item) => item.id === taskId);
      if (sessionCron) {
        if (cronManager.tasks) {
          const removed = cronManager.tasks.remove([taskId]);
          return removed > 0
            ? { cancelled: true }
            : { cancelled: false, reason: 'not_found' };
        }
        await cronManager.removeTasks([taskId]);
        return { cancelled: true };
      }
      if (host.isDurableScheduledTask) {
        if (await host.isDurableScheduledTask(sessionId, taskId)) {
          return { cancelled: false, reason: 'not_session_scoped' };
        }
      }
      if (cronManager.listTasks) {
        try {
          const allTasks = await cronManager.listTasks();
          const durableTask = allTasks.find(
            (item) => item.id === taskId && item.durable !== false,
          );
          if (durableTask) {
            return { cancelled: false, reason: 'not_session_scoped' };
          }
        } catch {
          // Ignore durable lookup failure and report not_found.
        }
      }
      return { cancelled: false, reason: 'not_found' };
    }

    if (
      taskKind === 'workflow' &&
      !isWorkflowAllowedForSession(host, sessionId)
    ) {
      return { cancelled: false, reason: 'disabled' };
    }

    const registry = host.getTaskRegistry(sessionId);
    const task = registry
      ? findRegistryTaskByKind(registry, sessionId, taskId, taskKind)
      : undefined;
    if (!task) {
      return { cancelled: false, reason: 'not_found' };
    }

    const currentStatus =
      taskKind === 'shell' || taskKind === 'monitor'
        ? mapProcessTaskLifecycleStatus(task.status)
        : mapTaskLifecycleStatus(task.status);
    const parkedAgent =
      task.type === 'local_agent' &&
      registry?.isWaitingForBackgroundShell?.(task) === true;
    if (task.status !== 'running' && !parkedAgent) {
      return { cancelled: false, reason: 'not_running', status: currentStatus };
    }

    const publicIdResolvesToTask =
      task.publicId !== undefined &&
      registry?.getByPublicId(task.publicId)?.id === task.id;
    const stopTargetId = publicIdResolvesToTask ? task.publicId! : task.id;
    const stopResult = await host.stopTask(sessionId, stopTargetId);
    // ACP extMethod returns a plain JSON-RPC result rather than a framed
    // ThreadManager response, so flushing queued task control events here is
    // safe and ensures the client observes the stopped state promptly.
    stopResult?.afterResponseSent?.();

    const updated = registry?.get(task.id);
    if (
      updated &&
      (updated.status === 'completed' || updated.status === 'failed')
    ) {
      const settledStatus =
        taskKind === 'shell' || taskKind === 'monitor'
          ? mapProcessTaskLifecycleStatus(updated.status)
          : mapTaskLifecycleStatus(updated.status);
      return {
        cancelled: false,
        reason: 'not_running',
        status: settledStatus,
      };
    }
    const finalStatus = updated
      ? taskKind === 'shell' || taskKind === 'monitor'
        ? mapProcessTaskLifecycleStatus(updated.status)
        : mapTaskLifecycleStatus(updated.status)
      : 'cancelled';
    return { cancelled: true, status: finalStatus };
  };

  return {
    handlers: () =>
      [
        [SERVE_STATUS_EXT_METHODS.sessionTasks, handleSessionTasks],
        [SERVE_STATUS_EXT_METHODS.sessionTaskRuntime, handleSessionTaskRuntime],
        [SERVE_CONTROL_EXT_METHODS.sessionTaskCancel, handleSessionTaskCancel],
      ] as const,
    cleanupSession(sessionId: string) {
      wakeupFirstSeen.delete(normalizeSessionId(sessionId));
    },
  };
}
