/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ManagedStatusSummary } from './managed-status-types';

export interface PendingChannelRetryRequest {
  channelId: string;
  deliveryIds?: string[];
}

export interface PendingChannelRetry {
  idempotencyKey: string;
  request: PendingChannelRetryRequest;
}

export type ManagedStatusRetryStore = Map<string, PendingChannelRetry>;

export function managedStatusRetryScopePrefix(
  clientId: string,
  tenantId: string,
  actorId: string,
): string {
  return `${clientId}\u0000${tenantId}\u0000${actorId}\u0000`;
}

export function managedStatusRetryKey(
  scopePrefix: string,
  channelId: string,
): string {
  return `${scopePrefix}${channelId}`;
}

export function pruneManagedStatusRetries(
  store: ManagedStatusRetryStore,
  scopePrefix: string,
  channels: ManagedStatusSummary['channels'],
  scopeComplete: boolean,
): void {
  for (const key of Array.from(store.keys())) {
    if (!key.startsWith(scopePrefix)) continue;
    const channelId = key.slice(scopePrefix.length);
    const channel = channels.find(
      (candidate) => candidate.channelId === channelId,
    );
    if (channel) {
      if (channel.failedDeliveries === 0) {
        store.delete(key);
      }
    } else if (scopeComplete) {
      store.delete(key);
    }
  }
}
