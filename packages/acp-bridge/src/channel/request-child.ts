/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import type {
  DaemonToChildRequests,
  ParamsOf,
  ResultOf,
} from '@qwen-code/acp-protocol/child/contract.js';

/**
 * Sends one of the protocol's private requests. The result type is what the
 * protocol promises, not something checked here: code that must survive a
 * faulty child still looks at the fields it uses.
 */
export function requestChild<M extends keyof DaemonToChildRequests>(
  connection: Pick<ClientSideConnection, 'extMethod'>,
  method: M,
  params: ParamsOf<DaemonToChildRequests, M>,
): Promise<ResultOf<DaemonToChildRequests, M>> {
  return connection.extMethod(
    method,
    params as unknown as Record<string, unknown>,
  ) as Promise<ResultOf<DaemonToChildRequests, M>>;
}
