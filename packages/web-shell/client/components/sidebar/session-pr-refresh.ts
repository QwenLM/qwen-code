import type {
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';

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
    (!workspaceCatalogAdvertised && !explicitCwd && cwd === primaryCwd)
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
  workspaceQualifiedRestCoreEnabled: boolean;
  standalone: boolean;
  refreshWorkspace: (cwd: string) => Promise<void> | void;
}

export function createSessionPrRefreshAction(
  options: SessionPrRefreshOptions,
  sessionId: string,
) {
  const { scope } = options;
  if (
    options.standalone ||
    !options.workspaceQualifiedRestCoreEnabled ||
    !scope.cwd.trim() ||
    (scope.kind !== 'primary' &&
      scope.kind !== 'locked' &&
      scope.kind !== 'restricted')
  ) {
    return undefined;
  }
  return async (pr: DaemonSessionPrInfo): Promise<void> => {
    await options.client
      .workspaceByCwd(scope.cwd)
      .refreshSessionPr(sessionId, pr.number);
    await options.refreshWorkspace(scope.cwd);
  };
}
