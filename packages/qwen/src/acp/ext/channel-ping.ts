/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import {
  CHANNEL_LIVENESS_VERSION,
  type ChannelPing,
} from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import { asWireRecord } from '../child-protocol.js';

export function handleChannelPing(params: ChannelPing): ChannelPing {
  const raw = asWireRecord(params);
  const nonce = raw['nonce'];
  if (
    raw['v'] !== CHANNEL_LIVENESS_VERSION ||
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
