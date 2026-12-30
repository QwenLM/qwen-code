/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  useActions,
  useDaemonSessionOwnerGuard,
  useWorkspace,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { SESSION_SUB_SESSION_SEND_FEATURE } from '../constants/sessions';
import { useI18n } from '../i18n';
import { useSubSessionAttention } from './use-sub-session-attention';
import { useWebShellPortalRoot } from '../portalRoot';
import { requestToast } from '../components/ToastHost';
import { getSessionCatalogStore } from '../session-catalog/session-catalog-store';

// The daemon pushes a change event; this only backs it up if one is missed.
const RUNNING_POLL_INTERVAL_MS = 10_000;
const EMPTY_SUMMARIES: ReadonlyMap<string, DaemonSessionSummary> = new Map();
const EMPTY_TASKS: DaemonSessionSubSessionTaskStatus[] = [];

/**
 * The launches this session made that the daemon lists for it: a person's
 * `/send`, and the model's `create_sub_session` in `first-turn` mode or in
 * `sent` mode when the daemon reports it back.
 * Re-read when the daemon says one started or settled, when `refreshKey`
 * changes, and slowly while one is still running.
 */
function useSubSessionTasks(
  sessionId: string | undefined,
  enabled: boolean,
  refreshKey = 0,
  lockedWorkspaceCwd?: string,
  skipInitialRefresh = false,
) {
  const actions = useActions();
  const ownerGuard = useDaemonSessionOwnerGuard();
  const ownerRef = useRef(ownerGuard.capture());
  if (!ownerRef.current?.isCurrent()) ownerRef.current = ownerGuard.capture();
  const owner = ownerRef.current;
  const signals = useWorkspaceEventSignals();
  const version = sessionId
    ? (signals?.subSessionTaskVersions?.[sessionId] ?? 0)
    : 0;
  const freshBaselineRef = useRef<{
    owner: typeof owner;
    refreshKey: number;
    version: number;
  } | null>(null);
  if (freshBaselineRef.current?.owner !== owner) {
    freshBaselineRef.current = { owner, refreshKey, version };
  }
  const [tasks, setTasks] = useState<DaemonSessionSubSessionTaskStatus[]>([]);
  const [tick, setTick] = useState(0);
  const skipThisFetch =
    skipInitialRefresh &&
    tick === 0 &&
    Object.is(refreshKey, freshBaselineRef.current.refreshKey) &&
    Object.is(version, freshBaselineRef.current.version);
  const request = useMemo(
    () => ({
      actions,
      enabled: enabled && !skipThisFetch,
      owner,
      refreshKey,
      sessionId,
      tick,
      version,
    }),
    [
      actions,
      enabled,
      owner,
      refreshKey,
      sessionId,
      skipThisFetch,
      tick,
      version,
    ],
  );
  const [successfulRequest, setSuccessfulRequest] = useState<typeof request>();

  useEffect(() => {
    setTasks([]);
  }, [owner, sessionId]);

  useEffect(() => {
    const { actions, enabled, owner, sessionId } = request;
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
        setSuccessfulRequest(request);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [request]);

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
  const visible = useMemo(
    () =>
      lockedWorkspaceCwd
        ? tasks.filter((task) => task.workspaceCwd === lockedWorkspaceCwd)
        : tasks,
    [lockedWorkspaceCwd, tasks],
  );
  const hasTaskSnapshot =
    enabled &&
    successfulRequest !== undefined &&
    successfulRequest.owner === owner &&
    successfulRequest.sessionId === sessionId;
  const snapshotTasks = hasTaskSnapshot ? visible : EMPTY_TASKS;
  return {
    tasks: snapshotTasks,
    currentTasks: successfulRequest === request ? snapshotTasks : undefined,
    hasTaskSnapshot,
  };
}

/**
 * The environment panel's whole sub-session surface: the launches to list, the
 * workspace their locations are compared against, fleet catalog enrichment,
 * inline stop control, banner props, and the row opener. A row preserves the
 * panel across an initial right-panel open only once a local or resolved
 * remote launch actually opens a tab for the same session.
 */
export function useEnvironmentSubSessions(deps: {
  connection: {
    sessionId?: string;
    status: string;
    workspaceCwd?: string;
    capabilities?: { features: readonly string[] };
    freshEmptySession?: boolean;
  };
  refreshKey: number;
  tasksSupported?: boolean;
  lockedWorkspaceCwd?: string;
  workspaceCwd?: string;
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
  setEnvironmentPanelOpen?: (open: boolean) => void;
  persistEnvironmentPanelOpen?: (open: boolean) => void;
}) {
  const workspace = useWorkspace();
  const client = workspace?.client;
  const { t } = useI18n();
  const toastScope = useWebShellPortalRoot();
  const [cancelRefreshNonce, setCancelRefreshNonce] = useState(0);
  const [catalogSummaries, setCatalogSummaries] =
    useState<ReadonlyMap<string, DaemonSessionSummary>>(EMPTY_SUMMARIES);
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const cancellingRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const {
    connection,
    refreshKey = 0,
    tasksSupported = true,
    lockedWorkspaceCwd,
    workspaceCwd,
    logicalSessionKey,
    artifactPanelOpenRef,
    environmentOpenRef,
    preserveEnvironmentPanelRef,
    openLocal,
    openRemote,
    setEnvironmentPanelOpen,
    persistEnvironmentPanelOpen,
  } = deps;
  const { tasks, currentTasks, hasTaskSnapshot } = useSubSessionTasks(
    connection.sessionId,
    tasksSupported &&
      connection.status === 'connected' &&
      connection.capabilities?.features.includes(
        SESSION_SUB_SESSION_SEND_FEATURE,
      ) === true,
    refreshKey + cancelRefreshNonce,
    lockedWorkspaceCwd,
    connection.freshEmptySession === true,
  );
  const { acknowledged, acknowledge } = useSubSessionAttention(
    tasks,
    workspace?.baseUrl,
    logicalSessionKey,
  );
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const onOpenSubSession = useCallback(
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

  const localWorkspaceCwdsKey = useMemo(() => {
    const cwds = new Set<string>();
    for (const task of tasks) {
      if (!task.daemonLink && task.workspaceCwd) cwds.add(task.workspaceCwd);
    }
    return JSON.stringify([...cwds].sort());
  }, [tasks]);

  const readSummaries = useCallback(() => {
    if (!client) {
      setCatalogSummaries(EMPTY_SUMMARIES);
      return;
    }
    const store = getSessionCatalogStore(client);
    if (typeof store.peekSessionSummary !== 'function') {
      setCatalogSummaries(EMPTY_SUMMARIES);
      return;
    }
    const map = new Map<string, DaemonSessionSummary>();
    for (const task of tasksRef.current) {
      if (task.daemonLink) continue;
      const summary = store.peekSessionSummary(
        task.sessionId,
        task.workspaceCwd || workspaceCwd,
      );
      if (summary) map.set(task.sessionId, summary);
    }
    setCatalogSummaries((prev) => {
      if (map.size === 0) {
        return prev.size === 0 ? prev : EMPTY_SUMMARIES;
      }
      if (prev.size === map.size) {
        let unchanged = true;
        for (const [sessionId, summary] of map) {
          if (prev.get(sessionId) !== summary) {
            unchanged = false;
            break;
          }
        }
        if (unchanged) return prev;
      }
      return map;
    });
  }, [client, workspaceCwd]);

  useEffect(() => {
    readSummaries();
  }, [readSummaries, tasks]);

  useEffect(() => {
    if (!client) return;
    const cwds = JSON.parse(localWorkspaceCwdsKey) as string[];
    if (cwds.length === 0) return;
    const store = getSessionCatalogStore(client);
    if (typeof store.subscribeWorkspacePages !== 'function') return;
    const unsubs = cwds.map((cwd) =>
      store.subscribeWorkspacePages(cwd, readSummaries),
    );
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [client, localWorkspaceCwdsKey, readSummaries]);

  const cancelSubSession = useCallback(
    async (task: DaemonSessionSubSessionTaskStatus) => {
      if (
        task.daemonLink ||
        !client ||
        typeof client.cancel !== 'function' ||
        cancellingRef.current.has(task.sessionId)
      ) {
        return;
      }
      cancellingRef.current.add(task.sessionId);
      setCancellingIds(new Set(cancellingRef.current));
      try {
        await client.cancel(task.sessionId, undefined, {
          cancelReason: 'user',
        });
        if (mountedRef.current) setCancelRefreshNonce((n) => n + 1);
      } catch {
        if (mountedRef.current) {
          requestToast('error', t('subSessionFleet.stopFailed'), toastScope);
        }
      } finally {
        cancellingRef.current.delete(task.sessionId);
        if (mountedRef.current) {
          setCancellingIds(new Set(cancellingRef.current));
        }
      }
    },
    [client, t, toastScope],
  );

  const onCancelSubSession =
    client && typeof client.cancel === 'function'
      ? cancelSubSession
      : undefined;

  const onOpenPanel = useMemo(
    () =>
      setEnvironmentPanelOpen
        ? () => {
            persistEnvironmentPanelOpen?.(true);
            setEnvironmentPanelOpen(true);
          }
        : undefined,
    [persistEnvironmentPanelOpen, setEnvironmentPanelOpen],
  );

  return useMemo(
    () => ({
      tasks,
      currentTasks,
      hasTaskSnapshot,
      acknowledgedTasks: acknowledged,
      props: {
        subSessions: tasks,
        acknowledgedSubSessions: acknowledged,
        subSessionWorkspaceCwd: workspaceCwd,
        subSessionCatalogSummaries: catalogSummaries,
        onOpenSubSession,
        onCancelSubSession,
        cancellingSubSessionIds: cancellingIds,
      },
      fleet: {
        subSessions: tasks.filter((task) => !acknowledged.has(task)),
        hasOverviewHistory: tasks.length > 0,
        onAcknowledge: acknowledge,
        baseWorkspaceCwd: workspaceCwd,
        catalogSummaries,
        onOpenSubSession,
        onCancelSubSession,
        cancellingSubSessionIds: cancellingIds,
        onOpenPanel,
      },
    }),
    [
      acknowledged,
      acknowledge,
      cancellingIds,
      catalogSummaries,
      currentTasks,
      hasTaskSnapshot,
      onCancelSubSession,
      onOpenPanel,
      onOpenSubSession,
      tasks,
      workspaceCwd,
    ],
  );
}
