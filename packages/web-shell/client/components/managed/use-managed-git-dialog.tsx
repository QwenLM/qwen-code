/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState, type RefObject } from 'react';
import { ManagedGitCredentialsDialog } from './ManagedGitCredentialsDialog';
import { ManagedWorkspaceGitDialog } from './ManagedWorkspaceGitDialog';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import type { ManagedGitTarget } from './ManagedWorkspaceNavigation';

export function useManagedGitDialog({
  provider,
  workspaceId,
  sessionId,
  interactive,
  findSession,
}: {
  findSession?: (id: string) => ManagedAgentSessionSummary | undefined;
  provider: ManagedAgentProvider;
  workspaceId?: string;
  sessionId?: string;
  interactive: boolean;
}) {
  const [gitDialog, setGitDialog] = useState<{
    provider: ManagedAgentProvider;
    target: ManagedGitTarget;
    triggerRef: RefObject<HTMLButtonElement | null>;
  }>();
  const client = provider.workspaceGit;
  const openGit =
    interactive && client
      ? (target: ManagedGitTarget, trigger: HTMLButtonElement | null) =>
          setGitDialog({ provider, target, triggerRef: { current: trigger } })
      : undefined;

  function closeGit() {
    setGitDialog(undefined);
  }

  useEffect(
    () => setGitDialog(undefined),
    [provider, workspaceId, sessionId, interactive],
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
    tree?.gitInspect === true &&
    tree.state === 'ready' &&
    typeof tree.baseCommit === 'string' &&
    /^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree.baseCommit) &&
    tree.sessionId === session?.sessionId &&
    workspace &&
    (!workspace.state || workspace.state === 'ready') &&
    tree.workspaceId === workspace.workspaceId &&
    tree.cwdRelative === workspace.cwdRelative
      ? tree
      : undefined;
  const dialog =
    interactive && gitDialog?.provider === provider && client ? (
      'credentialsFor' in gitDialog.target ? (
        <ManagedGitCredentialsDialog
          client={client}
          workspaceId={gitDialog.target.credentialsFor}
          modalRestoreFocusRef={gitDialog.triggerRef}
          onClose={closeGit}
        />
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
  return { openGit, gitDialog: dialog };
}
