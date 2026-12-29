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
import { isBackgroundChipTask } from '../composer/composerTaskHelpers';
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
  task: DaemonSessionTaskWithWorkflowStatus | { kind: 'scheduled'; id: string };
};

export async function readOwner(client: TaskClient, owner: SessionIdentity) {
  const session = await client.sessionStatus(owner.sessionId);
  if (
    session.sessionId !== owner.sessionId ||
    session.workspaceCwd !== owner.workspaceCwd ||
    session.sourceType === 'standalone' ||
    isLiveVoiceCard(session)
  )
    throw new Error('Session owner changed');
  return session;
}

export async function readTasks(client: TaskClient, sessionId: string) {
  const snapshot = await client.sessionWorkflowTasks(sessionId);
  if (snapshot.sessionId !== sessionId) throw new Error('Task owner changed');
  return snapshot.tasks.filter(
    (task) =>
      task.id &&
      task.status === 'running' &&
      isBackgroundChipTask(task) &&
      (task.kind !== 'workflow' ||
        (!task.isHistorical &&
          (!task.parentSessionId || task.parentSessionId === sessionId))),
  );
}

export async function loadRunningTasks(
  client: TaskClient,
  workspaces: readonly DaemonWorkspaceCapability[],
  signal: AbortSignal,
) {
  const rows: RunningRow[] = [];
  const missing = new Set<string>();
  const candidates: SessionIdentity[] = [];
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  const local = workspaces.filter(
    (w) => w.kind !== 'live' && w.trusted && !w.ssh && w.id && w.cwd,
  );
  for (let i = 0; i < local.length && !signal.aborted; i += 20) {
    const batch = local.slice(i, i + 20);
    try {
      const result = await client.getSessionsLiveState({
        workspaces: batch.map((w) => w.id),
      });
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
        const session = await readOwner(client, owner);
        if (signal.aborted) return;
        const name = session.displayName?.trim() || sessionId;
        const scheduled =
          session.sourceType === 'scheduled_task'
            ? session.sourceId
            : scheduledRunTaskId(session);
        if (scheduled && session.hasActivePrompt && !session.backgroundTurn)
          rows.push({
            ...owner,
            name,
            task: { kind: 'scheduled', id: scheduled },
          });
        const tasks = await readTasks(client, sessionId);
        if (!tasks.length && session.hasRunningBackgroundTasks)
          missing.add(workspaceCwd);
        for (const task of tasks) rows.push({ ...owner, name, task });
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
  return { rows, missing: [...missing], unavailable: !local.length };
}
