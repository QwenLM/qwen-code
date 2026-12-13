import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';
import {
  useActions,
  useDaemonSessionOwnerGuard,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';

// The daemon pushes a change event; this only backs it up if one is missed.
const RUNNING_POLL_INTERVAL_MS = 10_000;

/**
 * The launches this session made that the daemon lists for it: a person's
 * `/send`, and the model's `create_sub_session` in `first-turn` mode or in
 * `sent` mode when the daemon reports it back.
 * Re-read when the daemon says one started or settled, when `refreshKey`
 * changes, and slowly while one is still running.
 */
export function useSubSessionTasks(
  sessionId: string | undefined,
  enabled: boolean,
  refreshKey = 0,
  lockedWorkspaceCwd?: string,
): DaemonSessionSubSessionTaskStatus[] {
  const actions = useActions();
  const ownerGuard = useDaemonSessionOwnerGuard();
  const ownerRef = useRef(ownerGuard.capture());
  if (!ownerRef.current?.isCurrent()) ownerRef.current = ownerGuard.capture();
  const owner = ownerRef.current;
  const signals = useWorkspaceEventSignals();
  const version = sessionId
    ? (signals?.subSessionTaskVersions?.[sessionId] ?? 0)
    : 0;
  const [tasks, setTasks] = useState<DaemonSessionSubSessionTaskStatus[]>([]);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    setTasks([]);
  }, [owner, sessionId]);

  useEffect(() => {
    if (!enabled || !sessionId) return;
    let disposed = false;
    actions
      .getTasks({
        silent: true,
        includeSubSessions: true,
        includeRemoteSubSessions: true,
      })
      .then((snapshot) => {
        if (disposed || !owner.isCurrent() || snapshot.sessionId !== sessionId)
          return;
        setTasks(snapshot.subSessions ?? []);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [actions, enabled, owner, refreshKey, sessionId, tick, version]);

  const running = tasks.some((task) => task.status === 'running');
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(
      () => setTick((value) => value + 1),
      RUNNING_POLL_INTERVAL_MS,
    );
    return () => clearInterval(timer);
  }, [running]);

  // A locked workspace may not list launches into another one.
  return useMemo(
    () =>
      lockedWorkspaceCwd
        ? tasks.filter((task) => task.workspaceCwd === lockedWorkspaceCwd)
        : tasks,
    [lockedWorkspaceCwd, tasks],
  );
}

/**
 * Opens a sub-session row from the environment panel, preserving the panel
 * across an initial right-panel open only once a local or resolved remote
 * launch actually opens a tab for the same session.
 */
export function useOpenEnvironmentSubSession(deps: {
  logicalSessionKey: string | undefined;
  artifactPanelOpenRef: { readonly current: boolean };
  environmentOpenRef: {
    readonly current: { readonly sessionKey?: string; readonly open: boolean };
  };
  preserveEnvironmentPanelRef: { current: boolean };
  openLocal: (task: DaemonSessionSubSessionTaskStatus) => void;
  openRemote: (
    task: DaemonSessionSubSessionTaskStatus,
    toggle: boolean,
    options: { beforeOpen: () => void },
  ) => void;
}) {
  const {
    logicalSessionKey,
    artifactPanelOpenRef,
    environmentOpenRef,
    preserveEnvironmentPanelRef,
    openLocal,
    openRemote,
  } = deps;
  return useCallback(
    (task: DaemonSessionSubSessionTaskStatus) => {
      const preserveIfEnvOpen = () => {
        if (
          !artifactPanelOpenRef.current &&
          environmentOpenRef.current.open &&
          environmentOpenRef.current.sessionKey === logicalSessionKey
        ) {
          preserveEnvironmentPanelRef.current = true;
        }
      };
      if (task.daemonLink) {
        openRemote(task, false, { beforeOpen: preserveIfEnvOpen });
        return;
      }
      preserveIfEnvOpen();
      openLocal(task);
    },
    [
      artifactPanelOpenRef,
      environmentOpenRef,
      logicalSessionKey,
      openLocal,
      openRemote,
      preserveEnvironmentPanelRef,
    ],
  );
}
