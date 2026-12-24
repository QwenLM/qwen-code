/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Couples a scheduled task's lifecycle to its dedicated session.
 *
 * A task created through the Web Shell management page is bound to a session
 * (`task.sessionId`) and fires only inside it. So the session's archive/delete
 * state must drive the task:
 *  - archiving the session → disable the task (stop firing, keep it recoverable)
 *  - unarchiving the session → re-enable the task (resume from now)
 *  - deleting the session → remove the task
 *
 * These run from the shared session archive/delete choke points, so both the
 * REST and ACP surfaces are covered. Archive updates skip writes when no task
 * matches. Deletion also records session tombstones when a task file exists,
 * because an in-flight one-shot may be temporarily absent from that file.
 */

import { access } from 'node:fs/promises';
import type { DurableCronTask } from '@qwen-code/qwen-code-core';
import {
  cronTaskSessionDeletionId,
  getCronFilePath,
  updateCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  cascadeDeleteScheduledTaskWebhookRecord,
  loadScheduledTaskWebhooks,
  reconcileScheduledTaskWebhooks,
} from './scheduled-task-webhooks.js';
import { writeStderrLine } from './support/utils/stdioHelpers.js';

/** A task is session-bound when it carries a non-empty `sessionId`. Mirrors the
 * strict check the other scheduled-task modules use (`scheduled-tasks.ts`,
 * `scheduled-task-keepalive.ts`, the `cronTasksFile` validator) so the
 * "is this task bound?" test can't drift between them — and narrows the type so
 * callers can index `targets` with a plain `string`. */
function isBoundTask(
  task: DurableCronTask,
): task is DurableCronTask & { sessionId: string } {
  return typeof task.sessionId === 'string' && task.sessionId.length > 0;
}

/**
 * Disables every ENABLED task bound to one of `sessionIds` (archived sessions),
 * marking it `disabledByArchive` so unarchive only re-enables tasks the archive
 * itself paused — a task the user deliberately disabled (already `enabled:false`,
 * no flag) is left untouched and stays disabled across the cycle.
 */
export async function disableTasksForSessions(
  projectRoot: string,
  sessionIds: string[],
  options: { assertCanCommit?: () => void } = {},
): Promise<void> {
  if (sessionIds.length === 0) return;
  const targets = new Set(sessionIds);
  await updateCronTasks(
    projectRoot,
    (tasks) => {
      let changed = false;
      const next = tasks.map((task) => {
        if (
          isBoundTask(task) &&
          targets.has(task.sessionId) &&
          task.enabled !== false
        ) {
          changed = true;
          return { ...task, enabled: false, disabledByArchive: true };
        }
        return task;
      });
      return changed ? next : tasks;
    },
    options,
  );
}

/**
 * Re-enables tasks bound to one of `sessionIds` (unarchived sessions) that were
 * disabled BY the archive (`disabledByArchive`) — NOT tasks the user disabled
 * themselves. Clears the flag and resets a recurring task's anchor to `now` so
 * it resumes from now rather than catching up fires it "missed" while archived.
 * (The bound session becomes live again on the next session load / daemon
 * rehydration; until then the re-enabled task simply won't fire.)
 */
export async function enableTasksForSessions(
  projectRoot: string,
  sessionIds: string[],
  now: number = Date.now(),
  options: { assertCanCommit?: () => void } = {},
): Promise<void> {
  if (sessionIds.length === 0) return;
  const targets = new Set(sessionIds);
  await updateCronTasks(
    projectRoot,
    (tasks) => {
      let changed = false;
      const next = tasks.map((task) => {
        if (
          isBoundTask(task) &&
          targets.has(task.sessionId) &&
          task.enabled === false &&
          task.disabledByArchive === true
        ) {
          changed = true;
          const resumed: DurableCronTask = { ...task, enabled: true };
          delete resumed.disabledByArchive;
          const minute = now - (now % 60_000);
          if (resumed.recurring) {
            // Recurring anchor is lastFiredAt: resume from now, not catching up
            // fires missed while archived.
            resumed.lastFiredAt = minute;
          } else {
            // A one-shot anchors on createdAt: without re-seating it, the
            // scheduler reads the original long-past slot as a MISSED one-shot on
            // reload and fires + permanently deletes the task. (Reachable: archive
            // a task, PATCH it to recurring:false while disabled — the route
            // re-seat only touches recurring anchors — then unarchive.)
            resumed.createdAt = now;
            resumed.lastFiredAt = minute;
          }
          return resumed;
        }
        return task;
      });
      return changed ? next : tasks;
    },
    options,
  );
}

/** Removes every task bound to one of `sessionIds` (deleted sessions). */
export async function removeTasksForSessions(
  projectRoot: string,
  sessionIds: string[],
  options: { assertCanCommit?: () => void } = {},
): Promise<void> {
  if (sessionIds.length === 0) return;
  try {
    await access(getCronFilePath(projectRoot));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await reconcileScheduledTaskWebhooks(projectRoot).catch(() => undefined);
      return;
    }
    throw error;
  }
  let webhookSnapshot: Array<{
    taskId: string;
    sessionId: string | null;
    webhookId: string;
  }> = [];
  try {
    webhookSnapshot = await loadScheduledTaskWebhooks(projectRoot);
  } catch (error) {
    writeStderrLine(
      `qwen serve: failed to snapshot scheduled task webhooks before session deletion: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const targets = new Set(sessionIds.map(cronTaskSessionDeletionId));
  const removedDeletionIds: string[] = [];
  let removedTasks: Array<{ taskId: string; sessionId: string }> = [];
  await updateCronTasks(
    projectRoot,
    (tasks) => {
      const removed: Array<{ taskId: string; sessionId: string }> = [];
      const next = tasks.filter((task) => {
        if (
          !isBoundTask(task) ||
          !targets.has(cronTaskSessionDeletionId(task.sessionId))
        )
          return true;
        removedDeletionIds.push(JSON.stringify([task.sessionId, task.id]));
        removed.push({ taskId: task.id, sessionId: task.sessionId });
        return false;
      });
      removedTasks = removed;
      return next.length === tasks.length ? tasks : next;
    },
    { ...options, deletionIds: () => [...removedDeletionIds, ...targets] },
  );
  for (const removed of removedTasks) {
    const webhookIds = webhookSnapshot
      .filter(
        (record) =>
          record.taskId === removed.taskId &&
          record.sessionId === removed.sessionId,
      )
      .map((record) => record.webhookId);
    await cascadeDeleteScheduledTaskWebhookRecord(
      projectRoot,
      removed.taskId,
      removed.sessionId,
      webhookIds.length > 0 ? { webhookIds } : undefined,
    ).catch((error) => {
      writeStderrLine(
        `qwen serve: failed to clean up scheduled task webhook for ${removed.taskId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
  await reconcileScheduledTaskWebhooks(projectRoot).catch((error) => {
    writeStderrLine(
      `qwen serve: failed to reconcile scheduled task webhooks after session deletion: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
}
