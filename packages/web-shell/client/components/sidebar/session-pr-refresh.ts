import { useCallback, useMemo } from 'react';
import type {
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';

export const SESSION_PR_REFRESH_FEATURE = 'session_pr_refresh' as const;

export type SessionPrWorkspaceScope =
  | { kind: 'primary'; cwd: string }
  | { kind: 'locked'; cwd: string; workspace: DaemonWorkspaceCapability }
  | { kind: 'restricted'; cwd: string; workspace: DaemonWorkspaceCapability }
  | { kind: 'untrusted'; cwd: string; workspace: DaemonWorkspaceCapability }
  | { kind: 'unknown'; cwd: string };

export function resolveSessionPrWorkspaceScope(options: {
  sessionWorkspaceCwd?: string;
  workspaces?: readonly DaemonWorkspaceCapability[];
  workspaceCatalogAdvertised?: boolean;
  primaryWorkspaceCwd?: string;
  lockedWorkspaceCwd?: string;
  allowImplicitPrimaryFallback?: boolean;
}): SessionPrWorkspaceScope {
  const explicitCwd = options.sessionWorkspaceCwd?.trim() || undefined;
  const workspaces = options.workspaces;
  const workspaceCatalogAdvertised =
    options.workspaceCatalogAdvertised ?? workspaces !== undefined;
  const primaryCwd =
    options.primaryWorkspaceCwd?.trim() ||
    workspaces?.find((entry) => entry.primary)?.cwd ||
    '';
  const cwd = explicitCwd || primaryCwd;
  const workspaceEntry = workspaces?.find((entry) => entry.cwd === cwd);

  if (explicitCwd && !workspaceEntry) {
    if (!workspaceCatalogAdvertised && cwd === primaryCwd) {
      return { kind: 'primary', cwd };
    }
    return { kind: 'unknown', cwd };
  }
  if (workspaceEntry && !workspaceEntry.trusted) {
    return { kind: 'untrusted', cwd, workspace: workspaceEntry };
  }
  if (
    workspaceEntry?.primary ||
    ((options.allowImplicitPrimaryFallback === true ||
      !workspaceCatalogAdvertised) &&
      !explicitCwd &&
      cwd === primaryCwd)
  ) {
    return { kind: 'primary', cwd };
  }
  if (!workspaceEntry) return { kind: 'unknown', cwd };
  if (options.lockedWorkspaceCwd === cwd) {
    return { kind: 'locked', cwd, workspace: workspaceEntry };
  }
  return { kind: 'restricted', cwd, workspace: workspaceEntry };
}

interface SessionPrRefreshOptions {
  scope: SessionPrWorkspaceScope;
  client: Pick<DaemonClient, 'workspaceByCwd'>;
  sessionPrRefreshEnabled: boolean;
  standalone: boolean;
  refreshWorkspace: (cwd: string) => Promise<void> | void;
}

export function createSessionPrRefreshAction(
  options: SessionPrRefreshOptions,
  sessionId: string,
): ((pr: DaemonSessionPrInfo) => Promise<DaemonSessionPrInfo>) | undefined {
  const { scope } = options;
  if (
    options.standalone ||
    !options.sessionPrRefreshEnabled ||
    !scope.cwd.trim() ||
    (scope.kind !== 'primary' &&
      scope.kind !== 'locked' &&
      scope.kind !== 'restricted')
  ) {
    return undefined;
  }
  const cwd = scope.cwd;
  return async (pr: DaemonSessionPrInfo): Promise<DaemonSessionPrInfo> => {
    const refreshed = await options.client
      .workspaceByCwd(cwd)
      .refreshSessionPr(sessionId, pr.number);
    try {
      await options.refreshWorkspace(cwd);
    } catch {
      // Catalog reconciliation is best-effort once the daemon committed the
      // refreshed snapshot; returning `refreshed` still updates the open view.
    }
    return refreshed;
  };
}

export function createSessionPrRefreshFactory<
  TSession extends { sessionId: string; workspaceCwd?: string },
>(options: {
  resolveScope: (session: TSession) => SessionPrWorkspaceScope;
  features?: readonly string[];
  client: Pick<DaemonClient, 'workspaceByCwd'>;
  refreshWorkspace: (cwd: string) => Promise<void> | void;
}) {
  const sessionPrRefreshEnabled =
    options.features?.includes(SESSION_PR_REFRESH_FEATURE) === true;
  return (session: TSession, extra: { standalone?: boolean } = {}) =>
    createSessionPrRefreshAction(
      {
        scope: options.resolveScope(session),
        client: options.client,
        sessionPrRefreshEnabled,
        standalone: Boolean(extra.standalone),
        refreshWorkspace: options.refreshWorkspace,
      },
      session.sessionId,
    );
}

export function useSessionPrRefreshFactory<
  TSession extends { sessionId: string; workspaceCwd?: string },
>(options: {
  resolveScope: (session: TSession) => SessionPrWorkspaceScope;
  features?: readonly string[];
  client: Pick<DaemonClient, 'workspaceByCwd'>;
  refreshWorkspace: (cwd: string) => Promise<void> | void;
}) {
  const { resolveScope, features, client, refreshWorkspace } = options;
  return useMemo(
    () =>
      createSessionPrRefreshFactory<TSession>({
        resolveScope,
        features,
        client,
        refreshWorkspace,
      }),
    [resolveScope, features, client, refreshWorkspace],
  );
}

export interface HostSessionPrRefreshHost {
  workspaces?: readonly DaemonWorkspaceCapability[];
  workspaceCapabilities?: {
    workspaceCwd?: string;
    workspaces?: readonly DaemonWorkspaceCapability[];
  };
  connectionCapabilities?: {
    workspaceCwd?: string;
    workspaces?: readonly DaemonWorkspaceCapability[];
  };
  connectionWorkspaceCwd?: string;
  lockedWorkspaceCwd?: string;
}

export function resolveHostSessionPrWorkspaceScope(
  options: HostSessionPrRefreshHost & { sessionWorkspaceCwd?: string },
): SessionPrWorkspaceScope {
  const {
    sessionWorkspaceCwd,
    workspaces,
    workspaceCapabilities,
    connectionCapabilities,
    connectionWorkspaceCwd,
    lockedWorkspaceCwd,
  } = options;
  return resolveSessionPrWorkspaceScope({
    sessionWorkspaceCwd,
    workspaces,
    workspaceCatalogAdvertised:
      (workspaces?.length ?? 0) > 0 ||
      workspaceCapabilities?.workspaces !== undefined ||
      connectionCapabilities?.workspaces !== undefined,
    primaryWorkspaceCwd:
      workspaces?.find((entry) => entry.primary)?.cwd ??
      workspaceCapabilities?.workspaceCwd ??
      connectionWorkspaceCwd ??
      connectionCapabilities?.workspaceCwd,
    lockedWorkspaceCwd,
    allowImplicitPrimaryFallback: true,
  });
}

export function useHostSessionPrRefreshFactory<
  TSession extends { sessionId: string; workspaceCwd?: string },
>(
  options: HostSessionPrRefreshHost & {
    features?: readonly string[];
    client: Pick<DaemonClient, 'workspaceByCwd'>;
    refreshWorkspace: (cwd: string) => Promise<void> | void;
  },
) {
  const {
    workspaces,
    workspaceCapabilities,
    connectionCapabilities,
    connectionWorkspaceCwd,
    lockedWorkspaceCwd,
    features,
    client,
    refreshWorkspace,
  } = options;
  const resolveScope = useCallback(
    (session: TSession): SessionPrWorkspaceScope =>
      resolveHostSessionPrWorkspaceScope({
        sessionWorkspaceCwd: session.workspaceCwd,
        workspaces,
        workspaceCapabilities,
        connectionCapabilities,
        connectionWorkspaceCwd,
        lockedWorkspaceCwd,
      }),
    [
      connectionCapabilities,
      connectionWorkspaceCwd,
      lockedWorkspaceCwd,
      workspaceCapabilities,
      workspaces,
    ],
  );
  return useSessionPrRefreshFactory<TSession>({
    resolveScope,
    features,
    client,
    refreshWorkspace,
  });
}
