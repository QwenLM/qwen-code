/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { useTableAnalysis } from '../../hooks/use-table-analysis';
import { useSessionReport } from './useSessionReport';

type Analysis = ReturnType<typeof useTableAnalysis>['chat'];
type SessionReportApi = NonNullable<
  Parameters<typeof useSessionReport>[0]
>['api'];

export function useAppSessionReport(input: {
  api: SessionReportApi | undefined;
  connection: {
    sessionId?: string;
    catchingUp?: boolean;
    runtimeStopped?: boolean;
    sessionContext?: { kind?: string };
  };
  workspaceCwd?: string;
  activeWorkspaceCwd?: string;
  activeWorkspaceTrusted?: boolean;
  flags: {
    connected: boolean;
    managedMode: boolean;
    chatActive: boolean;
    sessionWriteBlocked: boolean;
    showMissingSessionState: boolean;
    projectHooksApprovalActive: boolean;
    pendingSessionContext: unknown;
    sidebarSwitchingSessionId: unknown;
  };
  isCurrent: () => boolean;
  workspace?: { capabilities?: { features?: readonly string[] } };
  analysis?: Analysis;
}) {
  const {
    api,
    connection,
    workspaceCwd,
    activeWorkspaceCwd,
    activeWorkspaceTrusted,
    flags,
    isCurrent,
    workspace,
  } = input;
  const identity =
    api && connection.sessionId && workspaceCwd
      ? {
          api,
          sessionId: connection.sessionId,
          cwd: workspaceCwd,
          isCurrent,
          publishEnabled:
            workspace?.capabilities?.features?.includes(
              'report_publication',
            ) === true,
        }
      : undefined;
  return useSessionReport(
    identity,
    !flags.connected ||
      !!connection.catchingUp ||
      flags.managedMode ||
      !flags.chatActive ||
      flags.sessionWriteBlocked ||
      !!connection.runtimeStopped ||
      flags.showMissingSessionState ||
      flags.projectHooksApprovalActive ||
      !!flags.pendingSessionContext ||
      !!flags.sidebarSwitchingSessionId ||
      connection.sessionContext?.kind === 'standalone' ||
      !connection.sessionId ||
      !workspaceCwd ||
      workspaceCwd !== activeWorkspaceCwd ||
      !activeWorkspaceTrusted ||
      !api,
  );
}
