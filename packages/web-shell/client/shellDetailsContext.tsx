/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  type MutableRefObject,
  type PropsWithChildren,
} from 'react';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonSessionShellTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
} from '@qwen-code/sdk/daemon';

export interface OpenShellDetailsRequest {
  taskId: string;
}

export type OpenShellDetails = (
  request: OpenShellDetailsRequest,
) => Promise<boolean>;

export interface ShellDetailsContextValue {
  onOpen: OpenShellDetails;
  getTask: (taskId: string) => DaemonSessionShellTaskStatus | undefined;
  canOpen?: boolean;
  sessionId?: string;
  snapshotAt?: number;
  runningShells?: readonly DaemonSessionShellTaskStatus[];
  getTaskRuntime?: DaemonSessionActions['getTaskRuntime'];
}

export type ShellDetailsOpener = (
  task: DaemonSessionShellTaskStatus,
  sessionId: string,
  sessionActions: DaemonSessionActions,
) => void;

const ShellDetailsContext = createContext<ShellDetailsContextValue | undefined>(
  undefined,
);

const ShellDetailsOpenerContext = createContext<ShellDetailsOpener | undefined>(
  undefined,
);

export function ShellDetailsProvider({
  onOpen,
  getTask,
  canOpen,
  children,
}: PropsWithChildren<
  Pick<ShellDetailsContextValue, 'onOpen' | 'getTask' | 'canOpen'>
>) {
  const value = useMemo(
    () => ({ onOpen, getTask, canOpen }),
    [canOpen, getTask, onOpen],
  );
  return (
    <ShellDetailsContext.Provider value={value}>
      {children}
    </ShellDetailsContext.Provider>
  );
}

export function useShellDetails(): ShellDetailsContextValue | undefined {
  return useContext(ShellDetailsContext);
}

export function OptionalShellDetailsProvider({
  value,
  children,
}: PropsWithChildren<{ value?: ShellDetailsContextValue }>) {
  if (!value) return <>{children}</>;
  return (
    <ShellDetailsContext.Provider value={value}>
      {children}
    </ShellDetailsContext.Provider>
  );
}

export function SessionShellDetailsProvider({
  tasks,
  sessionId,
  sessionActions,
  onOpenShell,
  children,
}: PropsWithChildren<UseShellDetailsValueOptions>) {
  const value = useShellDetailsValue({
    tasks,
    sessionId,
    sessionActions,
    onOpenShell,
  });
  return (
    <OptionalShellDetailsProvider value={value}>
      {children}
    </OptionalShellDetailsProvider>
  );
}

export function ShellDetailsOpenerProvider({
  onOpenShell,
  children,
}: PropsWithChildren<{ onOpenShell?: ShellDetailsOpener }>) {
  return (
    <ShellDetailsOpenerContext.Provider value={onOpenShell}>
      {children}
    </ShellDetailsOpenerContext.Provider>
  );
}

export function useShellDetailsOpener(): ShellDetailsOpener | undefined {
  return useContext(ShellDetailsOpenerContext);
}

export function openShellDetailsOnce(
  requestRef: MutableRefObject<object | null>,
  open: () => Promise<boolean>,
  onUnavailable?: () => void,
): void {
  if (requestRef.current) return;
  const request = {};
  requestRef.current = request;
  void open()
    .catch(() => false)
    .then((opened) => {
      if (requestRef.current !== request) return;
      requestRef.current = null;
      if (!opened) onUnavailable?.();
    });
}

export function findShellTaskById(
  tasks: readonly DaemonSessionTaskWithWorkflowStatus[],
  taskId: string,
): DaemonSessionShellTaskStatus | undefined {
  return tasks.find(
    (task): task is DaemonSessionShellTaskStatus =>
      task.kind === 'shell' && task.id === taskId,
  );
}

export interface UseShellDetailsValueOptions {
  tasks: readonly DaemonSessionTaskWithWorkflowStatus[];
  sessionId: string | undefined;
  sessionActions: DaemonSessionActions;
  onOpenShell: ShellDetailsOpener | undefined;
}

export function useShellDetailsValue({
  tasks,
  sessionId,
  sessionActions,
  onOpenShell,
}: UseShellDetailsValueOptions): ShellDetailsContextValue | undefined {
  const taskMap = useMemo(() => {
    const map = new Map<string, DaemonSessionShellTaskStatus>();
    for (const task of tasks) {
      if (task.kind === 'shell') map.set(task.id, task);
    }
    return map;
  }, [tasks]);

  const snapshotRef = useRef({ tasks, at: Date.now() });
  if (snapshotRef.current.tasks !== tasks) {
    snapshotRef.current = { tasks, at: Date.now() };
  }
  const snapshotAt = snapshotRef.current.at;

  const taskMapRef = useRef(taskMap);
  taskMapRef.current = taskMap;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const getTask = useCallback(
    (taskId: string) => taskMap.get(taskId),
    [taskMap],
  );

  const onOpen = useCallback<OpenShellDetails>(
    async ({ taskId }) => {
      const capturedSessionId = sessionIdRef.current;
      if (!capturedSessionId || !onOpenShell) return false;
      let task = taskMapRef.current.get(taskId);
      if (!task && sessionActions.getTasks) {
        try {
          const snapshot = await sessionActions.getTasks();
          if (snapshot.sessionId !== capturedSessionId) {
            return false;
          }
          task = findShellTaskById(snapshot.tasks, taskId);
        } catch {
          return false;
        }
      }
      if (!task || sessionIdRef.current !== capturedSessionId) return false;
      onOpenShell(task, capturedSessionId, sessionActions);
      return true;
    },
    [onOpenShell, sessionActions],
  );

  return useMemo(() => {
    if (!onOpenShell && taskMap.size === 0) return undefined;
    return {
      onOpen,
      getTask,
      canOpen: Boolean(onOpenShell),
      sessionId,
      snapshotAt,
      getTaskRuntime: sessionActions.getTaskRuntime,
      runningShells: Array.from(taskMap.values()).filter(
        (task) => task.isBackgrounded !== false && task.status === 'running',
      ),
    };
  }, [
    getTask,
    onOpen,
    onOpenShell,
    sessionActions,
    sessionId,
    snapshotAt,
    taskMap,
  ]);
}
