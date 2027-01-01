/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isChannelWorkerClientIdHint } from '../channel/channel-worker-client-id.js';

export interface ChannelWorkerRole {
  /** Daemon-issued client ids minted for the worker role. */
  clientIds: Set<string>;
}

export interface ChannelWorkerEvictionEntry {
  channelWorker?: ChannelWorkerRole;
  sourceType?: string;
  events: {
    subscriberCount: number;
    isOnlySubscriber(clientIds: ReadonlySet<string> | undefined): boolean;
  };
}

export function recordChannelWorkerClient(
  entry: { channelWorker?: ChannelWorkerRole },
  requestedClientId: string | undefined,
  issuedClientId: string,
): void {
  if (requestedClientId && isChannelWorkerClientIdHint(requestedClientId)) {
    (entry.channelWorker ??= { clientIds: new Set<string>() }).clientIds.add(
      issuedClientId,
    );
  }
}

export function forgetChannelWorkerClient(
  entry: { channelWorker?: ChannelWorkerRole },
  clientId: string,
): void {
  entry.channelWorker?.clientIds.delete(clientId);
}

export function channelSubscribersAreEvictable(
  entry: ChannelWorkerEvictionEntry,
  mode: 'all' | 'worker-only',
): boolean {
  return (
    mode === 'all' ||
    (entry.sourceType === 'channel' &&
      entry.events.isOnlySubscriber(entry.channelWorker?.clientIds))
  );
}

export function capacityCloseStillAllowed(
  entry: ChannelWorkerEvictionEntry,
): boolean {
  return (
    entry.events.subscriberCount === 0 ||
    channelSubscribersAreEvictable(entry, 'worker-only')
  );
}
