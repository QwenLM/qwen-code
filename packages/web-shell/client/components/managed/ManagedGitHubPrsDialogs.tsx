/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BindSessionPrDialog } from '../dialogs/BindSessionPrDialogContent';
import { ManagedGitHubPrsDialog } from './ManagedGitHubPrsDialog';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import type { ManagedGitHubPrsController } from './use-managed-github-prs';

export function ManagedGitHubPrsDialogs({
  controller,
  sessions,
  onOpenSession,
}: {
  controller: ManagedGitHubPrsController;
  sessions: readonly ManagedAgentSessionSummary[];
  onOpenSession?: (sessionId: string, workspaceId?: string) => void;
}) {
  const {
    githubPrs,
    storageKey,
    clientId,
    interactive,
    githubPrsWorkspace,
    bindPrTarget,
    bindPrBusy,
    unbindingPrNumber,
    bindPrError,
    bind,
    unbind,
    closeWorkspace,
    closeBind,
  } = controller;
  if (!interactive || !githubPrs) return null;
  return (
    <>
      {githubPrsWorkspace && (
        <ManagedGitHubPrsDialog
          key={`${storageKey}:gh:${githubPrsWorkspace.workspaceId}`}
          githubPrs={githubPrs}
          workspaceId={githubPrsWorkspace.workspaceId}
          workspaceLabel={githubPrsWorkspace.label}
          cwdRelative={githubPrsWorkspace.cwdRelative}
          clientId={clientId}
          sessions={sessions}
          onOpenSession={onOpenSession}
          onClose={closeWorkspace}
        />
      )}
      {bindPrTarget && (
        <BindSessionPrDialog
          workspaceCwd={bindPrTarget.workspace?.workspaceId ?? ''}
          busy={bindPrBusy}
          error={bindPrError}
          boundPrs={bindPrTarget.prs}
          unbindingPrNumber={unbindingPrNumber}
          adapter={{
            bindReference: bindPrTarget.workspace?.workspaceId
              ? (ref) => bind({ ref })
              : undefined,
          }}
          onSubmit={(pr) => void bind(pr)}
          onUnbind={(pr) => void unbind(pr)}
          onClose={closeBind}
          modalRestoreFocusRef={controller.bindPrTriggerRef}
        />
      )}
    </>
  );
}
