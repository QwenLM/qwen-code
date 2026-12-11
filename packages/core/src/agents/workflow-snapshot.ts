/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Persisted snapshots of completed workflow runs. The
 * `WorkflowRunRegistry` is in-memory and dies with the CLI process; a
 * snapshot written to `<projectDir>/workflows/<runId>.json` on terminal
 * transition lets `/workflows` show a "recent" history that survives a
 * restart. This is independent of the resume journal (which is per-agent,
 * for caching): a snapshot is the whole-run summary.
 */

import {
  isWorkflowSourceRef,
  MAX_WORKFLOW_CALL_TRACES,
  type WorkflowSourceRef,
  type WorkflowCallTrace,
} from './workflow-correlation.js';
import { constants as fsConstants, promises as fs } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  isSameFileIdentity,
  isUnverifiableIdentityError,
  openNoFollow,
  openNoFollowWithParentIdentity,
} from '../utils/no-follow-open.js';
import { deleteInlineWorkflowScript } from './runtime/workflow-saved.js';
import type { WorkflowMeta } from './runtime/workflow-sandbox.js';
import {
  isActiveWorkflowStatus,
  isWorkflowRunPersistenceActive,
  isTerminalWorkflowStatus,
  type WorkflowDispatchTrace,
  type WorkflowEvent,
  type WorkflowPhaseVisit,
  type WorkflowRunStartMode,
  type WorkflowTask,
  type WorkflowTerminalStatus,
} from './workflow-run-registry.js';
import {
  isWorkflowSizeWarning,
  type WorkflowSizeWarning,
} from './runtime/workflow-size.js';
import {
  buildWorkflowResultPreview,
  isWorkflowResultPreview,
  type WorkflowResultPreview,
} from './workflow-result-preview.js';

const debugLogger = createDebugLogger('WORKFLOW_SNAPSHOT');

/** Cap on snapshots retained on disk; oldest are pruned on write. */
export const MAX_RETAINED_SNAPSHOTS = 30;

/**
 * A temp file a snapshot write left behind. `atomicWriteFile` renames its
 * temp into place and unlinks it on failure, so one survives only a process
 * that died mid-write. Matched as the exact suffix that function appends to
 * a snapshot name this module wrote, so the sweep below cannot reach a file
 * this module did not create.
 */
const SNAPSHOT_TEMP_FILE = /^wf_[0-9a-f]+\.json\.[0-9a-f]+\.tmp$/;

/**
 * How long a snapshot temp file is left alone. Anything younger may belong
 * to a write in flight -- in this process or another CLI sharing the project.
 */
const SNAPSHOT_TEMP_GRACE_MS = 60 * 60 * 1000;

/**
 * Characters of serialized `args` a snapshot keeps. A run launched with more
 * records `argsOmitted` instead: the value cannot be carried into a retry,
 * and saying so beats a retry that silently runs without it.
 */
export const MAX_SNAPSHOT_ARGS_CHARS = 256 * 1024;

/** JSON-serializable projection of a terminal workflow run. */
export interface WorkflowSnapshot {
  sourceRef?: WorkflowSourceRef;
  workflowCalls?: WorkflowCallTrace[];
  workflowCallsTruncated?: boolean;
  runId: string;
  /** Tool call that launched the run. Absent on legacy snapshots. */
  toolUseId?: string;
  /** Chat that owns the dispatch transcripts, including project-wide history. */
  parentSessionId?: string;
  /** Human-readable fallback when a workflow has no exported meta block. */
  description?: string;
  /** Saved workflow definition name. Absent for inline and legacy runs. */
  workflowName?: string;
  /** Prior run used by retry or rerun. Absent on legacy snapshots. */
  sourceRunId?: string;
  /** How this run was started from sourceRunId. */
  startMode?: WorkflowRunStartMode;
  /**
   * The `args` the run was launched with, so a run can be retried after the
   * process that ran it is gone. Absent when the run had none, when they were
   * too large to keep (then `argsOmitted`), and on older snapshots.
   */
  args?: unknown;
  /** The run had `args` this snapshot could not keep. */
  argsOmitted?: true;
  /**
   * The run's `args` are recorded as they were, `undefined` included. Absent
   * only on a snapshot written before args were kept, where "no `args`
   * field" cannot be told from "the run had none".
   */
  argsRecorded?: true;
  meta: WorkflowMeta | null;
  status: WorkflowTerminalStatus;
  script: string;
  scriptPath?: string;
  phases: string[];
  /** Absent on snapshots written before workflow graph tracing existed. */
  phaseVisits?: WorkflowPhaseVisit[];
  /** Absent on snapshots written before workflow graph tracing existed. */
  dispatches?: WorkflowDispatchTrace[];
  agentsDispatched: number;
  agentsCompleted: number;
  /** Absent on snapshots written before resume respawns were counted. */
  agentsRespawned?: number;
  /** Absent when the run never crossed a size threshold, and on older snapshots. */
  sizeWarning?: WorkflowSizeWarning;
  tokensSpent: number;
  tokenBudgetTotal: number | null;
  /** `perPhaseTokens` flattened to `[phaseOrNull, tokens]` pairs. */
  perPhaseTokens: Array<[string | null, number]>;
  recentLogs: string[];
  /** Absent on snapshots written before runtime event tracing existed. */
  events?: WorkflowEvent[];
  startTime: number;
  endTime?: number;
  result?: unknown;
  /**
   * How a completed run's result read when it settled. `result` is plain
   * JSON and loses Error, Map, Set, and cyclic values; this does not. Absent
   * on runs that did not complete and on older snapshots.
   */
  resultPreview?: WorkflowResultPreview;
  error?: string;
}

/** Project a (terminal) registry entry into a serializable snapshot. */
export function toSnapshot(task: WorkflowTask): WorkflowSnapshot {
  if (!isTerminalWorkflowStatus(task.status)) {
    throw new Error(`Cannot snapshot active workflow ${task.runId}.`);
  }
  return {
    runId: task.runId,
    ...(task.sourceRef ? { sourceRef: { ...task.sourceRef } } : {}),
    ...(task.workflowCalls
      ? { workflowCalls: task.workflowCalls.map((call) => ({ ...call })) }
      : {}),
    ...(task.workflowCallsTruncated ? { workflowCallsTruncated: true } : {}),
    ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
    ...(task.parentSessionId ? { parentSessionId: task.parentSessionId } : {}),
    description: task.description,
    ...(task.workflowName ? { workflowName: task.workflowName } : {}),
    sourceRunId: task.sourceRunId,
    startMode: task.startMode,
    ...snapshotArgs(task.args),
    meta: task.meta,
    status: task.status,
    script: task.script ?? '',
    scriptPath: task.scriptPath,
    phases: [...task.phases],
    phaseVisits: task.phaseVisits.map((visit) => ({ ...visit })),
    dispatches: task.dispatches.map((dispatch) => ({
      ...dispatch,
      dependsOn: [...dispatch.dependsOn],
    })),
    agentsDispatched: task.agentsDispatched,
    agentsCompleted: task.agentsCompleted,
    agentsRespawned: task.agentsRespawned ?? 0,
    ...(task.sizeWarning ? { sizeWarning: { ...task.sizeWarning } } : {}),
    tokensSpent: task.tokensSpent,
    tokenBudgetTotal: task.tokenBudgetTotal,
    perPhaseTokens: Array.from(task.perPhaseTokens.entries()),
    recentLogs: [...task.recentLogs],
    events: task.events.map((event) => ({ ...event })),
    startTime: task.startTime,
    endTime: task.endTime,
    result: safeResult(task.result),
    ...(task.status === 'completed'
      ? { resultPreview: buildWorkflowResultPreview(task.result) }
      : {}),
    error: task.error,
  };
}

/**
 * `args` as a snapshot keeps them: the value when it serializes within
 * {@link MAX_SNAPSHOT_ARGS_CHARS}, otherwise only the fact that there were
 * some.
 */
export function snapshotArgs(
  args: unknown,
): Pick<WorkflowSnapshot, 'args' | 'argsOmitted' | 'argsRecorded'> {
  // A run with no args says so, rather than looking like a snapshot from
  // before args were kept: a retry reuses the journal, whose key chain is
  // rooted in a hash of the args, so restarting with the wrong ones replays
  // nothing and re-dispatches every agent under the old run id.
  if (args === undefined) return { argsRecorded: true };
  let json: string | undefined;
  try {
    json = JSON.stringify(args);
  } catch {
    return { argsOmitted: true };
  }
  if (json === undefined || json.length > MAX_SNAPSHOT_ARGS_CHARS) {
    return { argsOmitted: true };
  }
  return { args: JSON.parse(json) as unknown, argsRecorded: true };
}

/**
 * Why a run cannot be started again from what its history kept of its `args`,
 * or `undefined` when it can.
 *
 * A retry reuses the run's journal, whose key chain is rooted in a hash of
 * the args, so starting one with the wrong args replays nothing and
 * re-dispatches every agent under the old run id -- worse than refusing.
 *
 * - `omitted`: the args were too large for the snapshot to keep.
 * - `unrecorded`: the snapshot predates {@link snapshotArgs}, so it cannot
 *   say whether the run had args at all.
 *
 * The daemon refuses these, and the task projection reports the same answer
 * to clients, so a client never offers an action the daemon will refuse.
 */
export function snapshotArgsUnavailable(
  snapshot: Pick<WorkflowSnapshot, 'args' | 'argsOmitted' | 'argsRecorded'>,
): 'omitted' | 'unrecorded' | undefined {
  if (snapshot.argsOmitted) return 'omitted';
  if (snapshot.argsRecorded !== true && snapshot.args === undefined) {
    return 'unrecorded';
  }
  return undefined;
}

/** A non-JSON-serializable result is replaced with a placeholder string. */
function safeResult(result: unknown): unknown {
  if (result === undefined) return undefined;
  try {
    JSON.stringify(result);
    return result;
  } catch {
    return `(non-JSON-serializable ${typeof result})`;
  }
}

/**
 * Write a run snapshot to `<projectDir>/workflows/<runId>.json`, then prune
 * the oldest snapshots beyond `MAX_RETAINED_SNAPSHOTS`. Best-effort: a write
 * failure is logged, not thrown (persistence is a convenience, not a
 * correctness requirement). Returns true when the snapshot file was written,
 * so the caller can tell persistence apart from a swallowed failure.
 */
export async function writeWorkflowSnapshot(
  config: Config,
  task: WorkflowTask,
): Promise<boolean> {
  const storage = config.storage;
  if (!storage) return false;
  try {
    // Project BEFORE the first await: the caller captures this at
    // settlement, but in-flight dispatches keep mutating the live
    // entry across the fs awaits below — a post-await projection
    // froze the snapshot at an fs-timing-dependent point mid-drain.
    const snapshot = toSnapshot(task);
    return await persistWorkflowSnapshot(config, snapshot);
  } catch (e) {
    debugLogger.warn(`writeWorkflowSnapshot failed for ${task.runId}: ${e}`);
    return false;
  }
}

/**
 * Write an already-projected snapshot and prune, with the same best-effort
 * contract as {@link writeWorkflowSnapshot}. For a caller that has no live
 * entry to project: a run whose process exited before it settled.
 */
export async function persistWorkflowSnapshot(
  config: Config,
  snapshot: WorkflowSnapshot,
): Promise<boolean> {
  const storage = config.storage;
  if (!storage) return false;
  try {
    const dir = storage.getWorkflowRunsDir();
    await fs.mkdir(dir, { recursive: true });
    // Temp-and-rename, so the file on disk is either the whole previous
    // snapshot or the whole new one. A snapshot carries the run's script and
    // up to 256 KiB of args, which is long enough to be interrupted, and two
    // processes can claim one interrupted run at once; a torn file fails
    // validation on read, which drops the run from history entirely -- the
    // one outcome the history is there to prevent. `noFollow` refuses to
    // write through a symlink planted at the path, which `readWorkflowSnapshot`
    // already refuses to read through, and the mode matches the run's journal
    // and persisted script.
    await atomicWriteFile(
      storage.getWorkflowRunSnapshotPath(snapshot.runId),
      JSON.stringify(snapshot, null, 2),
      { encoding: 'utf8', mode: 0o600, forceMode: true, noFollow: true },
    );
    await pruneSnapshots(config, dir);
    return true;
  } catch (e) {
    debugLogger.warn(
      `persistWorkflowSnapshot failed for ${snapshot.runId}: ${e}`,
    );
    return false;
  }
}

/**
 * The persisted snapshot of one run, or `undefined` when there is none, it
 * cannot be read, or it is not a snapshot. For a caller that has a run id and
 * no registry entry to ask — a resume after a restart — and needs what the run
 * recorded about itself.
 */
export async function readWorkflowSnapshot(
  config: Config,
  runId: string,
): Promise<WorkflowSnapshot | undefined> {
  const storage = config.storage;
  if (!storage) return undefined;
  try {
    const file = storage.getWorkflowRunSnapshotPath(runId);
    // Keep identity validation and content reads on one handle; a separate
    // lstat/read pair could follow a link swapped between those calls.
    const handle = await openNoFollowWithParentIdentity(file, {
      nonBlocking: true,
    });
    try {
      if (!(await handle.stat()).isFile()) return undefined;
      const parsed: unknown = JSON.parse(await handle.readFile('utf8'));
      return isWorkflowSnapshot(parsed) && parsed.runId === runId
        ? parsed
        : undefined;
    } finally {
      try {
        await handle.close();
      } catch (closeError) {
        debugLogger.warn(`closing snapshot ${runId} failed: ${closeError}`);
      }
    }
  } catch {
    return undefined;
  }
}

export interface WorkflowSnapshotListing {
  snapshots: WorkflowSnapshot[];
  /** Open/stat/read failures on regular snapshots; a later poll can recover. */
  readErrors: number;
  /**
   * Permanent skips: a non-file entry, bad JSON, or a schema/identity mismatch.
   */
  invalid: number;
}

/**
 * Load all persisted snapshots from a workflow runs directory, newest-first
 * by `startTime`. Reports transient read errors separately from permanent
 * skips so callers can decide whether caching a short listing is safe.
 */
export async function listWorkflowSnapshotsInDirDetailed(
  dir: string,
  onDirectoryReadError?: (error: unknown) => void,
): Promise<WorkflowSnapshotListing> {
  let files: string[];
  try {
    files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
  } catch (e) {
    // A failed directory read must never look like an empty directory: the
    // caller caches listings with no read errors, so reporting zero here
    // would pin every workflow out of the task list until a rewrite. Warn on
    // real I/O failures, but keep the genuinely-absent dir silent (the
    // signature stage already maps ENOENT/ENOTDIR to 'missing').
    onDirectoryReadError?.(e);
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      debugLogger.warn(`skipping unreadable workflow dir ${dir}: ${e}`);
    }
    return { snapshots: [], readErrors: 1, invalid: 0 };
  }
  const snapshots: WorkflowSnapshot[] = [];
  let readErrors = 0;
  let invalid = 0;
  for (const file of files) {
    let raw: string;
    try {
      const filePath = path.join(dir, file);
      // Preserve the permanent non-file taxonomy at the named entry. The
      // opened handle remains authoritative if that entry changes before open.
      const namedStat = await fs.lstat(filePath);
      if (!namedStat.isFile()) {
        invalid += 1;
        debugLogger.warn(`skipping non-file snapshot ${file}`);
        continue;
      }
      const handle = await openNoFollowWithParentIdentity(filePath, {
        nonBlocking: true,
      });
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
          invalid += 1;
          debugLogger.warn(`skipping non-file snapshot ${file}`);
          continue;
        }
        raw = await handle.readFile('utf8');
      } finally {
        try {
          await handle.close();
        } catch (closeError) {
          // A close rejection cannot replace the already-decided read result.
          debugLogger.warn(`closing snapshot ${file} failed: ${closeError}`);
        }
      }
    } catch (e) {
      if (
        (e as NodeJS.ErrnoException).code === 'ELOOP' ||
        isUnverifiableIdentityError(e)
      ) {
        invalid += 1;
        debugLogger.warn(`skipping unverifiable snapshot ${file}`);
        continue;
      }
      readErrors += 1;
      debugLogger.warn(`skipping unreadable snapshot ${file}: ${e}`);
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        !isWorkflowSnapshot(parsed) ||
        parsed.runId !== file.slice(0, -'.json'.length)
      ) {
        invalid += 1;
        debugLogger.warn(`skipping invalid workflow snapshot ${file}`);
        continue;
      }
      snapshots.push(parsed);
    } catch (e) {
      invalid += 1;
      debugLogger.warn(`skipping unparseable snapshot ${file}: ${e}`);
    }
  }
  snapshots.sort((a, b) => (b.startTime ?? 0) - (a.startTime ?? 0));
  return { snapshots, readErrors, invalid };
}

export async function listWorkflowSnapshotsInDir(
  dir: string,
): Promise<WorkflowSnapshot[]> {
  return (await listWorkflowSnapshotsInDirDetailed(dir)).snapshots;
}

/**
 * Load all persisted snapshots, newest-first by `startTime`. Tolerates a
 * missing directory and skips unparseable files.
 */
export async function listWorkflowSnapshots(
  config: Config,
): Promise<WorkflowSnapshot[]> {
  const storage = config.storage;
  if (!storage) return [];
  return listWorkflowSnapshotsInDir(storage.getWorkflowRunsDir());
}

/**
 * Delete one persisted run summary, resume journal, and generated inline
 * script. The run id must be well-formed because every target is derived from
 * it below the project runs dir.
 * Returns true when the safe target is absent after this call.
 */
export async function deleteWorkflowSnapshot(
  config: Config,
  runId: string,
): Promise<boolean> {
  const storage = config.storage;
  if (!storage || !/^wf_[0-9a-f]+$/.test(runId)) return false;
  try {
    await fs.rm(path.dirname(storage.getWorkflowRunJournalPath(runId)), {
      recursive: true,
      force: true,
    });
  } catch (error) {
    debugLogger.warn(`delete workflow journal failed for ${runId}: ${error}`);
    return false;
  }
  if (!(await deleteInlineWorkflowScript(config, runId))) return false;
  try {
    await fs.unlink(storage.getWorkflowRunSnapshotPath(runId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn(`deleteWorkflowSnapshot failed for ${runId}: ${error}`);
      return false;
    }
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

export function isWorkflowMeta(value: unknown): value is WorkflowMeta | null {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  if (
    typeof value['name'] !== 'string' ||
    typeof value['description'] !== 'string' ||
    !isOptionalString(value['whenToUse'])
  ) {
    return false;
  }
  const phases = value['phases'];
  return (
    phases === undefined ||
    (Array.isArray(phases) &&
      phases.every(
        (phase) =>
          isRecord(phase) &&
          typeof phase['title'] === 'string' &&
          isOptionalString(phase['detail']) &&
          isOptionalString(phase['model']),
      ))
  );
}

function isWorkflowPhaseVisit(value: unknown): value is WorkflowPhaseVisit {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    isFiniteNumber(value['index']) &&
    typeof value['title'] === 'string' &&
    isFiniteNumber(value['startedAt']) &&
    (value['endedAt'] === undefined || isFiniteNumber(value['endedAt']))
  );
}

function isWorkflowDispatch(value: unknown): value is WorkflowDispatchTrace {
  if (!isRecord(value)) return false;
  const status = value['status'];
  return (
    typeof value['id'] === 'string' &&
    (value['phaseVisitId'] === null ||
      typeof value['phaseVisitId'] === 'string') &&
    typeof value['label'] === 'string' &&
    typeof value['prompt'] === 'string' &&
    isOptionalString(value['subagentId']) &&
    isOptionalString(value['stepId']) &&
    isOptionalString(value['workflowCallId']) &&
    (status === 'queued' ||
      status === 'running' ||
      status === 'completed' ||
      status === 'failed' ||
      status === 'cancelled' ||
      status === 'cached') &&
    isStringArray(value['dependsOn']) &&
    isFiniteNumber(value['queuedAt']) &&
    (value['startedAt'] === undefined || isFiniteNumber(value['startedAt'])) &&
    (value['endedAt'] === undefined || isFiniteNumber(value['endedAt'])) &&
    isOptionalString(value['error'])
  );
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function isWorkflowEvent(value: unknown): value is WorkflowEvent {
  if (
    !isRecord(value) ||
    typeof value['id'] !== 'string' ||
    !isFiniteNumber(value['at']) ||
    typeof value['type'] !== 'string'
  ) {
    return false;
  }
  const base = ['id', 'type', 'at'];
  switch (value['type']) {
    case 'phase-started':
      return (
        hasOnlyKeys(value, [...base, 'phaseVisitId', 'title']) &&
        typeof value['phaseVisitId'] === 'string' &&
        typeof value['title'] === 'string'
      );
    case 'phase-completed':
      return (
        hasOnlyKeys(value, [...base, 'phaseVisitId']) &&
        typeof value['phaseVisitId'] === 'string'
      );
    case 'dispatch-queued':
    case 'dispatch-started':
    case 'dispatch-completed':
    case 'dispatch-cancelled':
    case 'dispatch-cached':
      return (
        hasOnlyKeys(value, [...base, 'dispatchId']) &&
        typeof value['dispatchId'] === 'string'
      );
    case 'dispatch-failed':
      return (
        hasOnlyKeys(value, [...base, 'dispatchId', 'error']) &&
        typeof value['dispatchId'] === 'string' &&
        typeof value['error'] === 'string'
      );
    case 'log':
      return (
        hasOnlyKeys(value, [...base, 'message']) &&
        typeof value['message'] === 'string'
      );
    case 'approval-requested':
    case 'approval-settled':
      return (
        hasOnlyKeys(value, [...base, 'name', 'dispatchId']) &&
        typeof value['name'] === 'string' &&
        isOptionalString(value['dispatchId'])
      );
    case 'workflow-completed':
    case 'workflow-cancelled':
      return hasOnlyKeys(value, base);
    case 'workflow-failed':
      return (
        hasOnlyKeys(value, [...base, 'error']) &&
        typeof value['error'] === 'string'
      );
    default:
      return false;
  }
}

function isWorkflowCall(value: unknown): value is WorkflowCallTrace {
  if (!isRecord(value)) return false;
  const status = value['status'];
  return (
    typeof value['id'] === 'string' &&
    isOptionalString(value['stepId']) &&
    isOptionalString(value['workflowName']) &&
    (status === 'running' ||
      status === 'completed' ||
      status === 'failed' ||
      status === 'cancelled') &&
    isFiniteNumber(value['startedAt']) &&
    (value['endedAt'] === undefined || isFiniteNumber(value['endedAt'])) &&
    isOptionalString(value['error'])
  );
}

function isWorkflowSnapshot(value: unknown): value is WorkflowSnapshot {
  if (!isRecord(value)) return false;
  const status = value['status'];
  const workflowCalls = value['workflowCalls'];
  const phaseVisits = value['phaseVisits'];
  const dispatches = value['dispatches'];
  const events = value['events'];
  const perPhaseTokens = value['perPhaseTokens'];
  return (
    (value['sourceRef'] === undefined ||
      isWorkflowSourceRef(value['sourceRef'])) &&
    (workflowCalls === undefined ||
      (Array.isArray(workflowCalls) &&
        workflowCalls.length <= MAX_WORKFLOW_CALL_TRACES &&
        workflowCalls.every(isWorkflowCall))) &&
    (value['workflowCallsTruncated'] === undefined ||
      typeof value['workflowCallsTruncated'] === 'boolean') &&
    typeof value['runId'] === 'string' &&
    value['runId'].length > 0 &&
    isOptionalString(value['toolUseId']) &&
    isOptionalString(value['parentSessionId']) &&
    isOptionalString(value['description']) &&
    isOptionalString(value['workflowName']) &&
    isOptionalString(value['sourceRunId']) &&
    (value['startMode'] === undefined ||
      value['startMode'] === 'retry' ||
      value['startMode'] === 'rerun') &&
    (value['argsOmitted'] === undefined || value['argsOmitted'] === true) &&
    (value['argsRecorded'] === undefined || value['argsRecorded'] === true) &&
    isWorkflowMeta(value['meta']) &&
    (status === 'completed' || status === 'failed' || status === 'cancelled') &&
    typeof value['script'] === 'string' &&
    isOptionalString(value['scriptPath']) &&
    isStringArray(value['phases']) &&
    (phaseVisits === undefined ||
      (Array.isArray(phaseVisits) &&
        phaseVisits.every(isWorkflowPhaseVisit))) &&
    (dispatches === undefined ||
      (Array.isArray(dispatches) && dispatches.every(isWorkflowDispatch))) &&
    (events === undefined ||
      (Array.isArray(events) && events.every(isWorkflowEvent))) &&
    isFiniteNumber(value['agentsDispatched']) &&
    isFiniteNumber(value['agentsCompleted']) &&
    (value['agentsRespawned'] === undefined ||
      isFiniteNumber(value['agentsRespawned'])) &&
    (value['sizeWarning'] === undefined ||
      isWorkflowSizeWarning(value['sizeWarning'])) &&
    isFiniteNumber(value['tokensSpent']) &&
    (value['tokenBudgetTotal'] === null ||
      isFiniteNumber(value['tokenBudgetTotal'])) &&
    Array.isArray(perPhaseTokens) &&
    perPhaseTokens.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        (entry[0] === null || typeof entry[0] === 'string') &&
        isFiniteNumber(entry[1]),
    ) &&
    isStringArray(value['recentLogs']) &&
    isFiniteNumber(value['startTime']) &&
    (value['endTime'] === undefined || isFiniteNumber(value['endTime'])) &&
    (value['resultPreview'] === undefined ||
      isWorkflowResultPreview(value['resultPreview'])) &&
    isOptionalString(value['error'])
  );
}

/**
 * Remove temp files left by snapshot writes that never reached their rename.
 * A snapshot name and its temp differ by suffix, so neither the listing nor
 * the pruning below can mistake one for the other; this only keeps them from
 * accumulating.
 */
async function sweepSnapshotTempFiles(
  dir: string,
  entries: readonly string[],
): Promise<void> {
  const cutoff = Date.now() - SNAPSHOT_TEMP_GRACE_MS;
  await Promise.all(
    entries
      .filter((entry) => SNAPSHOT_TEMP_FILE.test(entry))
      .map(async (entry) => {
        try {
          if ((await fs.stat(`${dir}/${entry}`)).mtimeMs >= cutoff) return;
          await fs.unlink(`${dir}/${entry}`);
        } catch (e) {
          debugLogger.warn(`snapshot temp sweep failed for ${entry}: ${e}`);
        }
      }),
  );
}

/** Remove the oldest snapshots beyond the retention cap. */
async function pruneSnapshots(config: Config, dir: string): Promise<void> {
  let entries: string[];
  let directoryIdentity: BigIntStats;
  try {
    directoryIdentity = await fs.lstat(dir, { bigint: true });
    if (!directoryIdentity.isDirectory()) return;
    entries = await fs.readdir(dir);
  } catch {
    return;
  }
  // Before the retention check, not after it: a project under the cap would
  // otherwise keep every temp file a crash ever left in this directory.
  await sweepSnapshotTempFiles(dir, entries);
  const candidates = entries.filter((f) => f.endsWith('.json'));
  if (candidates.length <= MAX_RETAINED_SNAPSHOTS) return;
  // Only well-formed snapshots count toward the cap. `listWorkflowSnapshots`
  // filters `.json` too, but then skips schema failures and run-id mismatches,
  // so an invalid file never reaches the user's history. Counting it here
  // would push the project over the cap and evict a real run in its place —
  // oldest-mtime-first, so the newest invalid file survives while a
  // legitimate snapshot is silently lost. Such a file is left on disk: prune
  // is best-effort and only ever removes what this module wrote. When file
  // identity cannot be verified, it may exceed the cap rather than weaken
  // no-follow to force retention.
  const settled = await Promise.all(
    candidates.map(async (f) => {
      try {
        const entryPath = path.join(dir, f);
        const handle = await openNoFollowWithParentIdentity(entryPath, {
          nonBlocking: true,
        });
        try {
          const stat = await handle.stat();
          if (!stat.isFile()) {
            debugLogger.warn(`prune skipped non-file snapshot ${f}`);
            return undefined;
          }
          const parsed: unknown = JSON.parse(await handle.readFile('utf8'));
          return isWorkflowSnapshot(parsed) &&
            parsed.runId === f.slice(0, -'.json'.length)
            ? {
                f,
                mtime: stat.mtimeMs,
                dev: stat.dev,
                ino: stat.ino,
              }
            : undefined;
        } finally {
          try {
            await handle.close();
          } catch (closeError) {
            debugLogger.warn(`prune close failed for ${f}: ${closeError}`);
          }
        }
      } catch (e) {
        debugLogger.warn(`prune skipped unreadable snapshot ${f}: ${e}`);
        return undefined;
      }
    }),
  );
  const files = settled.filter(
    (
      f,
    ): f is {
      f: string;
      mtime: number;
      dev: number;
      ino: number;
    } => f !== undefined,
  );
  if (files.length <= MAX_RETAINED_SNAPSHOTS) return;
  // Sort by mtime ascending (oldest first) and unlink the overflow.
  files.sort((a, b) => a.mtime - b.mtime);
  const toPrune = files.slice(0, files.length - MAX_RETAINED_SNAPSHOTS);
  const registry = config.getWorkflowRunRegistry?.();
  const protectedRunIds = new Set([
    ...(registry?.list() ?? [])
      .filter((entry) => isActiveWorkflowStatus(entry.status))
      .map((entry) => entry.runId),
    ...(registry?.listStartingRunIds() ?? []),
  ]);
  await Promise.all(
    toPrune.map((s) => {
      // Each run also has a sibling `<runId>/journal.jsonl` directory (the
      // resume journal). Removing only the `<runId>.json` snapshot would leave
      // those journal dirs to grow without bound, so prune both together.
      const runId = s.f.replace(/\.json$/, '');
      // ...but gate the recursive delete on a well-formed run id. The list is a
      // plain `.json` glob, so a file named `...json` yields `runId = ".."` and
      // `fs.rm(`${dir}/..`, {recursive,force})` would delete the runs dir's
      // PARENT; `notarun.json` would delete a sibling `notarun/`. A malicious
      // repo could ship such a file and trip it once pruning kicks in. Only the
      // generated `wf_<hex>` shape (mirrors workflow.ts's resumeFromRunId guard)
      // may drive `fs.rm`. The `.json` unlink stays unconditional — it removes
      // exactly that one file, never a directory.
      const isRunDir = /^wf_[0-9a-f]+$/.test(runId);
      const deleteArtifacts =
        isRunDir &&
        !protectedRunIds.has(runId) &&
        !isWorkflowRunPersistenceActive(config, runId);
      return (async () => {
        let directory: FileHandle | undefined;
        let entryPath = `${dir}/${s.f}`;
        let journalDir = path.dirname(
          config.storage.getWorkflowRunJournalPath(runId),
        );
        try {
          if (process.platform === 'linux') {
            const namedDirectory = await fs.lstat(dir, { bigint: true });
            if (
              !namedDirectory.isDirectory() ||
              !isSameFileIdentity(directoryIdentity, namedDirectory)
            ) {
              throw new Error('prune directory identity changed');
            }
            directory = await fs.open(
              dir,
              fsConstants.O_RDONLY |
                fsConstants.O_DIRECTORY |
                fsConstants.O_NOFOLLOW,
            );
            if (
              !isSameFileIdentity(
                directoryIdentity,
                await directory.stat({ bigint: true }),
              )
            ) {
              throw new Error('opened prune directory identity changed');
            }
            entryPath = `/proc/self/fd/${directory.fd}/${s.f}`;
            journalDir = `/proc/self/fd/${directory.fd}/${runId}`;
          }
          const handle = directory
            ? await openNoFollow(entryPath, { nonBlocking: true })
            : await openNoFollowWithParentIdentity(entryPath, {
                nonBlocking: true,
              });
          try {
            if (!isSameFileIdentity(s, await handle.stat({ bigint: true }))) {
              throw new Error('candidate identity changed before unlink');
            }
            await Promise.all([
              fs
                .unlink(entryPath)
                .catch((e) =>
                  debugLogger.warn(`prune unlink failed for ${s.f}: ${e}`),
                ),
              ...(deleteArtifacts
                ? [
                    fs
                      .rm(journalDir, { recursive: true, force: true })
                      .catch((e) =>
                        debugLogger.warn(
                          `prune journal dir failed for ${runId}: ${e}`,
                        ),
                      ),
                    deleteInlineWorkflowScript(config, runId),
                  ]
                : []),
            ]);
          } finally {
            try {
              await handle.close();
            } catch (closeError) {
              debugLogger.warn(`prune close failed for ${s.f}: ${closeError}`);
            }
          }
        } finally {
          try {
            await directory?.close();
          } catch (closeError) {
            debugLogger.warn(
              `prune directory close failed for ${s.f}: ${closeError}`,
            );
          }
        }
      })().catch((e) =>
        debugLogger.warn(`prune identity check failed for ${s.f}: ${e}`),
      );
    }),
  );
}
