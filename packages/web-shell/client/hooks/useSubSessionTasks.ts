/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonSessionLiveState,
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
import {
  buildSubSessionFleetEntries,
  isSubSessionIssueBucket,
  resolveSubSessionTaskBucket,
  subSessionSummaryKey,
  subSessionTaskTargetKey,
} from '../components/panels/sub-session-fleet-model';
import {
  getManagedSubSessionWorkspaceId,
  isManagedSubSessionTask,
} from '../utils/managed-sub-session';

// The daemon pushes a change event; this only backs it up if one is missed.
const RUNNING_POLL_INTERVAL_MS = 10_000;
const EMPTY_SUMMARIES: ReadonlyMap<string, DaemonSessionSummary> = new Map();
const EMPTY_TASKS: DaemonSessionSubSessionTaskStatus[] = [];

function laterIsoTimestamp(
  a: string | undefined,
  b: string | undefined,
): string | undefined {
  const bMs = b ? Date.parse(b) : Number.NaN;
  if (!Number.isFinite(bMs)) return a;
  const aMs = a ? Date.parse(a) : Number.NaN;
  if (!Number.isFinite(aMs)) return b;
  return bMs > aMs ? b : a;
}

function isoOrUndefined(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return Number.isFinite(Date.parse(value)) ? value : undefined;
}

function sameOptionalJson(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

function sameFleetSummary(
  left: DaemonSessionSummary,
  right: DaemonSessionSummary,
): boolean {
  return (
    left === right ||
    (left.sessionId === right.sessionId &&
      left.workspaceCwd === right.workspaceCwd &&
      left.recencyAt === right.recencyAt &&
      left.updatedAt === right.updatedAt &&
      left.hasActivePrompt === right.hasActivePrompt &&
      left.activeWorkState === right.activeWorkState &&
      left.hasRunningBackgroundTasks === right.hasRunningBackgroundTasks &&
      left.isWaitingForPermission === right.isWaitingForPermission &&
      left.isWaitingForUserQuestion === right.isWaitingForUserQuestion &&
      left.hasTurnError === right.hasTurnError &&
      sameOptionalJson(left.turnError, right.turnError) &&
      left.pendingPromptCount === right.pendingPromptCount &&
      sameOptionalJson(left.backgroundTurn, right.backgroundTurn) &&
      left.worktree?.branch === right.worktree?.branch &&
      left.worktree?.slug === right.worktree?.slug &&
      left.branch?.name === right.branch?.name &&
      JSON.stringify(left.prs) === JSON.stringify(right.prs))
  );
}

function fillMissingSummaryFields(
  summary: DaemonSessionSummary,
  live: DaemonSessionLiveState | undefined,
): DaemonSessionSummary {
  if (!live) return summary;
  const needsPermission = summary.isWaitingForPermission === undefined;
  const needsQuestion = summary.isWaitingForUserQuestion === undefined;
  const needsActivePrompt = summary.hasActivePrompt === undefined;
  const needsTurnError =
    summary.hasTurnError === undefined && live.hasTurnError !== undefined;
  const needsActiveWorkState =
    summary.activeWorkState === undefined && live.activeWorkState !== undefined;
  const needsBackgroundTasks =
    summary.hasRunningBackgroundTasks === undefined &&
    live.hasRunningBackgroundTasks !== undefined;
  const needsBackgroundTurn =
    summary.backgroundTurn === undefined && live.backgroundTurn !== undefined;
  const nextRecencyAt = laterIsoTimestamp(summary.recencyAt, live.recencyAt);
  const nextUpdatedAt = laterIsoTimestamp(summary.updatedAt, live.updatedAt);
  const useLiveRecency = nextRecencyAt !== summary.recencyAt;
  const useLiveUpdated = nextUpdatedAt !== summary.updatedAt;
  if (
    !needsPermission &&
    !needsQuestion &&
    !needsActivePrompt &&
    !needsTurnError &&
    !needsActiveWorkState &&
    !needsBackgroundTasks &&
    !needsBackgroundTurn &&
    !useLiveRecency &&
    !useLiveUpdated
  ) {
    return summary;
  }
  return {
    ...summary,
    ...(useLiveRecency && nextRecencyAt !== undefined
      ? { recencyAt: nextRecencyAt }
      : {}),
    ...(useLiveUpdated && nextUpdatedAt !== undefined
      ? { updatedAt: nextUpdatedAt }
      : {}),
    ...(needsPermission
      ? { isWaitingForPermission: live.isWaitingForPermission }
      : {}),
    ...(needsQuestion
      ? { isWaitingForUserQuestion: live.isWaitingForUserQuestion }
      : {}),
    ...(needsActivePrompt ? { hasActivePrompt: live.hasActivePrompt } : {}),
    ...(needsTurnError ? { hasTurnError: live.hasTurnError } : {}),
    ...(needsActiveWorkState ? { activeWorkState: live.activeWorkState } : {}),
    ...(needsBackgroundTasks
      ? { hasRunningBackgroundTasks: live.hasRunningBackgroundTasks }
      : {}),
    ...(needsBackgroundTurn ? { backgroundTurn: live.backgroundTurn } : {}),
  };
}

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
  includeManagedSubSessions = false,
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
      includeManagedSubSessions,
      owner,
      refreshKey,
      sessionId,
      tick,
      version,
    }),
    [
      actions,
      enabled,
      includeManagedSubSessions,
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
    const { actions, enabled, includeManagedSubSessions, owner, sessionId } =
      request;
    if (!enabled || !sessionId) return;
    let disposed = false;
    actions
      .getTasks({
        silent: true,
        includeSubSessions: true,
        includeRemoteSubSessions: true,
        ...(includeManagedSubSessions
          ? { includeManagedSubSessions: true }
          : {}),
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
      tasks.filter((task) =>
        isManagedSubSessionTask(task)
          ? includeManagedSubSessions && getManagedSubSessionWorkspaceId(task)
          : !lockedWorkspaceCwd || task.workspaceCwd === lockedWorkspaceCwd,
      ),
    [includeManagedSubSessions, lockedWorkspaceCwd, tasks],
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
  openManaged?: (sessionId: string, workspaceId?: string) => void;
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
    openManaged,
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
    Boolean(openManaged && !lockedWorkspaceCwd),
  );
  const { acknowledged, acknowledge } = useSubSessionAttention(
    tasks,
    workspace?.baseUrl,
    logicalSessionKey,
  );
  const overviewTasks = useMemo(
    () => tasks.filter((task) => !isManagedSubSessionTask(task)),
    [tasks],
  );
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const onOpenSubSession = useCallback(
    (task: DaemonSessionSubSessionTaskStatus) => {
      if (isManagedSubSessionTask(task)) {
        const workspaceId = getManagedSubSessionWorkspaceId(task);
        if (workspaceId && !lockedWorkspaceCwd)
          openManaged?.(task.sessionId, workspaceId);
        return;
      }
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
      lockedWorkspaceCwd,
      logicalSessionKey,
      openLocal,
      openManaged,
      openRemote,
      preserveEnvironmentPanelRef,
    ],
  );

  const localWorkspaceCwdsKey = useMemo(() => {
    const cwds = new Set<string>();
    for (const task of tasks) {
      if (task.daemonLink || isManagedSubSessionTask(task)) continue;
      const cwd = task.workspaceCwd || workspaceCwd;
      if (cwd) cwds.add(cwd);
    }
    return JSON.stringify([...cwds].sort());
  }, [tasks, workspaceCwd]);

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
      if (task.daemonLink || isManagedSubSessionTask(task)) continue;
      const cwd = task.workspaceCwd || workspaceCwd;
      if (!cwd) continue;
      const peeked = store.peekSessionSummary(task.sessionId, cwd);
      const summary = peeked?.workspaceCwd === cwd ? peeked : undefined;
      const live =
        typeof store.getLiveSession === 'function'
          ? store.getLiveSession(cwd, task.sessionId)
          : undefined;
      const liveRecencyAt = isoOrUndefined(live?.recencyAt);
      const liveUpdatedAt = isoOrUndefined(live?.updatedAt);
      let resolved: DaemonSessionSummary;
      if (summary) {
        resolved = fillMissingSummaryFields(summary, live);
      } else if (live) {
        resolved = {
          sessionId: task.sessionId,
          workspaceCwd: cwd,
          hasActivePrompt: live.hasActivePrompt,
          ...(live.activeWorkState !== undefined
            ? { activeWorkState: live.activeWorkState }
            : {}),
          ...(live.backgroundTurn !== undefined
            ? { backgroundTurn: live.backgroundTurn }
            : {}),
          ...(live.hasRunningBackgroundTasks !== undefined
            ? { hasRunningBackgroundTasks: live.hasRunningBackgroundTasks }
            : {}),
          ...(liveRecencyAt !== undefined ? { recencyAt: liveRecencyAt } : {}),
          ...(liveUpdatedAt !== undefined ? { updatedAt: liveUpdatedAt } : {}),
          isWaitingForPermission: live.isWaitingForPermission,
          isWaitingForUserQuestion: live.isWaitingForUserQuestion,
          ...(live.hasTurnError !== undefined
            ? { hasTurnError: live.hasTurnError }
            : {}),
        };
      } else {
        continue;
      }
      map.set(subSessionSummaryKey(task.sessionId, cwd), resolved);
    }
    setCatalogSummaries((prev) => {
      if (map.size === 0) {
        return prev.size === 0 ? prev : EMPTY_SUMMARIES;
      }
      if (prev.size === map.size) {
        let unchanged = true;
        for (const [key, summary] of map) {
          const old = prev.get(key);
          if (old && sameFleetSummary(old, summary)) continue;
          unchanged = false;
          break;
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
    let active = true;
    const readAfterLiveUpdate = () => {
      // applyLiveState notifies live listeners before rewriting cached page rows.
      queueMicrotask(() => {
        if (active) readSummaries();
      });
    };
    const unsubs = cwds.flatMap((cwd) => {
      const subscriptions = [store.subscribeWorkspacePages(cwd, readSummaries)];
      if (typeof store.subscribeLiveSessions === 'function') {
        subscriptions.push(
          store.subscribeLiveSessions(cwd, readAfterLiveUpdate),
        );
      }
      return subscriptions;
    });
    return () => {
      active = false;
      for (const unsub of unsubs) unsub();
    };
  }, [client, localWorkspaceCwdsKey, readSummaries]);

  const cancelSubSession = useCallback(
    async (task: DaemonSessionSubSessionTaskStatus) => {
      if (
        task.daemonLink ||
        isManagedSubSessionTask(task) ||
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

  const fleetSubSessions = useMemo(() => {
    const entries = buildSubSessionFleetEntries(tasks, {
      baseWorkspaceCwd: workspaceCwd,
      catalogSummaries,
    });
    const hiddenGroupKeys = new Set(
      entries
        .filter(
          (entry) =>
            acknowledged.has(entry.task) &&
            isSubSessionIssueBucket(entry.bucket),
        )
        .map((entry) => subSessionTaskTargetKey(entry.task, workspaceCwd)),
    );
    return tasks.filter((task) => {
      if (hiddenGroupKeys.has(subSessionTaskTargetKey(task, workspaceCwd))) {
        return false;
      }
      return (
        !acknowledged.has(task) ||
        !isSubSessionIssueBucket(
          resolveSubSessionTaskBucket(task, {
            baseWorkspaceCwd: workspaceCwd,
            catalogSummaries,
          }),
        )
      );
    });
  }, [acknowledged, catalogSummaries, tasks, workspaceCwd]);

  return useMemo(
    () => ({
      tasks,
      overviewTasks,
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
        subSessions: fleetSubSessions,
        hasOverviewHistory: overviewTasks.length > 0,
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
      fleetSubSessions,
      hasTaskSnapshot,
      onCancelSubSession,
      onOpenPanel,
      onOpenSubSession,
      overviewTasks,
      tasks,
      workspaceCwd,
    ],
  );
}
