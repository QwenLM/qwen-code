/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonWorkspaceCapability,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
} from './managed-agent-provider';
import {
  combineOverviewFilterCounts,
  countManagedFleetFilters,
  EMPTY_MANAGED_FLEET_SNAPSHOT,
  fetchManagedFleetSnapshot,
  matchesManagedFleetSearch,
  reprojectManagedFleetLocalSignals,
  type FleetProviderFilter,
  type ManagedFleetSnapshot,
} from './managed-fleet-adapter';
import type {
  SessionCard,
  SessionOverviewFilter,
} from '../overview/overview-model';

export interface SessionOverviewManagedProps {
  readonly provider: ManagedAgentProvider;
  readonly workspaces?: readonly ManagedAgentWorkspace[];
  readonly currentSessionId?: string;
  readonly onOpenSession?: (sessionId: string, workspaceId?: string) => void;
}

const MANAGED_FLEET_POLL_MS = 30_000;

export interface UseManagedFleetOptions {
  readonly provider?: ManagedAgentProvider;
  readonly seededWorkspaces?: readonly ManagedAgentWorkspace[];
  readonly currentSessionId?: string;
  readonly localWorkspaces?: readonly DaemonWorkspaceCapability[];
  readonly localSessions?: readonly SessionCard[];
  readonly readLocalWorkspaceGit?: (
    cwd: string,
    signal?: AbortSignal,
  ) => Promise<DaemonWorkspaceGitStatus | undefined>;
  readonly localGitReady?: boolean;
  readonly enabled?: boolean;
}

export interface ManagedFleetState {
  readonly snapshot: ManagedFleetSnapshot;
  readonly loading: boolean;
  readonly error: Error | null;
  readonly reload: () => Promise<void>;
}

export function useManagedFleet({
  provider,
  seededWorkspaces,
  currentSessionId,
  localWorkspaces,
  localSessions,
  readLocalWorkspaceGit,
  localGitReady = true,
  enabled = true,
}: UseManagedFleetOptions): ManagedFleetState {
  const active = Boolean(provider && enabled);
  const [snapshot, setSnapshot] = useState<ManagedFleetSnapshot>(
    EMPTY_MANAGED_FLEET_SNAPSHOT,
  );
  const [loading, setLoading] = useState<boolean>(active);
  const [error, setError] = useState<Error | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const latestOptionsRef = useRef({
    seededWorkspaces,
    currentSessionId,
    localWorkspaces,
    localSessions,
    readLocalWorkspaceGit,
  });
  latestOptionsRef.current = {
    seededWorkspaces,
    currentSessionId,
    localWorkspaces,
    localSessions,
    readLocalWorkspaceGit,
  };

  const reload = useCallback(async () => {
    if (!provider || !enabled) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    try {
      const opts = latestOptionsRef.current;
      const next = await fetchManagedFleetSnapshot(provider, {
        currentSessionId: opts.currentSessionId,
        seededWorkspaces: opts.seededWorkspaces,
        localWorkspaces: opts.localWorkspaces,
        localSessions: opts.localSessions,
        readLocalWorkspaceGit: opts.readLocalWorkspaceGit,
        signal: controller.signal,
      });
      if (controller.signal.aborted || abortRef.current !== controller) return;
      setSnapshot(next);
      setError(null);
    } catch (failure: unknown) {
      if (controller.signal.aborted || abortRef.current !== controller) return;
      if (
        (failure instanceof DOMException && failure.name === 'AbortError') ||
        (failure instanceof Error && failure.name === 'AbortError')
      ) {
        return;
      }
      setError(failure instanceof Error ? failure : new Error(String(failure)));
    } finally {
      if (!controller.signal.aborted && abortRef.current === controller) {
        setLoading(false);
      }
    }
  }, [provider, enabled]);

  useEffect(() => {
    if (!provider || !enabled) {
      abortRef.current?.abort();
      abortRef.current = null;
      setSnapshot(EMPTY_MANAGED_FLEET_SNAPSHOT);
      setLoading(false);
      setError(null);
      return;
    }

    void reload();

    const timer = window.setInterval(() => {
      if (
        typeof document === 'undefined' ||
        document.visibilityState === 'visible'
      ) {
        void reload();
      }
    }, MANAGED_FLEET_POLL_MS);

    return () => {
      window.clearInterval(timer);
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [provider, enabled, reload]);

  // Only trigger a network refresh when the set of trusted local workspaces
  // changes (e.g., workspace registered/trusted after initial mount). Local PR
  // updates and currentSessionId changes are re-projected in memory with zero
  // Managed or GitHub API calls.
  const trustedLocalWorkspacesKey = useMemo(
    () =>
      `${localGitReady ? '1' : '0'}\0${(localWorkspaces ?? [])
        .filter((item) => item.trusted)
        .map((item) => item.cwd)
        .sort()
        .join('\0')}`,
    [localGitReady, localWorkspaces],
  );
  const prevWorkspacesKeyRef = useRef(trustedLocalWorkspacesKey);
  useEffect(() => {
    if (!provider || !enabled) return;
    if (prevWorkspacesKeyRef.current === trustedLocalWorkspacesKey) return;
    prevWorkspacesKeyRef.current = trustedLocalWorkspacesKey;
    void reload();
  }, [provider, enabled, trustedLocalWorkspacesKey, reload]);

  const projectedSnapshot = useMemo(
    () =>
      reprojectManagedFleetLocalSignals(snapshot, {
        currentSessionId,
        localSessions,
      }),
    [snapshot, currentSessionId, localSessions],
  );

  return {
    snapshot: projectedSnapshot,
    loading,
    error,
    reload,
  };
}

export function useOverviewManagedFleet({
  managedFleet,
  registeredWorkspaces,
  localCards,
  localFilterCounts,
  searchQuery,
  daemonAvailable,
  workspaceClient,
  onClearLocalSelection,
}: {
  readonly managedFleet?: SessionOverviewManagedProps;
  readonly registeredWorkspaces?: readonly DaemonWorkspaceCapability[];
  readonly localCards: readonly SessionCard[];
  readonly localFilterCounts: Record<SessionOverviewFilter, number>;
  readonly searchQuery: string;
  readonly daemonAvailable: boolean;
  readonly workspaceClient?: {
    workspaceByCwd?: (cwd: string) =>
      | {
          workspaceGit?: (options?: {
            wait?: boolean;
          }) => Promise<DaemonWorkspaceGitStatus>;
        }
      | undefined;
  };
  readonly onClearLocalSelection: () => void;
}) {
  const provider = managedFleet?.provider;
  const [providerFilter, setProviderFilter] =
    useState<FleetProviderFilter>('all');
  const activeProviderFilter: FleetProviderFilter = provider
    ? providerFilter
    : 'all';
  const setFilter = useCallback(
    (next: FleetProviderFilter) => {
      setProviderFilter(next);
      if (next === 'managed') onClearLocalSelection();
    },
    [onClearLocalSelection],
  );
  const gatedReadGit = useCallback(
    async (cwd: string) =>
      daemonAvailable
        ? (workspaceClient
            ?.workspaceByCwd?.(cwd)
            ?.workspaceGit?.({ wait: false }) ?? undefined)
        : undefined,
    [daemonAvailable, workspaceClient],
  );
  const fleet = useManagedFleet({
    provider,
    seededWorkspaces: managedFleet?.workspaces,
    currentSessionId: managedFleet?.currentSessionId,
    localWorkspaces: registeredWorkspaces,
    localSessions: localCards,
    readLocalWorkspaceGit: gatedReadGit,
    localGitReady: daemonAvailable,
    enabled: Boolean(provider),
  });
  const searchedManaged = useMemo(
    () =>
      fleet.snapshot.sessions.filter((item) =>
        matchesManagedFleetSearch(item, searchQuery),
      ),
    [fleet.snapshot.sessions, searchQuery],
  );
  const managedCounts = useMemo(
    () => countManagedFleetFilters(searchedManaged),
    [searchedManaged],
  );
  const filterCounts = useMemo(
    () =>
      combineOverviewFilterCounts(
        localFilterCounts,
        managedCounts,
        activeProviderFilter,
        Boolean(provider),
      ),
    [activeProviderFilter, localFilterCounts, provider, managedCounts],
  );

  return {
    enabled: Boolean(provider),
    fleet,
    reload: fleet.reload,
    providerFilter: activeProviderFilter,
    setProviderFilter: setFilter,
    managedCount: searchedManaged.length,
    managedAttentionCount: managedCounts.attention,
    filterCounts,
    onOpenSession: managedFleet?.onOpenSession,
  };
}
