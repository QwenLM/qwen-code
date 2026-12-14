/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { SESSION_LIST_PAGE_SIZE } from '../../constants/sessions';
import { useOtherWorkspaceSessions } from '../../hooks/useOtherWorkspaceSessions';
import { useScopedSessions } from '../../hooks/useScopedSessions';
import { useSessionCatalogController } from '../../session-catalog/session-catalog-hooks';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';

const EMPTY_SESSIONS: readonly DaemonSessionSummary[] = [];

function resolveAllowedWorkspaceCwds(
  workspaces: readonly DaemonWorkspaceCapability[] | undefined,
  fallbackWorkspaceCwd: string | undefined,
  lockedWorkspaceCwd: string | undefined,
): ReadonlySet<string> | undefined {
  if (lockedWorkspaceCwd) {
    return new Set([lockedWorkspaceCwd]);
  }
  if (!workspaces || workspaces.length === 0) {
    return fallbackWorkspaceCwd ? new Set([fallbackWorkspaceCwd]) : undefined;
  }
  const allowed = new Set<string>();
  for (const entry of workspaces) {
    if (entry.primary || entry.trusted !== false) {
      allowed.add(entry.cwd);
    }
  }
  return allowed;
}

export interface LoadedWorkspaceSessionsOptions {
  enabled?: boolean;
  lockedWorkspaceCwd?: string;
}

/**
 * Passively reads active session summaries across every already-loaded
 * trusted workspace in `SessionCatalogStore` without issuing extra HTTP polls.
 */
export function useLoadedWorkspaceSessions({
  enabled = true,
  lockedWorkspaceCwd,
}: LoadedWorkspaceSessionsOptions = {}): readonly DaemonSessionSummary[] {
  const workspace = useWorkspace();
  const store = getSessionCatalogStore(workspace.client);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled) return () => {};
      return store.subscribeAnyWorkspacePages(listener);
    },
    [enabled, store],
  );

  const getSnapshot = useCallback(
    () => (enabled ? store.peekAllLoadedActiveSessions() : EMPTY_SESSIONS),
    [enabled, store],
  );

  const rawSessions = useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => EMPTY_SESSIONS,
  );

  const workspaces = workspace.capabilities?.workspaces;
  const fallbackWorkspaceCwd =
    workspace.workspaceCwd || workspace.capabilities?.workspaceCwd;

  return useMemo(() => {
    if (!enabled || rawSessions.length === 0) return EMPTY_SESSIONS;
    const allowedCwds = resolveAllowedWorkspaceCwds(
      workspaces,
      fallbackWorkspaceCwd,
      lockedWorkspaceCwd,
    );
    if (!allowedCwds) return rawSessions;
    return rawSessions.filter((session) => {
      const effectiveCwd = session.workspaceCwd || fallbackWorkspaceCwd;
      return effectiveCwd !== undefined && allowedCwds.has(effectiveCwd);
    });
  }, [
    enabled,
    fallbackWorkspaceCwd,
    lockedWorkspaceCwd,
    rawSessions,
    workspaces,
  ]);
}

export interface AllWorkspaceTriageSessionsOptions {
  enabled?: boolean;
  lockedWorkspaceCwd?: string;
}

export interface AllWorkspaceTriageSessionsResult {
  sessions: readonly DaemonSessionSummary[];
  loading: boolean;
  refreshAll: () => Promise<void>;
  refreshWorkspace: (workspaceCwd: string) => void;
}

/**
 * Actively loads sessions across the primary (or locked) workspace and all
 * registered trusted non-primary workspaces for the PR Triage War Room.
 */
export function useAllWorkspaceTriageSessions({
  enabled = true,
  lockedWorkspaceCwd,
}: AllWorkspaceTriageSessionsOptions = {}): AllWorkspaceTriageSessionsResult {
  const workspace = useWorkspace();
  const client = workspace.client;
  const controller = useSessionCatalogController(client);
  const workspaces = workspace.capabilities?.workspaces;
  const primaryWorkspaceCwd =
    lockedWorkspaceCwd ||
    workspaces?.find((entry) => entry.primary && entry.trusted !== false)
      ?.cwd ||
    workspace.workspaceCwd ||
    workspace.capabilities?.workspaceCwd ||
    '';

  const scoped = useScopedSessions(lockedWorkspaceCwd, {
    autoLoad: enabled,
    enabled,
    pageSize: SESSION_LIST_PAGE_SIZE,
    archiveState: 'active',
  });

  const otherWorkspaces = useOtherWorkspaceSessions(
    enabled && !lockedWorkspaceCwd,
  );

  const sessions = useMemo(() => {
    // The daemon can merge another workspace's active rows into the primary
    // page, so trust is decided per row rather than per query: an untrusted
    // workspace must never become an actionable triage card.
    const allowedCwds = resolveAllowedWorkspaceCwds(
      workspaces,
      primaryWorkspaceCwd,
      lockedWorkspaceCwd,
    );
    const merged = new Map<string, DaemonSessionSummary>();
    const addList = (
      list: readonly DaemonSessionSummary[],
      defaultCwd: string,
    ) => {
      for (const session of list) {
        if (session.isArchived === true) continue;
        const cwd = session.workspaceCwd || defaultCwd;
        if (lockedWorkspaceCwd && cwd !== lockedWorkspaceCwd) continue;
        if (allowedCwds && !allowedCwds.has(cwd)) continue;
        const normalized =
          session.workspaceCwd === cwd
            ? session
            : { ...session, workspaceCwd: cwd };
        merged.set(`${cwd}\0${session.sessionId}`, normalized);
      }
    };
    addList(scoped.sessions, primaryWorkspaceCwd);
    if (!lockedWorkspaceCwd) {
      addList(otherWorkspaces.sessions, primaryWorkspaceCwd);
    }
    return Array.from(merged.values());
  }, [
    lockedWorkspaceCwd,
    otherWorkspaces.sessions,
    primaryWorkspaceCwd,
    scoped.sessions,
    workspaces,
  ]);

  const loading =
    scoped.loading || (!lockedWorkspaceCwd && otherWorkspaces.loading);

  const refreshWorkspace = useCallback(
    (workspaceCwd: string) => {
      controller.refreshWorkspace(workspaceCwd);
    },
    [controller],
  );

  const refreshAll = useCallback(async () => {
    await Promise.all([
      scoped.reload(),
      ...(!lockedWorkspaceCwd ? [otherWorkspaces.reload()] : []),
    ]);
  }, [lockedWorkspaceCwd, otherWorkspaces, scoped]);

  return {
    sessions,
    loading,
    refreshAll,
    refreshWorkspace,
  };
}
