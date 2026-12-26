/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import { HexagonIcon } from 'lucide-react';
import {
  useActions,
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { Message } from '../../adapters/types';
import { SwarmPanel } from './SwarmPanel';
import type { SwarmPanelTabData } from './swarm-tab-persistence';
import type { SwarmSnapshotQuery, SwarmSnapshotResponse } from './swarm-types';

type SessionSwarmClientShape = {
  sessionSwarm?: (
    sessionId: string,
    query?: SwarmSnapshotQuery,
  ) => Promise<SwarmSnapshotResponse>;
};

export function SwarmPanelTabIcon({ className }: { className?: string }) {
  return <HexagonIcon className={className} strokeWidth={1.6} />;
}

export function SwarmPanelTabHost({
  tab,
  workspaceCwd,
  messages,
  onOpenMemberSession,
}: {
  tab: SwarmPanelTabData;
  workspaceCwd?: string;
  messages: readonly Message[];
  onOpenMemberSession?: (target: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
  }) => void;
}) {
  const connection = useConnection();
  const actions = useActions();
  const workspace = useWorkspace();

  const getSwarm = useCallback(
    async (
      query?: SwarmSnapshotQuery,
      targetSessionId?: string,
    ): Promise<SwarmSnapshotResponse> => {
      if (targetSessionId && targetSessionId !== connection.sessionId) {
        const client = workspace.client as unknown as SessionSwarmClientShape;
        if (typeof client.sessionSwarm === 'function') {
          return client.sessionSwarm(targetSessionId, query);
        }
        return { state: 'not_found', unchanged: false, swarm: null };
      }
      return actions.getSwarm(query);
    },
    [actions, connection.sessionId, workspace.client],
  );

  return (
    <SwarmPanel
      sessionId={tab.sessionId}
      swarmId={tab.swarmId}
      title={tab.title}
      workspaceCwd={tab.workspaceCwd ?? workspaceCwd}
      connectionStatus={connection.status}
      messages={messages}
      swarmUpdate={connection.swarmUpdate}
      getSwarm={getSwarm}
      onOpenMemberSession={onOpenMemberSession}
    />
  );
}
