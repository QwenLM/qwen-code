/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { isFocusUnclaimed } from '../../utils/dom';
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
    trigger: HTMLButtonElement | null;
  }>();
  const client = provider.workspaceGit;
  const openGit =
    interactive && client
      ? (target: ManagedGitTarget, trigger: HTMLButtonElement | null) =>
          setGitDialog({ provider, target, trigger })
      : undefined;

  function closeGit() {
    const trigger = gitDialog?.trigger;
    setGitDialog(undefined);
    if (!trigger) return;
    requestAnimationFrame(() => {
      if (
        trigger.isConnected &&
        !trigger.matches(':disabled') &&
        isFocusUnclaimed(trigger.getRootNode())
      ) {
        trigger.focus({ preventScroll: true });
      }
    });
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
          onClose={closeGit}
        />
      ) : (
        <ManagedWorkspaceGitDialog
          client={client}
          locator={gitDialog.target}
          onClose={closeGit}
        />
      )
    ) : null;
  return { openGit, gitDialog: dialog };
}
