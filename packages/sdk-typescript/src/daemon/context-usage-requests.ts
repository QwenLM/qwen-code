/**
 * @license
 * Copyright 2027 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  contextUsageItemQuery,
  contextUsageMessagesQuery,
} from './context-usage-query.js';
import type {
  DaemonSessionContextUsageItemOptions,
  DaemonSessionContextUsageItemStatus,
  DaemonSessionContextUsageMessagesOptions,
  DaemonSessionContextUsageMessagesStatus,
} from './context-usage-types.js';

export function makeContextUsageRequests(
  requireCapability: (capability: string) => Promise<void>,
  fetchJson: <T>(path: string, label: string, clientId?: string) => Promise<T>,
) {
  return {
    async sessionContextUsageItem(
      sessionId: string,
      opts: DaemonSessionContextUsageItemOptions,
      clientId?: string,
    ): Promise<DaemonSessionContextUsageItemStatus> {
      await requireCapability('session_context_usage_content');
      return fetchJson<DaemonSessionContextUsageItemStatus>(
        `/session/${encodeURIComponent(sessionId)}/context-usage/item?${contextUsageItemQuery(opts)}`,
        'GET /session/:id/context-usage/item',
        clientId,
      );
    },
    async sessionContextUsageMessages(
      sessionId: string,
      opts: DaemonSessionContextUsageMessagesOptions = {},
      clientId?: string,
    ): Promise<DaemonSessionContextUsageMessagesStatus> {
      await requireCapability('session_context_usage_messages');
      return fetchJson<DaemonSessionContextUsageMessagesStatus>(
        `/session/${encodeURIComponent(sessionId)}/context-usage/messages${contextUsageMessagesQuery(opts)}`,
        'GET /session/:id/context-usage/messages',
        clientId,
      );
    },
  };
}
