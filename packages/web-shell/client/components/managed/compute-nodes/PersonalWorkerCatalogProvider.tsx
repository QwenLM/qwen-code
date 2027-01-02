/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { withWorkerTimeout } from './personal-worker-binding';
import {
  notifyManagedWorkspaceRefresh,
  notifyManagedWorkspaceRemoval,
} from '../local-workspace-managed-import-state';
import {
  isPersonalWorkerWorkspaceId,
  notifyPersonalWorkerCatalogRefresh,
  resolvePersonalWorkerWorkspaceMeta,
  sortPersonalWorkerNodes,
  subscribePersonalWorkerCatalogRefresh,
  type PersonalWorkerWorkspaceMeta,
} from './personal-worker-workspace-meta';
import {
  createWorkerGatewayClient,
  isWorkerGatewayClientError,
  type PersonalWorkspaceRecord,
  type WorkerGatewayClient,
  type WorkerGatewayNode,
  type WorkerGatewayRequester,
} from './worker-gateway-client';

const MAX_CONSECUTIVE_FAILURES = 3;

function isPermanentFailure(failure: unknown): boolean {
  return (
    isWorkerGatewayClientError(failure) &&
    failure.status >= 400 &&
    failure.status < 500 &&
    failure.status !== 408 &&
    failure.status !== 429
  );
}

export interface PersonalWorkerCatalogValue {
  /** True when provided by an active enabled PersonalWorkerCatalogProvider. */
  readonly active: boolean;
  /** `true` when worker-gateway management responds; `false` when unsupported/disabled; `null` while probing. */
  readonly supported: boolean | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly nodes: readonly WorkerGatewayNode[];
  readonly workspaces: readonly PersonalWorkspaceRecord[];
  /** True when worker-gateway is active and at least one remote node or personal workspace exists. */
  readonly hasPersonalWorkerContext: boolean;
  readonly getWorkspaceMeta: (
    workspaceId: string | undefined,
  ) => PersonalWorkerWorkspaceMeta | undefined;
  readonly client: WorkerGatewayClient | null;
  readonly readWorkspaceGit?: WorkerGatewayClient['readWorkspaceGit'];
  readonly manageWorkspace?: WorkerGatewayClient['manageWorkspace'];
  readonly inspectWorktree?: WorkerGatewayClient['inspectWorktree'];
  readonly createWorktree?: WorkerGatewayClient['createWorktree'];
  readonly preflightRemoveWorktree?: WorkerGatewayClient['preflightRemoveWorktree'];
  readonly removeWorktree?: WorkerGatewayClient['removeWorktree'];
  readonly scopeKey?: string;
  readonly managedProviderStorageKey?: string;
  readonly refresh: () => void;
  readonly notifyWorkspaceBound: (workspace?: PersonalWorkspaceRecord) => void;
  readonly notifyWorkspaceRemoved?: (workspaceId?: string) => void;
}

export function hasWorkerWorkspaceContext(
  catalog: PersonalWorkerCatalogValue,
  workspaces: readonly { workspaceId: string }[] = [],
): boolean {
  return (
    catalog.hasPersonalWorkerContext ||
    workspaces.some(({ workspaceId }) =>
      isPersonalWorkerWorkspaceId(workspaceId),
    )
  );
}

const DEFAULT_CATALOG: PersonalWorkerCatalogValue = {
  active: false,
  supported: false,
  loading: false,
  error: null,
  nodes: [],
  workspaces: [],
  hasPersonalWorkerContext: false,
  getWorkspaceMeta: (workspaceId) =>
    resolvePersonalWorkerWorkspaceMeta(workspaceId, [], []),
  client: null,
  refresh: () => {},
  notifyWorkspaceBound: () => {},
};

export const PersonalWorkerCatalogContext =
  createContext<PersonalWorkerCatalogValue>(DEFAULT_CATALOG);

export function usePersonalWorkerCatalog(): PersonalWorkerCatalogValue {
  return useContext(PersonalWorkerCatalogContext);
}

export interface PersonalWorkerCatalogControllerOptions {
  readonly enabled: boolean;
  readonly request?: WorkerGatewayRequester;
  /** Changing scopeKey resets cached nodes/workspaces and restarts probing cleanly. */
  readonly scopeKey?: string;
  /** Storage key of the active managed provider so workspace binds also trigger managed list refreshes. */
  readonly managedProviderStorageKey?: string;
}

export interface PersonalWorkerCatalogProviderProps
  extends PersonalWorkerCatalogControllerOptions {
  readonly children: ReactNode;
}

export function usePersonalWorkerCatalogController({
  enabled,
  request,
  scopeKey,
  managedProviderStorageKey,
}: PersonalWorkerCatalogControllerOptions): PersonalWorkerCatalogValue {
  const outerCatalog = useContext(PersonalWorkerCatalogContext);
  const hasActiveParent = outerCatalog.active;
  const effectiveEnabled = enabled && !hasActiveParent;

  const requestRef = useRef(request);
  requestRef.current = request;

  const client = useMemo<WorkerGatewayClient | null>(() => {
    if (!effectiveEnabled) return null;
    const stableRequest: WorkerGatewayRequester = (path, init) => {
      if (requestRef.current) return requestRef.current(path, init);
      return fetch(path, init);
    };
    return createWorkerGatewayClient({ request: stableRequest });
  }, [effectiveEnabled]);

  const [supported, setSupported] = useState<boolean | null>(() =>
    effectiveEnabled ? null : false,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastNodes, setNodes] = useState<readonly WorkerGatewayNode[]>([]);
  const [nodesStale, setNodesStale] = useState(false);
  const [nodeFailures, setNodeFailures] = useState(0);
  const [initialNodesRetryable, setInitialNodesRetryable] = useState(false);
  const [workspaces, setWorkspaces] = useState<
    readonly PersonalWorkspaceRecord[]
  >([]);
  const [workspaceFailures, setWorkspaceFailures] = useState(0);
  const needsWorkspacesRef = useRef(true);
  const nodeFailuresRef = useRef(0);
  const initialNodesRetryableRef = useRef(false);
  const workspaceFailuresRef = useRef(0);
  const hasWorkspacesRef = useRef(false);
  hasWorkspacesRef.current = workspaces.length > 0;
  const optimisticBoundRef = useRef<
    Map<string, { record: PersonalWorkspaceRecord; addedAt: number }>
  >(new Map());
  const [refreshTick, setRefreshTick] = useState(0);
  const inFlightRef = useRef<'load' | 'poll' | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const prevClientRef = useRef<WorkerGatewayClient | null>(client);
  const prevScopeKeyRef = useRef<string | undefined>(scopeKey);

  const load = useCallback(
    async (poll = false, resetFailureBudget = false) => {
      const scopeOrClientChanged =
        prevClientRef.current !== client ||
        prevScopeKeyRef.current !== scopeKey;
      prevClientRef.current = client;
      prevScopeKeyRef.current = scopeKey;

      const resetState = () => {
        setNodes([]);
        setNodesStale(false);
        nodeFailuresRef.current = 0;
        setNodeFailures(0);
        initialNodesRetryableRef.current = false;
        setInitialNodesRetryable(false);
        hasWorkspacesRef.current = false;
        setWorkspaces([]);
        optimisticBoundRef.current.clear();
        needsWorkspacesRef.current = true;
        workspaceFailuresRef.current = 0;
        setWorkspaceFailures(0);
      };

      if (!effectiveEnabled || !client) {
        abortRef.current?.abort();
        abortRef.current = null;
        inFlightRef.current = null;
        setSupported(false);
        setLoading(false);
        setError(null);
        resetState();
        return;
      }

      if (scopeOrClientChanged) {
        setSupported(null);
        setError(null);
        resetState();
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      inFlightRef.current = poll ? 'poll' : 'load';
      if (!poll) setLoading(true);
      if (!poll || resetFailureBudget) {
        workspaceFailuresRef.current = 0;
        setWorkspaceFailures(0);
      }

      // Keep the retry controls mounted until the next node result arrives.
      try {
        const nodeResult = await withWorkerTimeout(
          controller.signal,
          (signal) => client.listNodes({ signal, includeRevoked: true }),
        );
        if (controller.signal.aborted) return;
        setError(null);
        setNodesStale(false);
        nodeFailuresRef.current = 0;
        setNodeFailures(0);
        initialNodesRetryableRef.current = false;
        setInitialNodesRetryable(false);
        if (!nodeResult.supported) {
          setSupported(false);
          resetState();
          return;
        }
        setSupported(true);
        setNodes(sortPersonalWorkerNodes(nodeResult.nodes));
        if (
          poll &&
          (!needsWorkspacesRef.current ||
            workspaceFailuresRef.current >= MAX_CONSECUTIVE_FAILURES)
        ) {
          return;
        }

        try {
          const wsResult = await withWorkerTimeout(
            controller.signal,
            (signal) => client.listWorkspaces(signal),
          );
          if (!controller.signal.aborted && wsResult.supported) {
            const loadedIds = new Set(
              wsResult.workspaces.map((item) => item.workspaceId),
            );
            const now = Date.now();
            for (const [id, entry] of optimisticBoundRef.current) {
              if (loadedIds.has(id) || now - entry.addedAt > 60_000) {
                optimisticBoundRef.current.delete(id);
              }
            }
            const mergedWorkspaces = [...wsResult.workspaces];
            for (const { record } of optimisticBoundRef.current.values()) {
              if (!loadedIds.has(record.workspaceId))
                mergedWorkspaces.push(record);
            }
            hasWorkspacesRef.current = mergedWorkspaces.length > 0;
            setWorkspaces(mergedWorkspaces);
            needsWorkspacesRef.current = false;
            workspaceFailuresRef.current = 0;
            setWorkspaceFailures(0);
          } else if (!controller.signal.aborted) {
            needsWorkspacesRef.current = false;
            workspaceFailuresRef.current = 0;
            setWorkspaceFailures(0);
          }
        } catch (failure) {
          // Supplemental metadata lookup; retry transient failures on background polls while nodes stay available.
          if (!controller.signal.aborted) {
            const permanentFailure = isPermanentFailure(failure);
            const nextWorkspaceFailures = permanentFailure
              ? 0
              : Math.min(
                  workspaceFailuresRef.current + 1,
                  MAX_CONSECUTIVE_FAILURES,
                );
            workspaceFailuresRef.current = nextWorkspaceFailures;
            needsWorkspacesRef.current = !permanentFailure;
            setWorkspaceFailures(nextWorkspaceFailures);
          }
        }
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (isWorkerGatewayClientError(failure) && failure.isUnsupported) {
          setError(null);
          setSupported(false);
          resetState();
          return;
        }
        setNodesStale(true);
        const permanentNodeFailure = isPermanentFailure(failure);
        const nextNodeFailures = permanentNodeFailure
          ? MAX_CONSECUTIVE_FAILURES
          : !poll || resetFailureBudget
            ? 1
            : Math.min(nodeFailuresRef.current + 1, MAX_CONSECUTIVE_FAILURES);
        nodeFailuresRef.current = nextNodeFailures;
        setNodeFailures(nextNodeFailures);
        const canRetryInitialNodes =
          !permanentNodeFailure &&
          !hasWorkspacesRef.current &&
          needsWorkspacesRef.current;
        initialNodesRetryableRef.current = canRetryInitialNodes;
        setInitialNodesRetryable(canRetryInitialNodes);
        if (permanentNodeFailure && !hasWorkspacesRef.current) {
          workspaceFailuresRef.current = 0;
          setWorkspaceFailures(0);
        }
        // Preserve identity and limits for retries, but don't display stale occupancy.
        setNodes((current) =>
          current.some(
            (node) =>
              node.activeSessions !== undefined ||
              node.activeTurns !== undefined,
          )
            ? current.map((node) => ({
                ...node,
                activeSessions: undefined,
                activeTurns: undefined,
              }))
            : current,
        );
        if (!poll) {
          setError(
            failure instanceof Error ? failure.message : String(failure),
          );
        }
      } finally {
        if (!controller.signal.aborted) {
          inFlightRef.current = null;
          setLoading(false);
        }
      }
    },
    [effectiveEnabled, client, scopeKey],
  );

  useEffect(() => {
    void load();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = null;
    };
  }, [load, refreshTick]);

  const nodes = useMemo<readonly WorkerGatewayNode[]>(() => {
    if (!nodesStale) return lastNodes;
    return lastNodes.map((node) =>
      node.status === 'REVOKED'
        ? node
        : { ...node, online: false, onlineState: 'UNKNOWN' },
    );
  }, [lastNodes, nodesStale]);

  const retryWorkspaces =
    workspaceFailures > 0 && workspaceFailures < MAX_CONSECUTIVE_FAILURES;
  const retryInitialNodes =
    initialNodesRetryable && nodeFailures < MAX_CONSECUTIVE_FAILURES;
  const hasBoundWatch =
    effectiveEnabled &&
    (workspaces.length > 0 || workspaceFailures > 0 || initialNodesRetryable);
  const hasCapacityLimits = lastNodes.some((node) =>
    [node.maxSessions, node.maxTurns].some(
      (limit) => Number.isSafeInteger(limit) && (limit ?? 0) > 0,
    ),
  );
  const pollIntervalMs = !hasBoundWatch
    ? null
    : nodeFailures >= MAX_CONSECUTIVE_FAILURES
      ? null
      : workspaces.length === 0
        ? retryWorkspaces || retryInitialNodes
          ? 10_000
          : null
        : hasCapacityLimits || nodeFailures > 0 || retryWorkspaces
          ? 10_000
          : 30_000;

  useEffect(() => {
    if (!hasBoundWatch) return;
    const poll = () => {
      if (document.hidden || inFlightRef.current) return;
      if (nodeFailuresRef.current >= MAX_CONSECUTIVE_FAILURES) return;
      if (
        !hasWorkspacesRef.current &&
        !initialNodesRetryableRef.current &&
        (!needsWorkspacesRef.current ||
          workspaceFailuresRef.current === 0 ||
          workspaceFailuresRef.current >= MAX_CONSECUTIVE_FAILURES)
      ) {
        return;
      }
      void load(true);
    };
    const onVisibilityChange = () => {
      if (document.hidden || inFlightRef.current) return;
      if (
        !hasWorkspacesRef.current &&
        !initialNodesRetryableRef.current &&
        workspaceFailuresRef.current === 0
      ) {
        return;
      }
      void load(true, true);
    };
    const timer =
      pollIntervalMs !== null
        ? window.setInterval(poll, pollIntervalMs)
        : undefined;
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [hasBoundWatch, load, pollIntervalMs]);

  useEffect(() => {
    if (!effectiveEnabled) return;
    return subscribePersonalWorkerCatalogRefresh(() => {
      setRefreshTick((current) => current + 1);
    });
  }, [effectiveEnabled]);

  const refresh = useCallback(() => {
    if (!effectiveEnabled || inFlightRef.current === 'load') return;
    setRefreshTick((current) => current + 1);
  }, [effectiveEnabled]);

  const notifyWorkspaceBound = useCallback(
    (workspace?: PersonalWorkspaceRecord) => {
      if (workspace) {
        optimisticBoundRef.current.set(workspace.workspaceId, {
          record: workspace,
          addedAt: Date.now(),
        });
        hasWorkspacesRef.current = true;
        setSupported((current) => (current === false ? current : true));
        setWorkspaces((current) => [
          ...current.filter(
            (item) => item.workspaceId !== workspace.workspaceId,
          ),
          workspace,
        ]);
      }
      if (managedProviderStorageKey) {
        notifyManagedWorkspaceRefresh(managedProviderStorageKey);
      }
      notifyPersonalWorkerCatalogRefresh();
    },
    [managedProviderStorageKey],
  );

  const notifyWorkspaceRemoved = useCallback(
    (workspaceId?: string) => {
      if (workspaceId) {
        optimisticBoundRef.current.delete(workspaceId);
        setWorkspaces((current) =>
          current.filter((item) => item.workspaceId !== workspaceId),
        );
      }
      notifyPersonalWorkerCatalogRefresh();
      notifyManagedWorkspaceRemoval(managedProviderStorageKey, workspaceId);
    },
    [managedProviderStorageKey],
  );

  const manageWorkspace = useMemo<
    PersonalWorkerCatalogValue['manageWorkspace']
  >(() => {
    if (!client) return undefined;
    return async (workspaceId, action, signal) => {
      let removedWorkspaceId: string | undefined;
      try {
        await client.manageWorkspace(workspaceId, action, signal);
        if (action.operation === 'remove') {
          removedWorkspaceId = workspaceId;
          optimisticBoundRef.current.delete(workspaceId);
          setWorkspaces((current) =>
            current.filter((item) => item.workspaceId !== workspaceId),
          );
        }
      } finally {
        notifyPersonalWorkerCatalogRefresh();
        notifyManagedWorkspaceRemoval(
          managedProviderStorageKey,
          removedWorkspaceId,
        );
      }
    };
  }, [client, managedProviderStorageKey]);

  const getWorkspaceMeta = useCallback(
    (workspaceId: string | undefined) =>
      resolvePersonalWorkerWorkspaceMeta(
        workspaceId,
        workspaces,
        lastNodes,
        nodesStale,
      ),
    [workspaces, lastNodes, nodesStale],
  );

  const hasPersonalWorkerContext =
    supported === true && (nodes.length > 0 || workspaces.length > 0);

  const localValue = useMemo<PersonalWorkerCatalogValue>(() => {
    if (!effectiveEnabled) return DEFAULT_CATALOG;
    return {
      active: true,
      supported,
      loading,
      error,
      nodes,
      workspaces,
      hasPersonalWorkerContext,
      getWorkspaceMeta,
      readWorkspaceGit: client?.readWorkspaceGit,
      manageWorkspace,
      inspectWorktree: client?.inspectWorktree,
      createWorktree: client?.createWorktree,
      preflightRemoveWorktree: client?.preflightRemoveWorktree,
      removeWorktree: client?.removeWorktree,
      client,
      scopeKey,
      managedProviderStorageKey,
      refresh,
      notifyWorkspaceBound,
      notifyWorkspaceRemoved,
    };
  }, [
    effectiveEnabled,
    supported,
    loading,
    error,
    nodes,
    workspaces,
    hasPersonalWorkerContext,
    getWorkspaceMeta,
    manageWorkspace,
    client,
    scopeKey,
    managedProviderStorageKey,
    refresh,
    notifyWorkspaceBound,
    notifyWorkspaceRemoved,
  ]);

  return hasActiveParent ? outerCatalog : localValue;
}

export function PersonalWorkerCatalogProvider({
  children,
  ...options
}: PersonalWorkerCatalogProviderProps) {
  const value = usePersonalWorkerCatalogController(options);
  return (
    <PersonalWorkerCatalogContext.Provider value={value}>
      {children}
    </PersonalWorkerCatalogContext.Provider>
  );
}
