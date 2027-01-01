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
  const [nodes, setNodes] = useState<readonly WorkerGatewayNode[]>([]);
  const [workspaces, setWorkspaces] = useState<
    readonly PersonalWorkspaceRecord[]
  >([]);
  const [workspacesFailed, setWorkspacesFailed] = useState(false);
  const workspacesFailedRef = useRef(false);
  const optimisticBoundRef = useRef<
    Map<string, { record: PersonalWorkspaceRecord; addedAt: number }>
  >(new Map());
  const [refreshTick, setRefreshTick] = useState(0);
  const inFlightRef = useRef<'load' | 'poll' | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const prevClientRef = useRef<WorkerGatewayClient | null>(client);
  const prevScopeKeyRef = useRef<string | undefined>(scopeKey);

  const load = useCallback(
    async (poll = false) => {
      const scopeOrClientChanged =
        prevClientRef.current !== client ||
        prevScopeKeyRef.current !== scopeKey;
      prevClientRef.current = client;
      prevScopeKeyRef.current = scopeKey;

      if (!effectiveEnabled || !client) {
        abortRef.current?.abort();
        abortRef.current = null;
        inFlightRef.current = null;
        setSupported(false);
        setLoading(false);
        setError(null);
        setNodes([]);
        setWorkspaces([]);
        optimisticBoundRef.current.clear();
        workspacesFailedRef.current = false;
        setWorkspacesFailed(false);
        return;
      }

      if (scopeOrClientChanged) {
        setSupported(null);
        setNodes([]);
        setWorkspaces([]);
        optimisticBoundRef.current.clear();
        setError(null);
        workspacesFailedRef.current = false;
        setWorkspacesFailed(false);
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      inFlightRef.current = poll ? 'poll' : 'load';
      if (!poll) setLoading(true);

      // Keep the retry controls mounted until the next node result arrives.
      try {
        const nodeResult = await withWorkerTimeout(
          controller.signal,
          (signal) => client.listNodes({ signal, includeRevoked: true }),
        );
        if (controller.signal.aborted) return;
        setError(null);
        if (!nodeResult.supported) {
          setSupported(false);
          setNodes([]);
          setWorkspaces([]);
          optimisticBoundRef.current.clear();
          workspacesFailedRef.current = false;
          setWorkspacesFailed(false);
          return;
        }
        setSupported(true);
        setNodes(sortPersonalWorkerNodes(nodeResult.nodes));
        if (poll && !workspacesFailedRef.current) return;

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
            setWorkspaces(mergedWorkspaces);
            workspacesFailedRef.current = false;
            setWorkspacesFailed(false);
          } else if (!controller.signal.aborted) {
            workspacesFailedRef.current = false;
            setWorkspacesFailed(false);
          }
        } catch (failure) {
          // Supplemental metadata lookup; retry transient failures on background polls while nodes stay available.
          if (!controller.signal.aborted) {
            const permanentFailure =
              isWorkerGatewayClientError(failure) &&
              failure.status >= 400 &&
              failure.status < 500 &&
              failure.status !== 408 &&
              failure.status !== 429;
            workspacesFailedRef.current = !permanentFailure;
            setWorkspacesFailed(!permanentFailure);
          }
        }
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (isWorkerGatewayClientError(failure) && failure.isUnsupported) {
          setError(null);
          setSupported(false);
          setNodes([]);
          setWorkspaces([]);
          optimisticBoundRef.current.clear();
          workspacesFailedRef.current = false;
          setWorkspacesFailed(false);
          return;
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

  const pollCapacity =
    effectiveEnabled &&
    (workspaces.length > 0 || workspacesFailed) &&
    nodes.some((node) =>
      [node.maxSessions, node.maxTurns].some(
        (limit) => Number.isSafeInteger(limit) && (limit ?? 0) > 0,
      ),
    );
  useEffect(() => {
    if (!pollCapacity) return;
    const poll = () => {
      if (!document.hidden && !inFlightRef.current) void load(true);
    };
    const timer = window.setInterval(poll, 10_000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [load, pollCapacity]);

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
      resolvePersonalWorkerWorkspaceMeta(workspaceId, workspaces, nodes),
    [workspaces, nodes],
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
