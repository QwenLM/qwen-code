/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { PortableSessionDialog } from '../dialogs/PortableSessionDialog';
import { TransferSessionDialog } from '../dialogs/TransferSessionDialog';
import {
  pendingTransfers,
  type OnTransferStarted,
  type TransferAction,
} from '../dialogs/session-transfer';
import {
  isPortableWorkspace,
  resumeImports,
  type PortableAction,
  type PortableProps,
} from '../dialogs/portable-session';
import type { WebShellSidebarSessionActionsOptions } from './session-action-items';
import type { SessionActionSheetItem } from './SessionActionSheet';
import type { SidebarMoveFollowState } from './use-sidebar-bulk-move';

type Action = PortableAction | TransferAction;

export function usePortableSessions({
  workspaces,
  allowTransfer,
  getTransferredSessionOpener,
  moveFollowStateRef,
  getSessionIdentity,
  onTransferred,
  ...props
}: Omit<PortableProps, 'workspaces' | 'onClose'> &
  Pick<WebShellSidebarSessionActionsOptions, 'getTransferredSessionOpener'> & {
    workspaces: readonly DaemonWorkspaceCapability[];
    allowTransfer: boolean;
    moveFollowStateRef: RefObject<
      SidebarMoveFollowState & { disconnected: boolean }
    >;
    getSessionIdentity: (sessionId: string, workspaceCwd: string) => string;
    onTransferred?: (sessionId: string, workspaceCwd: string) => void;
  }) {
  const { t } = useI18n();
  const { client, features, baseUrl } = props;
  const available = useMemo(
    () => workspaces.filter(isPortableWorkspace),
    [workspaces],
  );
  const [selection, setSelection] = useState<{
    client: DaemonClient;
    actions: Action[];
  }>();
  const recovered = useRef<DaemonClient | undefined>(undefined);
  const canImport = features?.includes('workspace_session_import_v1');
  const canTransfer =
    allowTransfer && features?.includes('workspace_session_transfer_v1');
  const onTransferStarted: OnTransferStarted = (sessionId, workspaceCwd) => {
    const starting = moveFollowStateRef.current;
    const identity = getSessionIdentity(sessionId, workspaceCwd);
    if (!onTransferred || starting.currentSessionIdentity !== identity) return;
    const release = starting.navigation?.holdSessionForMove(sessionId);
    return (completed) => {
      const current = moveFollowStateRef.current;
      const follow =
        completed &&
        current.client === starting.client &&
        current.navigation?.revision === starting.navigation?.revision &&
        current.navigation?.historyRevision ===
          starting.navigation?.historyRevision &&
        (current.currentSessionIdentity === identity ||
          (!current.currentSessionId && current.disconnected));
      const held = release?.(follow) ?? true;
      if (follow && held) onTransferred(sessionId, workspaceCwd);
    };
  };
  useEffect(() => {
    if (
      (!canImport && !canTransfer) ||
      !available.length ||
      recovered.current === client
    )
      return;
    recovered.current = client;
    // The source row may already be gone when a response is lost.
    const actions: Action[] = [];
    if (canTransfer) {
      for (const workspace of available) {
        for (const pending of pendingTransfers(baseUrl, workspace.id)) {
          actions.push({ kind: 'transfer', workspace, pending });
        }
      }
    }
    const imports = canImport && resumeImports(baseUrl, available);
    if (imports) actions.push(imports);
    if (actions.length) setSelection({ client, actions });
  }, [client, canImport, canTransfer, available, baseUrl]);

  const portableAction = useCallback(
    (
      kind: 'export' | 'transfer',
      session: DaemonSessionSummary,
      disabled: boolean,
      getRestoreFocusElement?: () => HTMLElement | null,
    ): SessionActionSheetItem | undefined => {
      const transfer = kind === 'transfer';
      if (
        !(transfer
          ? canTransfer
          : features?.includes('workspace_session_bundle_export_v1')) ||
        session.sourceType === 'channel' ||
        session.isArchived ||
        session.worktree ||
        session.parentSessionId
      )
        return undefined;
      const workspace = available.find((ws) => ws.cwd === session.workspaceCwd);
      if (!workspace) return undefined;
      return {
        id: transfer ? 'transfer' : 'bundle',
        label: t(transfer ? 'portable.transfer' : 'portable.export'),
        disabled,
        opensDialog: true,
        onSelect: () => {
          const action: Action = transfer
            ? {
                kind: 'transfer',
                workspace,
                session,
                restoreFocusRef: {
                  current: getRestoreFocusElement?.() ?? null,
                },
              }
            : { kind: 'export', workspace, sessionId: session.sessionId };
          setSelection({ client, actions: [action] });
        },
      };
    },
    [features, available, client, t, canTransfer],
  );
  const importAction = (workspace: DaemonWorkspaceCapability) =>
    canImport && isPortableWorkspace(workspace)
      ? () => setSelection({ client, actions: [{ kind: 'import', workspace }] })
      : undefined;

  const action = selection?.client === client && selection.actions[0];
  const onClose = () =>
    setSelection((current) =>
      current && current.actions.length > 1
        ? { ...current, actions: current.actions.slice(1) }
        : undefined,
    );
  const portableDialog =
    action &&
    (action.kind === 'transfer' ? (
      <TransferSessionDialog
        key={
          action.workspace.id +
          ':' +
          (action.pending
            ? action.pending.operationId
            : action.session.sessionId)
        }
        action={action}
        canListFiles={features?.includes('session_artifact_library')}
        client={client}
        baseUrl={baseUrl}
        available={Boolean(
          canTransfer &&
            available.some(
              (ws) =>
                ws.id === action.workspace.id &&
                ws.workspaceGeneration === action.workspace.workspaceGeneration,
            ),
        )}
        onClose={onClose}
        onRefresh={props.onRefresh}
        onTransferStarted={onTransferStarted}
        getTransferredSessionOpener={getTransferredSessionOpener}
      />
    ) : (
      <PortableSessionDialog
        {...props}
        workspaces={available}
        action={action}
        onClose={onClose}
      />
    ));
  return { portableAction, importAction, portableDialog };
}
