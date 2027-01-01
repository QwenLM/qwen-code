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

export function isSessionUsagePanelTab(
  tab: ArtifactPanelTab,
): tab is Extract<
  ArtifactPanelTab,
  { kind: 'token_usage' | 'context_usage' | 'context_messages' }
> {
  return (
    tab.kind === 'token_usage' ||
    tab.kind === 'context_usage' ||
    tab.kind === 'context_messages'
  );
}

export function bindSecondaryContextUsageActions(
  sessionActions: DaemonSessionActions,
  sessionId: string,
  client: ContextUsageClient,
): DaemonSessionActions {
  const readItem: ReadItem = (opts) => {
    if (!sessionActions.getContextUsageItem) {
      return Promise.reject(new Error('Context inspection is not supported'));
    }
    if (
      (opts.category === 'messages' || opts.snapshotRevision !== undefined) &&
      !sessionActions.getContextUsageMessages
    ) {
      return Promise.reject(
        new Error('Context messages inspection is not supported'),
      );
    }
    return client.sessionContextUsageItem(sessionId, opts);
  };
  const readMessages: ReadMessages = (opts) => {
    if (!sessionActions.getContextUsageMessages) {
      return Promise.reject(
        new Error('Context messages inspection is not supported'),
      );
    }
    return client.sessionContextUsageMessages(sessionId, opts);
  };
  return {
    ...sessionActions,
    get getContextUsageItem() {
      return sessionActions.getContextUsageItem ? readItem : undefined;
    },
    get getContextUsageMessages() {
      return sessionActions.getContextUsageMessages ? readMessages : undefined;
    },
    getContextUsage: (opts) => client.sessionContextUsage(sessionId, opts),
  };
}

export function restoreContextMessagesTab(
  tab: ContextMessagesTab,
  connectionSessionId: string | null | undefined,
  sessionActions: DaemonSessionActions,
  client: Pick<
    ContextUsageClient,
    'sessionContextUsageMessages' | 'sessionContextUsageItem'
  >,
  managedMode = false,
): ContextMessagesTab | undefined {
  if (managedMode) return undefined;
  const sessionId = tab.sessionId;
  const {
    getContextUsageMessages: readMessages,
    getContextUsageItem: readItem,
  } = sessionActions;
  if (!sessionId || !readMessages || !readItem) return undefined;
  if (sessionId === connectionSessionId) {
    return { ...tab, readMessages, readItem };
  }
  return {
    ...tab,
    readMessages: (opts) => {
      if (!sessionActions.getContextUsageMessages) {
        return Promise.reject(
          new Error('Context messages inspection is not supported'),
        );
      }
      return client.sessionContextUsageMessages(sessionId, opts);
    },
    readItem: (opts) => {
      if (
        !sessionActions.getContextUsageItem ||
        !sessionActions.getContextUsageMessages
      ) {
        return Promise.reject(
          new Error('Context messages inspection is not supported'),
        );
      }
      return client.sessionContextUsageItem(sessionId, opts);
    },
  };
}
