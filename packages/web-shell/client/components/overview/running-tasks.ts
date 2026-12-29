/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonClient,
  DaemonSessionTaskWithWorkflowStatus,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { resolveBatchChunkLimit } from '../../session-catalog/workspace-session-live-state';
import { isActiveBackgroundTask } from '../composer/composerTaskHelpers';
import { scheduledRunTaskId } from '../sidebar/scheduled-task-session-groups';
import { isLiveVoiceCard, type SessionIdentity } from './overview-model';

export type TaskClient = Pick<
  DaemonClient,
  | 'getSessionsLiveState'
  | 'sessionStatus'
  | 'sessionWorkflowTasks'
  | 'sessionTaskCancel'
>;

export type RunningRow = SessionIdentity & {
  name: string;
  task:
    | DaemonSessionTaskWithWorkflowStatus
    | { kind: 'workflow'; id: string; status: 'starting' }
    | { kind: 'scheduled'; id: string; status: 'running' };
};

function isOwnerScope(session: {
  sessionId: string;
  workspaceCwd: string;
  sourceType?: string;
  sourceId?: string;
}) {
  return session.sourceType !== 'standalone' && !isLiveVoiceCard(session);
}

function isSameOwner(
  session: { sessionId: string; workspaceCwd: string },
  owner: SessionIdentity,
) {
  return (
    session.sessionId === owner.sessionId &&
    session.workspaceCwd === owner.workspaceCwd
  );
}

export async function readOwner(client: TaskClient, owner: SessionIdentity) {
  const session = await client.sessionStatus(owner.sessionId);
  if (!isSameOwner(session, owner) || !isOwnerScope(session))
    throw new Error('Session owner changed');
  return session;
}

export async function readTasks(client: TaskClient, sessionId: string) {
  const snapshot = await client.sessionWorkflowTasks(sessionId);
  if (snapshot.sessionId !== sessionId) throw new Error('Task owner changed');
  let incomplete = false;
  const tasks = snapshot.tasks.filter((task) => {
    if (!task.id || (task.status !== 'running' && task.status !== 'pausing'))
      return false;
    // A session-wide flag cannot distinguish mixed foreground/background work.
    if (
      (task.kind === 'shell' && typeof task.isBackgrounded !== 'boolean') ||
      (task.kind === 'agent' &&
        task.isBackgrounded &&
        typeof task.isIdle !== 'boolean')
    ) {
      incomplete = true;
      return false;
    }
    return (
      isActiveBackgroundTask(task) &&
      (task.kind !== 'workflow' ||
        (!task.isHistorical &&
          (!task.parentSessionId || task.parentSessionId === sessionId)))
    );
  });
  const starting = new Set(snapshot.startingWorkflowRunIds);
  for (const task of tasks) {
    if (task.kind === 'workflow') starting.delete(task.id);
  }
  const activeVideo = snapshot.videoTasks?.some(
    (video) => video.sessionId === sessionId && video.active,
  );
  return { tasks, starting, incomplete, activeVideo };
}

export async function loadRunningTasks(
  client: TaskClient,
  workspaces: readonly DaemonWorkspaceCapability[],
  signal: AbortSignal,
  maxBatchWorkspaces?: number,
) {
  const rows: RunningRow[] = [];
  const missing = new Set<string>();
  const candidates: SessionIdentity[] = [];
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  const local = workspaces.filter(
    (w) => w.kind !== 'live' && w.trusted && !w.ssh && w.id && w.cwd,
  );
  const limit = resolveBatchChunkLimit(maxBatchWorkspaces);
  for (let i = 0; i < local.length && !signal.aborted; i += limit) {
    const batch = local.slice(i, i + limit);
    try {
      const result = await client.getSessionsLiveState(
        { workspaces: batch.map((w) => w.id) },
        { signal },
      );
      for (const { id, cwd } of batch) {
        const matches = result.workspaces.filter((w) => w.workspace === id);
        const member = matches[0];
        if (
          matches.length !== 1 ||
          !member ||
          !('sessions' in member) ||
          member.workspaceId !== id ||
          member.cwd !== cwd
        ) {
          missing.add(cwd);
          continue;
        }
        for (const session of member.sessions) {
          const { sessionId } = session;
          if (!sessionId) {
            missing.add(cwd);
            continue;
          }
          if (seen.has(sessionId)) ambiguous.add(sessionId);
          seen.add(sessionId);
          if (
            session.hasRunningBackgroundTasks ||
            session.hasActivePrompt ||
            session.activeWorkState === 'active'
          ) {
            candidates.push({ sessionId, workspaceCwd: cwd });
          } else if (
            session.hasRunningBackgroundTasks === undefined &&
            session.activeWorkState !== 'idle'
          ) {
            missing.add(cwd);
          }
        }
      }
    } catch {
      for (const w of batch) missing.add(w.cwd);
    }
  }
  let next = 0;
  async function worker() {
    while (next < candidates.length && !signal.aborted) {
      const owner = candidates[next++]!;
      const { sessionId, workspaceCwd } = owner;
      if (ambiguous.has(sessionId)) {
        missing.add(workspaceCwd);
        continue;
      }
      try {
        const session = await client.sessionStatus(sessionId);
        if (signal.aborted) return;
        if (!isOwnerScope(session)) continue;
        if (!isSameOwner(session, owner)) {
          missing.add(workspaceCwd);
          continue;
        }
        const name = session.displayName?.trim() || sessionId;
        const scheduled =
          session.sourceType === 'scheduled_task'
            ? session.sourceId
            : scheduledRunTaskId(session);
        if (scheduled && session.hasActivePrompt && !session.backgroundTurn)
          rows.push({
            ...owner,
            name,
            task: { kind: 'scheduled', id: scheduled, status: 'running' },
          });
        const { tasks, starting, incomplete, activeVideo } = await readTasks(
          client,
          sessionId,
        );
        if (signal.aborted) return;
        if (
          incomplete ||
          (!tasks.length &&
            !starting.size &&
            !activeVideo &&
            session.hasRunningBackgroundTasks)
        )
          missing.add(workspaceCwd);
        for (const task of tasks) rows.push({ ...owner, name, task });
        for (const id of starting) {
          rows.push({
            ...owner,
            name,
            task: { kind: 'workflow', id, status: 'starting' },
          });
        }
      } catch {
        missing.add(workspaceCwd);
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  rows.sort(
    (a, b) =>
      a.workspaceCwd.localeCompare(b.workspaceCwd) ||
      a.sessionId.localeCompare(b.sessionId) ||
      a.task.id.localeCompare(b.task.id),
  );
  return { rows, missing: [...missing] };
}
