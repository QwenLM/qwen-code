/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import type { ServeContextRequestsCaptureAction } from '@qwen-code/acp-bridge/status';
import { error, RPC, type JsonRpcId } from './json-rpc.js';

export async function dispatchContextRequestsRpc(opts: {
  method: string;
  params: Record<string, unknown>;
  id: JsonRpcId | undefined;
  bridge: HttpAcpBridge;
  requireOwned: (sessionId: string) => boolean;
  sendError: (payload: ReturnType<typeof error>) => void;
  reply: (result: unknown) => void;
}): Promise<void> {
  const sessionId = String(opts.params['sessionId'] ?? '');
  if (!opts.requireOwned(sessionId)) return;
  const isMutate = opts.method.endsWith('_capture');
  if (isMutate) {
    const action = opts.params['action'];
    if (action !== 'enable' && action !== 'disable' && action !== 'clear') {
      if (opts.id !== undefined) {
        opts.sendError(
          error(opts.id, RPC.INVALID_PARAMS, 'Invalid capture action.'),
        );
      }
      return;
    }
    const result = await opts.bridge.setSessionContextRequestsCapture(
      sessionId,
      action as ServeContextRequestsCaptureAction,
    );
    opts.reply(result);
    return;
  }
  const result = await opts.bridge.getSessionContextRequestsStatus(sessionId);
  opts.reply(result);
}
