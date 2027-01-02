/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { CHANNEL_LIVENESS_VERSION } from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { childResult } from './child-protocol.js';

export function answerChannelPing(
  params: Record<string, unknown>,
): Record<string, unknown> {
  const nonce = params['nonce'];
  if (
    params['v'] !== CHANNEL_LIVENESS_VERSION ||
    typeof nonce !== 'number' ||
    !Number.isSafeInteger(nonce) ||
    nonce < 0
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid channel liveness ping',
    );
  }
  return childResult(SERVE_STATUS_EXT_METHODS.channelPing, {
    v: CHANNEL_LIVENESS_VERSION,
    nonce,
  });
}
