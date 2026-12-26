/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState } from 'react';
import { HexagonIcon } from 'lucide-react';
import {
  useActions,
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { Message } from '../../adapters/types';
import { SwarmPanel } from './SwarmPanel';
import type { SwarmPanelTabData } from './swarm-tab-persistence';
import type {
  SwarmSnapshotQuery,
  SwarmSnapshotResponse,
  SwarmUpdatedSignal,
} from './swarm-types';

type SessionSwarmClientShape = {
  sessionSwarm?: (
    sessionId: string,
    query?: SwarmSnapshotQuery,
  ) => Promise<SwarmSnapshotResponse>;
  stopSessionSwarm?: (sessionId: string) => Promise<{ stopped: boolean }>;
  postSessionSwarmMessage?: (
    sessionId: string,
    request: { text: string },
  ) => Promise<unknown>;
  sendSessionSwarmDirectMessage?: (
    sessionId: string,
    request: { memberName: string; text: string },
  ) => Promise<unknown>;
  sessionSwarmEvents?: (
    sessionId: string,
    opts?: { signal?: AbortSignal },
  ) => AsyncIterable<{
    swarmId: string;
    head: number;
    revision?: number;
  }>;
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
  const [sseUpdate, setSseUpdate] = useState<SwarmUpdatedSignal | undefined>(
    undefined,
  );

  // Subscribe directly to daemon GET /session/:id/swarm/events for instant
  // reactive updates without waiting for fallback polling.
  useEffect(() => {
    if (connection.status !== 'connected' || !tab.sessionId) return;
    const client = workspace.client as unknown as SessionSwarmClientShape;
    if (typeof client.sessionSwarmEvents !== 'function') return;

    const abort = new AbortController();
    void (async () => {
      try {
        for await (const ev of client.sessionSwarmEvents!(tab.sessionId, {
          signal: abort.signal,
        })) {
          if (abort.signal.aborted) break;
          setSseUpdate((prev) => ({
            swarmId: ev.swarmId,
            head: ev.head,
            ...(ev.revision !== undefined ? { revision: ev.revision } : {}),
            receivedAt: Math.max(Date.now(), (prev?.receivedAt ?? 0) + 1),
          }));
        }
      } catch {
        // Fallback polling in SwarmPanel covers transient SSE interruptions
      }
    })();

    return () => {
      abort.abort();
    };
  }, [connection.status, tab.sessionId, workspace.client]);

  const latestUpdate =
    sseUpdate &&
    (!connection.swarmUpdate ||
      sseUpdate.receivedAt >= connection.swarmUpdate.receivedAt)
      ? sseUpdate
      : connection.swarmUpdate;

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
      await client.stopSessionSwarm?.(tab.sessionId);
      return;
    }
    await actions.stopSwarm?.();
  }, [actions, connection.sessionId, tab.sessionId, workspace.client]);

  const handlePostBoardMessage = useCallback(
    async (text: string) => {
      if (tab.sessionId && tab.sessionId !== connection.sessionId) {
        const client = workspace.client as unknown as SessionSwarmClientShape;
        await client.postSessionSwarmMessage?.(tab.sessionId, { text });
        return;
      }
      await actions.postSwarmMessage?.({ text });
    },
    [actions, connection.sessionId, tab.sessionId, workspace.client],
  );

  const handleSendDirectMessage = useCallback(
    async (memberName: string, text: string) => {
      if (tab.sessionId && tab.sessionId !== connection.sessionId) {
        const client = workspace.client as unknown as SessionSwarmClientShape;
        await client.sendSessionSwarmDirectMessage?.(tab.sessionId, {
          memberName,
          text,
        });
        return;
      }
      await actions.sendSwarmDirectMessage?.({ memberName, text });
    },
    [actions, connection.sessionId, tab.sessionId, workspace.client],
  );

  return (
    <SwarmPanel
      sessionId={tab.sessionId}
      swarmId={tab.swarmId}
      navigation={tab.navigation}
      title={tab.title}
      workspaceCwd={tab.workspaceCwd ?? workspaceCwd}
      connectionStatus={connection.status}
      messages={messages}
      swarmUpdate={latestUpdate}
      getSwarm={getSwarm}
      onStopSwarm={handleStopSwarm}
      onPostBoardMessage={handlePostBoardMessage}
      onSendDirectMessage={handleSendDirectMessage}
      onOpenMemberSession={onOpenMemberSession}
    />
  );
}
