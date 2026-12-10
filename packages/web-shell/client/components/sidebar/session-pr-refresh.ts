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
