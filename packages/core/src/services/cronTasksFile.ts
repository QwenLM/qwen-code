/**
 * Durable tasks are the user's own automation against a project. Keeping
 * them under the runtime root (`~/.qwen/cron/<project-hash>/` by default)
 * avoids pulling scheduled prompts from a checkout and survives tmp cleanup.
 * Session-only tasks never touch this module.
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Mutex } from 'async-mutex';

import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '../utils/no-follow-open.js';
import { getProjectHash } from '../utils/paths.js';
import { Storage } from '../config/storage.js';
import { matchesCronLock } from './cronTasksLock.js';

// Shared with the daemon's session-creation cap (standalone-sessions.ts uses
// this constant for its `modelServiceId`) so a model service id accepted for a
// session is always schedulable, and vice versa.
export const MAX_CRON_TASK_ROUTING_ID_LENGTH = 256;

export function isValidCronTaskRoutingId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_CRON_TASK_ROUTING_ID_LENGTH &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  );
}

/**
 * One entry in a recurring task's bounded run history — a record that the
 * task actually fired, surfaced by the Web Shell scheduled-tasks page. Only
 * recurring tasks accrue these: a one-shot is removed from disk the moment it
 * fires, so there is no surviving entry to attach history to.
 */
export interface CronTaskRun {
  /** Fire time (epoch ms), minute-aligned like `lastFiredAt`. */
  at: number;
  /**
   * How the run was delivered:
   *  - `'scheduled'` — fired on time by the running scheduler tick.
   *  - `'catch-up'` — a recurring fire that came due while no session owned
   *    the schedule, delivered late when a session took over.
   *  - `'manual'` — triggered by the user via the management UI's "run now",
   *    not by the scheduler.
   * Absent is treated as `'scheduled'` by consumers. Typed loosely (any
   * string is accepted on read) so a future kind can't fail validation on an
   * older reader.
   */
  kind?: 'scheduled' | 'catch-up' | 'manual';
  /** Correlates an in-flight dispatch with this exact run entry. Older entries
   * without it retain timestamp-selection compatibility. */
  runId?: string;
  /**
   * Id of the session that owned the schedule when this fire ran — the session
   * whose transcript contains the run. Lets a management UI link a run back to
   * the conversation it happened in. Absent on tool-created history or when no
   * owner id was known.
   */
  sessionId?: string;
  /** The daemon could not create the fresh session requested for this run.
   * Absent means the dispatch did not fail (or predates this field). */
  sessionDispatchFailed?: boolean;
  /**
   * How the task's gate (see {@link DurableCronTask.gate}) decided this fire.
   * Quiet fires are never booked as runs — a one-minute gate would flush the
   * ring in twenty minutes — so a present value is always one that reached a
   * session: the prompt with the gate's output, or a failure/blocked notice.
   */
  gate?: CronGateRunOutcome;
  /**
   * READ-ONLY backward-compatibility field. A pre-removal version stamped this
   * on a fire whose precondition withheld the prompt (it was booked as a run
   * but nothing executed). The isolated/precondition machinery is gone, so this
   * is never written anymore — but stored history still carries it, and dropping
   * it would misreport a deliberately-skipped fire as an ordinary successful
   * run. Preserved through read/validation/passthrough so the UI keeps its
   * "skipped" marker on legacy entries. Absent = a real dispatched run.
   */
  withheld?: boolean;
}

/** Cap on a task's on-disk run history. A ring, newest kept — this bounds the
 * per-task growth of the tasks file (every fire already rewrites it to stamp
 * `lastFiredAt`, so appending a capped run adds no extra write, only bytes). */
export const MAX_TASK_RUNS = 20;

export const MAX_CHANNEL_DELIVERY_NAME_LENGTH = 2048;
export const MAX_CHANNEL_DELIVERY_TARGET_ID_LENGTH = 2048;
export const MAX_SCHEDULED_TASK_DELIVERIES = 16;

export interface CronTaskDelivery {
  kind: 'channel';
  target: {
    channelName: string;
    type: 'user' | 'chat';
    id: string;
  };
}

/** A gate outcome that reached a session (quiet fires reach nothing). */
export type CronGateRunOutcome = 'delivered' | 'failed' | 'blocked';

export type CronGateOutcome = 'quiet' | CronGateRunOutcome;

/**
 * Running summary of a task's gate, kept on the job and persisted for
 * durable tasks so a management UI can show "quiet ×41 · last delivered
 * 13:05 · 0 failures" without reading the run ring.
 */
export interface CronGateStatus {
  /** Fire time (epoch ms) of the most recent gate run. */
  lastAt: number;
  lastOutcome: CronGateOutcome;
  /** Quiet fires since the last delivery (reset when the gate delivers). */
  quietSinceDelivery: number;
  /** Epoch ms of the last fire whose output reached a session. */
  lastDeliveredAt?: number;
  /**
   * Failed and blocked fires since the last quiet or delivered one. A notice
   * goes out when the streak starts and when it changes (failed to blocked
   * or back, another reason to block); the rest are counted here so
   * `cron_list` and the task card can still show them.
   */
  consecutiveFailures: number;
  /** One line describing the most recent failure; cleared on success. */
  lastError?: string;
}

interface CronTaskDeliveryFields {
  delivery?: CronTaskDelivery;
  deliveries?: CronTaskDelivery[];
}

export function getCronTaskDeliveries(
  task: CronTaskDeliveryFields,
): CronTaskDelivery[] {
  return task.deliveries ?? (task.delivery ? [task.delivery] : []);
}

/** Keep the legacy on-disk shape for one destination. */
export function cronTaskDeliveryFields(
  deliveries: CronTaskDelivery[],
): CronTaskDeliveryFields {
  if (deliveries.length === 0) return {};
  if (deliveries.length === 1) return { delivery: deliveries[0] };
  return { deliveries };
}

export interface DurableCronTask extends CronTaskDeliveryFields {
  prLink?: {
    url: string;
    owner: string;
    changedAt: number;
    state: 'active' | 'paused' | 'closed' | 'merged';
    coveredUntil?: number;
    probeAfter?: number;
  };
  id: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  createdAt: number;
  lastFiredAt: number | null;
  /**
   * Optional display name, shown in management UIs (the Web Shell
   * scheduled-tasks page). Absent on tool-created tasks — consumers fall
   * back to the prompt. Never used for scheduling.
   */
  name?: string;
  /**
   * Whether the task is active. Absent or `true` = scheduled; `false` =
   * kept on disk but skipped by the scheduler — a reversible "off" switch
   * for the management UI. Absent defaults to enabled so tool-created
   * tasks (which never write this field) keep firing.
   */
  enabled?: boolean;
  /**
   * Set when a task was disabled BY archiving its bound session (not by the
   * user's own off-switch). Only such tasks are re-enabled when the session is
   * unarchived, so a task the user deliberately disabled stays disabled across
   * an archive/unarchive cycle. Cleared on re-enable.
   */
  disabledByArchive?: boolean;
  /**
   * Id of the session this task is bound to. The task fires only inside that
   * session, so its transcript is the task's run history. Absent on unbound
   * tool-created and legacy tasks, which use the shared durable owner.
   */
  sessionId?: string;
  /** False when the caller, rather than the task, owns the bound session.
   * Absent means task-owned for backward compatibility. */
  sessionOwnedByTask?: boolean;
  /** Where executions run. Absent defaults to the historical behavior:
   * every fire reuses the task's bound session. */
  sessionMode?: 'persistent' | 'per_run';
  /** Model service selected for each fresh per-run session. Absent uses the
   * workspace default. */
  modelServiceId?: string;
  /** Named session group assigned to each fresh per-run session. */
  groupId?: string;
  /**
   * Bounded, newest-last history of recent fires (capped at MAX_TASK_RUNS).
   * Absent on tool-created tasks and on any task that has not fired yet.
   * Appended at the scheduler's persist sites via {@link appendCronRun}.
   */
  runs?: CronTaskRun[];
  /**
   * Shell command the scheduler runs at each fire, outside the model. Empty
   * stdout and exit 0 skip the fire; output delivers the fire with the output
   * attached; a non-zero exit or timeout is reported when the gate starts
   * failing, not at every fire. See
   * `docs/design/2026-10-21-scheduled-task-gate.md`. Always written together
   * with {@link DurableCronTask.condition} through {@link withTaskGate}.
   */
  gate?: string;
  gateStatus?: CronGateStatus;
  /**
   * Downgrade fuse for `gate`. Older binaries ignore `gate` and would fire a
   * gated task unconditionally; they do, however, fail closed on a non-empty
   * `condition` (the removed isolated-mode precondition). The writer mirrors
   * the gate here so an older reader withholds the task instead of running it
   * every slot. This version never reads it except in
   * {@link taskHasLegacyCondition}, which ignores it when `gate` is present.
   */
  condition?: string;
}

/**
 * Sets or clears a task's gate. The downgrade fuse must move with the gate:
 * a gate without the fuse runs unconditionally on an older binary, and a fuse
 * without the gate makes this version treat the task as a legacy precondition
 * and never fire it. Returns a fresh task.
 */
export function withTaskGate(
  task: DurableCronTask,
  gate: string | undefined,
): DurableCronTask {
  const { gate: _gate, condition: _condition, ...rest } = task;
  return gate ? { ...rest, gate, condition: gate } : rest;
}

/** How a per-run fire's fresh-session dispatch ended: the session the run
 * actually executes in, and whether creating a fresh one failed first. */
export interface CronRunSessionOutcome {
  sessionId?: string;
  dispatchFailed?: boolean;
}

/**
 * Stamps a fresh-session dispatch outcome onto the run recorded at `firedAt`.
 * Returns the task unchanged when no such run exists (one-shots are deleted on
 * fire, and a run whose write has not landed yet has nothing to annotate).
 */
export function annotateCronRunSession(
  task: DurableCronTask,
  firedAt: number,
  outcome: CronRunSessionOutcome,
  runId?: string,
): DurableCronTask {
  const index =
    task.runs?.findIndex(
      (run) =>
        run.at === firedAt && (runId === undefined || run.runId === runId),
    ) ?? -1;
  if (index < 0 || !task.runs) return task;
  const run: CronTaskRun = { ...task.runs[index]! };
  delete run.sessionId;
  delete run.sessionDispatchFailed;
  if (outcome.sessionId) run.sessionId = outcome.sessionId;
  if (outcome.dispatchFailed) run.sessionDispatchFailed = true;
  const runs = [...task.runs];
  runs[index] = run;
  return { ...task, runs };
}

/**
 * Appends a run record to a task's bounded history ring (newest last), capping
 * at {@link MAX_TASK_RUNS} by dropping the oldest. Pure — returns a fresh
 * array and treats an absent/foreign `runs` as empty, so it is safe on a task
 * that predates the field. Shared by every scheduler persist site so the cap
 * is enforced in exactly one place.
 */
export function appendCronRun(
  runs: CronTaskRun[] | undefined,
  entry: CronTaskRun,
): CronTaskRun[] {
  const base = Array.isArray(runs) ? runs : [];
  // In time order: a gated fire is booked when its gate settles, under its
  // own slot, which can be older than a manual run booked meanwhile.
  let at = base.length;
  while (at > 0 && base[at - 1]!.at > entry.at) at--;
  const next = [...base.slice(0, at), entry, ...base.slice(at)];
  return next.length > MAX_TASK_RUNS
    ? next.slice(next.length - MAX_TASK_RUNS)
    : next;
}

/**
 * True for a task written by a pre-removal version as an `isolated` task with a
 * `condition` precondition. The field is no longer part of {@link
 * DurableCronTask} (validation accepts it as an unknown key), so it is read off
 * the raw object. A blank/absent condition is not a gate.
 *
 * The isolated run mode and its preconditions were removed; such a task can no
 * longer be evaluated. Every consumer — the scheduler, the REST list view, and
 * the manual `/run` endpoint — uses this to FAIL CLOSED (skip / block / reject)
 * so a removed safety gate ("only run when X") can never silently degrade into
 * "always run" on any path. The user re-creates the task if they still want it.
 *
 * A task with a `gate` is not legacy: its `condition` is the downgrade fuse
 * written by {@link withTaskGate} for older readers, and this version runs
 * the gate instead.
 */
export function taskHasLegacyCondition(task: DurableCronTask): boolean {
  if (typeof task.gate === 'string' && task.gate.length > 0) return false;
  const condition = (task as unknown as Record<string, unknown>)['condition'];
  return typeof condition === 'string' && condition.length > 0;
}

const GATE_OUTCOMES: ReadonlySet<string> = new Set([
  'quiet',
  'delivered',
  'failed',
  'blocked',
]);

function isValidGateStatus(value: unknown): value is CronGateStatus {
  if (typeof value !== 'object' || value === null) return false;
  const status = value as Record<string, unknown>;
  return (
    isFiniteTimestamp(status['lastAt']) &&
    typeof status['lastOutcome'] === 'string' &&
    GATE_OUTCOMES.has(status['lastOutcome']) &&
    typeof status['quietSinceDelivery'] === 'number' &&
    typeof status['consecutiveFailures'] === 'number' &&
    (status['lastDeliveredAt'] === undefined ||
      isFiniteTimestamp(status['lastDeliveredAt'])) &&
    (status['lastError'] === undefined ||
      typeof status['lastError'] === 'string')
  );
}

/**
 * True for a task written by a pre-removal version with `runMode: 'isolated'`
 * (with or without a precondition). The field is no longer part of {@link
 * DurableCronTask}, so it is read off the raw object.
 *
 * Unlike a legacy precondition (which is a safety gate → fail closed), a bare
 * isolated task has no gate: it can still run, just no longer in a fresh
 * per-run session — it now accumulates history in its bound session. So the
 * scheduler still fires it, but logs a one-time notice so an operator who
 * relied on the clean-slate isolation is not left wondering why runs now differ.
 */
export function taskHasLegacyRunMode(task: DurableCronTask): boolean {
  return (task as unknown as Record<string, unknown>)['runMode'] === 'isolated';
}

/**
 * Generates an 8-character base36 id for a durable task. Shared by the
 * scheduler (`CronScheduler`) and the daemon's scheduled-tasks route so
 * route-created and tool-created tasks use one id scheme — changing it here
 * changes it everywhere. Math.random is fine: ids only need to be unique
 * within a <50-entry file, not unpredictable.
 */
export function generateCronTaskId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < 8; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

const CRON_DIR = 'cron';
const TASKS_FILENAME = 'scheduled_tasks.json';

/** Generic label for the tasks file, for user-facing messages and tool
 * descriptions. The real path is per-project (hashed); this template
 * communicates the location without leaking the hash. */
export const CRON_TASKS_DISPLAY_PATH = `~/.qwen/${CRON_DIR}/<project-hash>/${TASKS_FILENAME}`;

// Cross-process write-lock tuning for updateCronTasks. Updates hold the
// lock for single-digit milliseconds, so anything older than STALE_MS is
// a crashed holder and safe to steal.
const UPDATE_LOCK_RETRY_MS = 15;
const UPDATE_LOCK_STALE_MS = 2_000;
const UPDATE_LOCK_TIMEOUT_MS = 3_000;

// Distinguishes the rename-aside targets of concurrent stale-lock clears
// within this process; cross-process uniqueness comes from the PID.
let updateStaleSeq = 0;

// In-process serialization: a per-file mutex so concurrent calls from this
// session never interleave (and never contend on the file lock). One entry
// per project root, never evicted — bounded by the number of project roots
// a single process touches, which in CLI usage is one. Not a leak worth a
// cleanup hook at this lifetime.
const updateMutexes = new Map<string, Mutex>();

// Per-task tombstones are durable because scheduled-task routes run in the
// daemon while the scheduler that may restore a consumed one-shot runs in an
// ACP child. Both files are read and written under the task-file lock below.
const MAX_TASK_DELETION_GENERATIONS = 10_000;

export interface CronTaskDeletionHistory {
  incarnation: string | null;
  watermark: number;
  evictedThrough: number;
  historyLost: boolean;
}

export interface CronTaskDeletionObservation {
  generations: ReadonlyMap<string, number>;
  history: CronTaskDeletionHistory;
}

/**
 * Verifies that none of the observed deletion guard keys changed since
 * `before`, and that no deletion history newer than `before` was lost via
 * sidecar corruption rebuild, eviction, or removal.
 */
export function isCronTaskDeletionObservationIntact(
  before: CronTaskDeletionObservation | undefined,
  after: CronTaskDeletionObservation | undefined,
  ids: Iterable<string>,
): boolean {
  if (!before || !after) return false;
  if (before.history.incarnation === null) {
    if (after.history.historyLost) return false;
  } else if (after.history.incarnation !== before.history.incarnation) {
    return false;
  }
  if (after.history.evictedThrough > before.history.watermark) {
    return false;
  }
  for (const id of ids) {
    if (after.generations.get(id) !== before.generations.get(id)) {
      return false;
    }
  }
  return true;
}

interface CronTaskDeletionGenerations {
  version: 3;
  incarnation: string;
  watermark: number;
  evictedThrough: number;
  historyLost: boolean;
  entries: Array<[string, number]>;
}

interface CronTaskDeletionState {
  incarnation: string | null;
  generations: Map<string, number>;
  watermark: number;
  evictedThrough: number;
  historyLost: boolean;
}

function getUpdateMutex(filePath: string): Mutex {
  let mutex = updateMutexes.get(filePath);
  if (!mutex) {
    mutex = new Mutex();
    updateMutexes.set(filePath, mutex);
  }
  return mutex;
}

async function readTaskDeletionGenerations(
  filePath: string,
): Promise<CronTaskDeletionState> {
  const statePath = `${filePath}.deletions`;
  let raw: string;
  try {
    raw = await fs.readFile(statePath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        incarnation: null,
        generations: new Map(),
        watermark: 0,
        evictedThrough: 0,
        historyLost: false,
      };
    }
    throw error;
  }

  return parseTaskDeletionGenerations(raw, statePath);
}

function parseTaskDeletionGenerations(
  raw: string,
  statePath: string,
): CronTaskDeletionState {
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(raw);
  } catch {
    throw new Error(`Malformed JSON in ${statePath}`);
  }
  if (typeof parsedRaw !== 'object' || parsedRaw === null) {
    throw new Error(`Invalid scheduled-task deletion state: ${statePath}`);
  }
  const parsed = parsedRaw as {
    version?: unknown;
    incarnation?: unknown;
    watermark?: unknown;
    evictedThrough?: unknown;
    historyLost?: unknown;
    entries?: unknown;
  };
  if (
    (parsed.version !== 2 && parsed.version !== 3) ||
    !Number.isSafeInteger(parsed.watermark) ||
    (parsed.watermark as number) < 0 ||
    !Array.isArray(parsed.entries)
  ) {
    throw new Error(`Invalid scheduled-task deletion state: ${statePath}`);
  }
  const watermark = parsed.watermark as number;
  let incarnation: string;
  let evictedThrough: number;
  let historyLost: boolean;
  if (parsed.version === 2) {
    incarnation = 'v2';
    evictedThrough = 0;
    historyLost = false;
  } else {
    if (
      typeof parsed.incarnation !== 'string' ||
      parsed.incarnation.length === 0 ||
      !Number.isSafeInteger(parsed.evictedThrough) ||
      (parsed.evictedThrough as number) < 0 ||
      (parsed.evictedThrough as number) > watermark ||
      typeof parsed.historyLost !== 'boolean'
    ) {
      throw new Error(`Invalid scheduled-task deletion state: ${statePath}`);
    }
    incarnation = parsed.incarnation;
    evictedThrough = parsed.evictedThrough as number;
    historyLost = parsed.historyLost;
  }
  const generations = new Map<string, number>();
  let maximumGeneration = 0;
  for (const entry of parsed.entries) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      !Number.isSafeInteger(entry[1]) ||
      entry[1] < 1 ||
      generations.has(entry[0])
    ) {
      throw new Error(`Invalid scheduled-task deletion state: ${statePath}`);
    }
    generations.set(entry[0], entry[1]);
    maximumGeneration = Math.max(maximumGeneration, entry[1]);
  }
  if (watermark < maximumGeneration) {
    throw new Error(`Invalid scheduled-task deletion state: ${statePath}`);
  }
  return { incarnation, generations, watermark, evictedThrough, historyLost };
}

/**
 * Best-effort variant of {@link readTaskDeletionGenerations} for
 * updateCronTasks: a torn or stale sidecar (the atomic write's in-place
 * fallback can leave one after a crash) must not fail the tasks write it
 * rides on. Returns undefined for "state unknown" — observers then skip
 * recording (a cross-process restore declines rather than resurrecting a
 * deleted task), while a deletion write rebuilds the file from empty.
 */
async function readTaskDeletionGenerationsOrUnknown(
  filePath: string,
): Promise<CronTaskDeletionState | undefined> {
  try {
    return await readTaskDeletionGenerations(filePath);
  } catch (error) {
    // eslint-disable-next-line no-console -- operator-facing remediation breadcrumb for a corrupt sidecar
    console.warn(
      `Ignoring unreadable scheduled-task deletion state at ${filePath}.deletions ` +
        `(${error instanceof Error ? error.message : String(error)}) — task ` +
        'updates proceed without it; delete the file to rebuild it.',
    );
    return undefined;
  }
}

async function writeTaskDeletionGenerations(
  write: WriteCronFile,
  deletionState: CronTaskDeletionState,
): Promise<void> {
  const incarnation = deletionState.incarnation ?? randomUUID();
  deletionState.incarnation = incarnation;
  const state: CronTaskDeletionGenerations = {
    version: 3,
    incarnation,
    watermark: deletionState.watermark,
    evictedThrough: deletionState.evictedThrough,
    historyLost: deletionState.historyLost,
    entries: [...deletionState.generations],
  };
  await write(state, '.deletions');
}

export function getCronFilePaths(projectRoot: string) {
  const hash = getProjectHash(projectRoot);
  const dir = path.join(Storage.getRuntimeBaseDir(), CRON_DIR, hash);
  const tempDir = path.join(Storage.getGlobalTempDir(), hash);
  const legacyPath = path.join(tempDir, TASKS_FILENAME);
  return {
    filePath: path.join(dir, TASKS_FILENAME),
    legacyPath,
    updateLockPath: `${legacyPath}.lock`,
    tempDir,
  };
}

type CronPaths = ReturnType<typeof getCronFilePaths>;

export function getCronFilePath(projectRoot: string): string {
  return getCronFilePaths(projectRoot).filePath;
}

async function statIfPresent(filePath: string) {
  try {
    return await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// Check tmp first so that a concurrent migration cannot hide both paths.
export async function hasCronTasksFile(projectRoot: string): Promise<boolean> {
  const { filePath, legacyPath } = getCronFilePaths(projectRoot);
  return Boolean(
    (await statIfPresent(legacyPath)) ?? (await statIfPresent(filePath)),
  );
}

async function readRegularFile(filePath: string): Promise<Buffer | undefined> {
  const handle = await openNoFollow(filePath, { nonBlocking: true }).catch(
    (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        code === 'ENOENT' ||
        code === 'ELOOP' ||
        isUnverifiableIdentityError(error)
      )
        return undefined;
      throw error;
    },
  );
  if (!handle) return undefined;
  try {
    if (!(await handle.stat()).isFile()) return undefined;
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

const warnedLegacySources = new Set<string>();

function warnSkippedLegacySource(filePath: string): void {
  if (warnedLegacySources.has(filePath)) return;
  warnedLegacySources.add(filePath);
  // eslint-disable-next-line no-console -- identify skipped user data for manual recovery
  console.warn(
    `Cannot safely import ${filePath}. The source was left in place for recovery.`,
  );
}

type WriteCronFile = (
  data: DurableCronTask[] | CronTaskDeletionGenerations | Buffer,
  suffix?: '' | '.deletions',
) => Promise<void>;

// Publish the task file last. Even an empty schedule wins over a stale
// copy in tmp. Only identical sidecars prove a copy already succeeded.
async function migrateLegacyFiles(
  { filePath, legacyPath }: CronPaths,
  write: WriteCronFile,
  assertCanCommit: () => void,
  mode: 'read' | 'write',
): Promise<void> {
  const oldHistory = `${legacyPath}.deletions`;
  const durable = await statIfPresent(filePath);
  const legacy = await statIfPresent(legacyPath);
  if (durable && !legacy) return;

  // Apply the same no-follow check on later cleanup as on first import.
  // A separately mounted tmp may be unverifiable even when cron is not.
  const tasks = legacy?.isFile()
    ? await readRegularFile(legacyPath)
    : undefined;
  if (legacy && !tasks) {
    if (!durable) warnSkippedLegacySource(legacyPath);
    return;
  }
  const history = await statIfPresent(oldHistory);
  const deletions = history?.isFile()
    ? await readRegularFile(oldHistory)
    : undefined;
  if (history && !deletions) {
    if (!durable) warnSkippedLegacySource(oldHistory);
    // Publishing any schedule would prevent importing the repaired history.
    // A readable legacy schedule and its deletion records must move together.
    if (!durable && tasks && mode === 'write') {
      throw new Error(
        `Cannot migrate scheduled tasks safely. Repair ${oldHistory} and retry.`,
      );
    }
    return;
  }

  if (durable && legacy) {
    // Only a valid durable schedule supersedes the old pair. Never mix in
    // stale deletion history, even if the published schedule is empty.
    const current = await readRegularFile(filePath);
    if (!current) return;
    parseCronTasks(current.toString('utf8'), filePath);
    assertCanCommit();
    // Coarse timestamps can hide a write by an older binary after publication.
    // Keep the pair recoverable unless both files are strictly older.
    if (
      legacy.mtimeMs >= durable.mtimeMs ||
      (history && history.mtimeMs >= durable.mtimeMs)
    ) {
      const saved = `${legacyPath}.${randomUUID()}.superseded`;
      if (history) await fs.rename(oldHistory, `${saved}.deletions`);
      await fs.rename(legacyPath, saved);
      // eslint-disable-next-line no-console -- surface a conflicting write from an older process
      console.warn(
        `Potentially conflicting legacy scheduled tasks saved at ${saved}. Stop older processes and review this copy.`,
      );
      return;
    }
    await fs.rm(oldHistory, { force: true });
    await fs.rm(legacyPath, { force: true });
    return;
  }
  if (tasks) parseCronTasks(tasks.toString('utf8'), legacyPath);
  if (deletions) {
    const destination = `${filePath}.deletions`;
    const existing = await statIfPresent(destination);
    const current = existing?.isFile()
      ? await readRegularFile(destination)
      : undefined;
    if (existing && !current) {
      throw new Error(
        `Cannot verify deletion history. Repair ${destination} and retry.`,
      );
    }
    if (current && !current.equals(deletions)) {
      // A deletion can create its own history before the legacy schedule
      // is repaired. Invalidate observations from both histories, including
      // those taken before either file existed.
      await writeTaskDeletionGenerations(write, {
        ...parseTaskDeletionGenerations(current.toString('utf8'), destination),
        incarnation: null,
        historyLost: true,
      });
      assertCanCommit();
      const saved = `${legacyPath}.${randomUUID()}.superseded.deletions`;
      await fs.rename(oldHistory, saved);
      // eslint-disable-next-line no-console -- preserve the recovery location for the operator
      console.warn(`Conflicting legacy deletion history saved at ${saved}.`);
    } else {
      if (!current) await write(deletions, '.deletions');
      assertCanCommit();
      await fs.rm(oldHistory, { force: true });
    }
  }
  if (tasks) {
    await write(tasks);
    await fs.rm(legacyPath, { force: true });
  }
}

async function withCronUpdateLock(
  paths: CronPaths,
  action?: (write: WriteCronFile) => Promise<void>,
  assertCanCommit?: () => void,
): Promise<void> {
  const { filePath, updateLockPath, tempDir } = paths;
  return getUpdateMutex(filePath).runExclusive(async () => {
    // Keep the old lock path so upgrades serialize with in-flight writes.
    const lock = await acquireUpdateLock(updateLockPath);
    const check = () => {
      assertCanCommit?.();
      if (!lock.owned()) {
        throw new Error(
          `Lost scheduled-tasks lock (${updateLockPath}). Retry the operation.`,
        );
      }
    };
    const write: WriteCronFile = async (data, suffix = '') => {
      check();
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const bytes = Buffer.isBuffer(data)
        ? data
        : JSON.stringify(data, null, 2);
      await atomicWriteFile(filePath + suffix, bytes, {
        tempDir,
        mode: 0o600,
        noFollow: true,
        assertCanCommit: check,
      });
    };
    try {
      await migrateLegacyFiles(paths, write, check, action ? 'write' : 'read');
      await action?.(write);
    } finally {
      if (lock.owned()) await fs.unlink(updateLockPath).catch(() => {});
    }
  });
}

export async function readCronTasks(
  projectRoot: string,
): Promise<DurableCronTask[]> {
  const paths = getCronFilePaths(projectRoot);
  const tasks = await readCronTasksFile(paths.filePath);
  if (tasks) return tasks;

  // Another process may have finished migrating while we checked tmp.
  const reread = async () => (await readCronTasksFile(paths.filePath)) ?? [];
  // Skip the write lock for unsafe sources, but pick up a repair on the
  // next read. Migration rechecks both sources under the lock before use.
  let foundLegacy = false;
  for (const source of [paths.legacyPath, `${paths.legacyPath}.deletions`]) {
    const stat = await statIfPresent(source);
    if (!stat) continue;
    if (
      !stat.isFile() ||
      (warnedLegacySources.has(source) && !(await readRegularFile(source)))
    ) {
      warnSkippedLegacySource(source);
      return reread();
    }
    foundLegacy = true;
  }
  if (foundLegacy) await withCronUpdateLock(paths);
  return reread();
}

async function readCronTasksFile(
  filePath: string,
): Promise<DurableCronTask[] | undefined> {
  try {
    return parseCronTasks(await fs.readFile(filePath, 'utf-8'), filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/** Shared validation for scheduled execution and synchronous archive guards. */
export function parseCronTasks(
  raw: string,
  filePath: string,
): DurableCronTask[] {
  // A file that exists but doesn't parse is corruption, not an empty
  // schedule: returning [] here would let a reload reconcile every loaded
  // durable job away, and let the next read-modify-write replace the
  // user's (recoverable) file with a valid-but-empty one. Throw instead —
  // the scheduler keeps its current view on read failure, and
  // updateCronTasks refuses to write through it.
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Malformed JSON in ${filePath} — fix or delete the file; refusing to treat it as an empty schedule.`,
    );
  }

  if (!Array.isArray(parsed)) {
    throw new Error(
      `Expected a JSON array in ${filePath} — fix or delete the file; refusing to treat it as an empty schedule.`,
    );
  }
  // Tolerate routing fields stranded on a non-per-run task (a version
  // downgrade, a hand edit): they are inert without per-run dispatch, so strip
  // them rather than fail the whole file — the same normalization the PATCH
  // route applies on write. The stripped view reaches the next write through
  // updateCronTasks, so the file self-heals on the next real mutation.
  const normalized = parsed.map((entry) => {
    if (typeof entry !== 'object' || entry === null) return entry;
    const record = entry as Record<string, unknown>;
    if (
      (record['modelServiceId'] !== undefined ||
        record['groupId'] !== undefined) &&
      record['sessionMode'] !== 'per_run'
    ) {
      const copy = { ...record };
      delete copy['modelServiceId'];
      delete copy['groupId'];
      return copy;
    }
    return entry;
  });
  for (const [index, task] of normalized.entries()) {
    if (!isValidTask(task)) {
      throw new Error(
        `Invalid task entry at index ${index} in ${filePath} — fix or delete the entry; refusing to drop it from the schedule.`,
      );
    }
    // A single-destination daemon preserves the unknown deliveries field
    // when a user selects a new destination or switches to fresh sessions.
    // Recover that edit on upgrade, after validating both stored fields.
    if (task.deliveries && (task.delivery || task.sessionMode === 'per_run')) {
      delete task.deliveries;
      if (task.sessionMode === 'per_run') delete task.delivery;
    }
  }
  return normalized;
}

/** Replaces the schedule under the same cross-process lock as updateCronTasks,
 * migrating legacy data first. Do not call from inside an update callback. */
export async function writeCronTasks(
  projectRoot: string,
  tasks: DurableCronTask[],
  options: { assertCanCommit?: () => void } = {},
): Promise<void> {
  return withCronUpdateLock(
    getCronFilePaths(projectRoot),
    (write) => write(tasks),
    options.assertCanCommit,
  );
}

/**
 * Acquires the project update lock via exclusive create, retrying until the
 * holder releases it. Locks older than UPDATE_LOCK_STALE_MS belong to a
 * crashed holder and are stolen.
 */
async function acquireUpdateLock(lockPath: string) {
  const token = `${process.pid}:${randomUUID()}`;
  // A tmp cleanup can remove our lock while another process recreates it.
  // Verify ownership at commit and release, even for a lock with the same PID.
  const owned = () => matchesCronLock(lockPath, token);
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + UPDATE_LOCK_TIMEOUT_MS;

  for (;;) {
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for scheduled-tasks lock (${lockPath})`,
      );
    }

    try {
      await fs.writeFile(lockPath, token, { flag: 'wx' });
      return { owned };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }

    try {
      const stat = await fs.stat(lockPath);
      if (Date.now() - stat.mtimeMs > UPDATE_LOCK_STALE_MS) {
        // Don't unlink in place: between the stat and the unlink another
        // contender can clear the stale lock and create a fresh one, and
        // unlinking would then destroy a live holder's lock — two writers
        // inside the read-modify-write. Rename aside (atomic, one winner),
        // verify what was actually moved — rename preserves mtime — and
        // put back a fresh lock via link(), which fails on EEXIST instead
        // of clobbering an even newer one (same pattern as cronTasksLock).
        const stalePath = `${lockPath}.stale.${process.pid}.${updateStaleSeq++}`;
        try {
          await fs.rename(lockPath, stalePath);
        } catch {
          continue; // another contender cleared it — retry the create
        }
        const moved = await fs.stat(stalePath).catch(() => null);
        if (moved && Date.now() - moved.mtimeMs <= UPDATE_LOCK_STALE_MS) {
          await fs.link(stalePath, lockPath).catch(() => {});
        }
        await fs.unlink(stalePath).catch(() => {});
        continue;
      }
    } catch {
      continue; // lock vanished — retry the create
    }

    await new Promise((resolve) => setTimeout(resolve, UPDATE_LOCK_RETRY_MS));
  }
}

// Hashed so the deletion log keeps no recipients once the task is gone.
function autoRemovalKey(
  sessionId: string,
  taskId: string,
  targets: ReadonlyArray<CronTaskDelivery['target']>,
): string {
  const keys = targets
    .map(({ channelName, type, id }) => JSON.stringify([channelName, type, id]))
    .sort();
  const hash = createHash('sha256').update(JSON.stringify(keys)).digest('hex');
  return JSON.stringify(['auto-removed', sessionId, taskId, hash]);
}

/**
 * Recorded when the scheduler itself removes a task (a one-shot that fired, or
 * an expiry), which tells it apart from one a user deleted.
 */
export function cronTaskAutoRemovalId(task: DurableCronTask): string[] {
  const targets = getCronTaskDeliveries(task).map(({ target }) => target);
  return task.sessionId && targets.length > 0
    ? [autoRemovalKey(task.sessionId, task.id, targets)]
    : [];
}

/** Whether these are still the task's destinations, or were when it ended. */
export async function isCronDeliveryCurrent(
  projectRoot: string,
  sessionId: string,
  taskId: string,
  targets: ReadonlyArray<CronTaskDelivery['target']>,
): Promise<boolean> {
  const requested = autoRemovalKey(sessionId, taskId, targets);
  const task = (await readCronTasks(projectRoot)).find(
    (t) => t.id === taskId && t.sessionId === sessionId,
  );
  if (task) return cronTaskAutoRemovalId(task).includes(requested);
  const state = await readTaskDeletionGenerationsOrUnknown(
    getCronFilePath(projectRoot),
  );
  const generation = (id: string) => state?.generations.get(id) ?? 0;
  // A user's deletion can still land after the scheduler removed the task.
  return (
    generation(requested) >
    Math.max(
      generation(JSON.stringify([sessionId, taskId])),
      generation(cronTaskLegacyDeletionId(taskId)),
      generation(cronTaskSessionDeletionId(sessionId)),
    )
  );
}

export function cronTaskLegacyDeletionId(taskId: string): string {
  // Keep bare ids disjoint from owner/session and already tagged guards.
  return taskId.startsWith('[') ||
    taskId.startsWith('session:') ||
    taskId.startsWith('legacy:')
    ? `legacy:${JSON.stringify(taskId)}`
    : taskId;
}

export function cronTaskSessionDeletionId(sessionId: string): string {
  const canonicalId =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      sessionId,
    )
      ? sessionId.toLowerCase()
      : sessionId;
  return `session:${canonicalId}`;
}

/**
 * Applies `mutate` to the on-disk task list in a single read-modify-write
 * cycle. Cycles are serialized — by a mutex within this process, guarded
 * by a lock in the project temp dir across processes — so concurrent
 * updates from other sessions sharing the cwd can't clobber each other.
 *
 * Returning the input array unchanged signals a no-op: the write is
 * skipped, so other sessions' file watchers don't reload for nothing.
 */
export async function updateCronTasks(
  projectRoot: string,
  mutate: (tasks: DurableCronTask[]) => DurableCronTask[],
  options: {
    assertCanCommit?: () => void;
    deletionIds?: readonly string[] | (() => readonly string[]);
    observeDeletionIds?:
      | readonly string[]
      | ((tasks: readonly DurableCronTask[]) => readonly string[]);
    onDeletionGenerations?: (
      generations: ReadonlyMap<string, number>,
      history: CronTaskDeletionHistory,
    ) => void;
  } = {},
): Promise<void> {
  const paths = getCronFilePaths(projectRoot);
  const { filePath } = paths;
  return withCronUpdateLock(
    paths,
    async (write) => {
      const tasks = (await readCronTasksFile(filePath)) ?? [];
      const observedIds = new Set(
        typeof options.observeDeletionIds === 'function'
          ? options.observeDeletionIds(tasks)
          : (options.observeDeletionIds ?? []),
      );
      let deletionState: CronTaskDeletionState | undefined;
      // Loaded lazily, at most once per update: an unreadable sidecar is
      // reported a single time and remembered as "unknown" (undefined).
      let deletionStateUnknown = false;
      const loadDeletionState = async () => {
        if (deletionState === undefined && !deletionStateUnknown) {
          const state = await readTaskDeletionGenerationsOrUnknown(filePath);
          if (state === undefined) {
            deletionStateUnknown = true;
          } else {
            deletionState = state;
          }
        }
        return deletionState;
      };
      if (observedIds.size > 0) {
        const observedDeletionState = await loadDeletionState();
        if (observedDeletionState !== undefined) {
          options.onDeletionGenerations?.(
            new Map(
              [...observedIds].map((id) => [
                id,
                observedDeletionState.generations.get(id) ?? 0,
              ]),
            ),
            {
              incarnation: observedDeletionState.incarnation,
              watermark: observedDeletionState.watermark,
              evictedThrough: observedDeletionState.evictedThrough,
              historyLost: observedDeletionState.historyLost,
            },
          );
        }
        // Unreadable sidecar: skip the observation entirely so consumers
        // decline a restore instead of recording a fabricated "never
        // deleted" generation.
      }
      const next = mutate(tasks);
      const deletionIds =
        typeof options.deletionIds === 'function'
          ? options.deletionIds()
          : options.deletionIds;
      if (deletionIds?.length) {
        // An unreadable sidecar is rebuilt with a fresh incarnation and
        // historyLost: true so any pre-corruption observation (including an
        // ENOENT generation-0 observation) declines restoration.
        const loaded = await loadDeletionState();
        deletionState = loaded ?? {
          incarnation: randomUUID(),
          generations: new Map(),
          watermark: 0,
          evictedThrough: 0,
          historyLost: true,
        };
        if (deletionState.incarnation === null) {
          deletionState.incarnation = randomUUID();
        }
        for (const id of new Set(deletionIds)) {
          if (deletionState.watermark === Number.MAX_SAFE_INTEGER) {
            throw new Error(
              `Scheduled-task deletion generation overflow for ${id}`,
            );
          }
          deletionState.watermark += 1;
          deletionState.generations.delete(id);
          deletionState.generations.set(id, deletionState.watermark);
        }
        while (deletionState.generations.size > MAX_TASK_DELETION_GENERATIONS) {
          const oldestEntry = deletionState.generations.entries().next().value;
          if (oldestEntry === undefined) break;
          const [oldestKey, oldestGeneration] = oldestEntry;
          deletionState.evictedThrough = Math.max(
            deletionState.evictedThrough,
            oldestGeneration,
          );
          deletionState.generations.delete(oldestKey);
        }
        await writeTaskDeletionGenerations(write, deletionState);
      }
      if (next !== tasks) await write(next);
    },
    options.assertCanCommit,
  );
}

export async function addCronTask(
  projectRoot: string,
  task: DurableCronTask,
): Promise<void> {
  await updateCronTasks(projectRoot, (tasks) => {
    if (tasks.some((candidate) => candidate.id === task.id)) {
      throw new Error(`scheduled task id already exists: ${task.id}`);
    }
    return [...tasks, task];
  });
}

/** Returns the number of tasks actually removed. */
export async function removeCronTasks(
  projectRoot: string,
  ids: string[],
  options?: { tombstoneOnly?: boolean },
): Promise<number> {
  const idSet = new Set(ids);
  // With a task file, even a miss must fence an in-flight restore.
  if (!(await hasCronTasksFile(projectRoot))) return 0;
  let removed = 0;
  await updateCronTasks(
    projectRoot,
    (tasks) => {
      if (options?.tombstoneOnly) return tasks;
      const remaining = tasks.filter((t) => !idSet.has(t.id));
      removed = tasks.length - remaining.length;
      return removed === 0 ? tasks : remaining;
    },
    { deletionIds: ids.map(cronTaskLegacyDeletionId) },
  );
  return removed;
}

// Finite, not just number: JSON like -1e999 parses to -Infinity, and a
// non-finite timestamp poisons downstream date math — new Date(...)
// .toISOString() throws mid-load, and age/expiry comparisons go
// degenerate. Rejecting the entry routes it through the same
// fix-or-delete contract as any other corrupt field.
function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Validates the optional run-history ring. Each entry needs a finite `at`
 * timestamp; `kind` is optional and accepted as any string (forward-compat
 * with kinds a newer writer may add). A present-but-malformed `runs` routes
 * through the same fix-or-delete contract as any other corrupt field. */
function isValidRuns(value: unknown): value is CronTaskRun[] {
  if (!Array.isArray(value)) return false;
  return value.every((entry) => {
    if (typeof entry !== 'object' || entry === null) return false;
    const run = entry as Record<string, unknown>;
    return (
      isFiniteTimestamp(run['at']) &&
      (run['runId'] === undefined || typeof run['runId'] === 'string') &&
      (run['kind'] === undefined || typeof run['kind'] === 'string') &&
      (run['sessionId'] === undefined ||
        typeof run['sessionId'] === 'string') &&
      (run['sessionDispatchFailed'] === undefined ||
        typeof run['sessionDispatchFailed'] === 'boolean') &&
      (run['gate'] === undefined ||
        (typeof run['gate'] === 'string' && GATE_OUTCOMES.has(run['gate']))) &&
      // Read-only legacy compat: validate so a stored `withheld` marker isn't
      // rejected on read (it is never written anymore).
      (run['withheld'] === undefined || typeof run['withheld'] === 'boolean')
    );
  });
}

function isValidDelivery(value: unknown): value is CronTaskDelivery {
  if (typeof value !== 'object' || value === null) return false;
  const delivery = value as Record<string, unknown>;
  const rawTarget = delivery['target'];
  if (
    delivery['kind'] !== 'channel' ||
    typeof rawTarget !== 'object' ||
    rawTarget === null ||
    !Object.keys(delivery).every((key) => key === 'kind' || key === 'target')
  ) {
    return false;
  }
  const target = rawTarget as Record<string, unknown>;
  return (
    typeof target['channelName'] === 'string' &&
    target['channelName'].trim().length > 0 &&
    target['channelName'].length <= MAX_CHANNEL_DELIVERY_NAME_LENGTH &&
    (target['type'] === 'user' || target['type'] === 'chat') &&
    typeof target['id'] === 'string' &&
    target['id'].trim().length > 0 &&
    target['id'].length <= MAX_CHANNEL_DELIVERY_TARGET_ID_LENGTH &&
    Object.keys(target).every(
      (key) => key === 'channelName' || key === 'type' || key === 'id',
    )
  );
}

export function isValidCronTaskDeliveries(
  value: unknown,
): value is CronTaskDelivery[] {
  if (!Array.isArray(value) || value.length > MAX_SCHEDULED_TASK_DELIVERIES) {
    return false;
  }
  const channels = new Set<string>();
  for (const delivery of value) {
    if (
      !isValidDelivery(delivery) ||
      channels.has(delivery.target.channelName)
    ) {
      return false;
    }
    channels.add(delivery.target.channelName);
  }
  return true;
}

const PR_LINK_STATES: ReadonlySet<string> = new Set([
  'active',
  'paused',
  'closed',
  'merged',
]);

function isValidPrLink(
  value: unknown,
): value is NonNullable<DurableCronTask['prLink']> {
  if (typeof value !== 'object' || value === null) return false;
  const link = value as Record<string, unknown>;
  return (
    typeof link['url'] === 'string' &&
    link['url'].length > 0 &&
    typeof link['owner'] === 'string' &&
    link['owner'].length > 0 &&
    isFiniteTimestamp(link['changedAt']) &&
    typeof link['state'] === 'string' &&
    PR_LINK_STATES.has(link['state']) &&
    (link['coveredUntil'] === undefined ||
      isFiniteTimestamp(link['coveredUntil'])) &&
    (link['probeAfter'] === undefined || isFiniteTimestamp(link['probeAfter']))
  );
}

function isValidTask(value: unknown): value is DurableCronTask {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj['id'] === 'string' &&
    typeof obj['cron'] === 'string' &&
    typeof obj['prompt'] === 'string' &&
    typeof obj['recurring'] === 'boolean' &&
    isFiniteTimestamp(obj['createdAt']) &&
    (obj['lastFiredAt'] === null || isFiniteTimestamp(obj['lastFiredAt'])) &&
    // Optional fields (added for the management UI): absent is valid and
    // means "unnamed" / "enabled". Present-but-wrong-type routes through
    // the same fix-or-delete contract as any other corrupt field rather
    // than being silently coerced or dropped.
    (obj['name'] === undefined || typeof obj['name'] === 'string') &&
    (obj['enabled'] === undefined || typeof obj['enabled'] === 'boolean') &&
    (obj['disabledByArchive'] === undefined ||
      typeof obj['disabledByArchive'] === 'boolean') &&
    // A bound sessionId must be a NON-EMPTY string: an empty string would pass
    // a bare `typeof` check but the scheduler's truthy `task.sessionId` guard
    // would treat it as unbound, so a "bound" task would silently run unbound.
    (obj['sessionId'] === undefined ||
      (typeof obj['sessionId'] === 'string' && obj['sessionId'].length > 0)) &&
    (obj['sessionOwnedByTask'] === undefined ||
      typeof obj['sessionOwnedByTask'] === 'boolean') &&
    (obj['sessionMode'] === undefined ||
      obj['sessionMode'] === 'persistent' ||
      obj['sessionMode'] === 'per_run') &&
    (obj['modelServiceId'] === undefined ||
      isValidCronTaskRoutingId(obj['modelServiceId'])) &&
    (obj['groupId'] === undefined ||
      isValidCronTaskRoutingId(obj['groupId'])) &&
    (obj['delivery'] === undefined || isValidDelivery(obj['delivery'])) &&
    (obj['deliveries'] === undefined ||
      (isValidCronTaskDeliveries(obj['deliveries']) &&
        obj['deliveries'].length >= 2)) &&
    (obj['runs'] === undefined || isValidRuns(obj['runs'])) &&
    // A gate is a command: an empty string would be run as nothing and
    // deliver on every slot, so it fails validation like any corrupt field.
    (obj['gate'] === undefined ||
      (typeof obj['gate'] === 'string' && obj['gate'].length > 0)) &&
    (obj['gateStatus'] === undefined || isValidGateStatus(obj['gateStatus'])) &&
    (obj['prLink'] === undefined || isValidPrLink(obj['prLink']))
  );
}
