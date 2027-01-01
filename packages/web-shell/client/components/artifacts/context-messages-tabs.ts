/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import type { ArtifactPanelTab } from './ArtifactPanel';

type ContextMessagesTab = Extract<
  ArtifactPanelTab,
  { kind: 'context_messages' }
>;
type ReadMessages = NonNullable<
  DaemonSessionActions['getContextUsageMessages']
>;
type ReadItem = NonNullable<DaemonSessionActions['getContextUsageItem']>;
type ReadUsage = NonNullable<DaemonSessionActions['getContextUsage']>;

interface ContextUsageClient {
  sessionContextUsage(
    sessionId: string,
    opts?: Parameters<ReadUsage>[0],
  ): ReturnType<ReadUsage>;
  sessionContextUsageMessages(
    sessionId: string,
    opts?: Parameters<ReadMessages>[0],
  ): ReturnType<ReadMessages>;
  sessionContextUsageItem(
    sessionId: string,
    opts: Parameters<ReadItem>[0],
  ): ReturnType<ReadItem>;
}

export function bindSecondaryContextUsageActions(
  sessionActions: DaemonSessionActions,
  sessionId: string,
  client: ContextUsageClient,
): DaemonSessionActions {
  return {
    ...sessionActions,
    getContextUsageItem: sessionActions.getContextUsageItem
      ? (opts) => client.sessionContextUsageItem(sessionId, opts)
      : undefined,
    getContextUsageMessages: sessionActions.getContextUsageMessages
      ? (opts) => client.sessionContextUsageMessages(sessionId, opts)
      : undefined,
    getContextUsage: (opts) => client.sessionContextUsage(sessionId, opts),
  };
}

export function restoreContextMessagesTab(
  tab: ContextMessagesTab,
  connectionSessionId: string | null | undefined,
  sessionActions: DaemonSessionActions,
  client: ContextUsageClient,
): ContextMessagesTab | undefined {
  if (!tab.sessionId) return undefined;
  const sessionId = tab.sessionId;
  if (sessionId === connectionSessionId) {
    return {
      ...tab,
      readMessages: sessionActions.getContextUsageMessages,
      readItem: sessionActions.getContextUsageItem,
    };
  }
  if (
    !sessionActions.getContextUsageMessages ||
    !sessionActions.getContextUsageItem
  ) {
    return undefined;
  }
  return {
    ...tab,
    readMessages: (opts) => client.sessionContextUsageMessages(sessionId, opts),
    readItem: (opts) => client.sessionContextUsageItem(sessionId, opts),
  };
}
