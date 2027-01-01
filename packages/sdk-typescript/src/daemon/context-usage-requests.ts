/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { normalizeCapabilityFeatures } from './capabilities-cache.js';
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
import { DaemonCapabilityMissingError } from './types.js';

export function makeContextUsageRequests(
  getCapabilities: () => Promise<{ features?: unknown }>,
  fetchJson: <T>(path: string, label: string, clientId?: string) => Promise<T>,
) {
  async function requireAll(required: readonly string[]): Promise<void> {
    const caps = await getCapabilities();
    const features = normalizeCapabilityFeatures(caps.features);
    for (const capability of required) {
      if (!features?.includes(capability)) {
        throw new DaemonCapabilityMissingError(
          capability,
          `daemon does not advertise the ${capability} feature`,
        );
      }
    }
  }

  return {
    async sessionContextUsageItem(
      sessionId: string,
      opts: DaemonSessionContextUsageItemOptions,
      clientId?: string,
    ): Promise<DaemonSessionContextUsageItemStatus> {
      const required =
        opts.category === 'messages' || opts.snapshotRevision !== undefined
          ? ['session_context_usage_content', 'session_context_usage_messages']
          : ['session_context_usage_content'];
      await requireAll(required);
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
      await requireAll(['session_context_usage_messages']);
      return fetchJson<DaemonSessionContextUsageMessagesStatus>(
        `/session/${encodeURIComponent(sessionId)}/context-usage/messages${contextUsageMessagesQuery(opts)}`,
        'GET /session/:id/context-usage/messages',
        clientId,
      );
    },
  };
}
