/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const CHANNEL_WORKER_CLIENT_ID_PREFIX = 'qwen-channel-worker:';

const CHANNEL_WORKER_CLIENT_ID_PATTERN = /^qwen-channel-worker:\d+$/;

export function buildChannelWorkerClientId(pid: number): string {
  return `${CHANNEL_WORKER_CLIENT_ID_PREFIX}${pid}`;
}

export function isChannelWorkerClientIdHint(
  clientId: string | undefined,
): boolean {
  return (
    clientId !== undefined && CHANNEL_WORKER_CLIENT_ID_PATTERN.test(clientId)
  );
}
