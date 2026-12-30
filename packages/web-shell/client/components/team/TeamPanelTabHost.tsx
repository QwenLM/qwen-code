/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import { UsersIcon } from 'lucide-react';
import type { DaemonSessionTeamQuery } from '@qwen-code/sdk/daemon';
import {
  useActions,
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { ACPToolCall, Message } from '../../adapters/types';
import { AgentTeamPanel } from './AgentTeamPanel';
import type { TeamPanelTabData } from './team-tab-persistence';

export function TeamPanelTabIcon({ className }: { className?: string }) {
  return <UsersIcon className={className} strokeWidth={1.6} />;
}

export function TeamPanelTabHost({
  tab,
  workspaceCwd,
  messages,
  onOpenMemberSession,
  onOpenMemberSubagent,
}: {
  tab: TeamPanelTabData;
  workspaceCwd?: string;
  messages: readonly Message[];
  onOpenMemberSession?: (target: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
  }) => void;
  onOpenMemberSubagent?: (tool: ACPToolCall, parentSessionId: string) => void;
}) {
  const connection = useConnection();
  const actions = useActions();
  const workspace = useWorkspace();

  const getTeam = useCallback(
    (query?: DaemonSessionTeamQuery, targetSessionId?: string) =>
      targetSessionId && targetSessionId !== connection.sessionId
        ? workspace.client.sessionTeam(targetSessionId, query)
        : actions.getTeam(query),
    [actions, connection.sessionId, workspace.client],
  );

  return (
    <AgentTeamPanel
      sessionId={tab.sessionId}
      teamName={tab.teamName}
      teamCreatedAt={tab.teamCreatedAt}
      toolCallId={tab.toolCallId}
      workspaceCwd={tab.workspaceCwd ?? workspaceCwd}
      connectionStatus={connection.status}
      messages={messages}
      getTeam={getTeam}
      onOpenMemberSession={onOpenMemberSession}
      onOpenMemberSubagent={onOpenMemberSubagent}
    />
  );
}
