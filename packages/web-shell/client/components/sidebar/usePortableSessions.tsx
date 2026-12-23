/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { PortableSessionDialog } from '../dialogs/PortableSessionDialog';
import {
  isPortableWorkspace,
  resumeImports,
  type PortableAction,
  type PortableProps,
} from '../dialogs/portable-session';
import type { SessionActionSheetItem } from './SessionActionSheet';

export function usePortableSessions({
  workspaces,
  ...props
}: Omit<PortableProps, 'workspaces' | 'onClose'> & {
  workspaces: readonly DaemonWorkspaceCapability[];
}) {
  const { t } = useI18n();
  const { client, features, baseUrl } = props;
  const available = useMemo(
    () => workspaces.filter(isPortableWorkspace),
    [workspaces],
  );
  const [selection, setSelection] = useState<{
    client: DaemonClient;
    action: PortableAction;
  }>();
  const recovered = useRef<DaemonClient | undefined>(undefined);
  const canImport = features?.includes('workspace_session_import_v1');
  useEffect(() => {
    if (!canImport || !available.length || recovered.current === client) return;
    recovered.current = client;
    const action = resumeImports(baseUrl, available);
    if (action) setSelection({ client, action });
  }, [client, canImport, available, baseUrl]);

  const bundleAction = useCallback(
    (
      session: DaemonSessionSummary,
      disabled: boolean,
    ): SessionActionSheetItem | undefined => {
      if (
        !features?.includes('workspace_session_bundle_export_v1') ||
        session.sourceType === 'channel' ||
        session.isArchived ||
        session.worktree ||
        session.parentSessionId
      )
        return undefined;
      const workspace = available.find((ws) => ws.cwd === session.workspaceCwd);
      if (!workspace) return undefined;
      return {
        id: 'bundle',
        label: t('portable.export'),
        disabled,
        opensDialog: true,
        onSelect: () =>
          setSelection({
            client,
            action: { kind: 'export', workspace, sessionId: session.sessionId },
          }),
      };
    },
    [features, available, client, t],
  );
  const importAction = (workspace: DaemonWorkspaceCapability) =>
    canImport && isPortableWorkspace(workspace)
      ? () => setSelection({ client, action: { kind: 'import', workspace } })
      : undefined;

  const portableDialog = selection && selection.client === client && (
    <PortableSessionDialog
      {...props}
      workspaces={available}
      action={selection.action}
      onClose={() => setSelection(undefined)}
    />
  );
  return { bundleAction, importAction, portableDialog };
}
