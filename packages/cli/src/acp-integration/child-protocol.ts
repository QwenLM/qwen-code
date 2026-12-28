/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import type {
  ChildToDaemonNotifications,
  DaemonToChildRequests,
  ParamsOf,
  ResultOf,
} from '@qwen-code/acp-protocol/child/contract.js';

/** Checks what a private request answers against the protocol. */
export function childResult<M extends keyof DaemonToChildRequests>(
  _method: M,
  value: ResultOf<DaemonToChildRequests, M>,
): Record<string, unknown> {
  return value as unknown as Record<string, unknown>;
}

export function notifyDaemon<M extends keyof ChildToDaemonNotifications>(
  connection: Pick<AgentSideConnection, 'extNotification'>,
  method: M,
  params: ParamsOf<ChildToDaemonNotifications, M>,
): Promise<void> {
  return connection.extNotification(
    method,
    params as unknown as Record<string, unknown>,
  );
}
