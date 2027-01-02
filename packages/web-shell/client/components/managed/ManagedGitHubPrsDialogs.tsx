/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RefObject } from 'react';
import { BindSessionPrDialog } from '../dialogs/BindSessionPrDialogContent';
import { ManagedGitHubPrsDialog } from './ManagedGitHubPrsDialog';
import { ManagedPrPreview } from './ManagedPrPreview';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import type { ManagedGitHubPrsController } from './use-managed-github-prs';

export function ManagedGitHubPrsDialogs({
  controller,
  sessions,
  onOpenSession,
  restoreFocusRef,
}: {
  restoreFocusRef?: RefObject<HTMLElement | null>;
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
    unbindingPrUrl,
    bindPrError,
    bind,
    unbind,
    closeWorkspace,
    closeBind,
  } = controller;
  if (!interactive || !githubPrs) return null;
  if (githubPrsWorkspace?.preview) {
    if (!githubPrs.preview) return null;
    const { workspaceId, label, cwdRelative = '.' } = githubPrsWorkspace;
    return (
      <ManagedPrPreview
        key={JSON.stringify([workspaceId, cwdRelative])}
        api={githubPrs.preview}
        modalRestoreFocusRef={githubPrsWorkspace.previewTrigger}
        workspaceId={workspaceId}
        cwdRelative={cwdRelative}
        clientId={clientId}
        summaryCacheEnabled={githubPrsWorkspace.githubPrPreviewCache}
        onClose={closeWorkspace}
        onOpenFull={() =>
          controller.openWorkspace?.(
            workspaceId,
            label,
            cwdRelative,
            undefined,
            githubPrsWorkspace.githubPrListCache,
          )
        }
      />
    );
  }
  return (
    <>
      {githubPrsWorkspace && (
        <ManagedGitHubPrsDialog
          key={`${storageKey}:gh:${githubPrsWorkspace.workspaceId}`}
          githubPrs={githubPrs}
          githubPrListCache={githubPrsWorkspace.githubPrListCache}
          workspaceId={githubPrsWorkspace.workspaceId}
          workspaceLabel={githubPrsWorkspace.label}
          cwdRelative={githubPrsWorkspace.cwdRelative}
          clientId={clientId}
          sessions={sessions}
          onOpenSession={onOpenSession}
          modalRestoreFocusRef={
            githubPrsWorkspace.previewTrigger ?? restoreFocusRef
          }
          onClose={closeWorkspace}
        />
      )}
      {bindPrTarget && (
        <BindSessionPrDialog
          key={JSON.stringify([
            storageKey,
            clientId,
            bindPrTarget.workspace?.workspaceId,
            bindPrTarget.sessionId,
          ])}
          managedSessionId={bindPrTarget.sessionId}
          workspaceCwd={bindPrTarget.workspace?.workspaceId ?? ''}
          busy={bindPrBusy}
          error={bindPrError}
          boundPrs={bindPrTarget.prs}
          unbindingPrNumber={unbindingPrNumber}
          unbindingPrUrl={unbindingPrUrl}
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
