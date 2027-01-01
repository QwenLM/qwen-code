/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { useManagedTasks } from './use-managed-tasks';

export function useManagedTaskPanel(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  summary: ManagedAgentSessionSummary | undefined,
  options: {
    denied: boolean;
    interactive: boolean;
    hostSessionOnly: boolean;
    cancelPending: boolean;
  },
) {
  const { denied, interactive, hostSessionOnly, cancelPending } = options;
  const [panelSession, setTaskPanelSession] = useState<string>();
  const taskPanelOpen = !!sessionId && panelSession === sessionId;
  const tasksEnabled = !denied && summary?.capabilities.tasks === true;
  const pending = !summary && !denied;
  // During a Session reload keep the owner stable, but pause all panel reads.
  const previousWorkspace = useRef<string | undefined>(undefined);
  const workspaceId = pending
    ? previousWorkspace.current
    : summary?.workspace?.workspaceId;
  useEffect(() => {
    previousWorkspace.current = workspaceId;
  }, [workspaceId]);
  useEffect(() => setTaskPanelSession(undefined), [provider, sessionId]);
  const tasks = useManagedTasks(
    provider,
    clientId,
    tasksEnabled || pending ? sessionId : undefined,
    interactive && tasksEnabled && (taskPanelOpen || cancelPending),
    workspaceId,
  );

  const key = `qwen-managed-task-view:${JSON.stringify([
    provider.storageKey,
    clientId,
    hostSessionOnly,
    hostSessionOnly && sessionId,
  ])}`;
  const initial = useRef(true);
  const { selectedId, cursors, select } = tasks;
  useEffect(() => {
    if (pending && sessionId && (initial.current || taskPanelOpen)) return;
    const restore = initial.current;
    initial.current = false;
    const allowed = tasksEnabled && sessionId && provider.tasks;
    try {
      if (restore && allowed) {
        const saved: Record<string, unknown> | null = JSON.parse(
          sessionStorage.getItem(key) ?? 'null',
        );
        if (
          saved?.['sessionId'] === sessionId &&
          saved['workspaceId'] === workspaceId &&
          typeof saved['taskId'] === 'string' &&
          saved['taskId'] &&
          Array.isArray(saved['cursors']) &&
          saved['cursors'].every(
            (cursor: unknown) => typeof cursor === 'string' && !!cursor,
          )
        ) {
          setTaskPanelSession(sessionId);
          select(saved['taskId'], saved['cursors']);
          return;
        }
      }
      if (allowed && taskPanelOpen && selectedId) {
        sessionStorage.setItem(
          key,
          JSON.stringify({
            sessionId,
            workspaceId,
            taskId: selectedId,
            cursors,
          }),
        );
      } else sessionStorage.removeItem(key);
    } catch {
      // Embedded hosts can disable storage.
    }
  }, [
    key,
    pending,
    tasksEnabled,
    sessionId,
    workspaceId,
    provider,
    taskPanelOpen,
    selectedId,
    cursors,
    select,
  ]);
  return { tasks, tasksEnabled, taskPanelOpen, setTaskPanelSession };
}
