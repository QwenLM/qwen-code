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
import { useI18n } from '../../i18n';
import { useSwarmEnabled } from './SwarmChatProgress';
import { SwarmPanel } from './SwarmPanel';
import type { SwarmPanelTabData } from './swarm-tab-persistence';
import type { SwarmSnapshotQuery, SwarmSnapshotResponse } from './swarm-types';

type SessionSwarmClientShape = {
  sessionSwarm?: (
    sessionId: string,
    query?: SwarmSnapshotQuery,
  ) => Promise<SwarmSnapshotResponse>;
  stopSessionSwarm?: (
    sessionId: string,
    clientId?: string,
    swarmId?: string,
  ) => Promise<{ stopped: boolean }>;
  postSessionSwarmMessage?: (
    sessionId: string,
    request: { text: string; swarmId: string },
  ) => Promise<unknown>;
  sendSessionSwarmDirectMessage?: (
    sessionId: string,
    request: { memberName: string; text: string; swarmId: string },
  ) => Promise<unknown>;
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
  const enabled = useSwarmEnabled();
  const { t } = useI18n();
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

  const handleStopSwarm = useCallback(async () => {
    if (tab.sessionId && tab.sessionId !== connection.sessionId) {
      const client = workspace.client as unknown as SessionSwarmClientShape;
      await client.stopSessionSwarm?.(tab.sessionId, undefined, tab.swarmId);
      return;
    }
    await actions.stopSwarm?.(tab.swarmId);
  }, [
    actions,
    connection.sessionId,
    tab.sessionId,
    tab.swarmId,
    workspace.client,
  ]);

  const handlePostBoardMessage = useCallback(
    async (text: string) => {
      if (tab.sessionId && tab.sessionId !== connection.sessionId) {
        const client = workspace.client as unknown as SessionSwarmClientShape;
        if (!client.postSessionSwarmMessage)
          throw new Error('Swarm board posting unavailable.');
        await client.postSessionSwarmMessage(tab.sessionId, {
          text,
          swarmId: tab.swarmId,
        });
        return;
      }
      if (!actions.postSwarmMessage)
        throw new Error('Swarm board posting unavailable.');
      await actions.postSwarmMessage({ text, swarmId: tab.swarmId });
    },
    [
      actions,
      connection.sessionId,
      tab.sessionId,
      tab.swarmId,
      workspace.client,
    ],
  );

  const handleSendDirectMessage = useCallback(
    async (memberName: string, text: string) => {
      if (tab.sessionId && tab.sessionId !== connection.sessionId) {
        const client = workspace.client as unknown as SessionSwarmClientShape;
        if (!client.sendSessionSwarmDirectMessage)
          throw new Error('Swarm direct messaging unavailable.');
        await client.sendSessionSwarmDirectMessage(tab.sessionId, {
          swarmId: tab.swarmId,
          memberName,
          text,
        });
        return;
      }
      if (!actions.sendSwarmDirectMessage)
        throw new Error('Swarm direct messaging unavailable.');
      await actions.sendSwarmDirectMessage({
        memberName,
        text,
        swarmId: tab.swarmId,
      });
    },
    [
      actions,
      connection.sessionId,
      tab.sessionId,
      tab.swarmId,
      workspace.client,
    ],
  );

  if (!enabled) {
    return (
      <div role="status" className="p-4 text-sm text-muted-foreground">
        {t('swarm.command.disabled')}
      </div>
    );
  }
  return (
    <SwarmPanel
      sessionId={tab.sessionId}
      swarmId={tab.swarmId}
      navigation={tab.navigation}
      title={tab.title}
      workspaceCwd={tab.workspaceCwd ?? workspaceCwd}
      connectionStatus={connection.status}
      messages={messages}
      swarmUpdate={connection.swarmUpdate}
      getSwarm={getSwarm}
      onStopSwarm={handleStopSwarm}
      onPostBoardMessage={handlePostBoardMessage}
      onSendDirectMessage={handleSendDirectMessage}
      onOpenMemberSession={onOpenMemberSession}
    />
  );
}
