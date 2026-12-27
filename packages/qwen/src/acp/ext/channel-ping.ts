/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { CHANNEL_LIVENESS_VERSION } from '../daemon-protocol.js';

export function handleChannelPing(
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
  return { v: CHANNEL_LIVENESS_VERSION, nonce };
}
