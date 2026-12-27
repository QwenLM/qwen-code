/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState, type RefObject } from 'react';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { ManagedGitCredentialsDialog } from './ManagedGitCredentialsDialog';
import { ManagedWorkspaceGitDialog } from './ManagedWorkspaceGitDialog';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import type { ManagedGitTarget } from './ManagedWorkspaceNavigation';
import type { GitScope, WorkspaceGitReadClient } from './managed-workspace-git';

type Workspace = Pick<GitScope, 'workspaceId' | 'cwdRelative'>;

function sessionScope(
  session?: ManagedAgentSessionSummary,
): GitScope | undefined {
  if (!session?.workspace || !session.sessionId) return;
  const { sessionId, workspace, worktree } = session;
  const { workspaceId, cwdRelative, state } = workspace;
  if (state !== undefined && state !== 'ready') return;
  if (!worktree) return { sessionId, workspaceId, cwdRelative };
  if (
    worktree.state !== 'ready' ||
    worktree.sessionId !== sessionId ||
    worktree.workspaceId !== workspaceId ||
    worktree.cwdRelative !== cwdRelative ||
    !worktree.id
  )
    return;
  return {
    sessionId,
    workspaceId,
    cwdRelative,
    worktreeId: worktree.id,
    worktreeRevision: worktree.revision,
  };
}

export function useManagedGitDialog({
  provider,
  workspaceId,
  sessionId,
  interactive,
  findSession,
  summary,
}: {
  findSession?: (id: string) => ManagedAgentSessionSummary | undefined;
  provider: ManagedAgentProvider;
  workspaceId?: string;
  sessionId?: string;
  interactive: boolean;
  summary?: ManagedAgentSessionSummary;
}) {
  const [selection, setSelection] = useState<Workspace>();
  const discovery = provider.gitDiscovery;
  const selected: GitScope | undefined =
    sessionId !== undefined
      ? summary?.sessionId === sessionId
        ? sessionScope(summary)
        : undefined
      : selection;
  const {
    workspaceId: id,
    cwdRelative,
    worktreeId,
    worktreeRevision,
  } = selected ?? {};
  const contextRevision = summary?.workspace?.contextRevision;
  const [refresh, setRefresh] = useState(0);
  const scope = useMemo(() => {
    if (
      !interactive ||
      !provider.gitDiscovery ||
      !id ||
      !cwdRelative ||
      (workspaceId && workspaceId !== id)
    )
      return;
    return {
      contextRevision,
      refresh,
      target: {
        workspaceId: id,
        cwdRelative,
        sessionId,
        worktreeId,
        worktreeRevision,
      },
    };
  }, [
    provider,
    interactive,
    workspaceId,
    id,
    cwdRelative,
    sessionId,
    worktreeId,
    worktreeRevision,
    contextRevision,
    refresh,
  ]);
  const [grant, setGrant] = useState<{
    scope: GitScope;
    gitInspect: boolean;
  }>();
  useEffect(() => {
    if (!scope || !discovery) return;
    const abort = new AbortController();
    const recheck = () => setRefresh((n) => n + 1);
    window.addEventListener('focus', recheck);
    void discovery.capabilities(scope.target, abort.signal).then(
      ({ gitInspect }) => {
        if (!abort.signal.aborted)
          setGrant({ scope: scope.target, gitInspect });
      },
      () => {
        if (!abort.signal.aborted) setGrant(undefined);
      },
    );
    return () => {
      abort.abort();
      window.removeEventListener('focus', recheck);
    };
  }, [scope, discovery]);
  const access = grant && grant.scope === scope?.target ? grant : undefined;
  const client = useMemo<
    | Pick<WorkspaceGitReadClient, 'readWorkspaceGit' | 'inspectWorkspaceGit'>
    | undefined
  >(() => {
    if (!discovery) return provider.workspaceGit;
    if (!access) return;
    return {
      inspectWorkspaceGit:
        access.gitInspect === true ? discovery.inspectWorkspaceGit : undefined,
      async readWorkspaceGit(request, signal) {
        try {
          return await discovery.readWorkspaceGit(request, signal);
        } catch (error) {
          if (
            !signal?.aborted &&
            !(
              error instanceof JavaManagedAgentHttpError &&
              error.status === 409 &&
              error.code === 'workspace_git_not_repository'
            )
          )
            setGrant((current) => (current === access ? undefined : current));
          throw error;
        }
      },
    };
  }, [access, discovery, provider]);
  const [gitDialog, setGitDialog] = useState<{
    client: typeof client;
    target: ManagedGitTarget;
    triggerRef: RefObject<HTMLButtonElement | null>;
  }>();
  const openGit =
    interactive && client
      ? (target: ManagedGitTarget, trigger: HTMLButtonElement | null) => {
          if (
            access &&
            ('credentialsFor' in target ||
              ('sessionId' in target
                ? target.sessionId !== access.scope.sessionId
                : access.scope.sessionId !== undefined ||
                  target.workspaceId !== access.scope.workspaceId ||
                  target.cwdRelative !== access.scope.cwdRelative))
          )
            return;
          setGitDialog({ client, target, triggerRef: { current: trigger } });
        }
      : undefined;

  function closeGit() {
    setGitDialog(undefined);
  }

  useEffect(
    () => setGitDialog(undefined),
    [provider, workspaceId, sessionId, interactive, client],
  );

  const target = gitDialog?.target;
  const session =
    target && 'sessionId' in target
      ? findSession?.(target.sessionId)
      : undefined;
  const tree = session?.worktree;
  const workspace = session?.workspace;
  const inspectTree =
    client?.inspectWorkspaceGit &&
    tree?.state === 'ready' &&
    (discovery
      ? tree.gitInspect !== false &&
        access?.scope.sessionId === tree.sessionId &&
        access.scope.workspaceId === tree.workspaceId &&
        access.scope.cwdRelative === tree.cwdRelative &&
        access.scope.worktreeId === tree.id &&
        access.scope.worktreeRevision === tree.revision
      : tree.gitInspect === true) &&
    typeof tree.baseCommit === 'string' &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree.baseCommit) &&
    tree.sessionId === session?.sessionId &&
    workspace &&
    (!workspace.state || workspace.state === 'ready') &&
    tree.workspaceId === workspace.workspaceId &&
    tree.cwdRelative === workspace.cwdRelative
      ? tree
      : undefined;
  const dialog =
    interactive && client && gitDialog?.client === client ? (
      'credentialsFor' in gitDialog.target ? (
        provider.workspaceGit && (
          <ManagedGitCredentialsDialog
            client={provider.workspaceGit}
            workspaceId={gitDialog.target.credentialsFor}
            modalRestoreFocusRef={gitDialog.triggerRef}
            onClose={closeGit}
          />
        )
      ) : (
        <ManagedWorkspaceGitDialog
          client={client}
          locator={gitDialog.target}
          inspectTree={inspectTree}
          modalRestoreFocusRef={gitDialog.triggerRef}
          onClose={closeGit}
        />
      )
    ) : null;
  return {
    openGit,
    gitDialog: dialog,
    access,
    onGitSelection:
      discovery && interactive && sessionId === undefined
        ? setSelection
        : undefined,
    gitWorkspace: access && !sessionId ? access.scope : undefined,
    sessionAction(session: ManagedAgentSessionSummary) {
      if (!openGit || !session.workspace) return;
      if (discovery) {
        const row = sessionScope(session);
        if (
          !row ||
          !access?.scope.sessionId ||
          row.sessionId !== sessionId ||
          row.workspaceId !== id ||
          row.cwdRelative !== cwdRelative ||
          row.worktreeId !== worktreeId ||
          row.worktreeRevision !== worktreeRevision
        )
          return;
      }
      return (trigger: HTMLButtonElement | null) =>
        openGit({ sessionId: session.sessionId }, trigger);
    },
  };
}
