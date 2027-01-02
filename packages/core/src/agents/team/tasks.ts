/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Distributed task system for agent teams.
 *
 * Each task is a separate JSON file at
 * `~/.qwen/tasks/{teamName}/{id}.json`.
 * Concurrency is handled in two layers (mirroring `mailbox.ts`): an
 * in-process per-file `Mutex` serializes same-process writers so they
 * don't stampede the OS lock, and `proper-lockfile` (30 retries,
 * 5–100ms jittered backoff) guards against writers in other processes.
 *
 * Provides CRUD operations, task claiming, blocking, and
 * in-process pub/sub for UI updates.
 */

import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { Mutex } from 'async-mutex';
import { isNodeError } from '../../utils/errors.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import {
  atomicWriteFile,
  atomicWriteJSON,
} from '../../utils/atomicFileWrite.js';
import { getTasksDir, sanitizeName } from './teamHelpers.js';
import type { SwarmTask, SwarmTaskStatus } from './types.js';

const debug = createDebugLogger('AGENTS_TEAM_TASKS');

// ─── Size limits ────────────────────────────────────────────

/**
 * Server-side cap on `metadata` payload size, applied in
 * `createTask` / `updateTask`. JSON Schema can't easily express a
 * byte-size limit on arbitrary objects, and an unbounded metadata
 * field is the easiest OOM vector left in the task model: every
 * `listTasks` reads every task file in parallel.
 */
const MAX_METADATA_BYTES = 32_768;

/**
 * Cap on concurrent task-file reads in `listTasks`. Every teammate's
 * `task_list` triggers a full-board read; unbounded `Promise.all`
 * over a large board risks EMFILE under fd pressure.
 */
const MAX_PARALLEL_TASK_READS = 16;

const HIGH_WATERMARK_FILE = '.highwatermark';
const TASK_DIR_LOCK_FILE = '.lock';

function assertMetadataWithinLimit(
  metadata: Record<string, unknown> | undefined,
): void {
  if (!metadata) return;
  const size = Buffer.byteLength(JSON.stringify(metadata), 'utf-8');
  if (size > MAX_METADATA_BYTES) {
    throw new Error(
      `Task metadata is too large (${size} bytes; max ${MAX_METADATA_BYTES}). ` +
        `Trim the payload or store the bulk content elsewhere.`,
    );
  }
}

// ─── Lock options ───────────────────────────────────────────

const LOCK_OPTIONS: lockfile.LockOptions = {
  retries: {
    retries: 30,
    minTimeout: 5,
    maxTimeout: 100,
    factor: 2,
    // Jitter the backoff so in-process and cross-process contenders
    // don't retry in lockstep (thundering herd) and starve each other
    // out of the retry budget — mirrors mailbox.ts. The most acute case
    // is scanIdleAgentsForTasks racing up to MAX_TEAMMATES claimants at
    // the same first-pending task file.
    randomize: true,
  },
  stale: 5000,
  onCompromised: (err) => {
    debug.warn('task lock compromised:', err);
  },
};

// ─── In-process serialization ───────────────────────────────
//
// One `Mutex` per task-file path. Same-process writers to the same
// file queue in memory so only one reaches for the `proper-lockfile`
// file lock at a time (the file lock still guards other agent
// processes). Mirrors mailbox.ts's `withInboxLock`. Entries are never
// evicted, but the key space is bounded by the task board size.

const taskFileLocks = new Map<string, Mutex>();

function getTaskFileLock(taskPath: string): Mutex {
  let lock = taskFileLocks.get(taskPath);
  if (!lock) {
    lock = new Mutex();
    taskFileLocks.set(taskPath, lock);
  }
  return lock;
}

/**
 * Run `fn` while holding both the in-process mutex and the
 * cross-process file lock for `taskPath`. The mutex serializes writers
 * in this process so they don't stampede the file lock (the cause of
 * Windows `ELOCKED` flakiness); the file lock runs inside it to still
 * guard writers in other agent processes.
 *
 * `fn` receives nothing and runs with the locks held; release of both
 * is automatic. A missing file at lock time surfaces as the caller's
 * `onMissing` result rather than a raw ENOENT (callers treat a vanished
 * task as "not found").
 */
async function withTaskFileLock<T>(
  taskPath: string,
  fn: () => Promise<T>,
  onMissing: () => T,
): Promise<T> {
  return getTaskFileLock(taskPath).runExclusive(async () => {
    let release: (() => Promise<void>) | undefined;
    try {
      release = await lockfile.lock(taskPath, LOCK_OPTIONS);
    } catch (err) {
      // The file can vanish before we lock it (resetTaskList /
      // quarantine rename run without the lock).
      if (isNodeError(err) && err.code === 'ENOENT') return onMissing();
      throw err;
    }
    try {
      return await fn();
    } finally {
      try {
        await release();
      } catch (error) {
        debug.warn('Failed to release task lock:', error);
      }
    }
  });
}

async function withTaskDirLock<T>(
  dir: string,
  fn: () => Promise<T>,
  onMissing?: () => T,
): Promise<T> {
  const lockTarget = path.join(dir, TASK_DIR_LOCK_FILE);
  return getTaskFileLock(lockTarget).runExclusive(async () => {
    if (!onMissing) {
      await fs.mkdir(dir, { recursive: true });
    }
    try {
      const handle = await fs.open(
        lockTarget,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      );
      await handle.close();
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT' && onMissing) {
        return onMissing();
      }
      if (!isNodeError(err) || err.code !== 'EEXIST') throw err;
    }
    let release: (() => Promise<void>) | undefined;
    try {
      release = await lockfile.lock(lockTarget, LOCK_OPTIONS);
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT' && onMissing) {
        return onMissing();
      }
      throw err;
    }
    try {
      return await fn();
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT' && onMissing) {
        return onMissing();
      }
      throw err;
    } finally {
      try {
        await release();
      } catch (error) {
        debug.warn('Failed to release task dir lock:', error);
      }
    }
  });
}

/**
 * Sentinel `callerName` for internal reciprocal edge-mirror writes
 * (task-update.ts mirrors `A.blocks=[B]` into `B.blockedBy=[A]`). These
 * must bypass the ownership guard to keep the dependency graph
 * consistent; passing this sentinel instead of an empty `callerName`
 * makes the intentional bypass greppable in logs. It can never collide
 * with a real teammate identity — agent names are sanitized to
 * `[a-z0-9-]`, so the underscores can't appear in one.
 */
export const RECIPROCAL_CALLER = '__reciprocal__';

// ─── Per-agent claim serialization ──────────────────────────
//
// One `Mutex` per agentId. Auto-claims for a given agent serialize so
// the `isAgentBusy` check observes the agent's prior claim before the
// next one runs — closing the TOCTOU where scanIdleAgentsForTasks and
// a message flush both claim a different task for the same idle agent.
// Distinct agents never block each other. Bounded by team size.

const agentClaimLocks = new Map<string, Mutex>();

function getAgentClaimLock(agentId: string): Mutex {
  let lock = agentClaimLocks.get(agentId);
  if (!lock) {
    lock = new Mutex();
    agentClaimLocks.set(agentId, lock);
  }
  return lock;
}

// ─── Path helpers ───────────────────────────────────────────

/**
 * Validate a task ID. Task IDs are auto-generated as positive
 * integers by `createTask`; rejecting anything else prevents
 * model-supplied IDs from escaping the tasks directory via
 * `../` segments or absolute paths.
 */
export function assertValidTaskId(taskId: string): void {
  if (!/^[1-9]\d*$/.test(taskId)) {
    throw new Error(
      `Invalid task ID "${taskId}". Task IDs must be positive integers.`,
    );
  }
}

/**
 * Normalize a model-supplied task-ID reference: trim surrounding
 * whitespace and strip one leading `#` (the rendered display form,
 * e.g. `#1`). Returns `undefined` when nothing remains, so callers
 * can treat blank references as absent instead of forwarding `''`
 * to filters that activate on `!== undefined`. The result must
 * still pass `assertValidTaskId` before use.
 */
export function normalizeTaskId(raw: string): string | undefined {
  const id = raw.trim().replace(/^#/, '');
  return id === '' ? undefined : id;
}

/** Path to a single task file. */
export function getTaskPath(teamName: string, taskId: string): string {
  assertValidTaskId(taskId);
  return path.join(getTasksDir(teamName), `${taskId}.json`);
}

// ─── In-process pub/sub ─────────────────────────────────────

type TaskUpdateListener = (teamName: string) => void;
const listeners = new Set<TaskUpdateListener>();

/**
 * Register a listener for task updates (any create/update/delete).
 * Returns an unsubscribe function.
 */
export function onTasksUpdated(listener: TaskUpdateListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Notify all listeners that tasks have changed. */
export function notifyTasksUpdated(teamName: string): void {
  for (const listener of listeners) {
    try {
      listener(teamName);
    } catch (err) {
      // One throwing listener must not starve the rest — the
      // TeamManager listener drives auto-claim, so skipping it
      // would silently stall the task board.
      debug.warn(`task update listener failed: ${err}`);
    }
  }
}

// ─── CRUD ───────────────────────────────────────────────────

/**
 * Create a new task. Auto-increments the ID based on existing
 * task files (high water mark + 1).
 */
export async function createTask(
  teamName: string,
  opts: {
    subject: string;
    description: string;
    activeForm?: string;
    owner?: string;
    blockedBy?: string[];
    metadata?: Record<string, unknown>;
  },
): Promise<SwarmTask> {
  assertMetadataWithinLimit(opts.metadata);
  const dir = getTasksDir(teamName);
  await fs.mkdir(dir, { recursive: true });

  // Use O_CREAT|O_EXCL to atomically claim the ID — if two
  // concurrent callers pick the same ID, the later write fails
  // and we retry with the next ID.
  // Must exceed MAX_TEAMMATES (10) since all teammates could
  // race on task_create simultaneously.
  const MAX_RETRIES = 15;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const nextId = await allocateNextTaskId(dir);
    const task: SwarmTask = {
      id: nextId,
      subject: opts.subject,
      description: opts.description,
      activeForm: opts.activeForm,
      owner: opts.owner,
      status: 'pending',
      blocks: [],
      blockedBy: opts.blockedBy ? Array.from(new Set(opts.blockedBy)) : [],
      metadata: opts.metadata,
    };

    const taskPath = path.join(dir, `${nextId}.json`);
    try {
      // Claim the ID with an *empty* placeholder. Writing the content
      // through the same handle would expose a partial-JSON window to
      // concurrent readers — `listTasks` skips empty files but
      // quarantines unparseable ones, so a half-written task would be
      // renamed out from under us and lost. Empty placeholders are the
      // one in-flight state `listTasks` knowingly tolerates.
      const handle = await fs.open(
        taskPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      );
      await handle.close();
    } catch (err) {
      if (isNodeError(err) && err.code === 'EEXIST') {
        continue; // ID was taken — retry with next
      }
      throw err;
    }

    try {
      // Fill the placeholder via temp-file + rename: readers see either
      // the empty placeholder (skipped) or the full task, never a prefix.
      await atomicWriteJSON(taskPath, task);
    } catch (err) {
      // Release the claimed ID so a transient write failure doesn't
      // strand an empty placeholder that occupies the ID forever.
      await fs.unlink(taskPath).catch(() => {});
      throw err;
    }

    notifyTasksUpdated(teamName);
    return task;
  }

  throw new Error(
    `Failed to create task after ${MAX_RETRIES} attempts (ID contention).`,
  );
}

/**
 * Read a single task by ID.
 * Returns undefined if the task doesn't exist.
 */
export async function getTask(
  teamName: string,
  taskId: string,
): Promise<SwarmTask | undefined> {
  const taskPath = getTaskPath(teamName, taskId);
  try {
    const raw = await fs.readFile(taskPath, 'utf-8');
    return JSON.parse(raw) as SwarmTask;
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Thrown by `updateTask` when a teammate caller's ownership-restricted
 * update would mutate a task already owned by a different teammate.
 *
 * The check is performed inside the per-task lock so two teammates
 * racing to claim the same pending task can't both succeed: the second
 * write sees the first one's owner and rejects rather than silently
 * overwriting it.
 */
export class TaskOwnershipError extends Error {
  constructor(
    readonly taskId: string,
    readonly callerName: string,
    readonly actualOwner: string,
  ) {
    super(
      `Task #${taskId} is owned by "${actualOwner}". ` +
        `Only the leader or the owner can change ` +
        `status / owner / subject / description / blocks.`,
    );
    this.name = 'TaskOwnershipError';
  }
}

export class TaskSnapshotChangedError extends Error {
  constructor(
    readonly taskId: string,
    readonly expectedOwner: string | undefined,
    readonly actualOwner: string | undefined,
    readonly expectedStatus: SwarmTaskStatus | undefined,
    readonly actualStatus: SwarmTaskStatus | undefined,
    checksExpectedOwner: boolean,
    checksExpectedStatus: boolean,
  ) {
    const label = (owner: string | undefined) => owner ?? 'unassigned';
    const changes: string[] = [];
    if (checksExpectedOwner && expectedOwner !== actualOwner) {
      changes.push(
        `owner changed from "${label(expectedOwner)}" to "${label(actualOwner)}"`,
      );
    }
    if (checksExpectedStatus && expectedStatus !== actualStatus) {
      changes.push(
        `status changed from "${expectedStatus}" to "${actualStatus}"`,
      );
    }
    super(
      `Task #${taskId} ${changes.join(' and ')} before this update committed. ` +
        `Current state is owner "${label(actualOwner)}", status ` +
        `"${actualStatus}". Re-read the task before retrying.`,
    );
    this.name = 'TaskSnapshotChangedError';
  }
}

/**
 * Update fields on an existing task.
 * Uses file locking for safe concurrent updates.
 * Returns the updated task, or undefined if not found.
 *
 * `opts.callerName`, when set, identifies a teammate caller. The
 * update is then rejected with `TaskOwnershipError` if the task's
 * existing owner is set to a different teammate. The check happens
 * inside the lock — without that, two teammates can both pass a
 * pre-lock guard on an unowned task and have the second writer
 * silently overwrite the first one's claim.
 *
 * `opts.expectedOwner` and `opts.expectedStatus`, when present, add
 * optimistic checks for leader-side assignment. `null` means the caller
 * observed an unowned task. A stale assignment is rejected inside the
 * same lock before any fields are changed.
 */
export async function updateTask(
  teamName: string,
  taskId: string,
  updates: {
    status?: SwarmTaskStatus;
    owner?: string | null;
    subject?: string;
    description?: string;
    activeForm?: string | null;
    metadata?: Record<string, unknown>;
    addBlocks?: string[];
    addBlockedBy?: string[];
  },
  opts?: {
    callerName?: string;
    expectedOwner?: string | null;
    expectedStatus?: SwarmTaskStatus;
  },
): Promise<SwarmTask | undefined> {
  const taskPath = getTaskPath(teamName, taskId);

  return withTaskFileLock(
    taskPath,
    async () => {
      let raw: string;
      try {
        raw = await fs.readFile(taskPath, 'utf-8');
      } catch (err) {
        // The file can vanish after lock acquisition: `resetTaskList`
        // and the `listTasks` quarantine rename don't take per-task
        // locks. Mirror deleteTask's in-lock guard and report
        // "not found" instead of leaking a raw ENOENT.
        if (isNodeError(err) && err.code === 'ENOENT') return undefined;
        throw err;
      }
      const task = JSON.parse(raw) as SwarmTask;

      const checksExpectedOwner = opts !== undefined && 'expectedOwner' in opts;
      const checksExpectedStatus = opts?.expectedStatus !== undefined;
      if (checksExpectedOwner || checksExpectedStatus) {
        const expectedOwner = opts.expectedOwner
          ? sanitizeName(opts.expectedOwner)
          : undefined;
        const actualOwner = task.owner ? sanitizeName(task.owner) : undefined;
        if (
          (checksExpectedOwner && expectedOwner !== actualOwner) ||
          (checksExpectedStatus && opts.expectedStatus !== task.status)
        ) {
          throw new TaskSnapshotChangedError(
            taskId,
            expectedOwner,
            actualOwner,
            opts.expectedStatus,
            task.status,
            checksExpectedOwner,
            checksExpectedStatus,
          );
        }
      }

      if (
        opts?.callerName !== undefined &&
        opts.callerName !== RECIPROCAL_CALLER
      ) {
        // WARNING: any new mutating field added to `updates` MUST also be
        // listed here, or non-owner teammates can silently mutate it.
        // `metadata` and `activeForm` are intentionally NOT listed: they
        // are advisory annotations that teammates may set on each other's
        // tasks (e.g. cross-agent progress notes), not coordination state.
        const restrictsOwnership =
          updates.status !== undefined ||
          updates.owner !== undefined ||
          updates.subject !== undefined ||
          updates.description !== undefined ||
          (updates.addBlocks?.length ?? 0) > 0 ||
          (updates.addBlockedBy?.length ?? 0) > 0;
        if (
          restrictsOwnership &&
          task.owner &&
          task.owner !== opts.callerName
        ) {
          throw new TaskOwnershipError(taskId, opts.callerName, task.owner);
        }
      }

      // Merge dependency edges first so the completion-unblock below
      // sees the post-update `task.blocks` and clears any dependent that
      // was already recorded as blocked by this task. Note this does NOT
      // cover the freshly-mirrored reciprocal edge for a combined
      //   task_update({taskId:'1', status:'completed', addBlocks:['2']})
      // call: the dependent's `blockedBy` doesn't contain this task yet
      // when unblockDependents runs, so the reciprocal would re-block it.
      // That case is handled in task-update.ts by skipping the addBlocks
      // reciprocal when the same call completes the task.
      if (updates.addBlocks?.length) {
        const blockSet = new Set(task.blocks);
        for (const id of updates.addBlocks) blockSet.add(id);
        task.blocks = Array.from(blockSet);
      }
      if (updates.addBlockedBy?.length) {
        const blockedBySet = new Set(task.blockedBy);
        for (const id of updates.addBlockedBy) blockedBySet.add(id);
        task.blockedBy = Array.from(blockedBySet);
      }

      if (updates.status !== undefined) {
        task.status = updates.status;

        // When a task completes, unblock any tasks that depend on it.
        if (updates.status === 'completed' && task.blocks.length > 0) {
          await unblockDependents(teamName, taskId, task.blocks);
        }
      }
      if (updates.owner !== undefined) {
        // Treat empty string as unassign (per the task_update
        // schema: "Set to empty string to unassign"). The previous
        // `?? undefined` only nullified actual null/undefined and
        // stored "" verbatim, so the model following the schema
        // ended up with `owner: ""` instead of unassigned.
        task.owner = updates.owner ? updates.owner : undefined;
      }
      if (updates.subject !== undefined) {
        task.subject = updates.subject;
      }
      if (updates.description !== undefined) {
        task.description = updates.description;
      }
      if (updates.activeForm !== undefined) {
        task.activeForm = updates.activeForm ?? undefined;
      }
      if (updates.metadata !== undefined) {
        task.metadata = task.metadata ?? {};
        for (const [key, value] of Object.entries(updates.metadata)) {
          // Skip dangerous keys. JSON.parse exposes `__proto__` as
          // an own property, so without this filter a teammate-
          // controlled `metadata: { "__proto__": {x:1} }` would
          // re-parent task.metadata via the __proto__ setter. Bounded
          // (per-task, doesn't survive JSON.stringify) but blocked
          // for hygiene since metadata is teammate-controlled.
          if (
            key === '__proto__' ||
            key === 'constructor' ||
            key === 'prototype'
          ) {
            continue;
          }
          if (value === null) {
            delete task.metadata[key];
          } else {
            task.metadata[key] = value;
          }
        }
        if (Object.keys(task.metadata).length === 0) {
          task.metadata = undefined;
        }
        // Enforce after the merge so the cap reflects the persisted
        // size, not just the incoming delta.
        assertMetadataWithinLimit(task.metadata);
      }

      await atomicWriteJSON(taskPath, task);

      notifyTasksUpdated(teamName);
      return task;
    },
    () => undefined,
  );
}

/**
 * Delete a task file.
 *
 * Acquires the same per-task lock that `updateTask` uses, then
 * re-reads and re-checks ownership *inside* the lock before unlinking.
 * Doing the check under the lock closes a TOCTOU hole: a pre-lock read
 * could pass the ownership guard, then a concurrent `claimTask` /
 * `updateTask` reassign the owner before the unlink, and we'd silently
 * destroy a task that now belongs to a different teammate. Holding the
 * lock also stops a concurrent read-modify-write cycle from writing
 * back to a path we just unlinked (which would resurrect the task with
 * stale data). Lock-acquisition / read failures with ENOENT are treated
 * as already-deleted.
 *
 * Reciprocal dependency edges are cleaned up *after* the file is
 * unlinked and this task's lock is released — never holding two
 * per-task locks at once, which would risk deadlock against a
 * concurrent multi-task update that locks in the opposite order — but
 * before the single tasks-updated notification fires, so no listener
 * observes a dependent still blocked by the phantom id. Without this,
 * deleting a task X that appears in another task's `blockedBy` would
 * leave the deleted id in that neighbor, and `tryAutoClaimTask` skips
 * any task with a non-empty `blockedBy`, so a dependent would become
 * unclaimable forever.
 */
export async function deleteTask(
  teamName: string,
  taskId: string,
  opts?: { callerName?: string },
): Promise<boolean> {
  const taskPath = getTaskPath(teamName, taskId);

  // The locked section returns the dependent-id set to clean up after
  // the unlink, or null when the task was already gone / not deletable.
  // Edge cleanup runs *after* the lock is released (see below).
  const dependentIds = await withTaskFileLock(
    taskPath,
    async (): Promise<Set<string> | null> => {
      let task: SwarmTask;
      try {
        const raw = await fs.readFile(taskPath, 'utf-8');
        task = JSON.parse(raw) as SwarmTask;
      } catch (err) {
        // Already gone (a concurrent delete won the lock first, or the
        // file never existed) — nothing to unlink.
        if (isNodeError(err) && err.code === 'ENOENT') return null;
        throw err;
      }

      // Ownership guard for teammate callers, mirroring `updateTask`, and
      // re-checked inside the lock against the just-read owner. A teammate
      // (callerName set) may only delete its own tasks or unowned ones; the
      // leader (callerName undefined) can delete anything. Without this,
      // `task_update(status:'deleted')` is a hole in the ownership model —
      // the most destructive operation would bypass the guard that every
      // other mutation path enforces.
      if (
        opts?.callerName !== undefined &&
        task.owner &&
        task.owner !== opts.callerName
      ) {
        throw new TaskOwnershipError(taskId, opts.callerName, task.owner);
      }

      const deps = new Set<string>([...task.blocks, ...task.blockedBy]);
      deps.delete(taskId);

      // Persist the deleted ID before unlinking so directories created before
      // `.highwatermark` existed never reuse this ID on the next createTask.
      await ensureHighWatermarkAtLeast(
        path.dirname(taskPath),
        parsePositiveInt(taskId),
      );

      try {
        await fs.unlink(taskPath);
      } catch (err) {
        if (isNodeError(err) && err.code === 'ENOENT') return null;
        throw err;
      }
      return deps;
    },
    () => null,
  );

  if (dependentIds === null) return false;

  // Best-effort edge cleanup: a single dependent failing (corrupt JSON,
  // EACCES, lock exhaustion) must not skip `notifyTasksUpdated` for the
  // dependents that were cleaned — otherwise their `blockedBy` is cleared
  // but `scanIdleAgentsForTasks` never re-runs and they hang idle, with no
  // recovery (the task file is already unlinked, so a retry returns false).
  const results = await Promise.allSettled(
    Array.from(dependentIds).map((depId) =>
      removeEdgesReferencing(teamName, depId, taskId),
    ),
  );
  for (const r of results) {
    if (r.status === 'rejected') {
      debug.warn(`deleteTask(${taskId}): edge cleanup failed: ${r.reason}`);
    }
  }
  notifyTasksUpdated(teamName);
  return true;
}

/**
 * Remove `referencedId` from the `blocks` and `blockedBy` arrays of
 * the task at `targetId`. ENOENT (the dependent was deleted in the
 * same window) is ignored.
 */
async function removeEdgesReferencing(
  teamName: string,
  targetId: string,
  referencedId: string,
): Promise<void> {
  const depPath = getTaskPath(teamName, targetId);
  await withTaskFileLock(
    depPath,
    async () => {
      try {
        const raw = await fs.readFile(depPath, 'utf-8');
        const task = JSON.parse(raw) as SwarmTask;
        const beforeBlocks = task.blocks.length;
        const beforeBlockedBy = task.blockedBy.length;
        task.blocks = task.blocks.filter((id) => id !== referencedId);
        task.blockedBy = task.blockedBy.filter((id) => id !== referencedId);
        if (
          task.blocks.length === beforeBlocks &&
          task.blockedBy.length === beforeBlockedBy
        ) {
          return;
        }
        await atomicWriteJSON(depPath, task);
      } catch (err) {
        if (isNodeError(err) && err.code === 'ENOENT') return;
        throw err;
      }
    },
    () => undefined,
  );
}

/**
 * List all tasks for a team, optionally filtered.
 */
export async function listTasks(
  teamName: string,
  filters?: {
    status?: SwarmTaskStatus;
    owner?: string;
    blockedBy?: string;
  },
): Promise<SwarmTask[]> {
  const dir = getTasksDir(teamName);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    // ENOENT is the legitimate "no tasks dir yet" case. Anything
    // else (EACCES, EIO, ENOTDIR, ELOOP, ...) means the disk is
    // unreadable — surface it instead of pretending the board is
    // empty, otherwise the leader sees no tasks while in-flight
    // work is invisible.
    if (isNodeError(err) && err.code === 'ENOENT') return [];
    const errMsg = err instanceof Error ? err.message : String(err);
    debug.warn(`Failed to list tasks dir ${dir}: ${errMsg}`);
    throw err instanceof Error ? err : new Error(errMsg);
  }

  const jsonEntries = entries.filter((e) => e.endsWith('.json'));
  const reads: Array<SwarmTask | undefined> = [];
  // Bounded fan-out: an unbounded Promise.all over every task file is
  // itself the most likely source of transient read errors (EMFILE
  // under fd pressure) on a large board.
  for (let i = 0; i < jsonEntries.length; i += MAX_PARALLEL_TASK_READS) {
    const batch = jsonEntries.slice(i, i + MAX_PARALLEL_TASK_READS);
    const batchReads = await Promise.all(
      batch.map(async (entry) => {
        const filePath = path.join(dir, entry);
        let raw: string;
        try {
          raw = await fs.readFile(filePath, 'utf-8');
        } catch (err) {
          // ENOENT is fine — the file may have been deleted between
          // the readdir and the readFile (e.g. a concurrent
          // `task_update(status: 'deleted')`). Any other read error
          // (EMFILE, EIO, EACCES, ...) is an I/O failure, not evidence
          // of corruption — skip the file this round WITHOUT
          // quarantining, so a transient error can't destroy a healthy
          // task. The next `listTasks` retries it.
          if (isNodeError(err) && err.code === 'ENOENT') return undefined;
          const errMsg = err instanceof Error ? err.message : String(err);
          debug.warn(`Failed to read task file ${filePath}: ${errMsg}`);
          return undefined;
        }
        if (raw.trim() === '') {
          // A task file that exists but is momentarily empty is a
          // create in flight: `createTask` claims the id with an empty
          // O_CREAT|O_EXCL placeholder and then fills it via rename as
          // a second step, so a concurrent readdir+readFile can land in
          // that window. Skip it WITHOUT quarantining — the next
          // `listTasks` (after the rename lands) will see it.
          // Quarantining here would rename the file out from under the
          // in-progress create and lose the task entirely.
          return undefined;
        }
        try {
          return JSON.parse(raw) as SwarmTask;
        } catch (err) {
          // The content itself is corrupt (parse failure on fully-read,
          // non-empty data). Quarantine it so it stops silently
          // disappearing from `task_list` (and so the next `listTasks`
          // call doesn't keep failing on the same file). Renamed out of
          // the `.json` suffix so subsequent scans skip it.
          const errMsg = err instanceof Error ? err.message : String(err);
          debug.warn(`Quarantining corrupt task file ${filePath}: ${errMsg}`);
          const quarantined = `${filePath}.corrupt-${Date.now()}`;
          try {
            await fs.rename(filePath, quarantined);
          } catch (renameErr) {
            const renameMsg =
              renameErr instanceof Error
                ? renameErr.message
                : String(renameErr);
            debug.warn(`Failed to quarantine ${filePath}: ${renameMsg}`);
          }
          return undefined;
        }
      }),
    );
    reads.push(...batchReads);
  }
  const tasks = reads.filter((t): t is SwarmTask => t !== undefined);

  // Sort by ID (numeric ascending).
  tasks.sort((a, b) => Number(a.id) - Number(b.id));

  if (!filters) return tasks;

  return tasks.filter((t) => {
    if (filters.status !== undefined && t.status !== filters.status) {
      return false;
    }
    if (
      filters.owner !== undefined &&
      // Match on canonical identities both ways: owners persisted
      // before the sanitization landed (#9282) keep their raw spelling
      // on disk and would otherwise never match any filter.
      sanitizeName(t.owner ?? '') !== sanitizeName(filters.owner)
    ) {
      return false;
    }
    if (
      filters.blockedBy !== undefined &&
      !t.blockedBy.includes(filters.blockedBy)
    ) {
      return false;
    }
    return true;
  });
}

/**
 * Delete all tasks for a team (reset the task list).
 */
export async function resetTaskList(teamName: string): Promise<void> {
  const dir = getTasksDir(teamName);
  await fs.rm(dir, { recursive: true, force: true });
  notifyTasksUpdated(teamName);
}

// ─── Task relationships ─────────────────────────────────────

/**
 * Remove a completed task ID from the blockedBy arrays of its
 * dependents. Called automatically when a task completes.
 */
async function unblockDependents(
  teamName: string,
  completedId: string,
  dependentIds: string[],
): Promise<void> {
  // Best-effort, like deleteTask's edge cleanup: this runs before the
  // caller persists the completed status, so a single dependent failing
  // (corrupt JSON, EACCES, lock exhaustion) must not reject — that would
  // abort the completion write and leave the task `in_progress` on disk
  // while the dependents that did succeed are already unblocked.
  const results = await Promise.allSettled(
    dependentIds.map(async (depId) => {
      const depPath = getTaskPath(teamName, depId);
      await withTaskFileLock(
        depPath,
        async () => {
          let raw: string;
          try {
            raw = await fs.readFile(depPath, 'utf-8');
          } catch (err) {
            if (isNodeError(err) && err.code === 'ENOENT') return;
            throw err;
          }
          const task = JSON.parse(raw) as SwarmTask;
          const before = task.blockedBy.length;
          task.blockedBy = task.blockedBy.filter((id) => id !== completedId);
          if (task.blockedBy.length === before) return;
          await atomicWriteJSON(depPath, task);
        },
        () => undefined,
      );
    }),
  );
  for (const r of results) {
    if (r.status === 'rejected') {
      debug.warn(`unblockDependents(${completedId}): ${r.reason}`);
    }
  }
  notifyTasksUpdated(teamName);
}

/**
 * Add a blocking relationship: `fromId` blocks `toId`.
 * Updates both task files.
 */
export async function blockTask(
  teamName: string,
  fromId: string,
  toId: string,
): Promise<void> {
  // Sequential, not `Promise.all`: each `updateTask` takes a per-task
  // lock, so two concurrent `blockTask` calls over the same pair in
  // opposite directions — blockTask(A, B) and blockTask(B, A) — could
  // deadlock, call 1 holding A's lock waiting on B while call 2 holds B
  // waiting on A. Serialising the two writes removes the lock-ordering
  // hazard (and keeps the two edges from being half-written on failure).
  await updateTask(teamName, fromId, { addBlocks: [toId] });
  await updateTask(teamName, toId, { addBlockedBy: [fromId] });
}

// ─── Claiming ───────────────────────────────────────────────

/**
 * Claim a pending task for an agent.
 * Sets owner and transitions to in_progress.
 * Returns the claimed task, or undefined if already claimed
 * or not found.
 */
export async function claimTask(
  teamName: string,
  taskId: string,
  agentId: string,
  opts?: { checkAgentBusy?: boolean; ownerName?: string },
): Promise<SwarmTask | undefined> {
  // When enforcing the one-task-per-agent invariant, serialize all of
  // this agent's claims so the busy-check below observes any claim that
  // a concurrent caller (scanIdleAgentsForTasks vs a message flush)
  // already committed for the same agent. Without this, both pass the
  // busy-check on different task files and the agent ends up owning two
  // in_progress tasks. Non-busy-checked claims have no such invariant
  // and skip the serialization.
  if (opts?.checkAgentBusy) {
    return getAgentClaimLock(agentId).runExclusive(() =>
      claimTaskLocked(teamName, taskId, agentId, opts, true),
    );
  }
  return claimTaskLocked(teamName, taskId, agentId, opts, false);
}

async function claimTaskLocked(
  teamName: string,
  taskId: string,
  agentId: string,
  opts: { checkAgentBusy?: boolean; ownerName?: string } | undefined,
  checkBusy: boolean,
): Promise<SwarmTask | undefined> {
  if (checkBusy) {
    const busy = await isAgentBusy(teamName, agentId);
    if (busy) return undefined;
  }

  const taskPath = getTaskPath(teamName, taskId);

  return withTaskFileLock(
    taskPath,
    async () => {
      let raw: string;
      try {
        raw = await fs.readFile(taskPath, 'utf-8');
      } catch (err) {
        // See updateTask: the file can vanish after lock acquisition
        // (resetTaskList / quarantine rename run without the lock).
        if (isNodeError(err) && err.code === 'ENOENT') return undefined;
        throw err;
      }
      const task = JSON.parse(raw) as SwarmTask;

      // Only claim pending tasks.
      if (task.status !== 'pending') return undefined;
      // Don't claim if already owned.
      if (task.owner) return undefined;

      // Store the human-readable name as owner for consistency
      // with manual assignment via task_update (which uses bare
      // teammate names, not agentId "name@team" format).
      task.owner = opts?.ownerName ?? agentId;
      task.status = 'in_progress';

      await atomicWriteJSON(taskPath, task);

      notifyTasksUpdated(teamName);
      return task;
    },
    () => undefined,
  );
}

/**
 * Check if an agent already owns an in_progress task.
 * Matches both by agentId ("name@team") and bare name
 * for consistency with manual and auto-claimed ownership.
 */
async function isAgentBusy(
  teamName: string,
  agentId: string,
): Promise<boolean> {
  const inProgress = await listTasks(teamName, {
    status: 'in_progress',
  });
  // Extract bare name from "name@team" format.
  const bareName = agentId.split('@')[0]!;
  return inProgress.some((t) => t.owner === agentId || t.owner === bareName);
}

// ─── Agent-level operations ─────────────────────────────────

/**
 * Atomically release one task owned by a terminating agent.
 * Re-reads under the per-task lock and gives up when the caller's
 * snapshot went stale: the leader may have reassigned the task to
 * another teammate, or the dying agent's final task_update
 * (completion) may have landed after the snapshot read. Releasing
 * in either case would clobber the newer write — yanking the task
 * from its new owner or resurrecting a completed task as pending.
 * Returns true when the task was reset to pending.
 */
export async function releaseOwnedTask(
  teamName: string,
  taskId: string,
  expectedOwner: string,
): Promise<boolean> {
  const taskPath = getTaskPath(teamName, taskId);
  return withTaskFileLock(
    taskPath,
    async () => {
      let raw: string;
      try {
        raw = await fs.readFile(taskPath, 'utf-8');
      } catch (err) {
        // See updateTask: the file can vanish after lock acquisition
        // (resetTaskList / quarantine rename run without the lock).
        // Mirror deleteTask's in-lock guard.
        if (isNodeError(err) && err.code === 'ENOENT') return false;
        throw err;
      }
      const task = JSON.parse(raw) as SwarmTask;
      if (task.status !== 'in_progress') return false;
      if (task.owner !== expectedOwner) return false;
      task.owner = undefined;
      task.status = 'pending';
      await atomicWriteJSON(taskPath, task);
      return true;
    },
    () => false,
  );
}

/**
 * Unassign all tasks owned by an agent (set back to pending).
 * Used when an agent crashes or is shut down.
 */
export async function unassignTeammateTasks(
  teamName: string,
  agentId: string,
): Promise<number> {
  // Match both "name@team" agentId format and bare name,
  // since auto-claim stores bare names while manual
  // assignment may use either format.
  const bareName = agentId.split('@')[0]!;
  const inProgress = await listTasks(teamName, {
    status: 'in_progress',
  });
  const owned = inProgress.filter(
    (task) => task.owner === agentId || task.owner === bareName,
  );
  // allSettled (not all): if one task file is corrupt or its lock times
  // out, the remaining tasks must still be freed — otherwise a single bad
  // task strands every other task on the terminated teammate, and the
  // caller's re-scan (gated on this resolving) never fires.
  const results = await Promise.allSettled(
    owned.map((task) => releaseOwnedTask(teamName, task.id, task.owner!)),
  );
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length > 0) {
    debug.warn(
      `unassignTeammateTasks: ${failed.length}/${owned.length} task(s) failed to unassign for ${agentId}`,
    );
  }
  const released = results.filter(
    (r) => r.status === 'fulfilled' && r.value === true,
  ).length;
  if (released > 0) {
    notifyTasksUpdated(teamName);
  }
  return released;
}

/**
 * Get a summary of each agent's task status.
 */
export async function getAgentStatuses(
  teamName: string,
): Promise<Map<string, { inProgress: number; completed: number }>> {
  const tasks = await listTasks(teamName);
  const statuses = new Map<string, { inProgress: number; completed: number }>();

  for (const task of tasks) {
    if (!task.owner) continue;
    const entry = statuses.get(task.owner) ?? {
      inProgress: 0,
      completed: 0,
    };
    if (task.status === 'in_progress') {
      entry.inProgress++;
    } else if (task.status === 'completed') {
      entry.completed++;
    }
    statuses.set(task.owner, entry);
  }

  return statuses;
}

// ─── Helpers ────────────────────────────────────────────────

function parsePositiveInt(raw: string): number {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return 0;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

async function readHighWatermark(dir: string): Promise<number> {
  try {
    const raw = await fs.readFile(path.join(dir, HIGH_WATERMARK_FILE), 'utf-8');
    return parsePositiveInt(raw);
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') return 0;
    debug.warn(`Failed to read task high-water mark in ${dir}: ${err}`);
    return 0;
  }
}

async function scanMaxTaskId(dir: string): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') return 0;
    throw err;
  }

  let maxId = 0;
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const num = parsePositiveInt(entry.slice(0, -'.json'.length));
    if (num > maxId) {
      maxId = num;
    }
  }
  return maxId;
}

async function allocateNextTaskId(dir: string): Promise<string> {
  return withTaskDirLock(dir, async () => {
    const [persisted, maxExisting] = await Promise.all([
      readHighWatermark(dir),
      scanMaxTaskId(dir),
    ]);
    const nextId = Math.max(persisted, maxExisting) + 1;
    await atomicWriteFile(path.join(dir, HIGH_WATERMARK_FILE), `${nextId}\n`);
    return String(nextId);
  });
}

async function ensureHighWatermarkAtLeast(
  dir: string,
  minId: number,
): Promise<void> {
  if (minId <= 0 || (await readHighWatermark(dir)) >= minId) return;
  await withTaskDirLock(
    dir,
    async () => {
      const persisted = await readHighWatermark(dir);
      if (persisted >= minId) return;
      await atomicWriteFile(path.join(dir, HIGH_WATERMARK_FILE), `${minId}\n`);
    },
    () => undefined,
  );
}
