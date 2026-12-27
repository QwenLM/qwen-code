/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState, type RefObject } from 'react';
import { ManagedGitCredentialsDialog } from './ManagedGitCredentialsDialog';
import { ManagedWorkspaceGitDialog } from './ManagedWorkspaceGitDialog';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { ManagedGitTarget } from './ManagedWorkspaceNavigation';

export function useManagedGitDialog({
  provider,
  workspaceId,
  sessionId,
  interactive,
}: {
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
          modalRestoreFocusRef={gitDialog.triggerRef}
          onClose={closeGit}
        />
      )
    ) : null;
  return { openGit, gitDialog: dialog };
}
